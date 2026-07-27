import {
	decodeJwtEmail,
	escapeRegex,
	PrivacyMasker,
	type PrivacyMaskerOptions,
} from '@/agent/privacyMasker'
import { initPageController } from '@/agent/RemotePageController.content'
import { isDomainAllowed } from '@/agent/security'
import type { AdvancedConfig } from '@/agent/useAgent'
import { initRecordingWatcher } from '@/recording/ChangeWatcher.content'

// import { DEMO_CONFIG } from '@/agent/constants'

const DEBUG_PREFIX = '[Content]'

// Origins allowed to request credentials from this extension.
// This is defence-in-depth: the extension only holds Management API tokens
// (no service role keys), and only responds to known devtool origins.
const TRUSTED_DEVTOOL_ORIGINS = new Set([
	'https://supabasehire.me',
	'http://localhost:3000',
	'http://localhost:3001',
	'http://127.0.0.1:3000',
])

export default defineContentScript({
	matches: ['<all_urls>'],
	runAt: 'document_end',

	main() {
		console.debug(`${DEBUG_PREFIX} Loaded on ${window.location.href}`)
		initPageController()
		initPrivacyMasker()
		initDevtoolCredentialBridge()
		initRecordingWatcher()

		// Migrate legacy storage key to new brand name
		chrome.storage.local.get('PageAgentExtUserAuthToken').then((legacy) => {
			if (legacy.PageAgentExtUserAuthToken) {
				chrome.storage.local
					.set({ SupaAgentExtUserAuthToken: legacy.PageAgentExtUserAuthToken })
					.then(() => chrome.storage.local.remove('PageAgentExtUserAuthToken'))
			}
		})

		// if auth token matches, expose agent to page
		chrome.storage.local.get('SupaAgentExtUserAuthToken').then((result) => {
			// extension side token.
			// @note this is isolated world. it is safe to assume user script cannot access it
			const extToken = result.SupaAgentExtUserAuthToken
			if (!extToken) return

			// page side token
			const pageToken =
				localStorage.getItem('SupaAgentExtUserAuthToken') ||
				localStorage.getItem('PageAgentExtUserAuthToken') // legacy compat
			if (!pageToken) return

			if (pageToken !== extToken) return

			// Security: only expose the page-facing API on the origin tab and whitelisted domains
			chrome.storage.local
				.get(['agentOriginTabId', 'advancedConfig'])
				.then(({ agentOriginTabId, advancedConfig }) => {
					chrome.runtime
						.sendMessage({ type: 'PAGE_CONTROL', action: 'get_my_tab_id' })
						.then((response) => {
							const myTabId = (response as { tabId: number | null }).tabId
							const cfg = advancedConfig as Record<string, unknown> | undefined
							const allowedDomains = (cfg?.allowedDomains ?? []) as string[]

							if (myTabId !== agentOriginTabId) {
								console.debug(
									'[SupaAgent]: Not origin tab — skipping page exposure.'
								)
								return
							}
							if (!isDomainAllowed(window.location.href, allowedDomains)) {
								console.debug(
									'[SupaAgent]: Domain not in whitelist — skipping page exposure.',
									allowedDomains
								)
								return
							}

							// add isolated world script
							exposeAgentToPage().then(
								// add main-world script
								() => injectScript('/main-world.js')
							)
						})
						.catch((err) => {
							console.error(
								'[SupaAgent]: Failed to get tab id for page exposure check:',
								err
							)
						})
				})
		})
	},
})

function buildPrivacyMasker(
	token: string | undefined,
	cfg: AdvancedConfig | undefined,
	hostname: string
) {
	if (!cfg?.enablePrivacyMasking) return null
	const isSupabaseDomain = /supabase\.(co|com)$/i.test(hostname) || hostname.includes('supabase')
	const patterns: { regex: RegExp }[] = [
		// Supabase project ref in URLs: 20-char lowercase alphanum immediately before .supabase.co
		{ regex: /\b[a-z0-9]{20}(?=\.supabase\.co)\b/g },
	]
	if (isSupabaseDomain) {
		// Bare project ID/Reference shown on Supabase dashboard pages
		patterns.push({ regex: /\b[a-z0-9]{20}\b/g })
		// Mask any email address shown on Supabase pages (token may not contain it)
		patterns.push({ regex: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/gi })
	}
	const email = token ? decodeJwtEmail(token) : null
	if (email) {
		patterns.push({ regex: new RegExp(escapeRegex(email), 'gi') })
	}
	const options: PrivacyMaskerOptions = { allowBareProjectRef: isSupabaseDomain }
	return new PrivacyMasker(patterns, options)
}

