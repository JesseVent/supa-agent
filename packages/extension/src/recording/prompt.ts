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
