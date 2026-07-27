import type { LLMConfig } from '@supa-agent/llms'
import type {
	ChangeContext,
	NarrationEntry,
	RecordingSession,
	RecordingSettings,
	RecordingSwMessage,
} from './types'
import { narrate } from './visionClient'

// Per-tab narration promise chain. Serialize narrations within a session so
// concurrent read-modify-write on the session's narrations array can't lose
// entries. SW-memory only — resets on eviction, which is acceptable since
// in-flight fetches die with the SW anyway.
const narrationChain = new Map<number, Promise<void>>()

/** Test-only export: fixed settings for deterministic tests. */
export const DEFAULT_TEST_SETTINGS: RecordingSettings = {
	recordingMinIntervalMs: 2500,
	recordingFrameQuality: 'standard',
	recordingVisionDetail: 'auto',
}

function qualityToCaptureFormat(q: RecordingSettings['recordingFrameQuality']): {
	format: 'jpeg'
	quality: number
} {
	return q === 'low' ? { format: 'jpeg', quality: 40 } : { format: 'jpeg', quality: 70 }
}

function sessionKey(tabId: number) {
	return `recordingSession_${tabId}`
}

async function loadSession(tabId: number): Promise<RecordingSession | null> {
	const result = await chrome.storage.local.get(sessionKey(tabId))
	return (result[sessionKey(tabId)] as RecordingSession | undefined) ?? null
}

async function saveSession(s: RecordingSession): Promise<void> {
	await chrome.storage.local.set({ [sessionKey(s.tabId)]: s })
}

async function clearSession(tabId: number): Promise<void> {
	await chrome.storage.local.remove(sessionKey(tabId))
}

async function captureActiveTab(settings: RecordingSettings): Promise<string> {
	const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
	// Fall back to the current window constant when the active tab has no
	// windowId (e.g. minimised or the query returned a partial object).
	const windowId = tab?.windowId ?? chrome.windows.WINDOW_ID_CURRENT
	return chrome.tabs.captureVisibleTab(
		windowId,
		qualityToCaptureFormat(settings.recordingFrameQuality)
	)
}

async function broadcastToPanel(message: { type: string; payload: unknown }): Promise<void> {
	try {
		await chrome.runtime.sendMessage(message)
	} catch {
		// Panel may be closed — not an error worth surfacing.
	}
}

/** RECORDING_START: flip the flag, init session, capture the initial BEFORE frame. */
export async function handleRecordingStart(
	msg: Extract<RecordingSwMessage, { type: 'RECORDING_START' }>,
	settings: RecordingSettings
): Promise<{ ok: true }> {
	const tabId = msg.tabId
	const initialFrame = await captureActiveTab(settings)
	const session: RecordingSession = {
		tabId,
		startedAt: Date.now(),
		lastFrame: initialFrame,
		lastCaptureTs: Date.now(),
		narrations: [],
	}
	await chrome.storage.local.set({ isRecording: true })
	await saveSession(session)
	return { ok: true }
}

/** RECORDING_CHANGE: throttle, capture AFTER, narrate, broadcast. Non-blocking for the caller. */
export async function handleRecordingChange(
	msg: Extract<RecordingSwMessage, { type: 'RECORDING_CHANGE' }>,
	settings: RecordingSettings
): Promise<{ skipped?: 'throttle' | 'no-session' | 'no-llm-config' }> {
	const session = await loadSession(msg.tabId)
	if (!session) return { skipped: 'no-session' }

	// Throttle: skip if too soon after the last capture.
	if (Date.now() - session.lastCaptureTs < settings.recordingMinIntervalMs) {
		return { skipped: 'throttle' }
	}

	// Identify near-duplicate frames via a cheap data-URL length heuristic.
	const afterFrame = await captureActiveTab(settings)
	const prevLen = session.lastFrame?.length ?? 0
	if (prevLen > 0 && Math.abs(afterFrame.length - prevLen) / prevLen < 0.003) {
		// Near-identical frame (data-URL length within 0.3%) — skip narration but
		// advance the throttle clock so the next real change isn't blocked.
		console.debug('[orchestrator] skipping near-duplicate frame (length delta < 0.3%)')
		session.lastCaptureTs = Date.now()
		await saveSession(session)
		return { skipped: 'throttle' }
	}

	// Load LLM config (no separate settings layer — reuse llmConfig).
	const llmStore = await chrome.storage.local.get('llmConfig')
	const llmConfig = llmStore.llmConfig as LLMConfig | undefined
	if (!llmConfig?.baseURL || !llmConfig?.model) {
		return { skipped: 'no-llm-config' }
	}

	// Serialize narrations within a session so concurrent read-modify-write on
	// the session's narrations array can't lose entries. SW-memory only — resets
	// on eviction, which is acceptable since in-flight fetches die with the SW.
	const prev = narrationChain.get(msg.tabId) ?? Promise.resolve()
	const next = prev
		.catch(() => {})
		.then(() => runNarration(session, afterFrame, msg.payload, llmConfig, settings))
	narrationChain.set(msg.tabId, next)
	void next

	// Advance the throttle clock immediately so back-to-back changes are gated.
	session.lastCaptureTs = Date.now()
	await saveSession(session)
	return {}
}

