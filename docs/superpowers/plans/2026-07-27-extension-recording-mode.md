# Extension Recording Mode — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a manual recording mode to the browser extension: click Record in the side panel → content script watches the tab → background SW captures BEFORE/AFTER frames on each change → vision LLM narrates → narrations stream live to the panel → on Stop the session prefills the chat input as editable grounding for a SupaAgent task.

**Architecture:** A new `recording/` module under `packages/extension/src/` containing six focused files (types, prompt, vision client, SW orchestrator, content-script watcher, React hook). The orchestrator wires into three new branches in the existing `background.ts` message ladder; the watcher is initialized via one new line in `content.ts:main()`; the React UI adds a Record button to the existing side-panel header and a `<Recording/>` banner component. Vision calls reuse the existing `llmConfig` storage key via a thin fetch wrapper (~40 LOC) because the shared `@supa-agent/llms` `LLM` class is tool-call-only and rejects image content parts.

**Tech Stack:** TypeScript, WXT (wraps Vite), React 19, MV3 service worker, Biome (tabs/4, single quotes, no semicolons, 100-col), `chrome.tabs.captureVisibleTab`, `chrome.storage.local`, OpenAI-compatible chat-completions vision format.

**Spec:** `docs/superpowers/specs/2026-07-27-extension-recording-mode-design.md`

---

## Conventions (apply to every task)

- **Biome rules** are enforced repo-wide: tabs, 4-space width, single quotes, **no semicolons**, trailing commas in ES5 positions only, 100-col line width, `asNeeded` semicolons. Run `bun run lint` before committing.
- **File headers**: every new file in `packages/extension/src/recording/` starts with a JSDoc `/** ... */` describing its responsibility — match the style of `useAgent.ts:1-3` and `background.ts:14-17`.
- **Imports**: use the `@/` alias for in-package imports (configured in `wxt.config.js`). Workspace packages use `@supa-agent/*`.
- **No `any`**: use `unknown` + narrow, or define a type.
- **Never silently swallow errors**: AGENTS.md is explicit — surface them in the UI or log them. Narration errors must broadcast as `{type:'NARRATION_EVENT', payload:{error}}`.

---

## File Structure

```
packages/extension/src/
├── recording/                          (NEW directory)
│   ├── types.ts                        shared TS types: messages + session shape
│   ├── prompt.ts                       vision prompt template builder
│   ├── visionClient.ts                 narrate() fetch wrapper
│   ├── orchestrator.ts                 per-tab RecordingSession + RECORDING_* handlers
│   ├── ChangeWatcher.content.ts        MutationObserver + navigation hooks
│   └── useRecording.ts                 React hook: storage + NARRATION_EVENT subscription
├── components/
│   └── Recording.tsx                   (NEW) live narration banner + thumbnails
├── entrypoints/
│   ├── background.ts                   MODIFY: 3 new branches in message ladder
│   ├── content.ts                      MODIFY: +1 initRecordingWatcher() call
│   └── sidepanel/App.tsx               MODIFY: Record button + <Recording/> render + Stop→prefill
├── components/ConfigPanel.tsx          MODIFY: Recording settings section
└── agent/useAgent.ts                   MODIFY: 3 new AdvancedConfig fields + load/save
```

Each file has one clear responsibility. Files that change together (UI pieces) live together; the orchestrator/watcher/client are isolated for independent testability.

---

## Task 1: Shared types module

**Files:**
- Create: `packages/extension/src/recording/types.ts`

This task establishes the type vocabulary every other task imports from. No tests in this task — the types are exercised by every downstream task.

- [ ] **Step 1: Create the types file**

Create `packages/extension/src/recording/types.ts`:

```ts
/**
 * Shared types for the recording subsystem.
 *
 * The recording flow is: side panel sends RECORDING_START → content script
 * watches the tab → on change sends RECORDING_CHANGE with page context →
 * the background SW captures BEFORE/AFTER frames and calls the vision LLM →
 * narration is broadcast back to the panel as NARRATION_EVENT → on Stop
 * the final session summary is sent as RECORDING_SESSION.
 *
 * All messages flow through chrome.runtime.sendMessage / onMessage.
 */

/** Lightweight page context captured by the content script. NOT a full DOM tree. */
export interface ChangeContext {
	url: string
	title: string
	/** aria-label or visible text of the focused element, or null if unknown */
	activeElementLabel: string | null
	/** First ~2k chars of document.body.innerText, trimmed */
	visibleText: string
	/** Recently-mutated form field names + truncated values, or null */
	inputsChanged: string | null
}

/** One entry in a recording session's narration log */
export interface NarrationEntry {
	/** Unix ms timestamp of the AFTER capture */
	timestamp: number
	/** Narration text from the LLM, or null when this entry represents an error */
	text: string | null
	/** Error message, present iff text is null */
	error: string | null
	/** Data URL of the AFTER frame (small thumbnail of itself in the panel) */
	afterFrame: string
}

/** Per-tab recording session state, held in SW memory and persisted to storage */
export interface RecordingSession {
	tabId: number
	startedAt: number
	/** Data URL of the most recent AFTER capture; becomes the next BEFORE. Null before first capture. */
	lastFrame: string | null
	/** ms timestamp of the last successful capture, used for throttling */
	lastCaptureTs: number
	narrations: NarrationEntry[]
}

/** Summary broadcast on RECORDING_STOP, used by the panel to prefill the chat input */
export interface RecordingSessionSummary {
	tabId: number
	startedAt: number
	narrations: NarrationEntry[]
}

// ── Wire messages ───────────────────────────────────────────────────────────

export type RecordingMessage =
	| { type: 'RECORDING_START'; tabId: number }
	| { type: 'RECORDING_STOP' }
	| {
			type: 'RECORDING_CHANGE'
			payload: ChangeContext
			// sender.tab.id is used by the SW to identify the source; we mirror it here for clarity
			tabId: number
	  }
	| {
			type: 'NARRATION_EVENT'
			payload: NarrationEntry
	  }
	| {
			type: 'RECORDING_SESSION'
			payload: RecordingSessionSummary
	  }

/** Discriminated union of the three messages the SW handles */
export type RecordingSwMessage = Extract<
	RecordingMessage,
	{ type: 'RECORDING_START' } | { type: 'RECORDING_STOP' } | { type: 'RECORDING_CHANGE' }
>

/** Discriminated union of the two messages the panel receives from the SW */
export type RecordingPanelMessage = Extract<
	RecordingMessage,
	{ type: 'NARRATION_EVENT' } | { type: 'RECORDING_SESSION' }
>

/** Recording settings, a subset of AdvancedConfig */
export interface RecordingSettings {
	recordingMinIntervalMs: number
	recordingFrameQuality: 'low' | 'standard'
	recordingVisionDetail: 'low' | 'auto' | 'high'
}

export const DEFAULT_RECORDING_SETTINGS: RecordingSettings = {
	recordingMinIntervalMs: 2500,
	recordingFrameQuality: 'standard',
	recordingVisionDetail: 'auto',
}
```

- [ ] **Step 2: Verify it typechecks**

Run: `cd packages/extension && pnpm exec tsc --noEmit`
Expected: no errors related to `recording/types.ts` (other unrelated errors may exist; only fail on new errors).

