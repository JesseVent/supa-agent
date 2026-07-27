import { describe, expect, it } from 'vitest'
import { buildNarrationPrompt } from '../prompt'
import type { ChangeContext } from '../types'

const baseContext: ChangeContext = {
	url: 'https://supabase.com/project/abc/dashboard',
	title: 'Dashboard',
	activeElementLabel: 'Run query',
	visibleText: 'SQL editor',
	inputsChanged: 'query=SELECT 1',
}

describe('buildNarrationPrompt', () => {
	it('fills in all context fields', () => {
		const prompt = buildNarrationPrompt(baseContext)
		expect(prompt).toContain(baseContext.url)
		expect(prompt).toContain(baseContext.title)
		expect(prompt).toContain('Run query')
		expect(prompt).toContain('query=SELECT 1')
		expect(prompt).toContain('BEFORE')
		expect(prompt).toContain('AFTER')
	})

	it('substitutes "unknown" when activeElementLabel is null', () => {
		const prompt = buildNarrationPrompt({ ...baseContext, activeElementLabel: null })
		expect(prompt).toContain('Focused element: unknown')
	})

	it('substitutes "none" when inputsChanged is null', () => {
		const prompt = buildNarrationPrompt({ ...baseContext, inputsChanged: null })
		expect(prompt).toContain('Recently changed inputs: none')
	})
})