function initPrivacyMasker() {
	chrome.storage.local
		.get(['SupaAgentMgmtToken', 'advancedConfig'])
		.then(({ SupaAgentMgmtToken, advancedConfig }) => {
			const cfg = advancedConfig as AdvancedConfig | undefined
			if (!cfg?.enablePrivacyMasking) {
				console.debug(`${DEBUG_PREFIX} Privacy masking not enabled in advanced config`)
				return
			}

			const email = (SupaAgentMgmtToken as string | undefined)
				? decodeJwtEmail(SupaAgentMgmtToken as string)
				: null
			console.debug(
				`${DEBUG_PREFIX} Starting privacy masker (email=${email ?? 'none'}, projectRef)`
			)

			let masker = buildPrivacyMasker(
				SupaAgentMgmtToken as string | undefined,
				cfg,
				window.location.hostname
			)
			masker?.start()

			// Re-build if token changes (e.g. user logs in after page load)
			chrome.storage.local.onChanged.addListener((changes) => {
				if (!('SupaAgentMgmtToken' in changes)) return
				masker?.stop()
				masker = buildPrivacyMasker(
					changes.SupaAgentMgmtToken?.newValue as string | undefined,
					cfg,
					window.location.hostname
				)
				masker?.start()
			})
		})
}

// ── Devtool credential bridge ─────────────────────────────────────────────────
// Responds to credential requests from trusted devtool origins. Runs on every
// page load regardless of agent auth-token pairing — the origin whitelist is the
// only gate here, since we only expose Management API tokens (no service role keys).

function initDevtoolCredentialBridge() {
	window.addEventListener('message', async (e) => {
		if (e.source !== window) return
		if (e.origin !== window.location.origin) return
		if (!TRUSTED_DEVTOOL_ORIGINS.has(e.origin)) return

		const data = e.data
		if (typeof data !== 'object' || data === null) return
		if (data.channel !== 'SUPA_DEVTOOL_EXT_REQUEST') return
		if (typeof data.id !== 'number') return

		const { action, id } = data

		if (action === 'ping') {
			window.postMessage(
				{ channel: 'SUPA_DEVTOOL_EXT_RESPONSE', id, payload: { pong: true } },
				e.origin
			)
			return
		}

		if (action === 'get_credentials') {
			try {
				const result = await chrome.runtime.sendMessage({ type: 'GET_CREDENTIALS' })
				window.postMessage(
					{ channel: 'SUPA_DEVTOOL_EXT_RESPONSE', id, payload: result },
					e.origin
				)
			} catch {
				window.postMessage(
					{ channel: 'SUPA_DEVTOOL_EXT_RESPONSE', id, payload: null },
					e.origin
				)
			}
			return
		}

		if (action === 'proxy_request') {
			const respond = (payload: unknown) =>
				window.postMessage({ channel: 'SUPA_DEVTOOL_EXT_RESPONSE', id, payload }, e.origin)

			const {
				url,
				method = 'GET',
				body,
				credential,
			} = (data.payload ?? {}) as {
				url?: string
				method?: string
				body?: unknown
				credential?: string
			}

			const stored = await chrome.storage.local.get(['SupaAgentMgmtToken', 'advancedConfig'])
			const mgmtToken = stored.SupaAgentMgmtToken as string | undefined
			const cfg = stored.advancedConfig as Record<string, unknown> | undefined
			const projectRef = cfg?.supabaseMcpProjectRef as string | undefined
			const anonKey = cfg?.traceSupabaseAnonKey as string | undefined

			// SSRF guard — only allow the Supabase Management API and this project's URL
			const projectUrl = projectRef ? `https://${projectRef}.supabase.co` : null
			const allowedOrigins = ['https://api.supabase.com', projectUrl].filter(
				Boolean
			) as string[]
			if (!url || !allowedOrigins.some((o) => url.startsWith(o))) {
				respond({ error: 'URL not in allowlist' })
				return
			}

			const token =
				credential === 'access_token'
					? mgmtToken
					: credential === 'anon_key'
						? anonKey
						: undefined

			if (!token) {
				respond({ error: `No credential available for type: ${credential}` })
				return
			}

			try {
				const isMgmt = url.startsWith('https://api.supabase.com')
				const resp = await fetch(url, {
					method,
					headers: {
						Authorization: `Bearer ${token}`,
						'Content-Type': 'application/json',
						...(isMgmt ? {} : { apikey: anonKey ?? '' }),
					},
					body: body != null ? JSON.stringify(body) : undefined,
				})
				const responseBody = await resp.json().catch(() => resp.text())
				respond({ status: resp.status, body: responseBody })
			} catch (err) {
				respond({ error: String(err) })
			}
		}
	})
}

