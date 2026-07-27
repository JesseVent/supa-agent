import { Sparkles, XCircle } from 'lucide-react'
import { useState } from 'react'

import { cn } from '@/lib/utils'
import type { NarrationEntry } from '@/recording/types'

function fmtTimestamp(ts: number, startedAt: number): string {
	const total = Math.max(0, Math.floor((ts - startedAt) / 1000))
	const m = Math.floor(total / 60)
	const s = total % 60
	return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

function FrameModal({ entry, onClose }: { entry: NarrationEntry; onClose: () => void }) {
	return (
		<div
			className="fixed inset-0 z-50 bg-background/80 flex items-center justify-center p-4"
			onClick={onClose}
		>
			<div className="bg-background border rounded-lg p-3 max-w-3xl">
				<img
					src={entry.afterFrame}
					alt="Captured frame"
					className="max-h-[70vh] max-w-full rounded"
				/>
				<p className="text-xs text-muted-foreground mt-2">
					{entry.text ?? `Error: ${entry.error}`}
				</p>
			</div>
		</div>
	)
}

export interface RecordingProps {
	narrations: NarrationEntry[]
	startedAt: number
}

/**
 * Live narration banner shown at the top of the chat main area while recording.
 * Newest entry on top. Each entry shows a relative timestamp, the narration
 * text (or error), and a small thumbnail of the AFTER frame (clickable to
 * enlarge). Reuses the cards.tsx visual vocabulary.
 */
export function Recording({ narrations, startedAt }: RecordingProps) {
	const [expanded, setExpanded] = useState<NarrationEntry | null>(null)

	return (
		<div className="border-b bg-muted/30 p-2 space-y-1.5 max-h-48 overflow-y-auto">
			<div className="flex items-center gap-1.5 text-[10px] uppercase tracking-wide text-muted-foreground sticky top-0 bg-muted/30 pb-1">
				<span className="relative flex size-2">
					<span className="absolute inline-flex h-full w-full rounded-full bg-red-500 animate-ping opacity-75" />
					<span className="relative inline-flex size-2 rounded-full bg-red-500" />
				</span>
				<span>Recording ({narrations.length})</span>
			</div>
			{[...narrations].reverse().map((entry, i) => {
				const isError = entry.text === null
				return (
					<div
						key={`${entry.timestamp}-${i}`}
						className={cn(
							'flex items-start gap-2 rounded-lg border-l-2 bg-muted/40 p-1.5',
							isError ? 'border-l-red-500/50' : 'border-l-blue-500/50'
						)}
					>
						<button
							type="button"
							onClick={() => setExpanded(entry)}
							className="shrink-0 cursor-pointer"
							aria-label="View frame"
						>
							<img
								src={entry.afterFrame}
								alt=""
								className="w-16 h-10 object-cover rounded border border-border"
							/>
						</button>
						<div className="flex-1 min-w-0">
							<div className="text-[10px] text-muted-foreground font-mono">
								[{fmtTimestamp(entry.timestamp, startedAt)}]
							</div>
							<div
								className={cn(
									'text-[11px]',
									isError ? 'text-destructive' : 'text-foreground/80'
								)}
							>
								{isError ? (
									<span className="flex items-start gap-1">
										<XCircle className="size-3 shrink-0 mt-0.5" />
										<span>{entry.error}</span>
									</span>
								) : (
									<span className="flex items-start gap-1">
										<Sparkles className="size-3 shrink-0 mt-0.5 text-blue-500" />
										<span>{entry.text}</span>
									</span>
								)}
							</div>
						</div>
					</div>
				)
			})}
			{expanded && <FrameModal entry={expanded} onClose={() => setExpanded(null)} />}
		</div>
	)
}
