import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
	cleanupStaleRecordingSessions,
	DEFAULT_TEST_SETTINGS,
	handleRecordingChange,
	handleRecordingStart,
	handleRecordingStop,
} from '../orchestrator'
import type { ChangeContext } from '../types'
// Namespace import gives vitest a mutable binding surface: spyOn() below
// replaces the export, and orchestrator.ts's ESM import resolves to the same
// live binding, so the spy DOES intercept the call inside the orchestrator.
import * as visionClient from '../visionClient'

const ctx: ChangeContext = {
	url: 'https://x',
	title: 't',
	activeElementLabel: null,
	visibleText: '',
	inputsChanged: null,
}

// Minimal chrome mock — only the surfaces the orchestrator touches.
function mockChrome() {
	const store: Record<string, unknown> = {}
	const local = {
		get: vi.fn(async (keys: string | string[] | null) => {
			// null means "get all keys" (chrome.storage.local.get(null)) — used by
			// cleanupStaleRecordingSessions to scan for recordingSession_* keys.
			if (keys === null) return { ...store }
			const arr = Array.isArray(keys) ? keys : [keys]
			const out: Record<string, unknown> = {}
			for (const k of arr) if (k in store) out[k] = store[k]
			return out
		}),
		set: vi.fn(async (patch: Record<string, unknown>) => {
			Object.assign(store, patch)
		}),
		remove: vi.fn(async (keys: string | string[]) => {
			const arr = Array.isArray(keys) ? keys : [keys]
			for (const k of arr) delete store[k]
		}),
	}
	const tabs = {
		captureVisibleTab: vi.fn(async () => 'data:image/jpeg;base64,AAAA'),
		query: vi.fn(async () => [{ id: 7 }]),
	}
	const runtime = {
		sendMessage: vi.fn(async (_msg: { type: string; payload?: unknown }) => undefined),
	}
	// The orchestrator falls back to chrome.windows.WINDOW_ID_CURRENT when the
	// active tab has no windowId. Provide the constant so the fallback path works.
	globalThis.chrome = {
		storage: { local },
		tabs,
		runtime,
		windows: { WINDOW_ID_CURRENT: -1 },
	} as unknown as typeof chrome
	return { store, local, tabs, runtime }
}

