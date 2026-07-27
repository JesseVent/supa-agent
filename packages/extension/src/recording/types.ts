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
	/** Session-start timestamp, included so the panel can format relative times correctly. */
	startedAt?: number
}

/** Per-tab recording session state, held in SW memory and persisted to storage */
export interface RecordingSession {
	tabId: number
	/**
	 * Window being recorded. Stored at START time so multi-window users don't
	 * capture the wrong tab when `currentWindow` from the SW drifts (#1).
	 */
	windowId: number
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
	| { type: 'RECORDING_START'; tabId: number; windowId: number }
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
