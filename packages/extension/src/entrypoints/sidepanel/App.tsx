import { Circle, History, Moon, Send, Settings, Square, Sun } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'

import { ConfigPanel } from '@/components/ConfigPanel'
import { ActivityCard, EventCard } from '@/components/cards'
import { HistoryDetail } from '@/components/HistoryDetail'
import { HistoryList } from '@/components/HistoryList'
import { EmptyState, HeaderStatus, MotionOverlay } from '@/components/misc'
import { Recording } from '@/components/Recording'
import { Button } from '@/components/ui/button'
import {
	InputGroup,
	InputGroupAddon,
	InputGroupButton,
	InputGroupTextarea,
} from '@/components/ui/input-group'
import { saveSession } from '@/lib/db'
import { cn } from '@/lib/utils'
import { useRecording } from '@/recording/useRecording'

import { useAgent } from '../../agent/useAgent'

type View =
	| { name: 'chat' }
	| { name: 'config' }
	| { name: 'history' }
	| { name: 'history-detail'; sessionId: string }

export default function App() {
	const [view, setView] = useState<View>({ name: 'chat' })
	const [inputValue, setInputValue] = useState('')
	const historyRef = useRef<HTMLDivElement>(null)
	const textareaRef = useRef<HTMLTextAreaElement>(null)

	const {
		status,
		history,
		activity,
		currentTask,
		config,
		mcpStatus,
		mcpError,
		conversationTurnCount,
		execute,
		stop,
		configure,
		clearConversation,
		resetView,
		effectiveTheme,
	} = useAgent()

	const recording = useRecording()

	// Sync DOM class whenever effective theme changes
	useEffect(() => {
		document.documentElement.classList.toggle('dark', effectiveTheme === 'dark')
	}, [effectiveTheme])

	// Persist session when task finishes.
	// `config` is held in a ref so the effect only re-runs on task state changes
	// (the snapshot is only used at the moment a task transitions to terminal state).
	const configRef = useRef(config)
	configRef.current = config
	const prevStatusRef = useRef(status)
	useEffect(() => {
		const prev = prevStatusRef.current
		prevStatusRef.current = status

		if (
			prev === 'running' &&
			(status === 'completed' || status === 'error') &&
			history.length > 0 &&
			currentTask
		) {
			const cfg = configRef.current
			saveSession({
				task: currentTask,
				history,
				status,
				configSnapshot: cfg
					? {
							model: cfg.model || '',
							baseURL: cfg.baseURL || '',
							projectRef: cfg.supabaseMcpProjectRef,
							projectName: cfg.supabaseMcpProjectName,
							language: cfg.language,
						}
					: undefined,
			}).catch((err) => console.error('[SidePanel] Failed to save session:', err))
		}
	}, [status, history, currentTask])

	// Prefill the chat input when a recording session finishes.
	useEffect(() => {
		if (!recording.finalSummary) return
		const summary = recording.finalSummary
		const lines = summary.narrations
			.filter((n) => n.text)
			.map((n, i) => {
				const total = Math.max(0, Math.floor((n.timestamp - summary.startedAt) / 1000))
				const mm = String(Math.floor(total / 60)).padStart(2, '0')
				const ss = String(total % 60).padStart(2, '0')
				return `${i + 1}. [${mm}:${ss}] ${n.text}`
			})
			.join('\n')
		if (lines.length === 0) return
		setInputValue(`I just recorded the following in my browser:\n\n${lines}\n\nNow help me: `)
	}, [recording.finalSummary])

	// Auto-scroll to bottom on new events
	useEffect(() => {
		if (historyRef.current) {
			historyRef.current.scrollTop = historyRef.current.scrollHeight
		}
	}, [])

	const runTask = useCallback(
		(task: string) => {
			const normalizedTask = task.trim()
			if (!normalizedTask || status === 'running') return

			setInputValue('')
			setView({ name: 'chat' })

			// Request <all_urls> inside the user-gesture handler so Chrome shows the
			// permission prompt synchronously. If already granted, resolves instantly.
			chrome.permissions
				.request({ origins: ['<all_urls>'] })
				.then((granted) => {
					if (!granted) {
						console.warn(
							'[SidePanel] Host permission denied — agent may not reach all pages.'
						)
					}
					return execute(normalizedTask)
				})
				.catch((error) => {
					console.error('[SidePanel] Failed to execute task:', error)
				})
		},
		[execute, status]
	)

	const handleSubmit = useCallback(
		(e?: React.SyntheticEvent) => {
			e?.preventDefault()
			runTask(inputValue)
		},
		[inputValue, runTask]
	)

	const handleStop = useCallback(() => {
		stop()
	}, [stop])

	const handleKeyDown = (e: React.KeyboardEvent) => {
		if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
			e.preventDefault()
			handleSubmit()
		}
	}

	// --- View routing ---

	if (view.name === 'config') {
		return (
			<ConfigPanel
				config={config}
				mcpStatus={mcpStatus}
				mcpError={mcpError}
				onSave={async (newConfig) => {
					await configure(newConfig)
					setView({ name: 'chat' })
				}}
				onClose={() => setView({ name: 'chat' })}
			/>
		)
	}

	if (view.name === 'history') {
		return (
			<HistoryList
				onSelect={(id) => setView({ name: 'history-detail', sessionId: id })}
				onBack={() => setView({ name: 'chat' })}
				onRerun={runTask}
			/>
		)
	}

	if (view.name === 'history-detail') {
		return (
			<HistoryDetail
				sessionId={view.sessionId}
				onBack={() => setView({ name: 'history' })}
				onRerun={runTask}
			/>
		)
	}

	// --- Chat view ---

	const isRunning = status === 'running'
	const showEmptyState = !currentTask && history.length === 0 && !isRunning

	// Only animate the border when the agent is actively manipulating the browser
	// (click, scroll, navigate, etc.) — not during MCP queries or LLM thinking.
	const isBrowserControlling =
		activity?.type === 'executing' &&
		new Set([
			'click_element_by_index',
			'input_text',
			'select_option',
			'scroll',
			'scroll_horizontally',
			'go_to_url',
			'go_back',
			'execute_javascript',
		]).has((activity as { tool: string }).tool)

	return (
		<div className="relative flex flex-col h-screen bg-background">
			<MotionOverlay active={isBrowserControlling} />
			{/* Header */}
			<header className="flex items-center justify-between border-b px-3 py-2 gap-2">
				<HeaderStatus
					status={status}
					projectName={config?.supabaseMcpProjectName || config?.supabaseMcpProjectRef}
					hasModel={!!config?.apiKey}
					onStop={handleStop}
					onHome={
						!isRunning && (currentTask || history.length > 0) ? resetView : undefined
					}
				/>
				<div className="flex items-center gap-1 shrink-0">
					{conversationTurnCount > 0 && !isRunning && (
						<button
							type="button"
							onClick={clearConversation}
							className="flex items-center gap-1 text-[10px] text-muted-foreground hover:text-foreground border border-dashed rounded px-1.5 py-0.5 transition-colors cursor-pointer"
							title="Clear conversation context and start fresh"
						>
							{conversationTurnCount}t
						</button>
					)}
					<Button
						variant="ghost"
						size="icon-sm"
						onClick={() => {
							const next: 'system' | 'light' | 'dark' =
								config?.theme === 'light'
									? 'dark'
									: config?.theme === 'dark'
										? 'system'
										: 'light'
							void configure({ ...config!, theme: next })
						}}
						className="cursor-pointer"
						aria-label="Toggle theme"
						title={`Theme: ${config?.theme ?? 'system'}`}
					>
						{effectiveTheme === 'dark' ? (
							<Sun className="size-3.5" />
						) : (
							<Moon className="size-3.5" />
						)}
					</Button>
					<Button
						variant="ghost"
						size="icon-sm"
						onClick={() => {
							if (recording.isRecording) {
								void recording.stop()
							} else {
								void chrome.tabs
									.query({ active: true, currentWindow: true })
									.then((tabs) => {
										const tab = tabs[0]
										const tabId = tab?.id
										const windowId = tab?.windowId
										if (
											typeof tabId === 'number' &&
											typeof windowId === 'number'
										) {
											return recording.start(tabId, windowId)
										}
										return undefined
									})
							}
						}}
						className={cn('cursor-pointer', recording.isRecording && 'text-red-500')}
						aria-label={recording.isRecording ? 'Stop recording' : 'Start recording'}
						title={recording.isRecording ? 'Stop recording' : 'Start recording'}
					>
						{recording.isRecording ? (
							<Square className="size-3 animate-pulse" />
						) : (
							<Circle className="size-3" />
						)}
					</Button>
					<Button
						variant="ghost"
						size="icon-sm"
						onClick={() => setView({ name: 'history' })}
						className="cursor-pointer"
						aria-label="History"
						title="History"
					>
						<History className="size-3.5" />
					</Button>
					<Button
						variant="ghost"
						size="icon-sm"
						onClick={() => setView({ name: 'config' })}
						className="cursor-pointer"
						aria-label="Settings"
						title="Settings"
					>
						<Settings className="size-3.5" />
					</Button>
				</div>
			</header>

			{/* Content */}
			<main className="flex-1 overflow-hidden flex flex-col">
				{/* Current task */}
				{currentTask && (
					<div className="border-b px-3 py-2 bg-muted/30">
						<div className="text-[10px] text-muted-foreground uppercase tracking-wide">
							Task
						</div>
						<div className="text-xs font-medium truncate" title={currentTask}>
							{currentTask}
						</div>
					</div>
				)}

				{recording.isRecording && (
					<Recording
						narrations={recording.narrations}
						startedAt={
							recording.narrations[0]?.startedAt ??
							recording.narrations[0]?.timestamp ??
							Date.now()
						}
					/>
				)}

				{/* History */}
				<div ref={historyRef} className="flex-1 overflow-y-auto p-3 space-y-2">
					{showEmptyState && (
						<EmptyState
							conversationTurnCount={conversationTurnCount}
							onClearConversation={clearConversation}
							onExample={runTask}
						/>
					)}

					{history.map((event, index) => (
						<EventCard key={index} event={event} />
					))}

					{/* Activity indicator at bottom */}
					{activity && <ActivityCard activity={activity} />}
				</div>
			</main>

			{/* Input */}
			<footer className="border-t p-3">
				<InputGroup className="relative rounded-lg">
					<InputGroupTextarea
						ref={textareaRef}
						placeholder="Describe your task... (Enter to send)"
						value={inputValue}
						onChange={(e) => setInputValue(e.target.value)}
						onKeyDown={handleKeyDown}
						disabled={isRunning}
						className="text-xs pr-12 min-h-10"
					/>
					<InputGroupAddon align="inline-end" className="absolute bottom-0 right-0">
						{isRunning ? (
							<InputGroupButton
								size="icon-sm"
								variant="destructive"
								onClick={handleStop}
								className="size-7"
								aria-label="Stop task"
								title="Stop task"
							>
								<Square className="size-3" />
							</InputGroupButton>
						) : (
							<InputGroupButton
								size="icon-sm"
								variant="default"
								onClick={() => handleSubmit()}
								disabled={!inputValue.trim()}
								className="size-7 cursor-pointer rounded-full bg-emerald-500 text-white hover:bg-emerald-600"
								aria-label="Send"
								title="Send"
							>
								<Send className="size-3" />
							</InputGroupButton>
						)}
					</InputGroupAddon>
				</InputGroup>
			</footer>
		</div>
	)
}