describe('orchestrator', () => {
	// restoreAllMocks clears spyOn history between tests so a narrate spy from
	// an earlier test doesn't leak its call count into a later assertion.
	beforeEach(() => {
		vi.restoreAllMocks()
		mockChrome()
	})

	it('RECORDING_START flips isRecording, captures initial frame, persists session', async () => {
		const chromeMock = mockChrome()
		await handleRecordingStart(
			{ type: 'RECORDING_START', tabId: 7, windowId: 7 },
			DEFAULT_TEST_SETTINGS
		)

		expect(chromeMock.local.set).toHaveBeenCalledWith({ isRecording: true })
		expect(chromeMock.tabs.captureVisibleTab).toHaveBeenCalled()
		expect(chromeMock.store.recordingSession_7).toBeDefined()
		expect((chromeMock.store.recordingSession_7 as { lastFrame: string }).lastFrame).toBe(
			'data:image/jpeg;base64,AAAA'
		)
	})

	it('RECORDING_CHANGE with llm config broadcasts a NARRATION_EVENT', async () => {
		vi.spyOn(visionClient, 'narrate').mockResolvedValue({ text: 'Toast appeared.' })

		const chromeMock = mockChrome()
		// The duplicate-frame heuristic skips narration when BEFORE and AFTER are
		// ~identical; the second capture must differ enough to pass the check.
		chromeMock.tabs.captureVisibleTab
			.mockResolvedValueOnce('data:image/jpeg;base64,BEFOREFRAME')
			.mockResolvedValue('data:image/jpeg;base64,AFTERFRAME')
		chromeMock.store.llmConfig = { baseURL: 'https://api/v1', model: 'm' }
		await handleRecordingStart(
			{ type: 'RECORDING_START', tabId: 7, windowId: 7 },
			DEFAULT_TEST_SETTINGS
		)

		// Disable throttling for this test so the immediate CHANGE reaches
		// runNarration. The throttle path is exercised by the test below.
		const noThrottle = { ...DEFAULT_TEST_SETTINGS, recordingMinIntervalMs: 0 }
		await handleRecordingChange(
			{ type: 'RECORDING_CHANGE', tabId: 7, payload: ctx },
			noThrottle
		)

		// handleRecordingChange fires runNarration() as a non-blocking `void`
		// promise, so the NARRATION_EVENT broadcast happens on a later microtask.
		// Flush the queue before asserting — this does not alter the orchestrator's
		// non-blocking design (back-to-back CHANGEs still don't serialize).
		await new Promise((resolve) => setTimeout(resolve, 50))
		expect(chromeMock.runtime.sendMessage).toHaveBeenCalledWith({
			type: 'NARRATION_EVENT',
			payload: expect.objectContaining({ text: 'Toast appeared.', error: null }),
		})
	})

	it('RECORDING_CHANGE throttles when called within minInterval', async () => {
		const chromeMock = mockChrome()
		await handleRecordingStart(
			{ type: 'RECORDING_START', tabId: 7, windowId: 7 },
			DEFAULT_TEST_SETTINGS
		)

		// Immediately call CHANGE — should be throttled.
		const result = await handleRecordingChange(
			{ type: 'RECORDING_CHANGE', tabId: 7, payload: ctx },
			DEFAULT_TEST_SETTINGS
		)
		expect(result).toEqual({ skipped: 'throttle' })
		// captureVisibleTab should NOT have been called again after START
		expect(chromeMock.tabs.captureVisibleTab).toHaveBeenCalledTimes(1)
	})

	it('RECORDING_STOP broadcasts the session summary and clears state', async () => {
		const chromeMock = mockChrome()
		await handleRecordingStart(
			{ type: 'RECORDING_START', tabId: 7, windowId: 7 },
			DEFAULT_TEST_SETTINGS
		)
		await handleRecordingStop(7)

		expect(chromeMock.local.set).toHaveBeenCalledWith({ isRecording: false })
		expect(chromeMock.runtime.sendMessage).toHaveBeenCalledWith({
			type: 'RECORDING_SESSION',
			payload: expect.objectContaining({ tabId: 7 }),
		})
		expect(chromeMock.store.recordingSession_7).toBeUndefined()
	})

	it('RECORDING_CHANGE skips near-duplicate frames (length delta < 0.3%)', async () => {
		// The default captureVisibleTab mock returns the SAME data URL for every
		// call, so START's initial frame and CHANGE's after frame are identical
		// → length delta is 0 → below the 0.3% dedup threshold.
		const chromeMock = mockChrome()
		await handleRecordingStart(
			{ type: 'RECORDING_START', tabId: 7, windowId: 7 },
			DEFAULT_TEST_SETTINGS
		)

		const result = await handleRecordingChange(
			{ type: 'RECORDING_CHANGE', tabId: 7, payload: ctx },
			{ ...DEFAULT_TEST_SETTINGS, recordingMinIntervalMs: 0 }
		)
		expect(result).toEqual({ skipped: 'throttle' })

		const narrationCalls = chromeMock.runtime.sendMessage.mock.calls
			.map((c) => c[0])
			.filter((m) => m.type === 'NARRATION_EVENT')
		expect(narrationCalls).toHaveLength(0)
	})

	it('RECORDING_CHANGE skips when no llmConfig is stored', async () => {
		// If the skip fails to fire, narrate rejects and the test fails loudly.
		const narrateSpy = vi
			.spyOn(visionClient, 'narrate')
			.mockRejectedValue(new Error('should not be called'))

		const chromeMock = mockChrome()
		// Distinct frames so the dedup heuristic does NOT trigger.
		chromeMock.tabs.captureVisibleTab
			.mockResolvedValueOnce('data:image/jpeg;base64,BEFORE')
			.mockResolvedValue('data:image/jpeg;base64,AFTERDIFFERENT')
		// Note: no llmConfig set on store.
		await handleRecordingStart(
			{ type: 'RECORDING_START', tabId: 7, windowId: 7 },
			DEFAULT_TEST_SETTINGS
		)

		const result = await handleRecordingChange(
			{ type: 'RECORDING_CHANGE', tabId: 7, payload: ctx },
			{ ...DEFAULT_TEST_SETTINGS, recordingMinIntervalMs: 0 }
		)
		expect(result).toEqual({ skipped: 'no-llm-config' })
		expect(narrateSpy).not.toHaveBeenCalled()
	})

	it('RECORDING_CHANGE skips with no-session when START was never called', async () => {
		const chromeMock = mockChrome()
		const result = await handleRecordingChange(
			{ type: 'RECORDING_CHANGE', tabId: 999, payload: ctx },
			{ ...DEFAULT_TEST_SETTINGS, recordingMinIntervalMs: 0 }
		)
		expect(result).toEqual({ skipped: 'no-session' })
		expect(chromeMock.tabs.captureVisibleTab).not.toHaveBeenCalled()
	})

	it('RECORDING_CHANGE surfaces a narrate rejection as an error entry', async () => {
		vi.spyOn(visionClient, 'narrate').mockRejectedValue(new Error('HTTP 503'))

		const chromeMock = mockChrome()
		chromeMock.tabs.captureVisibleTab
			.mockResolvedValueOnce('data:image/jpeg;base64,BEFORE')
			.mockResolvedValue('data:image/jpeg;base64,AFTERDIFFERENT')
		chromeMock.store.llmConfig = { baseURL: 'https://api/v1', model: 'm' }
		await handleRecordingStart(
			{ type: 'RECORDING_START', tabId: 7, windowId: 7 },
			DEFAULT_TEST_SETTINGS
		)

		await handleRecordingChange(
			{ type: 'RECORDING_CHANGE', tabId: 7, payload: ctx },
			{ ...DEFAULT_TEST_SETTINGS, recordingMinIntervalMs: 0 }
		)

		await new Promise((resolve) => setTimeout(resolve, 50))
		expect(chromeMock.runtime.sendMessage).toHaveBeenCalledWith({
			type: 'NARRATION_EVENT',
			payload: expect.objectContaining({ text: null, error: 'HTTP 503' }),
		})
	})

	it('RECORDING_CHANGE serializes concurrent narrations so no entry is lost (C1)', async () => {
		// First narrate resolves slowly; second resolves fast. Without the
		// per-tab promise chain the two read-modify-write cycles on the
		// session's narrations array would interleave and one entry would be
		// lost. Asserting BOTH texts appear proves the chain serializes.
		const narrateSpy = vi.spyOn(visionClient, 'narrate')
		narrateSpy.mockImplementationOnce(async () => {
			await new Promise((r) => setTimeout(r, 50))
			return { text: 'first' }
		})
		narrateSpy.mockImplementation(async () => ({ text: 'second' }))

		const chromeMock = mockChrome()
		chromeMock.tabs.captureVisibleTab
			.mockResolvedValueOnce('data:image/jpeg;base64,INITIAL')
			.mockResolvedValueOnce('data:image/jpeg;base64,AFTERONE')
			.mockResolvedValueOnce('data:image/jpeg;base64,AFTERTWO')
		chromeMock.store.llmConfig = { baseURL: 'https://api/v1', model: 'm' }
		await handleRecordingStart(
			{ type: 'RECORDING_START', tabId: 7, windowId: 7 },
			DEFAULT_TEST_SETTINGS
		)
		const noThrottle = { ...DEFAULT_TEST_SETTINGS, recordingMinIntervalMs: 0 }

		// Fire two CHANGEs back-to-back without awaiting between them.
		const p1 = handleRecordingChange(
			{ type: 'RECORDING_CHANGE', tabId: 7, payload: ctx },
			noThrottle
		)
		const p2 = handleRecordingChange(
			{ type: 'RECORDING_CHANGE', tabId: 7, payload: ctx },
			noThrottle
		)
		await Promise.all([p1, p2])

		await new Promise((resolve) => setTimeout(resolve, 100))
		const texts = chromeMock.runtime.sendMessage.mock.calls
			.map((c) => c[0])
			.filter((m) => m.type === 'NARRATION_EVENT')
			.map((m) => (m.payload as { text: string }).text)
		expect(texts).toContain('first')
		expect(texts).toContain('second')
	})

	it('RECORDING_START pins windowId and CHANGE reuses it for captureVisibleTab (#1)', async () => {
		// Multi-window divergence guard: captureActiveTab must call
		// captureVisibleTab with the session.windowId stored at START time, NOT
		// re-query chrome.tabs.query({currentWindow:true}) which would resolve to
		// whatever window last had focus. The mock returns tab id 7 from query()
		// in a different window (windowId 7), but the START message passes a
		// distinct windowId (42) — we assert captureVisibleTab receives 42.
		const chromeMock = mockChrome()
		chromeMock.tabs.captureVisibleTab.mockClear()

		await handleRecordingStart(
			{ type: 'RECORDING_START', tabId: 7, windowId: 42 },
			DEFAULT_TEST_SETTINGS
		)

		// START capture must use the explicitly-passed windowId, not the
		// currentWindow-derived one.
		expect(chromeMock.tabs.captureVisibleTab).toHaveBeenCalledWith(
			42,
			expect.objectContaining({ format: 'jpeg' })
		)
		expect(chromeMock.tabs.query).not.toHaveBeenCalled()

		// Configure a non-duplicate AFTER frame and llmConfig so CHANGE reaches
		// the capture step (it doesn't need to reach narrate for this assertion).
		chromeMock.tabs.captureVisibleTab
			.mockResolvedValueOnce('data:image/jpeg;base64,INITIAL')
			.mockResolvedValue('data:image/jpeg;base64,AFTERDIFFERENT')
		chromeMock.store.llmConfig = { baseURL: 'https://api/v1', model: 'm' }
		chromeMock.tabs.captureVisibleTab.mockClear()

		await handleRecordingChange(
			{ type: 'RECORDING_CHANGE', tabId: 7, payload: ctx },
			{ ...DEFAULT_TEST_SETTINGS, recordingMinIntervalMs: 0 }
		)

		// CHANGE must also pass the pinned windowId (42), never a fresh query.
		expect(chromeMock.tabs.captureVisibleTab).toHaveBeenCalledWith(
			42,
			expect.objectContaining({ format: 'jpeg' })
		)
		expect(chromeMock.tabs.query).not.toHaveBeenCalled()
	})

	it('cleanupStaleRecordingSessions clears isRecording so SW eviction does not orphan the panel (#2)', async () => {
		// Simulate the eviction scenario: a session is persisted and the
		// isRecording flag is still true when the SW restarts. cleanup must clear
		// BOTH the session keys and the flag — otherwise the content script keeps
		// polling a dead session and the panel shows a stuck "Recording" banner.
		const chromeMock = mockChrome()
		await handleRecordingStart(
			{ type: 'RECORDING_START', tabId: 9, windowId: 9 },
			DEFAULT_TEST_SETTINGS
		)
		expect(chromeMock.store.isRecording).toBe(true)
		expect(chromeMock.store.recordingSession_9).toBeDefined()

		await cleanupStaleRecordingSessions()

		expect(chromeMock.store.recordingSession_9).toBeUndefined()
		expect(chromeMock.local.set).toHaveBeenCalledWith({ isRecording: false })
		expect(chromeMock.store.isRecording).toBe(false)
	})
})
