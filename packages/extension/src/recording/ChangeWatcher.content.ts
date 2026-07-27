import type { ChangeContext } from './types'

/**
 * Selector used to exclude extension-injected elements from MutationObserver
 * results. Forward-compatible: no extension DOM (SimulatorMask, recording
 * overlay, etc.) stamps this attribute yet, but the filter is in place so
 * future extension UI roots can opt out of recording observation by setting
 * `data-supa-agent-ignore="true"` on their root element.
 */
const IGNORE_SELECTOR =
	'[data-supa-agent-ignore="true"], #supa-agent-mask, #supa-agent-recording-overlay'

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
		const visibleText = (document.body?.innerText ?? '')
			.replace(/\s+/g, ' ')
			.trim()
			.slice(0, 2000)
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
