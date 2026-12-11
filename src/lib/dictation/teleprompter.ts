/**
 * Pure teleprompter & script-dictation helpers for both the in-app Dictation
 * page and the Dynamic Island notch window.
 */

export const DICTATION_SCRIPT_STORAGE_KEY = "lecturn.dictation_script_v1";
export const MAX_SCRIPT_CHARS = 100_000;
export const MIN_WPM = 80;
export const MAX_WPM = 260;
export const DEFAULT_WPM = 140;

export interface DictationSyncState {
	script: string;
	currentLineIndex: number;
	currentWordIndex: number;
	isDictating: boolean;
	wpm: number;
	detectedWpm: number | null;
	voiceFollow: boolean;
	captureProtected: boolean;
}

export type DictationControlAction =
	| { type: "toggle" }
	| { type: "prev" }
	| { type: "next" }
	| { type: "reset" }
	| { type: "set-line"; index: number };

export function clampWpm(wpm: number): number {
	if (!Number.isFinite(wpm)) return DEFAULT_WPM;
	return Math.min(MAX_WPM, Math.max(MIN_WPM, Math.round(wpm)));
}

export function countWords(text: string): number {
	const trimmed = text.trim();
	if (!trimmed) return 0;
	return trimmed.split(/\s+/).length;
}

/**
 * Splits a pasted script into concise speaking lines suitable for both
 * the full-page teleprompter and the compact Dynamic Notch readout.
 */
export function splitScriptLines(script: string): string[] {
	const normalized = script.replace(/\r\n?/g, "\n").trim();
	if (!normalized) return [];

	const lines: string[] = [];
	for (const rawParagraph of normalized.split(/\n+/)) {
		const para = rawParagraph.trim();
		if (!para) continue;
		if (para.length <= 110) {
			lines.push(para);
			continue;
		}
		// Split long paragraphs by sentence boundaries
		const sentences = para.split(/(?<=[.!?])\s+/);
		for (const sentence of sentences) {
			const s = sentence.trim();
			if (s) lines.push(s);
		}
	}
	return lines;
}

/**
 * Estimates how long (in ms) the teleprompter should stay on a given line
 * at the configured words-per-minute speed.
 */
export function estimateLineDurationMs(line: string, wpm: number): number {
	const safeWpm = clampWpm(wpm);
	const words = Math.max(1, countWords(line));
	const rawMs = Math.round((words / safeWpm) * 60_000);
	return Math.max(1200, rawMs);
}

/**
 * Estimates per-word dwell duration (ms) for smooth word-by-word pacing.
 */
export function estimateWordDurationMs(wpm: number): number {
	const safeWpm = clampWpm(wpm);
	return Math.max(180, Math.round(60_000 / safeWpm));
}

/**
 * Estimates total speaking duration in seconds for a script.
 */
export function estimateTotalSeconds(script: string, wpm: number): number {
	const safeWpm = clampWpm(wpm);
	const words = countWords(script);
	if (words === 0) return 0;
	return Math.max(1, Math.round((words / safeWpm) * 60));
}

function tokenizeWords(text: string): Set<string> {
	const tokens = text
		.toLowerCase()
		.replace(/[^a-z0-9\s]/g, " ")
		.split(/\s+/)
		.filter((w) => w.length >= 3);
	return new Set(tokens);
}

/**
 * Checks whether newly recognized speech matches an upcoming line (next 1-2 lines)
 * better than the current line, enabling voice-paced teleprompter advancement.
 */
export function matchSpokenTextToLineIndex(
	spoken: string,
	lines: string[],
	currentIndex: number,
): number {
	if (lines.length === 0) return 0;
	const clamped = Math.min(Math.max(0, currentIndex), lines.length - 1);
	const spokenTokens = tokenizeWords(spoken);
	if (spokenTokens.size === 0) return clamped;

	let bestIndex = clamped;
	let bestScore = 0;

	const maxLookahead = Math.min(lines.length - 1, clamped + 2);
	for (let i = clamped; i <= maxLookahead; i++) {
		const lineTokens = tokenizeWords(lines[i] ?? "");
		if (lineTokens.size === 0) continue;
		let overlap = 0;
		for (const tok of spokenTokens) {
			if (lineTokens.has(tok)) overlap += 1;
		}
		const score = overlap / lineTokens.size;
		// Prefer advancing if upcoming line has strong overlap (>= 0.35)
		if (score > bestScore && (i === clamped || score >= 0.35)) {
			bestScore = score;
			bestIndex = i;
		}
	}
	return bestIndex;
}