async function runNarration(
	session: RecordingSession,
	afterFrame: string,
	context: ChangeContext,
	llmConfig: LLMConfig,
	settings: RecordingSettings
): Promise<void> {
	const entry: NarrationEntry = {
		timestamp: Date.now(),
		text: null,
		error: null,
		afterFrame,
	}
	try {
		const result = await narrate(
			{ before: session.lastFrame, after: afterFrame, context },
			{ baseURL: llmConfig.baseURL, model: llmConfig.model, apiKey: llmConfig.apiKey },
			{ detail: settings.recordingVisionDetail }
		)
		entry.text = result.text
	} catch (err) {
		// Errors are surfaced as a narration entry, never silently dropped.
		entry.error = err instanceof Error ? err.message : String(err)
	}

	// Refresh the session from storage before mutating — SW eviction may have
	// happened between the start of runNarration and now.
	try {
		const fresh = await loadSession(session.tabId)
		if (!fresh) {
			// STOP raced — session was cleared. Log the lost narration rather than
			// silently dropping it (AGENTS.md: make errors visible).
			console.warn(
				'[orchestrator] session vanished before narration could persist — text lost:',
				entry.text ?? entry.error
			)
			return
		}
		fresh.narrations.push(entry)
		fresh.lastFrame = afterFrame
		await saveSession(fresh)
		await broadcastToPanel({ type: 'NARRATION_EVENT', payload: entry })
	} catch (err) {
		console.error('[orchestrator] failed to persist/broadcast narration', err)
	}
}

/** RECORDING_STOP: clear the flag, broadcast the session summary, drop in-memory state. */
export async function handleRecordingStop(tabId: number): Promise<{ ok: true }> {
	await chrome.storage.local.set({ isRecording: false })
	const session = await loadSession(tabId)
	if (session) {
		await broadcastToPanel({
			type: 'RECORDING_SESSION',
			payload: {
				tabId: session.tabId,
				startedAt: session.startedAt,
				narrations: session.narrations,
			},
		})
	}
	await clearSession(tabId)
	// Drop the per-tab narration chain so a fresh recording on the same tab
	// starts clean instead of chaining onto a settled prior promise.
	narrationChain.delete(tabId)
	return { ok: true }
}

/**
 * Remove any persisted recording sessions on SW startup. We don't support
 * resuming a recording across SW eviction (the content-script watcher keys off
 * the `isRecording` storage flag and would resume firing CHANGE, but the
 * in-memory narration chain is lost); clearing stale sessions prevents
 * accumulation and avoids a fresh START overwriting an orphaned key silently.
 *
 * Called from background.ts at SW init.
 */
export async function cleanupStaleRecordingSessions(): Promise<void> {
	const all = await chrome.storage.local.get(null)
	const keys = Object.keys(all).filter((k) => k.startsWith('recordingSession_'))
	if (keys.length > 0) {
		await chrome.storage.local.remove(keys)
		console.debug(`[orchestrator] cleaned up ${keys.length} stale recording session(s)`)
	}
}
