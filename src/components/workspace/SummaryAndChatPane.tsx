import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useStore } from "@tanstack/react-store";
import { BookOpen, MessageSquare, Send, Sparkles, Trash2 } from "lucide-react";
import type * as React from "react";
import { useMemo, useState } from "react";
import { Streamdown } from "streamdown";
import { Button } from "#/components/ui/button.tsx";
import { Input } from "#/components/ui/input.tsx";
import { SUMMARY_PRESETS, type SummaryPresetId } from "#/lib/ai/prompts.ts";
import {
	type SummaryProgressEvent,
	summarizeLecture,
} from "#/lib/ai/summarize.ts";
import {
	formatTimestamp,
	groupSegmentsIntoBlocks,
} from "#/lib/ai/windowing.ts";
import { lectureApi } from "#/lib/api/client.ts";
import type { Lecture } from "#/lib/api/types.ts";
import { requestSeekMs, workspaceStore } from "#/stores/workspace.ts";

function parseTimestampMs(raw: string): number | null {
	const parts = raw.split(":").map(Number);
	if (parts.some((n) => !Number.isFinite(n) || n < 0)) return null;
	if (parts.length === 2) return (parts[0] * 60 + parts[1]) * 1000;
	if (parts.length === 3) {
		return (parts[0] * 3600 + parts[1] * 60 + parts[2]) * 1000;
	}
	return null;
}

