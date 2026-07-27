---
title: "Extension Recording Mode — Vision Narration as Agent Grounding"
date: 2026-07-27
status: approved
type: design-spec
packages: [extension]
---

# Extension Recording Mode — Vision Narration as Agent Grounding

## Summary

Add a **manual recording mode** to the browser extension. The user clicks a
Record button in the side panel; the content script watches the active tab for
meaningful changes (DOM mutations + SPA navigation); on each change the
background service worker captures a screenshot (the previous frame becomes
BEFORE, the new capture becomes AFTER), bundles lightweight page context, and
sends BEFORE+AFTER+context to a vision-capable LLM; the resulting narration
streams live into the panel. When the user stops recording, the narrated
session is summarized into the chat input as editable context the user can
hand to SupaAgent as grounding for a fresh task.

The prototype this derives from uses a START → CHANGE → NARRATION → STOP
contract. This spec ports that contract into the existing WXT + React 19 +
MV3 extension, reusing the existing `llmConfig` storage key and the existing
vision-capable model rather than introducing a duplicate API-key/settings
layer.

## Goals

1. One-click Record in the side panel; no separate options page or settings
   layer for the API key (reuse `chrome.storage.local` `llmConfig`).
2. Automatic capture of BEFORE/AFTER frame pairs on meaningful page changes
   (DOM mutations + SPA navigation), debounced and throttled to control cost
   and noise.
3. Live narration streamed into the panel so the user sees the LLM's
   interpretation of each change as they record.
4. On Stop, the recorded session is injected into the chat input as editable
   context so a SupaAgent task can be grounded in what was just recorded —
   with zero changes to `SupaAgentCore`.

## Non-goals (Future Work)

- Extending the shared `@supa-agent/llms` package with native vision content
  parts and a non-tool-call return path. The thin fetch wrapper this feature
  introduces is a deliberate tradeoff (see "Vision client" below); migrating
  onto the shared lib is deferred until the `narrate()` contract stabilizes.
- Pixel-level privacy redaction for captured frames. The existing
  `PrivacyMasker` is a DOM overlay and would not survive `captureVisibleTab`;
  this is called out in the panel UI.
- Recording persistence beyond the live session (e.g. saving recordings to
  the existing IndexedDB History for later replay).
- A persistent service-worker watcher that records without the panel open.
  Recording requires the panel to be open because that's where Record is
  clicked and where live narration is rendered.
- Screen capture (`getDisplayMedia`) for native dialogs, other apps, or OS-
  level errors. Tab capture is the correct default for a Studio-focused tool.

## Architecture

Four cooperating pieces. Data flows panel → SW → content script → SW → vision
LLM → panel:

```
  ┌────────────┐  RECORDING_START/STOP   ┌─────────────────┐
  │  Side panel│ ─────────────────────▶  │  Background SW  │
  │  (React)   │  ◀── NARRATION_EVENT ─  │  (orchestrator) │
  │            │  ◀── RECORDING_SESSION─  │                 │
  └────────────┘                         └────────┬────────┘
                                                  │ captureVisibleTab
                                                  │ narrate() → vision LLM
                                                  ▲
                  RECORDING_CHANGE (page ctx)    │
  ┌──────────────────────────┐  ─────────────────┘
  │  Content script          │
  │  (MutationObserver +     │
  │   navigation hooks)      │
  └──────────────────────────┘
```

### Piece 1 — Side panel UI

**Files**

- `packages/extension/src/entrypoints/sidepanel/App.tsx` — Record button in
  the existing header button row (beside History/Settings), render the live
  narration view when recording, prefill chat input on Stop.
- `packages/extension/src/components/Recording.tsx` (new) — the live
  narration banner/section shown while recording.
- `packages/extension/src/recording/useRecording.ts` (new) — React hook
  subscribing to `chrome.storage.local` `isRecording` and to
  `NARRATION_EVENT` runtime messages.

**Record button**

- Slot: the header button row at `App.tsx:245-264` (`<Button variant="ghost"
  size="icon-sm">` pattern).
- Idle state: red circle (`Circle` icon from `lucide-react`).
- Recording state: pulsing red square (`Square` icon, `animate-pulse`).
- Click handler sends `{type:'RECORDING_START', tabId}` or
  `{type:'RECORDING_STOP'}` to the SW via `chrome.runtime.sendMessage`. The
  click happens inside a user gesture, which is also where
  `chrome.permissions.request({origins:['<all_urls>']})` is already invoked
  in `runTask` (`App.tsx:105`) — the same permission covers
  `captureVisibleTab`, so no new prompt is needed.

**Live narration view**

- Shown as a banner/section at the top of the chat main area when
  `isRecording === true`. Reuses the styling vocabulary of `EventCard` /
  `ActivityCard` from `cards.tsx`.
