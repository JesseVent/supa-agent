import { SignJWT } from 'npm:jose@5'

// Exchanges a Supabase Management API access token for a short-lived,
// project-scoped JWT usable with Realtime private channels and PostgREST.
//
// Why: the SupaAgent extension and the Supabase DevTool both authenticate with
// account-level Management OAuth (separate DCR client ids) — neither holds a
// project GoTrue session. Pairing is keyed on the *project ref*: the caller's
// token is validated by fetching `GET /v1/projects/{ref}` for THIS project, so
// only principals with Management API access to this project can mint a token.
// All of them share one deterministic auth.uid() (UUIDv5 of the project ref)
// and therefore one private topic agent-trace:{sha256(uid)}.
//
// Note: pairing used to be per platform user (gotrue_id from /v1/profile), but
// that endpoint rejects OAuth tokens ("GET /v1/profile does not support oauth
// access yet"), so the trust boundary is now project membership.
//
// Deploy with --no-verify-jwt (callers have no project JWT yet).
//
// The token comes from one of two places:
//   * default: a real session for one dedicated auth user, whose id is the trace
//     identity. It needs only the secret key the platform provides, so it works
//     with asymmetric signing keys. The first call creates the user.
//   * AGENT_TRACE_JWT_SECRET set to the legacy JWT secret: an HS256 token signed
//     here, with no auth user. Stops working once that secret is revoked.
// Caveat:
//   * self-hosted / local stacks must set AGENT_TRACE_PROJECT_REF explicitly
//     (SUPABASE_URL only carries the ref on hosted *.supabase.co domains).

const MGMT_API = 'https://api.supabase.com'
const TOKEN_TTL_SECONDS = 60 * 60 // 1 hour
// Fixed RFC 4122 namespace for deriving the trace identity from a project ref.
// Changing it changes every topic + user_id, orphaning persisted history.
const TRACE_UUID_NAMESPACE = 'f4a6b170-1c3e-4dcb-9d6f-2a8e5b7c0d91'

const corsHeaders = {
	'Access-Control-Allow-Origin': '*',
	'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
	'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

function json(status: number, body: Record<string, unknown>): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { ...corsHeaders, 'Content-Type': 'application/json' },
	})
}

function getProjectRef(): string | null {
	const explicit = Deno.env.get('AGENT_TRACE_PROJECT_REF')
	if (explicit) return explicit
	const url = Deno.env.get('SUPABASE_URL')
	if (!url) return null
	const host = new URL(url).hostname
	const match = host.match(/^([a-z0-9]{16,})\.supabase\.(co|in|red)$/)
	return match ? match[1] : null
}