- [ ] **Step 3: Commit**

```bash
git add packages/extension/src/recording/types.ts
git commit -m "feat(extension): add shared types for recording subsystem

Wire contract for the recording mode: RECORDING_START/STOP/CHANGE
messages from panel and content script, NARRATION_EVENT and
RECORDING_SESSION broadcasts back to the panel, plus the RecordingSession
and RecordingSettings shapes. No behavior yet."
```

---

## Task 2: Vision prompt builder

**Files:**
- Create: `packages/extension/src/recording/prompt.ts`
- Test: `packages/extension/src/recording/__tests__/prompt.test.ts`

Pure function — easy to test in isolation.

- [ ] **Step 1: Write the failing test**

Create `packages/extension/src/recording/__tests__/prompt.test.ts`:

```ts
import { describe, expect, it } from 'vitest'
import type { ChangeContext } from '../types'
import { buildNarrationPrompt } from '../prompt'

const baseContext: ChangeContext = {
	url: 'https://supabase.com/project/abc/dashboard',
	title: 'Dashboard',
	activeElementLabel: 'Run query',
	visibleText: 'SQL editor',
	inputsChanged: 'query=SELECT 1',
}

describe('buildNarrationPrompt', () => {
	it('fills in all context fields', () => {
		const prompt = buildNarrationPrompt(baseContext)
		expect(prompt).toContain(baseContext.url)
		expect(prompt).toContain(baseContext.title)
		expect(prompt).toContain('Run query')
		expect(prompt).toContain('query=SELECT 1')
		expect(prompt).toContain('BEFORE')
		expect(prompt).toContain('AFTER')
	})

	it('substitutes "unknown" when activeElementLabel is null', () => {
		const prompt = buildNarrationPrompt({ ...baseContext, activeElementLabel: null })
		expect(prompt).toContain('Focused element: unknown')
	})

	it('substitutes "none" when inputsChanged is null', () => {
		const prompt = buildNarrationPrompt({ ...baseContext, inputsChanged: null })
		expect(prompt).toContain('Recently changed inputs: none')
	})
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd packages/extension && pnpm exec vitest run src/recording/__tests__/prompt.test.ts`
Expected: FAIL with "Failed to resolve import '../prompt'" or "buildNarrationPrompt is not a function".

- [ ] **Step 3: Write the implementation**

Create `packages/extension/src/recording/prompt.ts`:

```ts
import type { ChangeContext } from './types'

/**
 * Build the user-text portion of the vision prompt sent to the LLM.
 *
 * Two image content parts (BEFORE / AFTER) are attached by the caller
 * (visionClient.ts) — this function only produces the text instructions.
 *
 * The contract: <=2 sentences, no speculation, plain prose, an explicit
 * "No visible change" fallback when the frames are essentially identical.
 */
export function buildNarrationPrompt(context: ChangeContext): string {
	return `You are observing a user record their browser session in Supabase Studio.
Two screenshots are provided: BEFORE (earlier state) and AFTER (current state),
along with lightweight page context. In <=2 sentences, narrate what changed as a
result of the user's action - visible state transitions, confirmation/error
toasts, navigation, newly-appeared elements. Do not speculate beyond what is
visible. If the frames are essentially identical, say "No visible change."

Page context:
- URL: ${context.url}
- Title: ${context.title}
- Focused element: ${context.activeElementLabel || 'unknown'}
- Recently changed inputs: ${context.inputsChanged || 'none'}`
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd packages/extension && pnpm exec vitest run src/recording/__tests__/prompt.test.ts`
Expected: PASS (3 tests).

- [ ] **Step 5: Commit**

```bash
git add packages/extension/src/recording/prompt.ts packages/extension/src/recording/__tests__/prompt.test.ts
git commit -m "feat(extension): add vision narration prompt builder

Pure function: fills a CHANGE-context template with URL, title,
focused element label, and recently-changed inputs. Tested in isolation."
```

---

## Task 3: Vision client (thin fetch wrapper)

**Files:**
- Create: `packages/extension/src/recording/visionClient.ts`
- Test: `packages/extension/src/recording/__tests__/visionClient.test.ts`

This is the one piece that talks to the network. Tested with `fetch` mocked. Reads `llmConfig` shape (subset) — no settings layer of its own.

- [ ] **Step 1: Write the failing test**

Create `packages/extension/src/recording/__tests__/visionClient.test.ts`:

```ts
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChangeContext } from '../types'
import { narrate } from '../visionClient'

const ctx: ChangeContext = {
	url: 'https://x',
	title: 't',
	activeElementLabel: null,
	visibleText: '',
	inputsChanged: null,
}

const okResponse = (content: string) =>
	({
		ok: true,
		status: 200,
		json: async () => ({
			choices: [{ message: { content } }],
			usage: { total_tokens: 10 },
		}),
	}) as unknown as Response

describe('narrate', () => {
	const original = global.fetch

	beforeEach(() => {
		vi.restoreAllMocks()
	})
	afterEach(() => {
		global.fetch = original
	})

	it('posts OpenAI vision content parts and returns text', async () => {
		const fetchMock = vi.fn(async () => okResponse('A toast appeared.'))
		global.fetch = fetchMock as unknown as typeof fetch

		const result = await narrate(
			{ before: 'data:image/jpeg;base64,BBBB', after: 'data:image/jpeg;base64,AAAA', context: ctx },
			{ baseURL: 'https://api.x/v1', model: 'm1' }
		)

		expect(result.text).toBe('A toast appeared.')
		expect(result.usage).toEqual({ total_tokens: 10 })

		const [url, init] = fetchMock.mock.calls[0]
		expect(url).toBe('https://api.x/v1/chat/completions')
		const body = JSON.parse((init as RequestInit).body as string)
		expect(body.model).toBe('m1')
		expect(body.stream).toBe(false)
		expect(body.tools).toBeUndefined()
		expect(body.tool_choice).toBeUndefined()
		expect(body.messages).toHaveLength(1)
		const parts = body.messages[0].content
		expect(parts[0].type).toBe('text')
		expect(parts[1].type).toBe('image_url')
		expect(parts[1].image_url.url).toBe('data:image/jpeg;base64,BBBB') // BEFORE
		expect(parts[2].image_url.url).toBe('data:image/jpeg;base64,AAAA') // AFTER
	})

	it('omits Authorization header when apiKey is empty', async () => {
		const fetchMock = vi.fn(async () => okResponse('ok'))
		global.fetch = fetchMock as unknown as typeof fetch

		await narrate(
			{ before: 'b', after: 'a', context: ctx },
			{ baseURL: 'https://api.x/v1', model: 'm1', apiKey: '' }
		)

		const headers = (fetchMock.mock.calls[0][1] as RequestInit).headers as Record<string, string>
		expect(headers.Authorization).toBeUndefined()
		expect(headers['Content-Type']).toBe('application/json')
	})

	it('sends Bearer auth when apiKey is provided', async () => {
		const fetchMock = vi.fn(async () => okResponse('ok'))
		global.fetch = fetchMock as unknown as typeof fetch

		await narrate(
			{ before: 'b', after: 'a', context: ctx },
			{ baseURL: 'https://api.x/v1', model: 'm1', apiKey: 'sk-x' }
		)

		const headers = (fetchMock.mock.calls[0][1] as RequestInit).headers as Record<string, string>
		expect(headers.Authorization).toBe('Bearer sk-x')
	})

	it('retries once on HTTP 5xx then succeeds', async () => {
		const fail = { ok: false, status: 503 } as unknown as Response
		const fetchMock = vi
			.fn<() => Promise<Response>>()
			.mockResolvedValueOnce(fail)
			.mockResolvedValueOnce(okResponse('retried'))
		global.fetch = fetchMock as unknown as typeof fetch

		const result = await narrate(
			{ before: 'b', after: 'a', context: ctx },
			{ baseURL: 'https://api.x/v1', model: 'm1' }
		)

		expect(fetchMock).toHaveBeenCalledTimes(2)
		expect(result.text).toBe('retried')
	})

	it('throws when content is missing', async () => {
		global.fetch = vi.fn(async () => ({
			ok: true,
			status: 200,
			json: async () => ({ choices: [{ message: {} }] }),
		})) as unknown as typeof fetch

		await expect(
			narrate(
				{ before: 'b', after: 'a', context: ctx },
				{ baseURL: 'https://api.x/v1', model: 'm1' }
			)
		).rejects.toThrow(/empty content/i)
	})
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd packages/extension && pnpm exec vitest run src/recording/__tests__/visionClient.test.ts`
Expected: FAIL ("Cannot find module '../visionClient'").

