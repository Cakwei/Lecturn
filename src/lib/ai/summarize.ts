import { lectureApi } from "../api/client.ts";
import {
	buildDirectPrompt,
	buildMapPrompt,
	buildReducePrompt,
	type SummaryPresetId,
} from "./prompts.ts";
import type { ProviderAdapterConfig } from "./providers.ts";
import {
	formatTimestamp,
	groupSegmentsIntoBlocks,
	type WindowingOptions,
} from "./windowing.ts";

export type SummarizationMode = "auto" | "map-reduce" | "direct";

export type SummaryProgressEvent =
	| { stage: "planning"; totalBlocks: number; mode: "map-reduce" | "direct" }
	| { stage: "mapping"; completedBlocks: number; totalBlocks: number }
	| { stage: "reducing" }
	| { stage: "done" };

export interface TextRunner {
	complete(system: string, user: string, signal?: AbortSignal): Promise<string>;
	stream(
		system: string,
		user: string,
		onToken: (delta: string) => void,
		signal?: AbortSignal,
	): Promise<string>;
}

export interface SummarizeLectureOptions {
	lectureTitle: string;
	segments: ReadonlyArray<{
		start_ms: number;
		end_ms: number;
		text: string;
		speaker?: string | null;
	}>;
	slides?: ReadonlyArray<{
		timestamp_ms: number;
		extracted_text: string;
	}>;
	preset?: SummaryPresetId;
	mode?: SummarizationMode;
	providerConfig?: ProviderAdapterConfig;
	windowing?: WindowingOptions;
	mapConcurrency?: number;
	signal?: AbortSignal;
	onProgress?: (event: SummaryProgressEvent) => void;
	onToken?: (delta: string) => void;
	/** Optional injectable runner for unit tests or custom server proxies. */
	runner?: TextRunner;
}

export interface SummarizeLectureResult {
	markdown: string;
	modeUsed: "map-reduce" | "direct";
	blockCount: number;
}

function createFastApiProxyRunner(config: ProviderAdapterConfig): TextRunner {
	return {
		async complete(system: string, user: string, signal?: AbortSignal) {
			return lectureApi.aiChatStream({
				provider: config.provider,
				model: config.model,
				apiKey: config.apiKey,
				ollamaHost: config.ollamaHost,
				system,
				messages: [{ role: "user", content: user }],
				signal,
			});
		},

		async stream(
			system: string,
			user: string,
			onToken: (delta: string) => void,
			signal?: AbortSignal,
		) {
			return lectureApi.aiChatStream({
				provider: config.provider,
				model: config.model,
				apiKey: config.apiKey,
				ollamaHost: config.ollamaHost,
				system,
				messages: [{ role: "user", content: user }],
				signal,
				onToken,
			});
		},
	};
}

async function runWithConcurrency<T, R>(
	items: ReadonlyArray<T>,
	limit: number,
	worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
	const results = new Array<R>(items.length);
	let nextIndex = 0;

	async function runWorker(): Promise<void> {
		while (nextIndex < items.length) {
			const current = nextIndex;
			nextIndex += 1;
			results[current] = await worker(items[current], current);
		}
	}

	const poolSize = Math.max(1, Math.min(limit, items.length));
	await Promise.all(Array.from({ length: poolSize }, () => runWorker()));
	return results;
}

/**
 * Summarize a lecture of any length (including 3+ hours) using hierarchical
 * Map-Reduce or single-pass Direct synthesis.
 */
export async function summarizeLecture(
	options: SummarizeLectureOptions,
): Promise<SummarizeLectureResult> {
	const preset: SummaryPresetId = options.preset ?? "academic_study_guide";
	const mergedSegments = [
		...options.segments,
		...(options.slides ?? [])
			.filter((s) => s.extracted_text.trim().length > 0)
			.map((s) => ({
				start_ms: s.timestamp_ms,
				end_ms: s.timestamp_ms,
				text: s.extracted_text.trim(),
				speaker: "[Slide]",
			})),
	].sort((a, b) => a.start_ms - b.start_ms);

	const blocks = groupSegmentsIntoBlocks(mergedSegments, options.windowing);

	if (blocks.length === 0) {
		throw new Error("Cannot summarize an empty transcript.");
	}

	const runner =
		options.runner ??
		(options.providerConfig
			? createFastApiProxyRunner(options.providerConfig)
			: undefined);
	if (!runner) {
		throw new Error("Either providerConfig or runner must be provided.");
	}

	const modeUsed: "map-reduce" | "direct" =
		options.mode === "direct"
			? "direct"
			: options.mode === "map-reduce"
				? "map-reduce"
				: blocks.length > 1
					? "map-reduce"
					: "direct";

	options.onProgress?.({
		stage: "planning",
		totalBlocks: blocks.length,
		mode: modeUsed,
	});

	if (modeUsed === "direct") {
		const transcriptText = options.segments
			.filter((s) => s.text.trim().length > 0)
			.map(
				(s) =>
					`[${formatTimestamp(s.start_ms)}] ${s.speaker ? `${s.speaker}: ` : ""}${s.text.trim()}`,
			)
			.join("\n");

		const prompt = buildDirectPrompt(
			options.lectureTitle,
			preset,
			transcriptText,
		);
		options.onProgress?.({ stage: "reducing" });
		const markdown = options.onToken
			? await runner.stream(
					prompt.system,
					prompt.user,
					options.onToken,
					options.signal,
				)
			: await runner.complete(prompt.system, prompt.user, options.signal);
		options.onProgress?.({ stage: "done" });
		return { markdown, modeUsed, blockCount: blocks.length };
	}

	// Hierarchical Map-Reduce for long (3+ hour) lectures
	let completedBlocks = 0;
	const concurrency = options.mapConcurrency ?? 2;

	const sectionNotes = await runWithConcurrency(
		blocks,
		concurrency,
		async (block) => {
			const mapPrompt = buildMapPrompt(
				options.lectureTitle,
				block,
				blocks.length,
			);
			const notes = await runner.complete(
				mapPrompt.system,
				mapPrompt.user,
				options.signal,
			);
			completedBlocks += 1;
			options.onProgress?.({
				stage: "mapping",
				completedBlocks,
				totalBlocks: blocks.length,
			});
			return {
				index: block.index,
				startMs: block.startMs,
				endMs: block.endMs,
				notes,
			};
		},
	);

	options.onProgress?.({ stage: "reducing" });
	const reducePrompt = buildReducePrompt(
		options.lectureTitle,
		preset,
		sectionNotes,
	);
	const markdown = options.onToken
		? await runner.stream(
				reducePrompt.system,
				reducePrompt.user,
				options.onToken,
				options.signal,
			)
		: await runner.complete(
				reducePrompt.system,
				reducePrompt.user,
				options.signal,
			);

	options.onProgress?.({ stage: "done" });
	return { markdown, modeUsed, blockCount: blocks.length };
}
