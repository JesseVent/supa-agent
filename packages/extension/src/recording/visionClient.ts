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

/** 1x1 transparent PNG used as a placeholder when BEFORE is null (first capture of a session). */
const PLACEHOLDER_PNG_URL =
	'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC'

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
	const beforeUrl = input.before ?? PLACEHOLDER_PNG_URL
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

	const doFetch = (): Promise<Response> => {
		const headers: Record<string, string> = { 'Content-Type': 'application/json' }
		if (llm.apiKey) headers.Authorization = `Bearer ${llm.apiKey}`
		return fetchImpl(`${llm.baseURL.replace(/\/+$/, '')}/chat/completions`, {
			method: 'POST',
			headers,
			body: JSON.stringify(body),
		})
	}

	// One inline retry on network error (fetch rejection) OR HTTP 5xx.
	// 4xx is NOT retried — it throws immediately. A single retry budget covers
	// both cases, so "throw then 5xx on retry" or "5xx then throw on retry"
	// both surface the final failure without a third attempt.
	let retried = false
	let resp: Response
	try {
		resp = await doFetch()
	} catch {
		retried = true
		resp = await doFetch()
	}
	if (!resp.ok && resp.status >= 500 && resp.status < 600 && !retried) {
		retried = true
		resp = await doFetch()
	}
	if (!resp.ok) {
		const bodyText = await resp.text().catch(() => '')
		throw new Error(`narrate: HTTP ${resp.status} ${bodyText.slice(0, 200)}`.trim())
	}

	const data = (await resp.json()) as {
		choices?: { message?: { content?: string } }[]
		usage?: unknown
	}
	const text = data.choices?.[0]?.message?.content
	if (!text) throw new Error('narrate: empty content in response')
	return { text, usage: data.usage }
}