- Each entry: relative timestamp (`[mm:ss]` from recording start),
  narration text (or error text in red), and a small thumbnail of the AFTER
  frame. The thumbnail is the same AFTER data URL the SW captured — in v1
  there is no separate downscaled image; it is rendered at a small size via
  CSS (`w-16 h-10 object-cover`). Clicking the thumbnail opens a modal
  showing the full BEFORE / AFTER frame pair side by side.
- Newest entry on top, auto-scroll maintained.

**On Stop → feed agent**

- The orchestrator broadcasts a finalized `RECORDING_SESSION` payload. The
  panel formats it into the chat input as editable text:

  ```
  I just recorded the following in my browser:

  1. [00:03] <narration for first change>
  2. [00:11] <narration for second change>
  3. [00:18] <narration for third change>

  Now help me: <cursor here>
  ```

- The user types their task and hits Send. `execute(task: string)` already
  takes the full task string, so SupaAgent receives the narrated context as
  part of the task with no `SupaAgentCore` changes.

### Piece 2 — Content script ChangeWatcher

**Files**

- `packages/extension/src/recording/ChangeWatcher.content.ts` (new) — the
  observer implementation.
- `packages/extension/src/recording/types.ts` (new) — shared TS types for
  messages and the session shape.
- `packages/extension/src/entrypoints/content.ts` — one new line in `main()`
  (around line 33, alongside the existing `initPageController()` /
  `initPrivacyMasker()` / `initDevtoolCredentialBridge()` calls).

**Behaviour**

- Polls `chrome.storage.local` for the `isRecording` flag (same pattern as
  `RemotePageController.content.ts` polls `isAgentRunning`). Attaches
  observers only when `isRecording === true`; detaches on false.
- Does **not** emit an initial-capture message. The `RECORDING_START`
  handler in the SW captures the initial BEFORE frame synchronously when
  recording begins; by the time the content script's first debounced
  CHANGE arrives (≥600ms later), the initial capture has already
  completed. This avoids a redundant capture path.
- Watches two signals, debounced together (~600ms):
  - **DOM mutation** — `MutationObserver` on `document.body` with
    `{childList:true, subtree:true, characterData:true}`. Skips any
    mutation whose target or ancestor matches a known extension-injected
    selector. Concretely, mutations are ignored when
    `target.closest('[data-supa-agent-ignore="true"], #supa-agent-mask,
    #supa-agent-recording-overlay')` returns non-null. All extension-
    injected DOM (the SimulatorMask, the recording overlay, etc.) MUST
    stamp this attribute on its root element so the observer can cheaply
    exclude it. This is the only supported mechanism for filter-list
    additions — no global attribute scan, no per-element allowlist.
  - **Navigation** — wraps `history.pushState` / `history.replaceState`,
    listens for `popstate`, and runs a low-frequency `location.href` poll
    (every 1s) to catch SPA route changes that bypass the History API.
    `chrome.tabs.onUpdated` is insufficient for SPA navigation.
- On a debounced CHANGE, sends `RECORDING_CHANGE` to the SW with cheap page
  context (NOT a full DOM tree — just signals):

  ```ts
  type ChangeContext = {
    url: string
    title: string
    activeElementLabel: string | null  // aria-label or text of focused element
    visibleText: string                // first ~2k chars of body innerText, trimmed
    inputsChanged: string | null       // names+values of recently-mutated form fields
  }
  ```

- The content script never captures screenshots — only the SW owns
  `chrome.tabs.captureVisibleTab`.

### Piece 3 — Background SW orchestrator

**Files**

- `packages/extension/src/recording/orchestrator.ts` (new) — per-tab session
  state and the handler functions.
- `packages/extension/src/entrypoints/background.ts` — three new branches in
  the existing `if/else if` message-type ladder at lines 39-95.

**Per-tab session state**

```ts
type RecordingSession = {
  tabId: number
  startedAt: number
  lastFrame: string | null      // data URL of the most recent AFTER capture
  lastCaptureTs: number         // ms timestamp of last capture, for throttling
  narrations: NarrationEntry[]  // appended on each successful narration
}
```

A `Map<tabId, RecordingSession>` lives in SW memory. To survive SW eviction
(the MV3 lifecycle reality), the session is also persisted to
`chrome.storage.local` under a `recordingSession_<tabId>` key after each
narration. On SW startup the orchestrator rehydrates any persisted sessions.
This mirrors the existing `agentHeartbeat` resilience pattern used by
`MultiPageAgent`.

**Message handlers**

- **`RECORDING_START`** — set `isRecording: true` in storage; initialize the
  session; capture the initial BEFORE frame via
  `chrome.tabs.captureVisibleTab(windowId, captureOptions)`; store as
  `lastFrame`; respond to the panel with `{ok:true}`.
