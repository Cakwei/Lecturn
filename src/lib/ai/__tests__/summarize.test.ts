import assert from "node:assert/strict";
import test from "node:test";
import {
	type SummaryProgressEvent,
	summarizeLecture,
	type TextRunner,
} from "../summarize.ts";
import { formatTimestamp, groupSegmentsIntoBlocks } from "../windowing.ts";

test("formatTimestamp formats MM:SS under 1h and HH:MM:SS for 1h+", () => {
	assert.equal(formatTimestamp(0), "00:00");
	assert.equal(formatTimestamp(65_000), "01:05");
	assert.equal(formatTimestamp(3_661_000), "01:01:01");
});

test("groupSegmentsIntoBlocks splits 3.5 hour lecture into bounded blocks with overlap", () => {
	// 210 segments, 1 minute apart = 3.5 hours
	const segments = Array.from({ length: 210 }, (_, idx) => ({
		start_ms: idx * 60_000,
		end_ms: (idx + 1) * 60_000,
		text: `Topic segment ${idx} covering distributed consensus details.`,
	}));

	const blocks = groupSegmentsIntoBlocks(segments, {
		windowMs: 20 * 60_000,
		maxWordsPerBlock: 3000,
		overlapSegments: 2,
	});

	assert.ok(blocks.length >= 10);
	assert.equal(blocks[0].startMs, 0);
	assert.equal(blocks[blocks.length - 1].endMs, 210 * 60_000);
	assert.ok(blocks[1].startMs < blocks[0].endMs);
});

test("summarizeLecture runs map-reduce and streams reduce tokens for long lectures", async () => {
	const segments = Array.from({ length: 40 }, (_, idx) => ({
		start_ms: idx * 60_000,
		end_ms: (idx + 1) * 60_000,
		text: `Minute ${idx}: explanation of neural networks and backpropagation.`,
	}));

	const mapCalls: string[] = [];
	const reduceCalls: string[] = [];
	const streamedTokens: string[] = [];
	const progress: SummaryProgressEvent[] = [];

	const fakeRunner: TextRunner = {
		async complete(_system, user) {
			mapCalls.push(user);
			return `- Section note (${mapCalls.length})`;
		},
		async stream(_system, user, onToken) {
			reduceCalls.push(user);
			const tokens = ["# Final ", "Study Guide"];
			for (const t of tokens) {
				onToken(t);
			}
			return tokens.join("");
		},
	};

	const result = await summarizeLecture({
		lectureTitle: "Deep Learning 3hr",
		segments,
		preset: "academic_study_guide",
		windowing: { windowMs: 15 * 60_000, overlapSegments: 1 },
		runner: fakeRunner,
		onProgress: (ev) => progress.push(ev),
		onToken: (delta) => streamedTokens.push(delta),
	});

	assert.equal(result.modeUsed, "map-reduce");
	assert.ok(result.blockCount >= 2);
	assert.equal(mapCalls.length, result.blockCount);
	assert.equal(reduceCalls.length, 1);
	assert.equal(streamedTokens.join(""), "# Final Study Guide");
	assert.equal(result.markdown, "# Final Study Guide");
	assert.equal(progress[0].stage, "planning");
	assert.equal(progress[progress.length - 1].stage, "done");
});

test("summarizeLecture uses direct mode for short lectures", async () => {
	const segments = [
		{ start_ms: 0, end_ms: 10_000, text: "Quick intro to SQL indexes." },
	];

	const fakeRunner: TextRunner = {
		async complete() {
			return "# Executive Brief\n\n- SQL indexes speed up lookups.";
		},
		async stream() {
			throw new Error("Should not stream when onToken is omitted");
		},
	};

	const result = await summarizeLecture({
		lectureTitle: "SQL Short",
		segments,
		preset: "executive_brief",
		runner: fakeRunner,
	});

	assert.equal(result.modeUsed, "direct");
	assert.equal(result.blockCount, 1);
	assert.match(result.markdown, /Executive Brief/);
});
