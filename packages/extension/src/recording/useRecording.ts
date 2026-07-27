import { useCallback, useEffect, useState } from 'react'

import type { NarrationEntry, RecordingSessionSummary } from './types'

export interface UseRecordingResult {
	isRecording: boolean
	narrations: NarrationEntry[]
	/** Set when RECORDING_SESSION arrives (after Stop). Cleared on next start. */
	finalSummary: RecordingSessionSummary | null
	start: (tabId: number, windowId: number) => Promise<void>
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

	const start = useCallback(async (tabId: number, windowId: number) => {
		try {
			await chrome.runtime.sendMessage({ type: 'RECORDING_START', tabId, windowId })
		} catch (err) {
			console.error('[useRecording] RECORDING_START failed:', err)
		}
	}, [])

	const stop = useCallback(async () => {
		try {
			await chrome.runtime.sendMessage({ type: 'RECORDING_STOP' })
		} catch (err) {
			console.error('[useRecording] RECORDING_STOP failed:', err)
		}
	}, [])

	return { isRecording, narrations, finalSummary, start, stop }
}