async function exposeAgentToPage() {
	const { MultiPageAgent } = await import('@/agent/MultiPageAgent')

	/**
	 * singleton MultiPageAgent to handle requests from the page
	 */
	let multiPageAgent: InstanceType<typeof MultiPageAgent> | null = null

	window.addEventListener('message', async (e) => {
		if (e.source !== window) return
		// Only accept messages from the same origin
		if (e.origin !== window.location.origin) return

		const data = e.data
		if (typeof data !== 'object' || data === null) return
		if (data.channel !== 'PAGE_AGENT_EXT_REQUEST') return

		const { action, payload, id } = data
		if (typeof id !== 'number') return

		switch (action) {
			case 'execute': {
				// Capture the request origin once — used for all responses in this task
				const requestOrigin = e.origin
				// singleton check
				if (multiPageAgent && multiPageAgent.status === 'running') {
					window.postMessage(
						{
							channel: 'PAGE_AGENT_EXT_RESPONSE',
							id,
							action: 'execute_result',
							error: 'Agent is already running a task. Please wait until it finishes.',
						},
						e.origin
					)
					return
				}

				try {
					const { task, config } = payload
					const { systemInstruction, ...agentConfig } = config

					// Dispose old instance before creating new one
					multiPageAgent?.dispose()

					multiPageAgent = new MultiPageAgent({
						...agentConfig,
						instructions: systemInstruction ? { system: systemInstruction } : undefined,
					})

					// events

					multiPageAgent.addEventListener('statuschange', (_event) => {
						if (!multiPageAgent) return
						window.postMessage(
							{
								channel: 'PAGE_AGENT_EXT_RESPONSE',
								id,
								action: 'status_change_event',
								payload: multiPageAgent.status,
							},
							requestOrigin
						)
					})

					multiPageAgent.addEventListener('activity', (event) => {
						if (!multiPageAgent) return
						window.postMessage(
							{
								channel: 'PAGE_AGENT_EXT_RESPONSE',
								id,
								action: 'activity_event',
								payload: (event as CustomEvent).detail,
							},
							requestOrigin
						)
					})

					multiPageAgent.addEventListener('historychange', (_event) => {
						if (!multiPageAgent) return
						window.postMessage(
							{
								channel: 'PAGE_AGENT_EXT_RESPONSE',
								id,
								action: 'history_change_event',
								payload: multiPageAgent.history,
							},
							requestOrigin
						)
					})

					// result

					const result = await multiPageAgent.execute(task)

					window.postMessage(
						{
							channel: 'PAGE_AGENT_EXT_RESPONSE',
							id,
							action: 'execute_result',
							payload: result,
						},
						requestOrigin
					)
				} catch (error) {
					window.postMessage(
						{
							channel: 'PAGE_AGENT_EXT_RESPONSE',
							id,
							action: 'execute_result',
							error: (error as Error).message,
						},
						requestOrigin
					)
				}

				break
			}

			case 'stop': {
				multiPageAgent?.stop()
				break
			}

			default:
				console.warn(`${DEBUG_PREFIX} Unknown action from page:`, action)
				break
		}
	})
}