- [ ] **Step 3: Write the implementation**

Create `packages/extension/src/recording/visionClient.ts`:

```ts
import { buildNarrationPrompt } from './prompt'
import type { ChangeContext } from './types'

/**
 * Minimum subset of LLMConfig needed to call the vision endpoint.
 * Reads from chrome.storage.local 'llmConfig' in production.
 */
export interface NarrateLlmConfig {
	baseURL: string
	model: string
	apiKey?: string
}

export interface NarrateInput {
	/** Data URL of the BEFORE frame, or null for the very first capture of a session */
	before: string | null
	/** Data URL of the AFTER frame */
	after: string
	context: ChangeContext
}

export interface NarrateResult {
	text: string
	usage?: unknown
}

export type NarrateDetail = 'low' | 'auto' | 'high'

interface NarrateOptions {
	detail?: NarrateDetail
	/** Override fetch (testing). Defaults to globalThis.fetch. */
	fetchImpl?: typeof fetch
}

/**
 * Send BEFORE + AFTER frames + page context to an OpenAI-compatible
 * chat-completions vision endpoint. No tools, no tool_choice, no streaming.
 *
 * Why a thin wrapper instead of @supa-agent/llms: the shared LLM class is
 * tool-call-only (tool_choice:'required') and Message.content is typed
 * string|null, which rejects the {type:'image_url'} parts OpenAI vision
 * requires. Widening the shared package is deferred (see spec, Future Work).
 */
export async function narrate(
	input: NarrateInput,
	llm: NarrateLlmConfig,
	options: NarrateOptions = {}
): Promise<NarrateResult> {
	const detail = options.detail ?? 'auto'
	const fetchImpl = options.fetchImpl ?? fetch.bind(globalThis)

	const textPart = { type: 'text', text: buildNarrationPrompt(input.context) }
	// BEFORE may be null on the very first capture of a session. We always send
	// exactly two image parts to keep the request shape stable; a null BEFORE
	// is sent as a 1x1 transparent placeholder.
	const beforeUrl =
		input.before ??
		'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC'
	const body = {
		model: llm.model,
		stream: false,
		messages: [
			{
				role: 'user',
				content: [
					textPart,
					{ type: 'image_url', image_url: { url: beforeUrl, detail } },
					{ type: 'image_url', image_url: { url: input.after, detail } },
				],
			},
		],
	}

	const doFetch = () => {
		const headers: Record<string, string> = { 'Content-Type': 'application/json' }
		if (llm.apiKey) headers.Authorization = `Bearer ${llm.apiKey}`
		return fetchImpl(`${llm.baseURL.replace(/\/+$/, '')}/chat/completions`, {
			method: 'POST',
			headers,
			body: JSON.stringify(body),
		})
	}

	let resp = await doFetch()
	if (!resp.ok && resp.status >= 500 && resp.status < 600) {
		// One inline retry on 5xx — matches the spec contract.
		resp = await doFetch()
	}
	if (!resp.ok) {
		throw new Error(`narrate: HTTP ${resp.status}`)
	}

	const data = (await resp.json()) as {
		choices?: { message?: { content?: string } }[]
		usage?: unknown
	}
	const text = data.choices?.[0]?.message?.content
	if (!text) throw new Error('narrate: empty content in response')
	return { text, usage: data.usage }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd packages/extension && pnpm exec vitest run src/recording/__tests__/visionClient.test.ts`
Expected: PASS (5 tests).

- [ ] **Step 5: Commit**

```bash
git add packages/extension/src/recording/visionClient.ts packages/extension/src/recording/__tests__/visionClient.test.ts
git commit -m "feat(extension): add narrate() vision client

Thin fetch wrapper for OpenAI-compatible chat-completions vision:
sends BEFORE/AFTER image_url parts + text prompt, returns text + usage.
One inline retry on 5xx. No tools/tool_choice. Reads llmConfig subset
(baseURL/model/apiKey) — no duplicate settings layer."
```

---

## Task 4: Background SW orchestrator

**Files:**
- Create: `packages/extension/src/recording/orchestrator.ts`
- Modify: `packages/extension/src/entrypoints/background.ts` (lines 39-95 message ladder)

The orchestrator owns per-tab session state and the three `RECORDING_*` handlers. It is exported as functions that `background.ts` calls from its existing message ladder (no structural rewrite of the SW). Tests use a fake `chrome` global.

- [ ] **Step 1: Write the failing test**

Create `packages/extension/src/recording/__tests__/orchestrator.test.ts`:

```ts
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
	handleRecordingStart,
	handleRecordingStop,
	handleRecordingChange,
	DEFAULT_TEST_SETTINGS,
} from '../orchestrator'
import type { ChangeContext } from '../types'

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
		get: vi.fn(async (keys: string | string[]) => {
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
		sendMessage: vi.fn(async () => undefined),
	}
	globalThis.chrome = { storage: { local }, tabs, runtime } as unknown as typeof chrome
	return { store, local, tabs, runtime }
}

describe('orchestrator', () => {
	beforeEach(() => mockChrome())

	it('RECORDING_START flips isRecording, captures initial frame, persists session', async () => {
		const chromeMock = mockChrome()
		await handleRecordingStart({ type: 'RECORDING_START', tabId: 7 }, DEFAULT_TEST_SETTINGS)

		expect(chromeMock.local.set).toHaveBeenCalledWith({ isRecording: true })
		expect(chromeMock.tabs.captureVisibleTab).toHaveBeenCalled()
		expect(chromeMock.store['recordingSession_7']).toBeDefined()
		expect((chromeMock.store['recordingSession_7'] as { lastFrame: string }).lastFrame).toBe(
			'data:image/jpeg;base64,AAAA'
		)
	})

	it('RECORDING_CHANGE with llm config broadcasts a NARRATION_EVENT', async () => {
		const chromeMock = mockChrome()
		chromeMock.store['llmConfig'] = { baseURL: 'https://api/v1', model: 'm' }
		await handleRecordingStart({ type: 'RECORDING_START', tabId: 7 }, DEFAULT_TEST_SETTINGS)

		const narrate = await import('../visionClient')
		vi.spyOn(narrate, 'narrate').mockResolvedValue({ text: 'Toast appeared.' })

		await handleRecordingChange(
			{ type: 'RECORDING_CHANGE', tabId: 7, payload: ctx },
			DEFAULT_TEST_SETTINGS
		)

		expect(chromeMock.runtime.sendMessage).toHaveBeenCalledWith({
			type: 'NARRATION_EVENT',
			payload: expect.objectContaining({ text: 'Toast appeared.', error: null }),
		})
	})

	it('RECORDING_CHANGE throttles when called within minInterval', async () => {
		const chromeMock = mockChrome()
		await handleRecordingStart({ type: 'RECORDING_START', tabId: 7 }, DEFAULT_TEST_SETTINGS)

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
		await handleRecordingStart({ type: 'RECORDING_START', tabId: 7 }, DEFAULT_TEST_SETTINGS)
		await handleRecordingStop(7)

		expect(chromeMock.local.set).toHaveBeenCalledWith({ isRecording: false })
		expect(chromeMock.runtime.sendMessage).toHaveBeenCalledWith({
			type: 'RECORDING_SESSION',
			payload: expect.objectContaining({ tabId: 7 }),
		})
		expect(chromeMock.store['recordingSession_7']).toBeUndefined()
	})
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd packages/extension && pnpm exec vitest run src/recording/__tests__/orchestrator.test.ts`
Expected: FAIL ("Cannot find module '../orchestrator'").

- [ ] **Step 3: Write the implementation**

Create `packages/extension/src/recording/orchestrator.ts`:

```ts
import type { LLMConfig } from '@supa-agent/llms'

import { narrate } from './visionClient'
import type {
	ChangeContext,
	NarrationEntry,
	RecordingSession,
	RecordingSettings,
	RecordingSwMessage,
} from './types'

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
	const windowId = tab?.windowId ?? chrome.windows.WINDOW_ID_CURRENT
	return chrome.tabs.captureVisibleTab(windowId, qualityToCaptureFormat(settings.recordingFrameQuality))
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
	if (prevLen > 0 && Math.abs(afterFrame.length - prevLen) / prevLen < 0.02) {
		// Treat as identical — skip narration but advance the throttle clock.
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

	// Fire narration without blocking the response — serialize within a session.
	void runNarration(session, afterFrame, msg.payload, llmConfig, settings)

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
	const fresh = await loadSession(session.tabId)
	if (!fresh) return
	fresh.narrations.push(entry)
	fresh.lastFrame = afterFrame
	await saveSession(fresh)
	await broadcastToPanel({ type: 'NARRATION_EVENT', payload: entry })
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
	return { ok: true }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd packages/extension && pnpm exec vitest run src/recording/__tests__/orchestrator.test.ts`
Expected: PASS (4 tests).

- [ ] **Step 5: Commit**

```bash
git add packages/extension/src/recording/orchestrator.ts packages/extension/src/recording/__tests__/orchestrator.test.ts
git commit -m "feat(extension): add recording orchestrator

Per-tab RecordingSession persisted to chrome.storage.local
(recordingSession_<tabId>) for SW-eviction resilience. Throttles
captures by minIntervalMs, skips near-duplicate frames via a data-URL
length heuristic, calls narrate() non-blocking, broadcasts
NARRATION_EVENT for both success and error. RECORDING_STOP broadcasts
RECORDING_SESSION with the full narration log."
```

---

## Task 5: Wire orchestrator into background.ts

**Files:**
- Modify: `packages/extension/src/entrypoints/background.ts` (message ladder at lines 39-95)

The orchestrator is a pure-function module; this task only dispatches to it from the SW's existing `if/else if` ladder. The settings needed by the orchestrator are loaded from `advancedConfig` on each call.

- [ ] **Step 1: Add the import at the top of background.ts**

Edit `packages/extension/src/entrypoints/background.ts`. Find the import block at lines 1-12 and append a new import after the existing `@/oauth/supabaseOAuth` import:

```ts
import { handleRecordingChange, handleRecordingStart, handleRecordingStop } from '@/recording/orchestrator'
```

Then add a sibling helper below the `MGMT_*` constants (after line 17):

```ts
async function loadRecordingSettings() {
	const { advancedConfig } = await chrome.storage.local.get('advancedConfig')
	const cfg = (advancedConfig ?? {}) as Record<string, unknown>
	return {
		recordingMinIntervalMs:
			typeof cfg.recordingMinIntervalMs === 'number' ? cfg.recordingMinIntervalMs : 2500,
		recordingFrameQuality:
			cfg.recordingFrameQuality === 'low' || cfg.recordingFrameQuality === 'standard'
				? cfg.recordingFrameQuality
				: 'standard',
		recordingVisionDetail:
			cfg.recordingVisionDetail === 'low' ||
			cfg.recordingVisionDetail === 'high' ||
			cfg.recordingVisionDetail === 'auto'
				? cfg.recordingVisionDetail
				: 'auto',
	}
}
```

- [ ] **Step 2: Add three new branches to the message ladder**

In the same file, the `chrome.runtime.onMessage.addListener` body (lines 39-95) currently ends with an `else` clause for unknown types. Insert three new `else if` branches **before** the final `else` (after the `AGENT_EVENT` branch ending at line 90). The new branches:

```ts
		} else if (message.type === 'RECORDING_START') {
			loadRecordingSettings()
				.then((settings) => handleRecordingStart(message, settings))
				.then(sendResponse)
			return true
		} else if (message.type === 'RECORDING_CHANGE') {
			// sender.tab.id is the source tab; fall back to message.tabId for tests.
			const tabId = sender.tab?.id ?? message.tabId
			loadRecordingSettings()
				.then((settings) =>
					handleRecordingChange({ type: 'RECORDING_CHANGE', tabId, payload: message.payload }, settings)
				)
				.then(sendResponse)
			return true
		} else if (message.type === 'RECORDING_STOP') {
			chrome.tabs
				.query({ active: true, currentWindow: true })
				.then((tabs) => {
					const tabId = tabs[0]?.id
					if (typeof tabId === 'number') return handleRecordingStop(tabId)
					return { ok: true as const }
				})
				.then(sendResponse)
			return true
		} else {
```

Note the trailing `} else {` — it must remain paired with the existing final `else` that returns `{error:'Unknown message type'}`.

- [ ] **Step 3: Verify typecheck**

Run: `cd packages/extension && pnpm exec tsc --noEmit`
Expected: no errors in `background.ts` (other unrelated errors may pre-exist).

- [ ] **Step 4: Verify the build compiles**

Run: `cd packages/extension && pnpm exec wxt build`
Expected: build succeeds with no errors about missing modules.

- [ ] **Step 5: Commit**

