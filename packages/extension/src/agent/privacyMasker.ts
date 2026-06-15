const SKIP_TEXT_TAGS = new Set(['script', 'style', 'noscript'])
const MASKED_CLASS = 'supa-agent-redacted'
const MASKED_INPUT_CLASS = 'supa-agent-redacted-input'

export interface MaskPattern {
	regex: RegExp
}

export interface PrivacyMaskerOptions {
	/** Also mask bare 20-char lowercase-alnum project refs (e.g. on Supabase dashboard). */
	allowBareProjectRef?: boolean
}

export function decodeJwtEmail(token: string): string | null {
	try {
		const payload = token.split('.')[1]
		if (!payload) return null
		const json = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/')))
		return typeof json.email === 'string' ? json.email : null
	} catch {
		return null
	}
}

export function escapeRegex(str: string): string {
	return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function injectStyles() {
	if (document.getElementById('supa-agent-privacy-styles')) return
	const style = document.createElement('style')
	style.id = 'supa-agent-privacy-styles'
	style.textContent = `
		.${MASKED_CLASS} {
			filter: blur(5px) !important;
			user-select: none !important;
			cursor: default !important;
			display: inline-block !important;
		}
		.${MASKED_INPUT_CLASS} {
			filter: blur(5px) !important;
			user-select: none !important;
		}
	`
	document.head.appendChild(style)
}

export class PrivacyMasker {
	private patterns: MaskPattern[]
	private options: PrivacyMaskerOptions
	private observer: MutationObserver | null = null
	private pendingNodes: Node[] = []
	private rafPending = false

	constructor(patterns: MaskPattern[], options: PrivacyMaskerOptions = {}) {
		this.patterns = patterns
		this.options = options
	}

	start() {
		if (!this.patterns.length) return
		injectStyles()
		this.maskSubtree(document.body)
		this.maskFormElements(document.body)
		this.observer = new MutationObserver(this.onMutation)
		this.observer.observe(document.body, { childList: true, subtree: true })
	}

	stop() {
		this.observer?.disconnect()
		this.observer = null
		this.pendingNodes = []
		this.rafPending = false
	}

	private onMutation = (mutations: MutationRecord[]) => {
		for (const m of mutations) {
			for (const node of m.addedNodes) {
				this.pendingNodes.push(node)
			}
		}
		this.scheduleFlush()
	}

	private scheduleFlush() {
		if (this.rafPending) return
		this.rafPending = true
		requestAnimationFrame(() => {
			this.rafPending = false
			const nodes = this.pendingNodes.splice(0)
			for (const node of nodes) {
				this.maskSubtree(node)
				if (node instanceof HTMLElement) {
					this.maskFormElements(node)
				}
			}
		})
	}

	private maskSubtree(root: Node) {
		const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
			acceptNode: (node) => {
				const parent = node.parentElement
				if (!parent) return NodeFilter.FILTER_REJECT
				if (SKIP_TEXT_TAGS.has(parent.tagName.toLowerCase()))
					return NodeFilter.FILTER_REJECT
				if (parent.closest(`.${MASKED_CLASS}`)) return NodeFilter.FILTER_REJECT
				return NodeFilter.FILTER_ACCEPT
			},
		})

		const textNodes: Text[] = []
		let node: Node | null
		// biome-ignore lint/suspicious/noAssignInExpressions: standard walker loop
		while ((node = walker.nextNode())) {
			textNodes.push(node as Text)
		}

		for (const textNode of textNodes) {
			this.maskTextNode(textNode)
		}
	}

	private maskTextNode(textNode: Text) {
		const original = textNode.nodeValue
		if (!original) return

		const { index, length, pattern } = this.findFirstMatch(original)
		if (!pattern || index === -1) return

		const before = original.slice(0, index)
		const matched = original.slice(index, index + length)
		const after = original.slice(index + length)

		console.debug('[PrivacyMasker] Redacting text:', matched)

		const fragment = document.createDocumentFragment()
		if (before) fragment.appendChild(document.createTextNode(before))

		const span = document.createElement('span')
		span.className = MASKED_CLASS
		span.title = 'Redacted by SupaAgent'
		span.textContent = matched
		fragment.appendChild(span)

		if (after) {
			const tail = document.createTextNode(after)
			fragment.appendChild(tail)
			textNode.parentNode?.replaceChild(fragment, textNode)
			this.maskTextNode(tail)
			return
		}

		textNode.parentNode?.replaceChild(fragment, textNode)
	}

	private maskFormElements(root: HTMLElement) {
		const inputs = root.querySelectorAll('input, textarea')
		for (const el of inputs) {
			const value = (el as HTMLInputElement | HTMLTextAreaElement).value
			if (!value) continue
			const { length } = this.findFirstMatch(value)
			if (length > 0) {
				console.debug('[PrivacyMasker] Redacting input value')
				el.classList.add(MASKED_INPUT_CLASS)
			}
		}
	}

	private findFirstMatch(text: string): {
		index: number
		length: number
		pattern: MaskPattern | null
	} {
		let earliestIndex = -1
		let matchLength = 0
		let activePattern: MaskPattern | null = null

		for (const p of this.patterns) {
			p.regex.lastIndex = 0
			const m = p.regex.exec(text)
			if (m !== null && (earliestIndex === -1 || m.index < earliestIndex)) {
				earliestIndex = m.index
				matchLength = m[0].length
				activePattern = p
			}
		}

		return { index: earliestIndex, length: matchLength, pattern: activePattern }
	}
}
