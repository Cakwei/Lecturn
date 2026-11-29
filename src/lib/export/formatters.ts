import { formatTimestamp } from "#/lib/ai/windowing.ts";
import type { Lecture, TranscriptSegment } from "#/lib/api/types.ts";

function formatSrtTime(ms: number): string {
	const clamped = Math.max(0, Math.floor(ms));
	const hours = Math.floor(clamped / 3_600_000);
	const minutes = Math.floor((clamped % 3_600_000) / 60_000);
	const seconds = Math.floor((clamped % 60_000) / 1000);
	const millis = clamped % 1000;
	return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")},${String(millis).padStart(3, "0")}`;
}

function formatVttTime(ms: number): string {
	return formatSrtTime(ms).replace(",", ".");
}

export function toMarkdownExport(
	lecture: Lecture,
	segments: ReadonlyArray<TranscriptSegment>,
	summaryMarkdown?: string,
): string {
	const lines: string[] = [
		`# ${lecture.title}`,
		"",
		lecture.course ? `- **Course:** ${lecture.course}` : "",
		`- **File:** ${lecture.original_filename}`,
		"",
	].filter(Boolean);

	if (summaryMarkdown) {
		lines.push("## Summary", "", summaryMarkdown, "");
	}

	lines.push("## Transcript", "");
	for (const seg of segments) {
		const speaker = seg.speaker ? `**${seg.speaker}:** ` : "";
		lines.push(
			`- **[${formatTimestamp(seg.start_ms)}]** ${speaker}${seg.text}`,
		);
	}

	return lines.join("\n");
}

export function toSrtExport(
	segments: ReadonlyArray<TranscriptSegment>,
): string {
	return segments
		.map(
			(seg, idx) =>
				`${idx + 1}\n${formatSrtTime(seg.start_ms)} --> ${formatSrtTime(seg.end_ms)}\n${seg.text.trim()}`,
		)
		.join("\n\n");
}

export function toVttExport(
	segments: ReadonlyArray<TranscriptSegment>,
): string {
	const body = segments
		.map(
			(seg) =>
				`${formatVttTime(seg.start_ms)} --> ${formatVttTime(seg.end_ms)}\n${seg.text.trim()}`,
		)
		.join("\n\n");
	return `WEBVTT\n\n${body}`;
}

export function toPlainTextExport(
	segments: ReadonlyArray<TranscriptSegment>,
): string {
	return segments
		.map((seg) => `[${formatTimestamp(seg.start_ms)}] ${seg.text.trim()}`)
		.join("\n");
}

export function downloadTextFile(
	filename: string,
	content: string,
	mimeType: string = "text/plain;charset=utf-8",
): void {
	const blob = new Blob([content], { type: mimeType });
	const url = URL.createObjectURL(blob);
	const anchor = document.createElement("a");
	anchor.href = url;
	anchor.download = filename;
	anchor.click();
	setTimeout(() => URL.revokeObjectURL(url), 1000);
}