```bash
git add packages/extension/src/entrypoints/background.ts
git commit -m "feat(extension): wire RECORDING_* handlers into the SW

Three new branches in the existing message ladder dispatch to
handleRecordingStart/Change/Stop. Settings are loaded from advancedConfig
on each call (defaults applied when absent)."
```

---

## Task 6: Content-script ChangeWatcher

**Files:**
- Create: `packages/extension/src/recording/ChangeWatcher.content.ts`
- Modify: `packages/extension/src/entrypoints/content.ts` (line 33, add one init call)

Watches `MutationObserver` + SPA navigation, debounced (~600ms), and sends `RECORDING_CHANGE`. Only attaches when `isRecording` flips true in storage. Cheap page-context extractor (NOT a full DOM tree).

- [ ] **Step 1: Write the implementation**

Create `packages/extension/src/recording/ChangeWatcher.content.ts`:

```ts
import type { ChangeContext } from './types'

/**
 * Selector used to exclude extension-injected elements from MutationObserver
 * results. Every extension DOM root (SimulatorMask, recording overlay, etc.)
 * MUST stamp this attribute so the watcher can cheaply ignore its own churn.
 */
const IGNORE_SELECTOR = '[data-supa-agent-ignore="true"], #supa-agent-mask, #supa-agent-recording-overlay'

const DEBOUNCE_MS = 600
const NAV_POLL_MS = 1000

/**
 * Initialize the recording watcher. Reads `isRecording` from storage and
 * attaches/detaches observers as it flips. Mirrors the polling pattern used
 * by RemotePageController.content.ts for isAgentRunning.
 *
 * Safe to call once at content-script init — it cleans up its own listeners.
 */
export function initRecordingWatcher(): void {
	let attached = false
	let debounceTimer: ReturnType<typeof setTimeout> | null = null
	let navPollHandle: ReturnType<typeof setInterval> | null = null
	let lastHref = location.href

	// Recently mutated form inputs (cleared on each emitted CHANGE)
	const recentInputs = new Map<string, string>()

	let mutationObserver: MutationObserver | null = null
	const originalPushState = history.pushState
	const originalReplaceState = history.replaceState

	function isExtensionNode(node: Node | null): boolean {
		if (!(node instanceof Element)) return false
		return !!node.closest(IGNORE_SELECTOR)
	}

	function collectInputs(mutations: MutationRecord[]) {
		for (const m of mutations) {
			for (const node of m.addedNodes) {
				if (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement) {
					const label = node.name || node.id || node.getAttribute('aria-label') || '?'
					recentInputs.set(label, (node.value || '').slice(0, 80))
				}
			}
			if (
				m.target instanceof HTMLInputElement ||
				m.target instanceof HTMLTextAreaElement ||
				m.target instanceof HTMLSelectElement
			) {
				if (isExtensionNode(m.target)) continue
				const t = m.target as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement
				const label = t.name || t.id || t.getAttribute('aria-label') || '?'
				recentInputs.set(label, (t.value || '').slice(0, 80))
			}
		}
	}

	function buildContext(): ChangeContext {
		const active = document.activeElement
		let activeLabel: string | null = null
		if (active instanceof HTMLElement) {
			activeLabel =
				active.getAttribute('aria-label') ||
				active.getAttribute('title') ||
				(active.innerText || '').slice(0, 60) ||
				null
		}
		const visibleText = (document.body?.innerText ?? '').replace(/\s+/g, ' ').trim().slice(0, 2000)
		const inputsChanged =
			recentInputs.size > 0
				? Array.from(recentInputs.entries())
						.map(([k, v]) => `${k}=${v}`)
						.join(', ')
						.slice(0, 400)
				: null
		recentInputs.clear()
		return {
			url: location.href,
			title: document.title,
			activeElementLabel: activeLabel,
			visibleText,
			inputsChanged,
		}
	}

	function emitChange() {
		debounceTimer = null
		const payload = buildContext()
		try {
			void chrome.runtime.sendMessage({ type: 'RECORDING_CHANGE', tabId: null, payload })
		} catch {
			// Extension context invalidated — will detach on next storage flip.
		}
	}

	function scheduleChange() {
		if (debounceTimer) clearTimeout(debounceTimer)
		debounceTimer = setTimeout(emitChange, DEBOUNCE_MS)
	}

	function onMutations(mutations: MutationRecord[]) {
		// Filter: if every mutation touches only extension-injected nodes, ignore.
		const meaningful = mutations.some(
			(m) => !isExtensionNode(m.target) && !Array.from(m.addedNodes).every(isExtensionNode)
		)
		if (!meaningful) return
		collectInputs(mutations)
		scheduleChange()
	}

	function onNav() {
		if (location.href !== lastHref) {
			lastHref = location.href
			scheduleChange()
		}
	}

	function attach() {
		if (attached) return
		attached = true
		mutationObserver = new MutationObserver(onMutations)
		mutationObserver.observe(document.body, {
			childList: true,
			subtree: true,
			characterData: true,
		})
		// Wrap history methods so SPA route changes fire scheduleChange.
		history.pushState = function patched(...args: Parameters<typeof originalPushState>) {
			const r = originalPushState.apply(this, args)
			onNav()
			return r
		}
		history.replaceState = function patched(...args: Parameters<typeof originalReplaceState>) {
			const r = originalReplaceState.apply(this, args)
			onNav()
			return r
		}
		window.addEventListener('popstate', onNav)
		navPollHandle = setInterval(onNav, NAV_POLL_MS)
		// Emit one CHANGE immediately so the SW captures the initial state.
		emitChange()
	}

	function detach() {
		if (!attached) return
		attached = false
		mutationObserver?.disconnect()
		mutationObserver = null
		history.pushState = originalPushState
		history.replaceState = originalReplaceState
		window.removeEventListener('popstate', onNav)
		if (navPollHandle) clearInterval(navPollHandle)
		navPollHandle = null
		if (debounceTimer) clearTimeout(debounceTimer)
		debounceTimer = null
	}

	// Storage subscription drives attach/detach.
	chrome.storage.local.get('isRecording').then((r) => {
		if (r.isRecording === true) attach()
	})
	chrome.storage.local.onChanged.addListener((changes) => {
		if (!('isRecording' in changes)) return
		if (changes.isRecording?.newValue === true) attach()
		else detach()
	})
}
```

- [ ] **Step 2: Wire into content.ts**

Edit `packages/extension/src/entrypoints/content.ts`. Add the import at the top (after line 9, the existing `import type { AdvancedConfig }...`):

```ts
import { initRecordingWatcher } from '@/recording/ChangeWatcher.content'
```

In `main()` (around line 33, where `initPageController()` / `initPrivacyMasker()` / `initDevtoolCredentialBridge()` are called), add:

```ts
		initRecordingWatcher()
```

- [ ] **Step 3: Verify typecheck**

Run: `cd packages/extension && pnpm exec tsc --noEmit`
Expected: no errors.

- [ ] **Step 4: Verify build**

Run: `cd packages/extension && pnpm exec wxt build`
Expected: succeeds.

- [ ] **Step 5: Commit**

