import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useStore } from "@tanstack/react-store";
import {
	AlertTriangle,
	Check,
	Download,
	Pause,
	Pencil,
	Play,
	RefreshCw,
	Search,
	X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "#/components/ui/button.tsx";
import { Input } from "#/components/ui/input.tsx";
import { Textarea } from "#/components/ui/textarea.tsx";
import { ExportDialog } from "#/components/workspace/ExportDialog.tsx";
import { formatTimestamp } from "#/lib/ai/windowing.ts";
import { lectureApi } from "#/lib/api/client.ts";
import type { Lecture, TranscriptSegment } from "#/lib/api/types.ts";
import { platformAdapter } from "#/lib/platform/adapter.ts";
import { requestSeekMs, workspaceStore } from "#/stores/workspace.ts";

interface TranscriptViewerProps {
	lecture: Lecture;
	latestSummaryMarkdown?: string;
	onOpenSettings?: () => void;
}

export function TranscriptViewer({
	lecture,
	latestSummaryMarkdown,
	onOpenSettings,
}: TranscriptViewerProps) {
	const queryClient = useQueryClient();
	const currentTimeMs = useStore(workspaceStore, (s) => s.currentTimeMs);
	const autoScroll = useStore(workspaceStore, (s) => s.autoScroll);
	const [searchQuery, setSearchQuery] = useState("");
	const [visibleCount, setVisibleCount] = useState(150);
	const [exportOpen, setExportOpen] = useState(false);
	const [ffmpegMissing, setFfmpegMissing] = useState(false);
	const [checkingFfmpeg, setCheckingFfmpeg] = useState(false);
	const [editingSegId, setEditingSegId] = useState<number | null>(null);
	const [editingText, setEditingText] = useState("");
	const activeRef = useRef<HTMLDivElement>(null);
	const loadMoreRef = useRef<HTMLDivElement>(null);
	const searchInputRef = useRef<HTMLInputElement>(null);

	useEffect(() => {
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey) return;
			if (document.querySelector("dialog[open]")) return;
			const target = e.target as HTMLElement | null;
			if (
				target &&
				(target.tagName === "INPUT" ||
					target.tagName === "TEXTAREA" ||
					target.tagName === "SELECT" ||
					target.isContentEditable)
			) {
				return;
			}
			e.preventDefault();
			searchInputRef.current?.focus();
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, []);

	const { data: segments = [], isLoading: segmentsLoading } = useQuery({
		queryKey: ["segments", lecture.id],
		queryFn: () => lectureApi.getSegments(lecture.id),
		staleTime:
			lecture.status === "completed" ? Number.POSITIVE_INFINITY : 30_000,
	});

	const { data: progress } = useQuery({
		queryKey: ["progress", lecture.id],
		queryFn: () => lectureApi.getTranscriptionProgress(lecture.id),
		refetchInterval: (q) => {
			const status = q.state.data?.status ?? lecture.status;
			return status === "chunking" || status === "transcribing" ? 4000 : false;
		},
	});

	// Subscribe to live SSE transcription events when active
	useEffect(() => {
		const status = progress?.status ?? lecture.status;
		if (status !== "chunking" && status !== "transcribing") return;

		return lectureApi.subscribeLectureEvents(lecture.id, (ev) => {
			if (ev.type === "chunk_done") {
				void queryClient.invalidateQueries({
					queryKey: ["segments", lecture.id],
				});
				void queryClient.invalidateQueries({
					queryKey: ["progress", lecture.id],
				});
			} else if (
				ev.type === "completed" ||
				ev.type === "paused" ||
				ev.type === "error"
			) {
				void queryClient.invalidateQueries({ queryKey: ["lectures"] });
				void queryClient.invalidateQueries({
					queryKey: ["segments", lecture.id],
				});
				void queryClient.invalidateQueries({
					queryKey: ["progress", lecture.id],
				});
			}
		});
	}, [lecture.id, lecture.status, progress?.status, queryClient]);

	// Keep the sidebar lecture list in sync if polling detects completion before/without SSE
	useEffect(() => {
		const pStatus = progress?.status;
		if (
			pStatus &&
			pStatus !== lecture.status &&
			(pStatus === "completed" || pStatus === "paused" || pStatus === "failed")
		) {
			void queryClient.invalidateQueries({ queryKey: ["lectures"] });
			void queryClient.invalidateQueries({
				queryKey: ["segments", lecture.id],
			});
		}
	}, [lecture.id, lecture.status, progress?.status, queryClient]);

	const startMutation = useMutation({
		mutationFn: () => lectureApi.startTranscription(lecture.id),
		onMutate: () => {
			queryClient.setQueryData<Lecture[]>(["lectures"], (prev) =>
				prev?.map((l) =>
					l.id === lecture.id
						? { ...l, status: "transcribing", error_message: null }
						: l,
				),
			);
			queryClient.setQueryData(
				["progress", lecture.id],
				(prev: Record<string, unknown> | undefined) => ({
					...(prev ?? {
						lecture_id: lecture.id,
						total_chunks: 0,
						completed_chunks: 0,
						failed_chunks: 0,
						percent: 0,
					}),
					status: "transcribing",
					error_message: null,
				}),
			);
		},
		onSuccess: (progressData) => {
			queryClient.setQueryData(["progress", lecture.id], progressData);
			queryClient.setQueryData<Lecture[]>(["lectures"], (prev) =>
				prev?.map((l) =>
					l.id === lecture.id ? { ...l, status: progressData.status } : l,
				),
			);
			void queryClient.invalidateQueries({
				queryKey: ["progress", lecture.id],
			});
			void queryClient.invalidateQueries({ queryKey: ["lectures"] });
		},
		onError: () => {
			void queryClient.invalidateQueries({
				queryKey: ["progress", lecture.id],
			});
			void queryClient.invalidateQueries({ queryKey: ["lectures"] });
		},
	});

	const pauseMutation = useMutation({
		mutationFn: () => lectureApi.pauseTranscription(lecture.id),
		onSuccess: () => {
			void queryClient.invalidateQueries({
				queryKey: ["progress", lecture.id],
			});
		},
	});

	const editSegmentMutation = useMutation({
		mutationFn: (vars: { segmentId: number; text: string }) =>
			lectureApi.updateSegment(lecture.id, vars.segmentId, vars.text),
		onSuccess: (updated) => {
			queryClient.setQueryData<TranscriptSegment[]>(
				["segments", lecture.id],
				(prev) => prev?.map((s) => (s.id === updated.id ? updated : s)),
			);
			setEditingSegId(null);
			setEditingText("");
		},
	});

	const startEditingSegment = (seg: TranscriptSegment) => {
		setEditingSegId(seg.id);
		setEditingText(seg.text);
	};

	const saveEditingSegment = () => {
		if (editingSegId === null) return;
		const trimmed = editingText.trim();
		if (!trimmed) return;
		editSegmentMutation.mutate({ segmentId: editingSegId, text: trimmed });
	};

	const handleStartTranscription = async () => {
		setFfmpegMissing(false);
		setCheckingFfmpeg(true);
		try {
			const localPath = await platformAdapter.checkFfmpegInstalled();
			if (!localPath) {
				const caps = await queryClient.fetchQuery({
					queryKey: ["capabilities", lectureApi.getBaseUrl()],
					queryFn: () => lectureApi.capabilities(),
					staleTime: 0,
				});
				if (!caps.ffmpeg_available) {
					setFfmpegMissing(true);
					return;
				}
			}
		} catch {
			// If capabilities check fails, let startMutation surface backend error
		} finally {
			setCheckingFfmpeg(false);
		}
		startMutation.mutate();
	};

	const activeSegmentId = useMemo(() => {
		for (const seg of segments) {
			if (currentTimeMs >= seg.start_ms && currentTimeMs <= seg.end_ms) {
				return seg.id;
			}
		}
		return null;
	}, [segments, currentTimeMs]);

	useEffect(() => {
		if (autoScroll && activeSegmentId !== null && activeRef.current) {
			activeRef.current.scrollIntoView({
				block: "nearest",
				behavior: "smooth",
			});
		}
	}, [activeSegmentId, autoScroll]);

	const filteredSegments = useMemo(() => {
		const q = searchQuery.trim().toLowerCase();
		if (!q) return segments;
		return segments.filter((s) => s.text.toLowerCase().includes(q));
	}, [segments, searchQuery]);

	const visibleSegments = useMemo(
		() => filteredSegments.slice(0, visibleCount),
		[filteredSegments, visibleCount],
	);

	// Incrementally reveal more segments as user scrolls near the bottom
	useEffect(() => {
		const sentinel = loadMoreRef.current;
		if (!sentinel || visibleCount >= filteredSegments.length) return;
		const observer = new IntersectionObserver(
			(entries) => {
				if (entries[0]?.isIntersecting) {
					setVisibleCount((c) => Math.min(filteredSegments.length, c + 150));
				}
			},
			{ rootMargin: "200px" },
		);
		observer.observe(sentinel);
		return () => observer.disconnect();
	}, [visibleCount, filteredSegments.length]);

	const effectiveStatus = progress?.status ?? lecture.status;
	const isRunning =
		effectiveStatus === "chunking" || effectiveStatus === "transcribing";

	return (
		<div className="flex min-h-0 flex-1 flex-col">
			{/* Transcription & Search Toolbar */}
			<div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-2.5">
				<div className="flex items-center gap-2">
					{isRunning ? (
						<Button
							size="sm"
							variant="outline"
							onClick={() => pauseMutation.mutate()}
							disabled={pauseMutation.isPending}
						>
							<Pause className="size-3.5" />
							Pause
						</Button>
					) : (
						<Button
							size="sm"
							onClick={() => void handleStartTranscription()}
							disabled={startMutation.isPending || checkingFfmpeg}
						>
							{effectiveStatus === "paused" ? (
								<RefreshCw className="size-3.5" />
							) : (
								<Play className="size-3.5" />
							)}
							{effectiveStatus === "paused"
								? "Resume Transcription"
								: effectiveStatus === "completed"
									? "Re-transcribe"
									: "Start Transcription"}
						</Button>
					)}

					{progress && progress.total_chunks > 0 && (
						<span className="text-xs text-muted-foreground">
							{progress.completed_chunks}/{progress.total_chunks} chunks (
							{progress.percent}%)
						</span>
					)}
				</div>

				{ffmpegMissing && (
					<div
						role="alert"
						className="flex w-full items-center justify-between gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300"
					>
						<span className="inline-flex items-center gap-1.5">
							<AlertTriangle className="size-3.5 shrink-0" />
							FFmpeg is required to process audio/video before transcribing.
						</span>
						<div className="flex items-center gap-1.5">
							{onOpenSettings && (
								<Button
									size="xs"
									variant="outline"
									onClick={() => {
										setFfmpegMissing(false);
										onOpenSettings();
									}}
								>
									Install FFmpeg
								</Button>
							)}
							<Button
								size="xs"
								variant="ghost"
								onClick={() => setFfmpegMissing(false)}
							>
								Dismiss
							</Button>
						</div>
					</div>
				)}

				<div className="flex items-center gap-2">
					<div className="relative w-48 sm:w-56">
						<Search className="pointer-events-none absolute top-2 left-2.5 size-3.5 text-muted-foreground" />
						<Input
							ref={searchInputRef}
							type="search"
							placeholder="Search transcript ( / )..."
							value={searchQuery}
							onChange={(e) => setSearchQuery(e.target.value)}
							className="h-8 pl-8 text-xs"
						/>
					</div>

					<Button
						variant="ghost"
						size="xs"
						onClick={() =>
							workspaceStore.setState((prev) => ({
								...prev,
								autoScroll: !prev.autoScroll,
							}))
						}
					>
						Auto-scroll: {autoScroll ? "On" : "Off"}
					</Button>

					{segments.length > 0 && (
						<Button
							variant="outline"
							size="sm"
							onClick={() => setExportOpen(true)}
							title="Export Markdown, SRT, VTT, or TXT"
						>
							<Download className="size-3" />
							Export...
						</Button>
					)}
				</div>
			</div>

			{effectiveStatus === "failed" && lecture.error_message && (
				<div
					className="border-b border-destructive/30 bg-destructive/10 px-4 py-2 text-xs text-destructive"
					role="alert"
				>
					Transcription error: {lecture.error_message}
				</div>
			)}

			{/* Segment List */}
			<div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
				{segmentsLoading ? (
					<output className="block space-y-3" aria-label="Loading transcript">
						{[0, 1, 2, 3, 4, 5].map((i) => (
							<div key={i} className="flex animate-pulse items-start gap-3">
								<div className="h-4 w-12 shrink-0 rounded bg-muted" />
								<div className="h-4 flex-1 rounded bg-muted" />
							</div>
						))}
					</output>
				) : filteredSegments.length === 0 ? (
					<p className="py-8 text-center text-sm text-muted-foreground">
						{segments.length === 0
							? "No transcript yet. Click Start Transcription above."
							: "No segments match your search."}
					</p>
				) : (
					<div className="space-y-1.5">
						{searchQuery.trim() && (
							<p className="mb-2 text-xs text-muted-foreground">
								{filteredSegments.length} matching segment
								{filteredSegments.length === 1 ? "" : "s"}
							</p>
						)}
						{visibleSegments.map((seg: TranscriptSegment, idx: number) => {
							const isActive = seg.id === activeSegmentId;
							const isEditing = editingSegId === seg.id;
							// Defer layout/paint only for off-screen segments (index >= 25)
							const deferredClass =
								idx >= 25 ? "transcript-segment-deferred" : "";
							return (
								<div
									key={seg.id}
									ref={isActive ? activeRef : undefined}
									className={`group flex w-full items-start gap-3 rounded-md px-2.5 py-1.5 text-left transition-colors ${deferredClass} ${
										isActive
											? "bg-primary/10 ring-1 ring-primary/30"
											: "hover:bg-muted/60"
									}`}
								>
									<button
										type="button"
										onClick={() => requestSeekMs(seg.start_ms)}
										className="mt-0.5 shrink-0 cursor-pointer font-mono text-xs text-primary hover:underline"
										title="Jump to timestamp"
									>
										{formatTimestamp(seg.start_ms)}
									</button>

									{isEditing ? (
										<div className="flex min-w-0 flex-1 flex-col gap-1.5">
											<Textarea
												value={editingText}
												onChange={(e) => setEditingText(e.target.value)}
												onKeyDown={(e) => {
													if (e.key === "Enter" && !e.shiftKey) {
														e.preventDefault();
														saveEditingSegment();
													} else if (e.key === "Escape") {
														setEditingSegId(null);
														setEditingText("");
													}
												}}
												rows={2}
												autoFocus
												className="min-h-14 text-sm"
											/>
											<div className="flex items-center gap-1.5">
												<Button
													size="xs"
													onClick={saveEditingSegment}
													disabled={
														editSegmentMutation.isPending || !editingText.trim()
													}
												>
													<Check className="size-3" />
													Save
												</Button>
												<Button
													size="xs"
													variant="ghost"
													onClick={() => {
														setEditingSegId(null);
														setEditingText("");
													}}
												>
													<X className="size-3" />
													Cancel
												</Button>
											</div>
										</div>
									) : (
										<>
											<button
												type="button"
												onClick={() => requestSeekMs(seg.start_ms)}
												onDoubleClick={() => startEditingSegment(seg)}
												title="Click to seek • Double-click to edit"
												className="min-w-0 flex-1 text-left text-sm leading-relaxed text-foreground"
											>
												{seg.speaker ? (
													<strong className="mr-1.5 font-semibold">
														{seg.speaker}:
													</strong>
												) : null}
												{seg.text}
											</button>
											<Button
												type="button"
												variant="ghost"
												size="icon-xs"
												aria-label="Edit segment"
												title="Edit segment"
												onClick={() => startEditingSegment(seg)}
												className="opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
											>
												<Pencil className="size-3 text-muted-foreground" />
											</Button>
										</>
									)}
								</div>
							);
						})}
						{visibleCount < filteredSegments.length && (
							<div
								ref={loadMoreRef}
								className="py-3 text-center text-xs text-muted-foreground"
							>
								Loading more segments ({visibleCount}/{filteredSegments.length}
								)...
							</div>
						)}
					</div>
				)}
			</div>

			<ExportDialog
				open={exportOpen}
				lecture={lecture}
				segments={segments}
				latestSummaryMarkdown={latestSummaryMarkdown}
				onClose={() => setExportOpen(false)}
			/>
		</div>
	);
}
