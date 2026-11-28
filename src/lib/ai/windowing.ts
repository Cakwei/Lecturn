import type { TranscriptSegment } from "../api/types";

export interface TranscriptBlock {
	index: number;
	startMs: number;
	endMs: number;
	wordCount: number;
	formattedText: string;
}

export interface WindowingOptions {
	/** Target block duration in milliseconds (default: 18 minutes). */
	windowMs?: number;
	/** Maximum words per block before starting a new block (default: 3000). */
	maxWordsPerBlock?: number;
	/** Number of trailing segments to repeat as overlap in the next block (default: 2). */
	overlapSegments?: number;
}

/**
 * Format milliseconds into `HH:MM:SS` (or `MM:SS` when under 1 hour).
 */
export function formatTimestamp(ms: number): string {
	const totalSeconds = Math.max(0, Math.floor(ms / 1000));
	const hours = Math.floor(totalSeconds / 3600);
	const minutes = Math.floor((totalSeconds % 3600) / 60);
	const seconds = totalSeconds % 60;

	const mm = String(minutes).padStart(2, "0");
	const ss = String(seconds).padStart(2, "0");
	if (hours > 0) {
		return `${String(hours).padStart(2, "0")}:${mm}:${ss}`;
	}
	return `${mm}:${ss}`;
}

function countWords(text: string): number {
	const trimmed = text.trim();
	return trimmed ? trimmed.split(/\s+/).length : 0;
}

function formatSegmentLine(seg: TranscriptSegment): string {
	const speakerPrefix = seg.speaker ? `${seg.speaker}: ` : "";
	return `[${formatTimestamp(seg.start_ms)}] ${speakerPrefix}${seg.text.trim()}`;
}

/**
 * Group ordered transcript segments into time/word-bounded blocks for
 * hierarchical Map-Reduce summarization of 3+ hour lectures.
 */
export function groupSegmentsIntoBlocks(
	segments: ReadonlyArray<{
		start_ms: number;
		end_ms: number;
		text: string;
		speaker?: string | null;
	}>,
	options: WindowingOptions = {},
): TranscriptBlock[] {
	if (segments.length === 0) return [];

	const windowMs = options.windowMs ?? 18 * 60 * 1000;
	const maxWords = options.maxWordsPerBlock ?? 3000;
	const overlapCount = Math.max(0, options.overlapSegments ?? 2);

	const normalized = segments
		.filter((s) => s.text.trim().length > 0)
		.map((s) => ({
			startMs: s.start_ms,
			endMs: s.end_ms,
			text: s.text,
			speaker: s.speaker ?? null,
			words: countWords(s.text),
		}));

	if (normalized.length === 0) return [];

	const blocks: TranscriptBlock[] = [];
	let cursor = 0;
	let blockIndex = 0;

	while (cursor < normalized.length) {
		const blockStartMs = normalized[cursor].startMs;
		const lines: string[] = [];
		let wordCount = 0;
		let endMs = normalized[cursor].endMs;
		let i = cursor;

		while (i < normalized.length) {
			const seg = normalized[i];
			const exceedsTime = i > cursor && seg.endMs - blockStartMs > windowMs;
			const exceedsWords = i > cursor && wordCount + seg.words > maxWords;

			if (exceedsTime || exceedsWords) {
				break;
			}

			const speakerPrefix = seg.speaker ? `${seg.speaker}: ` : "";
			lines.push(
				`[${formatTimestamp(seg.startMs)}] ${speakerPrefix}${seg.text.trim()}`,
			);
			wordCount += seg.words;
			endMs = seg.endMs;
			i += 1;
		}

		blocks.push({
			index: blockIndex,
			startMs: blockStartMs,
			endMs,
			wordCount,
			formattedText: lines.join("\n"),
		});

		if (i >= normalized.length) {
			break;
		}

		// Step back by overlapCount segments (guaranteed to advance by at least 1)
		const nextCursor = Math.max(cursor + 1, i - overlapCount);
		cursor = nextCursor;
		blockIndex += 1;
	}

	return blocks;
}

export function formatFullTranscript(
	segments: ReadonlyArray<TranscriptSegment>,
): string {
	return segments
		.filter((s) => s.text.trim().length > 0)
		.map((s) => formatSegmentLine(s))
		.join("\n");
}