```bash
git add packages/extension/src/recording/ChangeWatcher.content.ts packages/extension/src/entrypoints/content.ts
git commit -m "feat(extension): add ChangeWatcher content script

MutationObserver + history.pushState/replaceState + popstate + 1s
location poll, debounced 600ms. Filters mutations to
[data-supa-agent-ignore] / extension roots. Sends RECORDING_CHANGE
with cheap context (URL/title/focused element/recent inputs/visible
text). Attaches/detaches on isRecording storage flips."
```

---

## Task 7: React hook for recording state

**Files:**
- Create: `packages/extension/src/recording/useRecording.ts`

Subscribes to `isRecording` storage + `NARRATION_EVENT` + `RECORDING_SESSION` runtime messages. Exposes a `start(tabId)` / `stop()` API and the live narration log. Used by both the Record button and the `<Recording/>` banner.

- [ ] **Step 1: Write the implementation**

Create `packages/extension/src/recording/useRecording.ts`:

```ts
import { useCallback, useEffect, useState } from 'react'

import type { NarrationEntry, RecordingSessionSummary } from './types'

export interface UseRecordingResult {
	isRecording: boolean
	narrations: NarrationEntry[]
	/** Set when RECORDING_SESSION arrives (after Stop). Cleared on next start. */
	finalSummary: RecordingSessionSummary | null
	start: (tabId: number) => Promise<void>
	stop: () => Promise<void>
}

/**
 * React hook: subscribes to chrome.storage.local 'isRecording' and the
 * NARRATION_EVENT / RECORDING_SESSION runtime messages. The hook is
 * panel-scoped — the panel renders the live narration banner from
 * `narrations`, and on Stop reads `finalSummary` to prefill the chat input.
 */
export function useRecording(): UseRecordingResult {
	const [isRecording, setIsRecording] = useState(false)
	const [narrations, setNarrations] = useState<NarrationEntry[]>([])
	const [finalSummary, setFinalSummary] = useState<RecordingSessionSummary | null>(null)

	useEffect(() => {
		let mounted = true

		chrome.storage.local.get('isRecording').then((r) => {
			if (mounted) setIsRecording(r.isRecording === true)
		})

		const onStorage = (changes: { [key: string]: chrome.storage.StorageChange }) => {
			if ('isRecording' in changes) {
				const next = changes.isRecording?.newValue === true
				setIsRecording(next)
				if (next) {
					// Starting a new session: clear previous narrations + summary.
					setNarrations([])
					setFinalSummary(null)
				}
			}
		}

		const onMessage = (message: { type: string; payload?: unknown }) => {
			if (message.type === 'NARRATION_EVENT' && message.payload) {
				setNarrations((prev) => [...prev, message.payload as NarrationEntry])
			} else if (message.type === 'RECORDING_SESSION' && message.payload) {
				setFinalSummary(message.payload as RecordingSessionSummary)
			}
		}

		chrome.storage.local.onChanged.addListener(onStorage)
		chrome.runtime.onMessage.addListener(onMessage)
		return () => {
			mounted = false
			chrome.storage.local.onChanged.removeListener(onStorage)
			chrome.runtime.onMessage.removeListener(onMessage)
		}
	}, [])

	const start = useCallback(async (tabId: number) => {
		await chrome.runtime.sendMessage({ type: 'RECORDING_START', tabId })
	}, [])

	const stop = useCallback(async () => {
		await chrome.runtime.sendMessage({ type: 'RECORDING_STOP' })
	}, [])

	return { isRecording, narrations, finalSummary, start, stop }
}
```

- [ ] **Step 2: Verify typecheck**

Run: `cd packages/extension && pnpm exec tsc --noEmit`
Expected: no errors.

- [ ] **Step 3: Commit**

```bash
git add packages/extension/src/recording/useRecording.ts
git commit -m "feat(extension): add useRecording hook

Panel-scoped React hook: subscribes to isRecording storage and the
NARRATION_EVENT / RECORDING_SESSION runtime messages. Exposes
isRecording, narrations, finalSummary, start(tabId), stop()."
```

---

## Task 8: Recording banner component

**Files:**
- Create: `packages/extension/src/components/Recording.tsx`

Pure presentational component. Receives `narrations` and renders the live log with thumbnails. No side effects. Uses `cards.tsx` styling vocabulary (rounded-lg border-l-2 borders, muted backgrounds).

- [ ] **Step 1: Write the implementation**

Create `packages/extension/src/components/Recording.tsx`:

```tsx
import { Sparkles, XCircle } from 'lucide-react'
import { useState } from 'react'

import type { NarrationEntry } from '@/recording/types'
import { cn } from '@/lib/utils'

function fmtTimestamp(ts: number, startedAt: number): string {
	const total = Math.max(0, Math.floor((ts - startedAt) / 1000))
	const m = Math.floor(total / 60)
	const s = total % 60
	return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

function FrameModal({ entry, onClose }: { entry: NarrationEntry; onClose: () => void }) {
	return (
		<div
			className="fixed inset-0 z-50 bg-background/80 flex items-center justify-center p-4"
			onClick={onClose}
		>
			<div
				className="bg-background border rounded-lg p-3 max-w-3xl"
			>
				<img
					src={entry.afterFrame}
					alt="Captured frame"
					className="max-h-[70vh] max-w-full rounded"
				/>
				<p className="text-xs text-muted-foreground mt-2">
					{entry.text ?? `Error: ${entry.error}`}
				</p>
			</div>
		</div>
	)
}

export interface RecordingProps {
	narrations: NarrationEntry[]
	startedAt: number
}

/**
 * Live narration banner shown at the top of the chat main area while recording.
 * Newest entry on top. Each entry shows a relative timestamp, the narration
 * text (or error), and a small thumbnail of the AFTER frame (clickable to
 * enlarge). Reuses the cards.tsx visual vocabulary.
 */
export function Recording({ narrations, startedAt }: RecordingProps) {
	const [expanded, setExpanded] = useState<NarrationEntry | null>(null)

	return (
		<div className="border-b bg-muted/30 p-2 space-y-1.5 max-h-48 overflow-y-auto">
			<div className="flex items-center gap-1.5 text-[10px] uppercase tracking-wide text-muted-foreground sticky top-0 bg-muted/30 pb-1">
				<span className="relative flex size-2">
					<span className="absolute inline-flex h-full w-full rounded-full bg-red-500 animate-ping opacity-75" />
					<span className="relative inline-flex size-2 rounded-full bg-red-500" />
				</span>
				<span>Recording ({narrations.length})</span>
			</div>
			{[...narrations].reverse().map((entry, i) => {
				const isError = entry.text === null
				return (
					<div
						key={`${entry.timestamp}-${i}`}
						className={cn(
							'flex items-start gap-2 rounded-lg border-l-2 bg-muted/40 p-1.5',
							isError ? 'border-l-red-500/50' : 'border-l-blue-500/50'
						)}
					>
						<button
							type="button"
							onClick={() => setExpanded(entry)}
							className="shrink-0 cursor-pointer"
							aria-label="View frame"
						>
							<img
								src={entry.afterFrame}
								alt=""
								className="w-16 h-10 object-cover rounded border border-border"
							/>
						</button>
						<div className="flex-1 min-w-0">
							<div className="text-[10px] text-muted-foreground font-mono">
								[{fmtTimestamp(entry.timestamp, startedAt)}]
							</div>
							<div
								className={cn(
									'text-[11px]',
									isError ? 'text-destructive' : 'text-foreground/80'
								)}
							>
								{isError ? (
									<span className="flex items-start gap-1">
										<XCircle className="size-3 shrink-0 mt-0.5" />
										<span>{entry.error}</span>
									</span>
								) : (
									<span className="flex items-start gap-1">
										<Sparkles className="size-3 shrink-0 mt-0.5 text-blue-500" />
										<span>{entry.text}</span>
									</span>
								)}
							</div>
						</div>
					</div>
				)
			})}
			{expanded && <FrameModal entry={expanded} onClose={() => setExpanded(null)} />}
		</div>
	)
}
```

