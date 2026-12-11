import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	advanceWordIndexFromSpeech,
	clampWpm,
	computeLiveWpm,
	countWords,
	DEFAULT_WPM,
	encodePcm16Wav,
	estimateLineDurationMs,
	estimateTotalSeconds,
	estimateWordDurationMs,
	expandIdentifierTokens,
	extractTechnicalVocabulary,
	isFuzzyWordMatch,
	MAX_WPM,
	MIN_WPM,
	matchSpokenTextToLineIndex,
	splitLineWords,
	splitScriptLines,
} from "../teleprompter.ts";

describe("Dictation & Teleprompter helpers", () => {
	it("splits short lines by newline and long paragraphs by sentence", () => {
		const script = [
			"Welcome everyone to today's lecture.",
			"In this first section we will cover gradient descent in full detail so you understand every step. Next we will examine momentum and Adam optimization.",
		].join("\n");

		const lines = splitScriptLines(script);
		assert.deepEqual(lines, [
			"Welcome everyone to today's lecture.",
			"In this first section we will cover gradient descent in full detail so you understand every step.",
			"Next we will examine momentum and Adam optimization.",
		]);
	});

	it("clamps WPM and computes duration estimates safely", () => {
		assert.equal(clampWpm(10), MIN_WPM);
		assert.equal(clampWpm(500), MAX_WPM);
		assert.equal(clampWpm(Number.NaN), DEFAULT_WPM);

		assert.equal(countWords("one two   three"), 3);
		assert.equal(estimateTotalSeconds("", 140), 0);
		assert.ok(estimateLineDurationMs("Hi", 260) >= 1200);
		assert.equal(estimateLineDurationMs("a ".repeat(140), 140), 60_000);
		assert.equal(estimateWordDurationMs(120), 500);
		assert.ok(estimateWordDurationMs(300) >= 180);
	});

	it("advances line index when spoken text matches upcoming line", () => {
		const lines = [
			"First we initialize the model weights randomly.",
			"Second we compute the cross entropy loss across the batch.",
			"Third we backpropagate gradients through each layer.",
		];
		assert.equal(
			matchSpokenTextToLineIndex("compute the cross entropy loss", lines, 0),
			1,
		);
		// Unrelated noise keeps current index
		assert.equal(matchSpokenTextToLineIndex("um uh okay", lines, 0), 0);
	});

	it("waits for spoken target word before advancing word index", () => {
		const words = splitLineWords("Today we will study gradient descent.");
		// Unrelated words do not advance
		assert.equal(advanceWordIndexFromSpeech("hello world", words, 0), 0);
		// Speaking the current word advances to index 1
		assert.equal(advanceWordIndexFromSpeech("today", words, 0), 1);
		// Speaking a fast multi-word burst advances sequentially through all matched words
		assert.equal(
			advanceWordIndexFromSpeech("we will study gradient", words, 1),
			5,
		);
		// Speaking the next word when STT skipped one word still recovers (+1 lookahead)
		assert.equal(advanceWordIndexFromSpeech("will", words, 1), 3);
		// Speaking the final word reaches words.length (line complete)
		assert.equal(advanceWordIndexFromSpeech("descent", words, 5), 6);
	});

	it("computes live WPM from rolling word timestamps", () => {
		const now = 100_000;
		// Fewer than 3 words -> null
		assert.equal(computeLiveWpm([98_000, 99_000], now), null);
		// 11 words over 5 seconds -> 10 intervals / 5s * 60 = 120 WPM
		const stamps = Array.from({ length: 11 }, (_, i) => 95_000 + i * 500);
		assert.equal(computeLiveWpm(stamps, now), 120);
		// Ignores stale timestamps outside window
		assert.equal(
			computeLiveWpm([10_000, 11_000, 12_000, 98_000, 99_000], now, 20_000),
			null,
		);
	});

	it("checks word similarity via Levenshtein distance and homophones", () => {
		assert.equal(isFuzzyWordMatch("descent", "descend"), true);
		assert.equal(isFuzzyWordMatch("two", "to"), true);
		assert.equal(isFuzzyWordMatch("banana", "gradient"), false);
	});

	it("matches spoken camelCase variables and filenames accurately", () => {
		assert.deepEqual(expandIdentifierTokens("MediaPlayer.tsx"), [
			"media",
			"player",
			"tsx",
		]);
		assert.deepEqual(expandIdentifierTokens("stage_pyc.py"), [
			"stage",
			"pyc",
			"py",
		]);

		const words = splitLineWords(
			"Open MediaPlayer.tsx and update useEffect in stage_pyc.py now.",
		);
		// Speaking natural English for filenames & camelCase variables advances cleanly
		assert.equal(
			advanceWordIndexFromSpeech(
				"open media player dot tsx and update use effect in stage underscore pyc dot py",
				words,
				0,
			),
			7,
		);

		const vocab = extractTechnicalVocabulary(
			"Open MediaPlayer.tsx and update useEffect in stage_pyc.py for API.",
		);
		assert.equal(vocab, "MediaPlayer.tsx, useEffect, stage_pyc.py, API");
	});

	it("encodes 16kHz mono PCM16 WAV blobs cleanly", async () => {
		const samples = new Float32Array(4800).fill(0.1);
		const wav = encodePcm16Wav(samples, 48_000);
		assert.equal(wav.type, "audio/wav");
		// 4800 samples at 48kHz -> 1600 samples at 16kHz -> 44 + 3200 = 3244 bytes
		assert.equal(wav.size, 3244);
		const header = new TextDecoder().decode(
			(await wav.arrayBuffer()).slice(0, 4),
		);
		assert.equal(header, "RIFF");
	});
});