function linkifyTimestamps(markdown: string): string {
	return markdown.replace(
		/\[(\d{1,2}:\d{2}(?::\d{2})?)\](?!\()/g,
		(full, ts: string) => {
			const ms = parseTimestampMs(ts);
			return ms === null ? full : `[${ts}](#seek-${ms})`;
		},
	);
}

interface SummaryAndChatPaneProps {
	lecture: Lecture;
}

interface ChatTurn {
	id: string;
	role: "user" | "assistant";
	content: string;
}

export function SummaryAndChatPane({ lecture }: SummaryAndChatPaneProps) {
	const queryClient = useQueryClient();
	const aiSettings = useStore(workspaceStore, (s) => s.aiSettings);

	const [tab, setTab] = useState<"summary" | "chat">("summary");
	const [preset, setPreset] = useState<SummaryPresetId>("academic_study_guide");
	const [streamingMarkdown, setStreamingMarkdown] = useState("");
	const [progressLabel, setProgressLabel] = useState<string | null>(null);
	const [summaryError, setSummaryError] = useState<string | null>(null);

	const [chatInput, setChatInput] = useState("");
	const [chatHistory, setChatHistory] = useState<ChatTurn[]>([]);
	const [isAsking, setIsAsking] = useState(false);

	const markdownComponents = useMemo(
		() => ({
			a: ({
				href,
				children,
			}: React.AnchorHTMLAttributes<HTMLAnchorElement>) => {
				if (href?.startsWith("#seek-")) {
					const ms = Number(href.slice(6));
					if (Number.isFinite(ms)) {
						return (
							<button
								type="button"
								onClick={() => requestSeekMs(ms)}
								title="Jump to timestamp"
								className="inline-flex cursor-pointer items-center rounded bg-primary/15 px-1.5 py-0.5 align-baseline font-mono text-[11px] font-medium text-primary hover:bg-primary/25"
							>
								{children}
							</button>
						);
					}
				}
				const safeHref = (() => {
					if (!href) return undefined;
					try {
						const parsed = new URL(href, "https://lecturn.local");
						if (
							parsed.protocol === "https:" ||
							parsed.protocol === "http:" ||
							parsed.protocol === "mailto:"
						) {
							return href;
						}
					} catch {
						// Reject malformed URLs
					}
					return undefined;
				})();
				if (!safeHref) {
					return <span>{children}</span>;
				}
				return (
					<a href={safeHref} target="_blank" rel="noopener noreferrer">
						{children}
					</a>
				);
			},
		}),
		[],
	);

	const { data: segments = [] } = useQuery({
		queryKey: ["segments", lecture.id],
		queryFn: () => lectureApi.getSegments(lecture.id),
	});

	const { data: slides = [] } = useQuery({
		queryKey: ["slides", lecture.id],
		queryFn: () => lectureApi.listSlides(lecture.id),
	});

	const { data: summaries = [], isLoading: summariesLoading } = useQuery({
		queryKey: ["summaries", lecture.id],
		queryFn: () => lectureApi.listSummaries(lecture.id),
		staleTime: Number.POSITIVE_INFINITY,
	});

	const formatProgress = (ev: SummaryProgressEvent): string => {
		switch (ev.stage) {
			case "planning":
				return `Planning ${ev.totalBlocks} section${ev.totalBlocks === 1 ? "" : "s"} (${ev.mode})...`;
			case "mapping":
				return `Summarizing section ${ev.completedBlocks}/${ev.totalBlocks}...`;
			case "reducing":
				return "Synthesizing master summary...";
			case "done":
				return "Completed";
		}
	};

	const generateMutation = useMutation({
		mutationFn: async () => {
			setSummaryError(null);
			setStreamingMarkdown("");
			setProgressLabel("Starting...");

			const activeApiKey = aiSettings.apiKeys[aiSettings.provider] ?? "";
			const result = await summarizeLecture({
				lectureTitle: lecture.title,
				segments,
				slides,
				preset,
				providerConfig: {
					provider: aiSettings.provider,
					model: aiSettings.model,
					apiKey: activeApiKey,
					ollamaHost: aiSettings.ollamaHost,
				},
				onProgress: (ev) => setProgressLabel(formatProgress(ev)),
				onToken: (delta) => setStreamingMarkdown((prev) => prev + delta),
			});

			await lectureApi.saveSummary(lecture.id, {
				preset,
				model_name: `${aiSettings.provider}:${aiSettings.model}`,
				content_markdown: result.markdown,
			});
			return result.markdown;
		},
		onSuccess: async () => {
			setProgressLabel(null);
			setStreamingMarkdown("");
			await queryClient.invalidateQueries({
				queryKey: ["summaries", lecture.id],
			});
		},
		onError: (err) => {
			setProgressLabel(null);
			setSummaryError(
				err instanceof Error ? err.message : "Failed to generate summary",
			);
		},
	});

	const deleteSummaryMutation = useMutation({
		mutationFn: (summaryId: string) =>
			lectureApi.deleteSummary(lecture.id, summaryId),
		onSuccess: () => {
			void queryClient.invalidateQueries({
				queryKey: ["summaries", lecture.id],
			});
		},
	});

	const blocks = useMemo(
		() => groupSegmentsIntoBlocks(segments, { windowMs: 12 * 60_000 }),
		[segments],
	);

	const handleAskSubmit = async (e: React.FormEvent) => {
		e.preventDefault();
		const question = chatInput.trim();
		if (!question || isAsking || segments.length === 0) return;

		const userTurn: ChatTurn = {
			id: crypto.randomUUID(),
			role: "user",
			content: question,
		};
		const assistantId = crypto.randomUUID();

		setChatInput("");
		setChatHistory((prev) => [
			...prev,
			userTurn,
			{ id: assistantId, role: "assistant", content: "" },
		]);
		setIsAsking(true);

		try {
			// Retrieve top matching blocks by keyword overlap for 3+ hour lectures
			const terms = question
				.toLowerCase()
				.split(/\s+/)
				.filter((w) => w.length > 2);
			const ranked = [...blocks]
				.map((b) => {
					const lower = b.formattedText.toLowerCase();
					const score = terms.reduce(
						(acc, t) => acc + (lower.includes(t) ? 1 : 0),
						0,
					);
					return { block: b, score };
				})
				.sort((a, b) => b.score - a.score)
				.slice(0, 3)
				.map(
					({ block }) =>
						`[${formatTimestamp(block.startMs)} - ${formatTimestamp(block.endMs)}]\n${block.formattedText}`,
				)
				.join("\n\n");

			const activeApiKey = aiSettings.apiKeys[aiSettings.provider] ?? "";
			await lectureApi.aiChatStream({
				provider: aiSettings.provider,
				model: aiSettings.model,
				apiKey: activeApiKey,
				ollamaHost: aiSettings.ollamaHost,
				system:
					"You answer questions about a recorded lecture using the provided timestamped excerpts. Cite `[HH:MM:SS]` timestamps when referencing parts of the lecture.",
				messages: [
					{
						role: "user",
						content: `Lecture: "${lecture.title}"\n\nRelevant Excerpts:\n${ranked}\n\nQuestion: ${question}`,
					},
				],
				onToken: (delta) => {
					setChatHistory((prev) =>
						prev.map((m) =>
							m.id === assistantId ? { ...m, content: m.content + delta } : m,
						),
					);
				},
			});
		} catch (err) {
			const msg = err instanceof Error ? err.message : "Failed to answer";
			setChatHistory((prev) =>
				prev.map((m) =>
					m.id === assistantId ? { ...m, content: `Error: ${msg}` } : m,
				),
			);
		} finally {
			setIsAsking(false);
		}
	};

	const activeSummary = summaries[0];

	return (
		<aside
			aria-label="Summary and Q&A"
			className="flex h-full min-h-0 flex-col border-l border-border bg-card"
		>
			<div
				role="tablist"
				aria-label="Study tools"
				className="flex items-center gap-1 border-b border-border px-3 py-2"
			>
				<Button
					role="tab"
					aria-selected={tab === "summary"}
					variant={tab === "summary" ? "secondary" : "ghost"}
					size="sm"
					onClick={() => setTab("summary")}
				>
					<BookOpen className="size-3.5" />
					Summary
				</Button>
				<Button
					role="tab"
					aria-selected={tab === "chat"}
					variant={tab === "chat" ? "secondary" : "ghost"}
					size="sm"
					onClick={() => setTab("chat")}
				>
					<MessageSquare className="size-3.5" />
					Ask Lecture
				</Button>
			</div>

			{tab === "summary" ? (
				<div className="flex min-h-0 flex-1 flex-col">
					<div className="space-y-2 border-b border-border p-3">
						<div className="flex items-center gap-2">
							<select
								aria-label="Summary preset"
								value={preset}
								onChange={(e) => setPreset(e.target.value as SummaryPresetId)}
								className="h-8 flex-1 rounded-md border border-input bg-background px-2 text-xs"
							>
								{Object.values(SUMMARY_PRESETS).map((p) => (
									<option key={p.id} value={p.id}>
										{p.label}
									</option>
								))}
							</select>
							<Button
								size="sm"
								disabled={segments.length === 0 || generateMutation.isPending}
								onClick={() => generateMutation.mutate()}
							>
								<Sparkles className="size-3.5" />
								{generateMutation.isPending ? "Generating..." : "Summarize"}
							</Button>
						</div>

						{progressLabel && (
							<p className="text-xs text-muted-foreground">{progressLabel}</p>
						)}
						{summaryError && (
							<p className="text-xs text-destructive" role="alert">
								{summaryError}
							</p>
						)}
					</div>

					<div className="min-h-0 flex-1 overflow-y-auto p-4">
						{summariesLoading ? (
							<output
								className="block animate-pulse space-y-3"
								aria-label="Loading summary"
							>
								<div className="h-4 w-1/2 rounded bg-muted" />
								<div className="h-3 w-full rounded bg-muted" />
								<div className="h-3 w-5/6 rounded bg-muted" />
								<div className="h-3 w-2/3 rounded bg-muted" />
							</output>
						) : streamingMarkdown ? (
							<div className="prose prose-sm dark:prose-invert max-w-none">
								<Streamdown components={markdownComponents}>
									{linkifyTimestamps(streamingMarkdown)}
								</Streamdown>
							</div>
						) : activeSummary ? (
							<div className="space-y-3">
								<div className="flex items-center justify-between text-xs text-muted-foreground">
									<span>
										{SUMMARY_PRESETS[activeSummary.preset as SummaryPresetId]
											?.label ?? activeSummary.preset}{" "}
										• {activeSummary.model_name}
									</span>
									<Button
										variant="ghost"
										size="icon-xs"
										aria-label="Delete summary"
										onClick={() =>
											deleteSummaryMutation.mutate(activeSummary.id)
										}
									>
										<Trash2 className="size-3.5" />
									</Button>
								</div>
								<div className="prose prose-sm dark:prose-invert max-w-none">
									<Streamdown components={markdownComponents}>
										{linkifyTimestamps(activeSummary.content_markdown)}
									</Streamdown>
								</div>
							</div>
						) : (
							<p className="py-8 text-center text-xs text-muted-foreground">
								{segments.length === 0
									? "Transcribe the lecture first to generate a study guide."
									: "Choose a preset and click Summarize to run hierarchical Map-Reduce synthesis."}
							</p>
						)}
					</div>
				</div>
			) : (
				<div className="flex min-h-0 flex-1 flex-col">
					<div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4">
						{chatHistory.length === 0 ? (
							<p className="py-8 text-center text-xs text-muted-foreground">
								Ask any question about "{lecture.title}". Answers cite relevant
								timestamps.
							</p>
						) : (
							chatHistory.map((turn) => (
								<div
									key={turn.id}
									className={`rounded-lg px-3 py-2 text-sm ${
										turn.role === "user"
											? "ml-6 bg-primary text-primary-foreground"
											: "mr-4 bg-muted text-foreground"
									}`}
								>
									{turn.role === "assistant" ? (
										<div className="prose prose-sm dark:prose-invert max-w-none">
											<Streamdown components={markdownComponents}>
												{linkifyTimestamps(turn.content || "...")}
											</Streamdown>
										</div>
									) : (
										turn.content
									)}
								</div>
							))
						)}
					</div>

					<form
						onSubmit={handleAskSubmit}
						className="flex items-center gap-2 border-t border-border p-3"
					>
						<Input
							aria-label="Ask a question about this lecture"
							value={chatInput}
							onChange={(e) => setChatInput(e.target.value)}
							placeholder={
								segments.length === 0
									? "Transcribe lecture first..."
									: "Ask a question about this lecture..."
							}
							disabled={segments.length === 0 || isAsking}
							className="h-9 text-xs"
						/>
						<Button
							type="submit"
							size="icon-sm"
							disabled={!chatInput.trim() || segments.length === 0 || isAsking}
							aria-label="Send question"
						>
							<Send className="size-3.5" />
						</Button>
					</form>
				</div>
			)}
		</aside>
	);
}