- [ ] **Step 2: Verify typecheck**

Run: `cd packages/extension && pnpm exec tsc --noEmit`
Expected: no errors.

- [ ] **Step 3: Commit**

```bash
git add packages/extension/src/components/Recording.tsx
git commit -m "feat(extension): add Recording banner component

Presentational: newest-first list of NarrationEntry with timestamp,
text or error, and an AFTER-frame thumbnail that opens a modal.
Visual style mirrors cards.tsx (rounded border-l-2, muted bg)."
```

---

## Task 9: Side panel integration (Record button + banner + Stop→prefill)

**Files:**
- Modify: `packages/extension/src/entrypoints/sidepanel/App.tsx`

Adds the Record button to the header button row, renders `<Recording/>` when active, and prefills the chat input from `finalSummary` on Stop.

- [ ] **Step 1: Add imports**

In `packages/extension/src/entrypoints/sidepanel/App.tsx`, update the `lucide-react` import on line 1 to add `Circle` and `Square` is already imported. Replace line 1 with:

```tsx
import { Circle, History, Moon, Send, Settings, Square, Sun } from 'lucide-react'
```

After the existing `import { saveSession } from '@/lib/db'` (line 16), add:

```tsx
import { Recording } from '@/components/Recording'
import { useRecording } from '@/recording/useRecording'
```

- [ ] **Step 2: Use the hook in App()**

Inside `App()` (after the `useAgent()` call ending at line 47), add:

```tsx
	const recording = useRecording()
```

- [ ] **Step 3: Add the Record button to the header**

Find the header button row (around line 245, the History button). Insert a new Record button immediately **before** the History `<Button>`:

```tsx
					<Button
						variant="ghost"
						size="icon-sm"
						onClick={() => {
							if (recording.isRecording) {
								void recording.stop()
							} else {
								void chrome.tabs
									.query({ active: true, currentWindow: true })
									.then((tabs) => {
										const tabId = tabs[0]?.id
										if (typeof tabId === 'number') return recording.start(tabId)
										return undefined
									})
							}
						}}
						className={cn('cursor-pointer', recording.isRecording && 'text-red-500')}
						aria-label={recording.isRecording ? 'Stop recording' : 'Start recording'}
						title={recording.isRecording ? 'Stop recording' : 'Start recording'}
					>
						{recording.isRecording ? (
							<Square className="size-3 animate-pulse" />
						) : (
							<Circle className="size-3" />
						)}
					</Button>
```

This requires `cn` to be imported. Add to the existing imports near the top:

```tsx
import { cn } from '@/lib/utils'
```

- [ ] **Step 4: Render the Recording banner**

Find the `<main>` element (line 269). After the current-task block (ending around line 280 with the closing `)}` of `{currentTask && (...)}`), add:

```tsx
				{recording.isRecording && (
					<Recording
						narrations={recording.narrations}
						startedAt={
							recording.narrations[0]?.timestamp ?? Date.now()
						}
					/>
				)}
```

- [ ] **Step 5: Prefill the chat input on Stop**

After the existing `useEffect` block at lines 60-86 (the session-persist effect), add a new effect:

```tsx
	// Prefill the chat input when a recording session finishes.
	useEffect(() => {
		if (!recording.finalSummary) return
		const summary = recording.finalSummary
		const lines = summary.narrations
			.filter((n) => n.text)
			.map((n, i) => {
				const total = Math.max(0, Math.floor((n.timestamp - summary.startedAt) / 1000))
				const mm = String(Math.floor(total / 60)).padStart(2, '0')
				const ss = String(total % 60).padStart(2, '0')
				return `${i + 1}. [${mm}:${ss}] ${n.text}`
			})
			.join('\n')
		if (lines.length === 0) return
		setInputValue(
			`I just recorded the following in my browser:\n\n${lines}\n\nNow help me: `
		)
	}, [recording.finalSummary])
```

- [ ] **Step 6: Verify typecheck and build**

Run: `cd packages/extension && pnpm exec tsc --noEmit`
Expected: no errors.

Run: `cd packages/extension && pnpm exec wxt build`
Expected: succeeds.

- [ ] **Step 7: Commit**

```bash
git add packages/extension/src/entrypoints/sidepanel/App.tsx
git commit -m "feat(extension): add Record button, banner, and Stop->prefill

Header Record button toggles isRecording. Recording banner renders
above the chat main area while active. On Stop, the session summary
prefills the chat input as editable grounding text."
```

---

## Task 10: AdvancedConfig fields + ConfigPanel section + load/save wiring

**Files:**
- Modify: `packages/extension/src/agent/useAgent.ts` (type + load + save)
- Modify: `packages/extension/src/components/ConfigPanel.tsx` (UI)

Adds the three recording settings to `AdvancedConfig`, persists them in `configure()`, and surfaces a small Recording section in the Advanced panel.

- [ ] **Step 1: Extend AdvancedConfig**

In `packages/extension/src/agent/useAgent.ts`, find the `AdvancedConfig` interface (lines 79-121). Add three new optional fields **after** `enablePrivacyMasking?: boolean` (line 120):

```ts
	/** Minimum ms between captures during recording (default 2500). */
	recordingMinIntervalMs?: number
	/** JPEG quality for recording captures (default 'standard'). */
	recordingFrameQuality?: 'low' | 'standard'
	/** Vision image_url detail (default 'auto'). */
	recordingVisionDetail?: 'low' | 'auto' | 'high'
```

- [ ] **Step 2: Extend the configure() destructure and the persisted object**

In the same file, find `configure()` (lines 460-520). Update the destructure signature (lines 461-482) to add the three new fields before `...llmConfig`:

```tsx
			theme,
			preserveMemory,
			recordingMinIntervalMs,
			recordingFrameQuality,
			recordingVisionDetail,
			...llmConfig
		}: ExtConfig) => {
```

Then in the persisted `advancedConfig` object literal (lines 495-514), add the three fields:

```tsx
			theme,
			preserveMemory,
			recordingMinIntervalMs,
			recordingFrameQuality,
			recordingVisionDetail,
		}
```

- [ ] **Step 3: Add state + UI to ConfigPanel**

In `packages/extension/src/components/ConfigPanel.tsx`:

After the existing `preserveMemory` state (line 92), add:

```tsx
	const [recordingMinIntervalMs, setRecordingMinIntervalMs] = useState(
		config?.recordingMinIntervalMs ?? 2500
	)
	const [recordingFrameQuality, setRecordingFrameQuality] = useState<
		'low' | 'standard'
	>(config?.recordingFrameQuality ?? 'standard')
	const [recordingVisionDetail, setRecordingVisionDetail] = useState<'low' | 'auto' | 'high'>(
		config?.recordingVisionDetail ?? 'auto'
	)
```

Inside the `if (prevConfig !== config) { ... }` block (lines 95-119), after `setPreserveMemory(...)`, add:

```tsx
			setRecordingMinIntervalMs(config?.recordingMinIntervalMs ?? 2500)
			setRecordingFrameQuality(config?.recordingFrameQuality ?? 'standard')
			setRecordingVisionDetail(config?.recordingVisionDetail ?? 'auto')
```

In the `handleSave` `onSave({...})` object literal (lines 156-184), add:

```tsx
				recordingMinIntervalMs: recordingMinIntervalMs || undefined,
				recordingFrameQuality,
				recordingVisionDetail,
```

Finally, render a new "Recording" section inside the `{advancedOpen && ( ... )}` block, immediately before its closing `</>` (line 673, after the Live Trace Transport section):

```tsx
						<div className="flex flex-col gap-1.5 pt-2 border-t border-border/50">
							<span className="text-xs font-medium text-muted-foreground">
								Recording
							</span>
							<p className="text-[10px] text-amber-500 leading-relaxed">
								Recording sends full tab screenshots to your configured LLM
								provider ({baseURL}). Existing privacy masking does not apply to
								screenshots.
							</p>
							<label
								htmlFor="recording-min-interval"
								className="text-[10px] text-muted-foreground mt-1"
							>
								Min interval between captures (ms)
							</label>
							<Input
								id="recording-min-interval"
								type="number"
								min={500}
								max={60000}
								step={500}
								value={recordingMinIntervalMs}
								onChange={(e) =>
									setRecordingMinIntervalMs(
										e.target.value ? Number(e.target.value) : 2500
									)
								}
								className="text-xs h-8 [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none [-moz-appearance:textfield]"
							/>
							<label
								htmlFor="recording-frame-quality"
								className="text-[10px] text-muted-foreground mt-1"
							>
								Frame quality
							</label>
							<select
								id="recording-frame-quality"
								value={recordingFrameQuality}
								onChange={(e) =>
									setRecordingFrameQuality(e.target.value as 'low' | 'standard')
								}
								className="h-8 text-xs rounded-md border border-input bg-background px-2 cursor-pointer"
							>
								<option value="low">Low (jpeg/40, cheaper)</option>
								<option value="standard">Standard (jpeg/70)</option>
							</select>
							<label
								htmlFor="recording-vision-detail"
								className="text-[10px] text-muted-foreground mt-1"
							>
								Vision detail
							</label>
							<select
								id="recording-vision-detail"
								value={recordingVisionDetail}
								onChange={(e) =>
									setRecordingVisionDetail(
										e.target.value as 'low' | 'auto' | 'high'
									)
								}
								className="h-8 text-xs rounded-md border border-input bg-background px-2 cursor-pointer"
							>
								<option value="low">Low</option>
								<option value="auto">Auto</option>
								<option value="high">High (more tokens)</option>
							</select>
						</div>
```

- [ ] **Step 4: Verify typecheck and build**

Run: `cd packages/extension && pnpm exec tsc --noEmit`
Expected: no errors.

Run: `cd packages/extension && pnpm exec wxt build`
Expected: succeeds.

- [ ] **Step 5: Run Biome lint/format**

Run: `cd packages/extension && pnpm exec biome check --write src/recording src/components/Recording.tsx src/entrypoints/background.ts src/entrypoints/content.ts src/entrypoints/sidepanel/App.tsx src/agent/useAgent.ts src/components/ConfigPanel.tsx`
Expected: all files reformatted to Biome conventions (tabs, single quotes, no semicolons).

- [ ] **Step 6: Commit**

```bash
git add packages/extension/src/agent/useAgent.ts packages/extension/src/components/ConfigPanel.tsx
git commit -m "feat(extension): expose recording settings in ConfigPanel

Three new AdvancedConfig fields (recordingMinIntervalMs,
recordingFrameQuality, recordingVisionDetail) with a Recording section
in the Advanced panel. Amber caveat warns that screenshots bypass
privacy masking and go to the configured provider."
```

---

## Task 11: Full-stack verification (typecheck, lint, build, manual smoke)

**Files:** none (verification only)

- [ ] **Step 1: Monorepo typecheck**

Run: `npm run typecheck`
Expected: no new errors across all packages.

- [ ] **Step 2: Lint + format**

Run: `bun run lint`
Expected: no errors in changed files.

Run: `bun run format`
Expected: no changes (already formatted).

- [ ] **Step 3: Build the extension**

Run: `npm run build:ext`
Expected: build succeeds; the output dir contains a `mv3` bundle.

- [ ] **Step 4: Run the recording unit tests**

Run: `cd packages/extension && pnpm exec vitest run src/recording`
Expected: all tests pass (prompt + visionClient + orchestrator).

- [ ] **Step 5: Manual end-to-end smoke test**

Load the unpacked extension from `packages/extension/.output/chrome-mv3` in Chrome.

1. Open a Supabase Studio tab (or any test page with DOM changes).
2. Open the side panel. Click the red Circle button in the header.
3. Verify the button becomes a pulsing red Square and the Recording banner appears.
4. Click around / navigate the page. Within ~3s, narration entries should stream into the banner (or error entries if the LLM config is invalid).
5. Click the Square button to stop. Verify the chat input is prefilled with the narration summary.
6. Open the Settings → Advanced → Recording section. Change "Min interval" and "Frame quality". Save. Verify the values persist across panel re-open.

If any step fails, capture the error and report it — do not silently work around it.

- [ ] **Step 6: Commit a verification marker (optional)**

If the team prefers a marker commit:

```bash
git commit --allow-empty -m "chore(extension): verify recording mode end-to-end"
```

---

## Self-review notes (resolved before handoff)

**Spec coverage:** Every spec section maps to a task — §Piece 1 (UI) → Tasks 7-9; §Piece 2 (ChangeWatcher) → Task 6; §Piece 3 (orchestrator) → Tasks 4-5; §Piece 4 (vision client) → Task 3; §Settings → Task 10; §prompt → Task 2; §types → Task 1; §Verification → Task 11.

**Placeholder scan:** No TBDs / TODOs. Every code step shows the actual code.

**Type consistency:** `RecordingSwMessage`, `RecordingPanelMessage`, `NarrationEntry`, `RecordingSession`, `ChangeContext`, `RecordingSettings`, `NarrateInput`, `NarrateLlmConfig`, `NarrateResult` — checked all cross-task references match.

**Vitest preflight:** Vitest is hoisted at the repo root (`node_modules/.bin/vitest`) and runnable via `pnpm exec vitest` from `packages/extension`. No new dev dependency is needed for the test steps in Tasks 2-4. If `pnpm exec vitest` resolves differently in your environment, run it as `pnpm --filter @supa-agent/ext exec vitest ...` instead.