/** RFC 4122 UUIDv5 (SHA-1, name-based). */
async function uuidV5(name: string, namespace: string): Promise<string> {
	const ns = namespace.replaceAll('-', '')
	const nsBytes = new Uint8Array(16)
	for (let i = 0; i < 16; i++) {
		nsBytes[i] = Number.parseInt(ns.slice(i * 2, i * 2 + 2), 16)
	}
	const nameBytes = new TextEncoder().encode(name)
	const data = new Uint8Array(nsBytes.length + nameBytes.length)
	data.set(nsBytes)
	data.set(nameBytes, nsBytes.length)
	const hash = new Uint8Array(await crypto.subtle.digest('SHA-1', data))
	const b = hash.slice(0, 16)
	b[6] = (b[6] & 0x0f) | 0x50 // version 5
	b[8] = (b[8] & 0x3f) | 0x80 // RFC 4122 variant
	const hex = Array.from(b)
		.map((x) => x.toString(16).padStart(2, '0'))
		.join('')
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/** The secret key the platform gives every function; the legacy key on older stacks. */
function getSecretKey(): string | null {
	try {
		const keys = JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') ?? '{}') as Record<string, string>
		const key = keys.default ?? Object.values(keys)[0]
		if (key) return key
	} catch {
		// fall through to the legacy key
	}
	return Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? null
}

/** Signs in the trace user, creating it on first use. No email is sent. */
async function signInTraceUser(
	userId: string,
	projectRef: string,
	secretKey: string
): Promise<{ token: string; expiresAt: number }> {
	const auth = (path: string, body: unknown) =>
		fetch(`${Deno.env.get('SUPABASE_URL')}/auth/v1${path}`, {
			method: 'POST',
			headers: {
				apikey: secretKey,
				// Only legacy keys are JWTs; new keys go in `apikey` alone.
				...(secretKey.startsWith('eyJ') ? { Authorization: `Bearer ${secretKey}` } : {}),
				'Content-Type': 'application/json',
			},
			body: JSON.stringify(body),
		})
	const email = `agent-trace@${projectRef}.invalid`

	const created = await auth('/admin/users', {
		id: userId,
		email,
		email_confirm: true,
		user_metadata: { full_name: 'Agent trace (automated)' },
	})
	// 422 means the user is already there.
	if (!created.ok && created.status !== 422) {
		throw new Error(`Could not create the trace user (HTTP ${created.status}).`)
	}
	await created.body?.cancel()

	const link = await auth('/admin/generate_link', { type: 'magiclink', email })
	if (!link.ok) throw new Error(`Could not start the trace session (HTTP ${link.status}).`)
	const { hashed_token } = await link.json()

	const verified = await auth('/verify', { type: 'magiclink', token_hash: hashed_token })
	if (!verified.ok) throw new Error(`Could not sign in the trace user (HTTP ${verified.status}).`)
	const session = await verified.json()
	if (session.user?.id !== userId) throw new Error('The trace user has an unexpected id.')

	// End the session now. Realtime and PostgREST only check the token's signature, so it
	// still works until it expires, but Auth refuses it. Otherwise a caller could set a
	// password on this shared user and keep access after losing access to the project.
	const ended = await fetch(`${Deno.env.get('SUPABASE_URL')}/auth/v1/logout?scope=local`, {
		method: 'POST',
		headers: { apikey: secretKey, Authorization: `Bearer ${session.access_token}` },
	})
	if (!ended.ok) throw new Error(`Could not end the trace session (HTTP ${ended.status}).`)
	return {
		token: session.access_token,
		expiresAt: session.expires_at ?? Math.floor(Date.now() / 1000) + session.expires_in,
	}
}

Deno.serve(async (req) => {
	if (req.method === 'OPTIONS') {
		return new Response('ok', { headers: corsHeaders })
	}
	if (req.method !== 'POST') {
		return json(405, { error: 'method_not_allowed' })
	}

	const authHeader = req.headers.get('authorization') ?? ''
	if (!authHeader.toLowerCase().startsWith('bearer ')) {
		return json(401, {
			error: 'missing_token',
			message: 'Send the Supabase Management API access token as "Authorization: Bearer <token>".',
		})
	}

	const legacySecret = Deno.env.get('AGENT_TRACE_JWT_SECRET')
	const secretKey = getSecretKey()
	if (!legacySecret && !secretKey) {
		return json(500, {
			error: 'not_configured',
			message: 'No secret key is available. Set AGENT_TRACE_JWT_SECRET as a function secret.',
		})
	}

	const projectRef = getProjectRef()
	if (!projectRef) {
		return json(500, {
			error: 'not_configured',
			message:
				"Cannot determine this project's ref. Set AGENT_TRACE_PROJECT_REF as a function secret.",
		})
	}

	// Validate the caller's token by proving it grants Management API access to
	// THIS project. Works for both OAuth tokens (sbp_oauth_…) and PATs (sbp_…).
	const projectRes = await fetch(`${MGMT_API}/v1/projects/${projectRef}`, {
		headers: { Authorization: authHeader },
	})
	if (projectRes.status === 401) {
		return json(401, {
			error: 'invalid_management_token',
			message: 'Management API rejected the token (HTTP 401).',
		})
	}
	if (projectRes.status === 403 || projectRes.status === 404) {
		return json(403, {
			error: 'project_not_authorized',
			message: `The token is valid but has no Management API access to project ${projectRef}.`,
		})
	}
	if (!projectRes.ok) {
		return json(502, {
			error: 'upstream_error',
			message: `Management API project lookup failed (HTTP ${projectRes.status}).`,
		})
	}

	const userId = await uuidV5(projectRef, TRACE_UUID_NAMESPACE)

	if (!legacySecret && secretKey) {
		try {
			const session = await signInTraceUser(userId, projectRef, secretKey)
			return json(200, { ...session, userId })
		} catch (error) {
			return json(502, {
				error: 'session_failed',
				message: error instanceof Error ? error.message : 'Could not sign in the trace user.',
			})
		}
	}

	const expiresAt = Math.floor(Date.now() / 1000) + TOKEN_TTL_SECONDS
	const token = await new SignJWT({ role: 'authenticated', project_ref: projectRef })
		.setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
		.setSubject(userId)
		.setAudience('authenticated')
		.setIssuer('supa-agent-trace')
		.setIssuedAt()
		.setExpirationTime(expiresAt)
		.sign(new TextEncoder().encode(legacySecret))

	return json(200, { token, expiresAt, userId })
})