- **`RECORDING_CHANGE`** — the core handler:
  1. **Throttle.** If `Date.now() - lastCaptureTs < recordingMinIntervalMs`
     (default 2500ms), respond with `{skipped:'throttle'}` and return. Do
     not block.
  2. **Capture AFTER.** `captureVisibleTab(windowId, {format:'jpeg',
     quality: 70})` → data URL. JPEG/70 is intentional — vision models do
     not need lossless, and smaller data URLs stay within chat-message
     limits and reduce provider cost.
  3. **Bundle.** `{ before: session.lastFrame, after: afterDataUrl,
     context: payload, tabId, timestamp: Date.now() }`.
  4. **Narrate, non-blocking.** Call `narrate(bundle, llmConfig)` without
     `await`-blocking the response to the content script (otherwise
     sequential changes would serialize).
  5. **On result.** Push `{timestamp, text, afterFrame: afterDataUrl}`
     into `session.narrations`; set `session.lastFrame = afterDataUrl`;
     persist session; broadcast `{type:'NARRATION_EVENT', payload}` to
     the panel via `chrome.runtime.sendMessage`.
  6. **On error.** Broadcast `{type:'NARRATION_EVENT', payload:{error}}`
     — never silently drop (AGENTS.md: "Make errors visible and
     actionable").
- **`RECORDING_STOP`** — set `isRecording: false`; finalize the session;
  broadcast `{type:'RECORDING_SESSION', payload: sessionSummary}` to the
  panel; clear in-memory and persisted session state.

**Throttling realities**

Chrome caps `captureVisibleTab` at roughly two calls per second. The default
`recordingMinIntervalMs: 2500` keeps the feature well under that ceiling
even on noisy pages.

### Piece 4 — Vision client (thin fetch wrapper)

**Files**

- `packages/extension/src/recording/visionClient.ts` (new, ~40 lines).
- `packages/extension/src/recording/prompt.ts` (new) — the prompt template.

**Why a thin wrapper instead of reusing `@supa-agent/llms`'s `LLM` class**

The `LLM` class is tool-call-only — `OpenAIClient.invoke` always sets
`tools`, `parallel_tool_calls:false`, and `tool_choice:'required'` — and
its `Message.content` type is `string | null`, which rejects the
`{type:'image_url', ...}` content parts that OpenAI vision requires.
Widening the shared package ripples types across core / extension / website
and triggers a publish cycle. The thin wrapper lands the feature in ~40
lines with no shared-library churn. Migrating onto the shared lib is
deferred Future Work.

**Contract**

```ts
type NarrateInput = {
  before: string | null   // data URL
  after: string           // data URL
  context: ChangeContext
}
type NarrateResult = { text: string; usage?: unknown }

async function narrate(
  input: NarrateInput,
  llmConfig: { baseURL: string; model: string; apiKey?: string },
  options?: { detail?: 'low' | 'auto' | 'high' }
): Promise<NarrateResult>
```

**Request shape**

```json
{
  "model": "<llmConfig.model>",
  "stream": false,
  "messages": [{
    "role": "user",
    "content": [
      { "type": "text", "text": "<filled prompt from prompt.ts>" },
      { "type": "image_url", "image_url": { "url": "<before>", "detail": "<options.detail ?? 'auto'>" } },
      { "type": "image_url", "image_url": { "url": "<after>",  "detail": "<options.detail ?? 'auto'>" } }
    ]
  }]
}
```

- Reads `choices[0].message.content` as `text`.
- No `tools` / `tool_choice`.
- Authorization header `Bearer ${apiKey}` when `apiKey` is non-empty,
  omitted otherwise (mirrors `OpenAIClient`).
- One inline retry on network error or HTTP 5xx.

**Prompt template** (`prompt.ts`)

```
You are observing a user record their browser session in Supabase Studio.
Two screenshots are provided: BEFORE (earlier state) and AFTER (current
state), along with lightweight page context. In ≤2 sentences, narrate what
changed as a result of the user's action — visible state transitions,
confirmation/error toasts, navigation, newly-appeared elements. Do not
speculate beyond what is visible. If the frames are essentially identical,
say "No visible change."

Page context:
- URL: {context.url}
- Title: {context.title}
- Focused element: {context.activeElementLabel || "unknown"}
- Recently changed inputs: {context.inputsChanged || "none"}
```

## Settings (minimal additions)

Three new optional fields on the existing `AdvancedConfig` type
(`packages/extension/src/agent/useAgent.ts:79-121`):

```ts
recordingMinIntervalMs?: number             // default 2500
recordingFrameQuality?: 'low' | 'standard'  // low = jpeg/40, standard = jpeg/70
recordingVisionDetail?: 'low' | 'auto' | 'high'
```

The master on/off control is the Record button itself — no separate enable
toggle. The new "Recording" section in `ConfigPanel.tsx` (slotted beside
the existing "Experimental" block around line 543, mirroring the
`allowMcpWrites` pattern at lines 626-641) contains:

- `recordingMinIntervalMs` — numeric input (template: the `maxSteps` input
  at `ConfigPanel.tsx:472-488`).
- `recordingFrameQuality` — select.
- `recordingVisionDetail` — select.
- An amber caveat `<p>`: **"Recording sends full tab screenshots to your
  configured LLM provider ({baseURL}). Existing privacy masking does not
  apply to screenshots."**

Load (`useAgent.ts:186-207`) and save (`useAgent.ts:460-520`,
`configure()`) paths are extended to include these three fields in the
destructure and in the persisted `advancedConfig` object.

## File change summary

| File | Change | ~LOC |
|---|---|---|
| `recording/types.ts` (new) | Shared message + session types | 30 |
| `recording/prompt.ts` (new) | Vision prompt template | 25 |
| `recording/visionClient.ts` (new) | `narrate()` fetch wrapper | 40 |
| `recording/orchestrator.ts` (new) | Per-tab session, RECORDING_* handlers, capture+context bundling | 130 |
| `recording/ChangeWatcher.content.ts` (new) | MutationObserver + navigation hooks, debounced CHANGE | 120 |
| `recording/useRecording.ts` (new) | React hook: storage + NARRATION_EVENT subscription | 80 |
| `components/Recording.tsx` (new) | Live narration banner + thumbnails | 90 |
| `entrypoints/content.ts` | `+1` line: call `initRecordingWatcher()` in `main()` | +1 |
| `entrypoints/background.ts` | 3 new message-type branches in existing `if/else` ladder | +15 |
| `entrypoints/sidepanel/App.tsx` | Record button, render `<Recording/>`, Stop→prefill input | +30 |
| `agent/useAgent.ts` | 3 optional `AdvancedConfig` fields + load/save | +6 |
| `components/ConfigPanel.tsx` | Small "Recording" settings section | +25 |

## Build sequence

Each step is independently verifiable.

1. **`visionClient.ts` + `prompt.ts`** — unit-testable in isolation; smoke
   test with two hardcoded data URLs.
2. **`background.ts` CAPTURE branch** — verify `captureVisibleTab` works
   under the existing `<all_urls>` host permission from the SW.
3. **`orchestrator.ts`** — `RECORDING_*` handlers; test by sending fake
   `RECORDING_CHANGE` messages from devtools and inspecting narrations.
4. **`ChangeWatcher.content.ts`** — MutationObserver + navigation; wire
   into `content.ts:main()`.
5. **`useRecording.ts` + `Recording.tsx` + `App.tsx` button** — end-to-end
   UI: record → watch narrations stream → stop → see prefilled input.
6. **`AdvancedConfig` fields + `ConfigPanel` section** — settings persist.
7. **Throttle + quality knobs** — wire settings into the orchestrator.

## Verification

- `bun run lint` and `bun run format` on all changed files (Biome).
- `npm run typecheck` across the monorepo — the `@supa-agent/*` aliases in
  `wxt.config.js` mean typecheck covers the extension's imports from the
  workspace packages.
- `pnpm exec wxt build` (or `npm run build:ext`) to confirm the MV3 bundle
  compiles.
- Manual end-to-end: load the unpacked extension, open a Supabase Studio
  tab, click Record, navigate / click around, observe narrations streaming
  into the panel, click Stop, confirm the prefilled chat input, send a
  task grounded in the recording.

## Risks & tradeoffs

- **Cost.** Vision calls per change during a session add up. Defaults of
  2500ms min-interval, JPEG/70, and `detail:'auto'` are the guardrails;
  the ConfigPanel caveat states the cost plainly.
- **MV3 SW lifecycle.** The SW may be evicted mid-recording. Mitigation:
  persist the in-progress session to `chrome.storage.local` on each
  narration and rehydrate on SW startup (same pattern as `agentHeartbeat`).
- **Privacy.** Screenshots are sent to the configured provider. The
  existing `PrivacyMasker` is a DOM overlay and does not survive
  `captureVisibleTab`, so it does **not** protect recording frames in v1.
  The ConfigPanel caveat says so plainly. Pixel-level redaction is Future
  Work.
- **Lost LLM-class features.** The thin wrapper skips the `LLM` class's
  retry/backoff/error-event pipeline. Failures surface as `{error}`
  narration entries in the panel — visible, not silent.
- **Content-script observer noise.** Pages that poll or auto-refresh would
  spam CHANGE events. Mitigations: 600ms debounce, the
  `recordingMinIntervalMs` throttle, and a cheap data-URL-length
  heuristic to skip near-duplicate captures (length diff < 0.3% ⇒ skip —
  tightened from the original 2% during code review; 2% was skipping
  meaningful small UI changes like single-character inputs and short toasts).
