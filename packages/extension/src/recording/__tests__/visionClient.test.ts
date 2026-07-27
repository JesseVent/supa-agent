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
		const fetchMock = vi.fn<typeof fetch>(async () => okResponse('A toast appeared.'))
		global.fetch = fetchMock as unknown as typeof fetch

		const result = await narrate(
			{
				before: 'data:image/jpeg;base64,BBBB',
				after: 'data:image/jpeg;base64,AAAA',
				context: ctx,
			},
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
		const fetchMock = vi.fn<typeof fetch>(async () => okResponse('ok'))
		global.fetch = fetchMock as unknown as typeof fetch

		await narrate(
			{ before: 'b', after: 'a', context: ctx },
			{ baseURL: 'https://api.x/v1', model: 'm1', apiKey: '' }
		)

		const headers = (fetchMock.mock.calls[0][1] as RequestInit).headers as Record<
			string,
			string
		>
		expect(headers.Authorization).toBeUndefined()
		expect(headers['Content-Type']).toBe('application/json')
	})

	it('sends Bearer auth when apiKey is provided', async () => {
		const fetchMock = vi.fn<typeof fetch>(async () => okResponse('ok'))
		global.fetch = fetchMock as unknown as typeof fetch

		await narrate(
			{ before: 'b', after: 'a', context: ctx },
			{ baseURL: 'https://api.x/v1', model: 'm1', apiKey: 'sk-x' }
		)

		const headers = (fetchMock.mock.calls[0][1] as RequestInit).headers as Record<
			string,
			string
		>
		expect(headers.Authorization).toBe('Bearer sk-x')
	})

	it('retries once on HTTP 5xx then succeeds', async () => {
		const fail = { ok: false, status: 503 } as unknown as Response
		const fetchMock = vi
			.fn<typeof fetch>()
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

	it('does NOT retry on HTTP 4xx (401) and rejects immediately', async () => {
		const fail = {
			ok: false,
			status: 401,
			text: async () => 'unauthorized',
		} as unknown as Response
		const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(fail)
		global.fetch = fetchMock as unknown as typeof fetch

		await expect(
			narrate(
				{ before: 'b', after: 'a', context: ctx },
				{ baseURL: 'https://api.x/v1', model: 'm1' }
			)
		).rejects.toThrow(/HTTP 4\d\d/)

		expect(fetchMock).toHaveBeenCalledTimes(1)
	})

	it('substitutes a placeholder PNG for BEFORE when before is null', async () => {
		const fetchMock = vi.fn<typeof fetch>(async () => okResponse('ok'))
		global.fetch = fetchMock as unknown as typeof fetch

		await narrate(
			{ before: null, after: 'data:image/jpeg;base64,AAAA', context: ctx },
			{ baseURL: 'https://api.x/v1', model: 'm1' }
		)

		const body = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string)
		const beforeUrl = body.messages[0].content[1].image_url.url as string
		const afterUrl = body.messages[0].content[2].image_url.url as string
		expect(beforeUrl.startsWith('data:image/png;base64,')).toBe(true)
		expect(beforeUrl).not.toBe(afterUrl)
	})
})
