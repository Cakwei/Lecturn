import assert from "node:assert/strict";
import test from "node:test";
import type { Lecture, TranscriptSegment } from "../../api/types.ts";
import {
	toMarkdownExport,
	toPlainTextExport,
	toSrtExport,
	toVttExport,
} from "../formatters.ts";

const sampleLecture: Lecture = {
	id: "lec-1",
	title: "Intro to ML",
	course: "CS 229",
	tags: ["ml"],
	original_filename: "intro.mp4",
	mime_type: "video/mp4",
	file_size_bytes: 1024,
	duration_ms: 120_000,
	status: "completed",
	error_message: null,
	language: "en",
	created_at: "2026-11-30T00:00:00Z",
	updated_at: "2026-11-30T00:00:00Z",
};

const sampleSegments: TranscriptSegment[] = [
	{
		id: 1,
		lecture_id: "lec-1",
		chunk_index: 0,
		start_ms: -50,
		end_ms: 3_661_045,
		text: "  Hello world  ",
		speaker: "Speaker 1",
		confidence: 0.98,
	},
	{
		id: 2,
		lecture_id: "lec-1",
		chunk_index: 0,
		start_ms: 3_662_000,
		end_ms: 3_665_500,
		text: "Next topic",
		speaker: null,
		confidence: 0.95,
	},
];

test("toSrtExport clamps negative timestamps and formats hours/millis", () => {
	const srt = toSrtExport(sampleSegments);
	assert.ok(srt.includes("1\n00:00:00,000 --> 01:01:01,045\nHello world"));
	assert.ok(srt.includes("2\n01:01:02,000 --> 01:01:05,500\nNext topic"));
});

test("toVttExport outputs WEBVTT header and dot millisecond separator", () => {
	const vtt = toVttExport(sampleSegments);
	assert.ok(vtt.startsWith("WEBVTT\n\n"));
	assert.ok(vtt.includes("00:00:00.000 --> 01:01:01.045"));
});

test("toMarkdownExport includes course, summary, and speaker labels", () => {
	const md = toMarkdownExport(sampleLecture, sampleSegments, "## Key Points");
	assert.ok(md.includes("# Intro to ML"));
	assert.ok(md.includes("- **Course:** CS 229"));
	assert.ok(md.includes("## Summary\n\n## Key Points"));
	assert.ok(md.includes("**Speaker 1:**   Hello world  "));
	assert.ok(md.includes("Next topic"));
});

test("toPlainTextExport handles empty segments cleanly", () => {
	assert.equal(toPlainTextExport([]), "");
});