export function splitLineWords(line: string): string[] {
	const trimmed = line.trim();
	if (!trimmed) return [];
	return trimmed.split(/\s+/);
}

export function normalizeWord(word: string): string {
	return word.toLowerCase().replace(/[^a-z0-9']/g, "");
}

const HOMOPHONE_GROUPS: string[][] = [
	["to", "too", "two"],
	["for", "four"],
	["there", "their", "theyre", "they're"],
	["your", "youre", "you're"],
	["its", "it's"],
	["know", "no"],
	["write", "right"],
	["wear", "where"],
	["here", "hear"],
	["one", "won"],
	["by", "buy", "bye"],
];

const HOMOPHONE_CANONICAL = new Map<string, string>();
for (const group of HOMOPHONE_GROUPS) {
	const canonical = group[0] ?? "";
	for (const word of group) {
		HOMOPHONE_CANONICAL.set(word, canonical);
	}
}

function editDistance(a: string, b: string): number {
	const m = a.length;
	const n = b.length;
	const dp: number[] = Array.from({ length: n + 1 }, (_, j) => j);
	for (let i = 1; i <= m; i++) {
		let prev = dp[0] ?? 0;
		dp[0] = i;
		for (let j = 1; j <= n; j++) {
			const temp = dp[j] ?? 0;
			const cost = a[i - 1] === b[j - 1] ? 0 : 1;
			dp[j] = Math.min((dp[j] ?? 0) + 1, (dp[j - 1] ?? 0) + 1, prev + cost);
			prev = temp;
		}
	}
	return dp[n] ?? 0;
}

export function isFuzzyWordMatch(
	spokenNorm: string,
	targetNorm: string,
): boolean {
	if (!spokenNorm || !targetNorm) return false;
	if (spokenNorm === targetNorm) return true;

	const canonSpoken = HOMOPHONE_CANONICAL.get(spokenNorm);
	const canonTarget = HOMOPHONE_CANONICAL.get(targetNorm);
	if (canonSpoken && canonTarget && canonSpoken === canonTarget) {
		return true;
	}

	const maxLen = Math.max(spokenNorm.length, targetNorm.length);
	const minLen = Math.min(spokenNorm.length, targetNorm.length);
	if (minLen < 5) return false;

	const dist = editDistance(spokenNorm, targetNorm);
	if (maxLen <= 7) return dist <= 1;
	return dist <= 2;
}

/**
 * Downsamples Float32 PCM audio to 16kHz mono PCM16 WAV for fast local Whisper STT.
 */
export function encodePcm16Wav(
	samples: Float32Array,
	sourceSampleRate: number,
): Blob {
	const targetRate = 16_000;
	const safeRate =
		Number.isFinite(sourceSampleRate) && sourceSampleRate > 0
			? sourceSampleRate
			: targetRate;
	const ratio = safeRate / targetRate;
	const outLength = Math.max(1, Math.floor(samples.length / ratio));
	const pcmBytes = outLength * 2;
	const buffer = new ArrayBuffer(44 + pcmBytes);
	const view = new DataView(buffer);

	const writeAscii = (offset: number, text: string) => {
		for (let i = 0; i < text.length; i++) {
			view.setUint8(offset + i, text.charCodeAt(i));
		}
	};

	writeAscii(0, "RIFF");
	view.setUint32(4, 36 + pcmBytes, true);
	writeAscii(8, "WAVE");
	writeAscii(12, "fmt ");
	view.setUint32(16, 16, true); // PCM fmt chunk size
	view.setUint16(20, 1, true); // PCM format
	view.setUint16(22, 1, true); // mono
	view.setUint32(24, targetRate, true);
	view.setUint32(28, targetRate * 2, true); // byte rate
	view.setUint16(32, 2, true); // block align
	view.setUint16(34, 16, true); // bits per sample
	writeAscii(36, "data");
	view.setUint32(40, pcmBytes, true);

	// Remove DC offset and gently normalize quiet mic signals without amplifying background hiss
	let mean = 0;
	let peak = 0;
	for (let i = 0; i < samples.length; i++) {
		mean += samples[i] ?? 0;
	}
	mean /= Math.max(1, samples.length);
	for (let i = 0; i < samples.length; i++) {
		const centered = Math.abs((samples[i] ?? 0) - mean);
		if (centered > peak) peak = centered;
	}
	const gain = peak > 0.025 && peak < 0.7 ? Math.min(6, 0.7 / peak) : 1;

	let offset = 44;
	for (let i = 0; i < outLength; i++) {
		const srcIdx = Math.min(samples.length - 1, Math.floor(i * ratio));
		const centered = (samples[srcIdx] ?? 0) - mean;
		const clamped = Math.max(-1, Math.min(1, centered * gain));
		view.setInt16(
			offset,
			clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff,
			true,
		);
		offset += 2;
	}

	return new Blob([buffer], { type: "audio/wav" });
}

const SPOKEN_SEPARATOR_WORDS = new Set([
	"dot",
	"point",
	"underscore",
	"dash",
	"hyphen",
	"slash",
]);

/**
 * Splits a variable name, camelCase/snake_case identifier, or filename into
 * normalized speakable sub-tokens (e.g. "MediaPlayer.tsx" -> ["media", "player", "tsx"]).
 */
export function expandIdentifierTokens(rawWord: string): string[] {
	const cleaned = rawWord.replace(/^[^a-zA-Z0-9]+|[^a-zA-Z0-9]+$/g, "");
	if (!cleaned) return [];
	// Insert spaces at camelCase / PascalCase / acronym boundaries
	const spaced = cleaned
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
		.replace(/[._/\-:]+/g, " ");
	return spaced.split(/\s+/).map(normalizeWord).filter(Boolean);
}

/**
 * Extracts only technical identifiers, filenames, and acronyms from a script
 * for a compact Whisper vocabulary prompt (never includes normal prose).
 */
export function extractTechnicalVocabulary(
	script: string,
	maxChars = 180,
): string {
	const seen = new Set<string>();
	const terms: string[] = [];
	let totalLen = 0;

	for (const raw of script.split(/\s+/)) {
		const token = raw.replace(/^[^a-zA-Z0-9_/.-]+|[^a-zA-Z0-9_]+$/g, "");
		if (token.length < 3 || token.length > 48) continue;
		const isFilenameOrPath = /[a-zA-Z0-9][./][a-zA-Z0-9]/.test(token);
		const isSnakeOrKebab = /[a-zA-Z0-9][_-][a-zA-Z0-9]/.test(token);
		const isCamelCase = /[a-z][A-Z]/.test(token);
		const isAcronym = /^[A-Z]{3,10}$/.test(token);
		if (!isFilenameOrPath && !isSnakeOrKebab && !isCamelCase && !isAcronym) {
			continue;
		}
		const key = token.toLowerCase();
		if (seen.has(key)) continue;
		const addLen = token.length + (terms.length > 0 ? 2 : 0);
		if (totalLen + addLen > maxChars) break;
		seen.add(key);
		terms.push(token);
		totalLen += addLen;
	}

	return terms.join(", ");
}

function matchTargetAtTokenPos(
	spokenTokens: string[],
	tIdx: number,
	targetWord: string,
): number {
	const parts = expandIdentifierTokens(targetWord);
	if (parts.length === 0) return 1;

	const tok = spokenTokens[tIdx] ?? "";
	if (parts.length === 1) {
		return isFuzzyWordMatch(tok, parts[0] ?? "") ? 1 : 0;
	}

	// Allow matching the joined identifier (e.g. "useeffect" or "mediaplayer")
	const joinedAll = parts.join("");
	const joinedBase = parts.slice(0, -1).join("");
	if (
		isFuzzyWordMatch(tok, joinedAll) ||
		(joinedBase.length >= 4 && isFuzzyWordMatch(tok, joinedBase))
	) {
		return 1;
	}

	// Match spoken sub-tokens sequentially (skipping spoken separators like "dot", "underscore")
	let sPos = tIdx;
	let matchedParts = 0;
	for (let pIdx = 0; pIdx < parts.length && sPos < spokenTokens.length; ) {
		const sTok = spokenTokens[sPos] ?? "";
		if (SPOKEN_SEPARATOR_WORDS.has(sTok)) {
			sPos += 1;
			continue;
		}
		if (isFuzzyWordMatch(sTok, parts[pIdx] ?? "")) {
			matchedParts += 1;
			pIdx += 1;
			sPos += 1;
		} else {
			break;
		}
	}

	// Require at least 2 sub-tokens (or all sub-tokens if 2 total) to match a multi-part identifier
	const required = Math.min(2, parts.length);
	if (matchedParts >= required) {
		// Consume optional trailing extension / separator spoken right after base name
		while (
			sPos < spokenTokens.length &&
			SPOKEN_SEPARATOR_WORDS.has(spokenTokens[sPos] ?? "")
		) {
			sPos += 1;
		}
		return Math.max(1, sPos - tIdx);
	}

	return 0;
}

/**
 * Advances `currentWordIndex` sequentially through all words in `spoken`
 * (allowing +1 word lookahead per token if STT skipped a word, and expanding
 * camelCase/snake_case variables and filenames into speakable sub-tokens).
 * Returns the new word index (may equal `words.length` when the line finishes).
 */
export function advanceWordIndexFromSpeech(
	spoken: string,
	words: string[],
	currentWordIndex: number,
): number {
	if (words.length === 0) return 0;
	let cursor = Math.min(Math.max(0, currentWordIndex), words.length);
	if (cursor >= words.length) return words.length;

	const spokenTokens = spoken.split(/\s+/).map(normalizeWord).filter(Boolean);
	if (spokenTokens.length === 0) return cursor;

	for (let tIdx = 0; tIdx < spokenTokens.length && cursor < words.length; ) {
		const maxOffset = Math.min(1, words.length - 1 - cursor);
		let consumed = 0;
		for (let offset = 0; offset <= maxOffset; offset++) {
			const targetWord = words[cursor + offset] ?? "";
			const step = matchTargetAtTokenPos(spokenTokens, tIdx, targetWord);
			if (step > 0) {
				cursor += offset + 1;
				consumed = step;
				break;
			}
		}
		tIdx += consumed > 0 ? consumed : 1;
	}

	return cursor;
}

export interface KeyedWordToken {
	key: string;
	word: string;
	index: number;
}

export function keyWordTokens(line: string, prefix = "w"): KeyedWordToken[] {
	const words = splitLineWords(line);
	const seen = new Map<string, number>();
	return words.map((word, index) => {
		const count = (seen.get(word) ?? 0) + 1;
		seen.set(word, count);
		return { key: `${prefix}-${count}:${word}`, word, index };
	});
}

/**
 * Estimates live speaking rate (WPM) from a rolling window of matched word
 * timestamps. Returns null until at least 3 words span >= 1.5 seconds.
 */
export function computeLiveWpm(
	wordTimestampsMs: number[],
	nowMs = Date.now(),
	windowMs = 20_000,
): number | null {
	if (!Number.isFinite(nowMs) || !Number.isFinite(windowMs) || windowMs <= 0) {
		return null;
	}
	const cutoff = nowMs - windowMs;
	const recent = wordTimestampsMs.filter(
		(t) => Number.isFinite(t) && t >= cutoff && t <= nowMs,
	);
	if (recent.length < 3) return null;

	const first = recent[0];
	const last = recent[recent.length - 1];
	const elapsedMs = last - first;
	if (elapsedMs < 1500) return null;

	const wpm = Math.round(((recent.length - 1) / elapsedMs) * 60_000);
	return Math.min(320, Math.max(40, wpm));
}

export function loadDictationScript(): string {
	if (typeof window === "undefined") return "";
	try {
		const raw = window.localStorage.getItem(DICTATION_SCRIPT_STORAGE_KEY);
		return typeof raw === "string" ? raw.slice(0, MAX_SCRIPT_CHARS) : "";
	} catch {
		return "";
	}
}

export function saveDictationScript(script: string): void {
	if (typeof window === "undefined") return;
	try {
		window.localStorage.setItem(
			DICTATION_SCRIPT_STORAGE_KEY,
			script.slice(0, MAX_SCRIPT_CHARS),
		);
	} catch {
		// Ignore quota errors
	}
}
