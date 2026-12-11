import {
	ChevronLeft,
	ChevronRight,
	EyeOff,
	Mic,
	Pause,
	Play,
	RotateCcw,
	ShieldCheck,
	Sparkles,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "#/components/ui/button.tsx";
import { Label } from "#/components/ui/label.tsx";
import { Switch } from "#/components/ui/switch.tsx";
import { lectureApi } from "#/lib/api/client.ts";
import {
	advanceWordIndexFromSpeech,
	clampWpm,
	computeLiveWpm,
	countWords,
	DEFAULT_WPM,
	type DictationControlAction,
	encodePcm16Wav,
	estimateTotalSeconds,
	estimateWordDurationMs,
	extractTechnicalVocabulary,
	keyWordTokens,
	loadDictationScript,
	MAX_WPM,
	MIN_WPM,
	matchSpokenTextToLineIndex,
	saveDictationScript,
	splitLineWords,
	splitScriptLines,
} from "#/lib/dictation/teleprompter.ts";
import { platformAdapter } from "#/lib/platform/adapter.ts";

interface SpeechRecognitionAlternativeLike {
	transcript: string;
}

interface SpeechRecognitionResultLike {
	isFinal: boolean;
	0: SpeechRecognitionAlternativeLike;
}

interface SpeechRecognitionEventLike {
	resultIndex: number;
	results: ArrayLike<SpeechRecognitionResultLike>;
}

interface SpeechRecognitionErrorEventLike {
	error?: string;
}

interface SpeechRecognitionLike {
	continuous: boolean;
	interimResults: boolean;
	lang: string;
	onresult: ((ev: SpeechRecognitionEventLike) => void) | null;
	onerror: ((ev: SpeechRecognitionErrorEventLike) => void) | null;
	onend: (() => void) | null;
	start(): void;
	stop(): void;
}

function createSpeechRecognition(): SpeechRecognitionLike | null {
	if (typeof window === "undefined") return null;
	const win = window as unknown as {
		SpeechRecognition?: new () => SpeechRecognitionLike;
		webkitSpeechRecognition?: new () => SpeechRecognitionLike;
	};
	const Ctor = win.SpeechRecognition || win.webkitSpeechRecognition;
	if (!Ctor) return null;
	try {
		return new Ctor();
	} catch {
		return null;
	}
}

export function DictationView() {
	const [script, setScript] = useState<string>(loadDictationScript);
	const [currentLineIndex, setCurrentLineIndex] = useState(0);
	const [currentWordIndex, setCurrentWordIndex] = useState(0);
	const [isDictating, setIsDictating] = useState(false);
	const [wpm, setWpm] = useState(DEFAULT_WPM);
	const [detectedWpm, setDetectedWpm] = useState<number | null>(null);
	const [voiceSync, setVoiceSync] = useState(true);
	const [speechSupported] = useState(() => createSpeechRecognition() !== null);
	const [sttUnavailableReason, setSttUnavailableReason] = useState<
		string | null
	>(null);
	const [micUnavailable, setMicUnavailable] = useState(false);
	const [localSttActive, setLocalSttActive] = useState(false);
	const [localSttUnavailable, setLocalSttUnavailable] = useState(false);
	const [isSpeaking, setIsSpeaking] = useState(false);
	const [captureProtected, setCaptureProtected] = useState(true);
	const [notchOpen, setNotchOpen] = useState(false);
	const [liveHeard, setLiveHeard] = useState("");

	const lines = useMemo(() => splitScriptLines(script), [script]);
	const keyedLines = useMemo(() => {
		const seen = new Map<string, number>();
		return lines.map((text, index) => {
			const count = (seen.get(text) ?? 0) + 1;
			seen.set(text, count);
			return { key: `${count}:${text}`, text, index };
		});
	}, [lines]);
	const wordCount = useMemo(() => countWords(script), [script]);
	const estSeconds = useMemo(
		() => estimateTotalSeconds(script, wpm),
		[script, wpm],
	);

	const activeLineRef = useRef<HTMLButtonElement | null>(null);
	const currentLineIndexRef = useRef(currentLineIndex);
	currentLineIndexRef.current = currentLineIndex;
	const currentWordIndexRef = useRef(currentWordIndex);
	currentWordIndexRef.current = currentWordIndex;
	const linesRef = useRef(lines);
	linesRef.current = lines;
	const techVocabPrompt = useMemo(
		() => extractTechnicalVocabulary(script),
		[script],
	);
	const techVocabRef = useRef(techVocabPrompt);
	techVocabRef.current = techVocabPrompt;
	const wordTimestampsRef = useRef<number[]>([]);
	const lastTranscriptWordCountRef = useRef(0);
	const isSpeakingRef = useRef(false);
	isSpeakingRef.current = isSpeaking;

	// Clamp currentLineIndex when script changes
	useEffect(() => {
		if (lines.length === 0) {
			setCurrentLineIndex(0);
			setIsDictating(false);
		} else if (currentLineIndex >= lines.length) {
			setCurrentLineIndex(lines.length - 1);
		}
	}, [lines.length, currentLineIndex]);

	// Persist script locally
	useEffect(() => {
		saveDictationScript(script);
	}, [script]);

	// Broadcast state to Dynamic Notch window whenever state changes
	useEffect(() => {
		void platformAdapter.emitDictationState({
			script,
			currentLineIndex,
			currentWordIndex,
			isDictating,
			wpm,
			detectedWpm,
			voiceFollow: voiceSync && speechSupported,
			captureProtected,
		});
	}, [
		script,
		currentLineIndex,
		currentWordIndex,
		isDictating,
		wpm,
		detectedWpm,
		voiceSync,
		speechSupported,
		captureProtected,
	]);

	// Scroll active line into view inside the teleprompter
	useEffect(() => {
		void currentLineIndex;
		activeLineRef.current?.scrollIntoView({
			block: "center",
			behavior: "smooth",
		});
	}, [currentLineIndex]);

	const handleControlAction = useCallback((action: DictationControlAction) => {
		const total = linesRef.current.length;
		switch (action.type) {
			case "toggle":
				if (total > 0) setIsDictating((prev) => !prev);
				break;
			case "prev":
				setCurrentLineIndex((idx) => Math.max(0, idx - 1));
				setCurrentWordIndex(0);
				break;
			case "next":
				setCurrentLineIndex((idx) => Math.min(Math.max(0, total - 1), idx + 1));
				setCurrentWordIndex(0);
				break;
			case "reset":
				setIsDictating(false);
				setCurrentLineIndex(0);
				setCurrentWordIndex(0);
				setDetectedWpm(null);
				wordTimestampsRef.current = [];
				lastTranscriptWordCountRef.current = 0;
				break;
			case "set-line":
				setCurrentLineIndex(
					Math.min(Math.max(0, action.index), Math.max(0, total - 1)),
				);
				setCurrentWordIndex(0);
				break;
		}
	}, []);

	// Listen for control actions triggered from the Dynamic Notch
	useEffect(() => {
		let active = true;
		let unlisten: (() => void) | null = null;
		void platformAdapter
			.onDictationControl((action) => handleControlAction(action))
			.then((fn) => {
				if (active) unlisten = fn;
				else fn();
			});
		return () => {
			active = false;
			unlisten?.();
		};
	}, [handleControlAction]);

	const sttActive =
		voiceSync && speechSupported && sttUnavailableReason === null;

	const applyRecognizedSpeech = useCallback((trimmedRecent: string) => {
		if (!trimmedRecent) return;
		setLiveHeard(trimmedRecent);

		const spokenCount = countWords(trimmedRecent);
		const now = Date.now();
		if (spokenCount > 0) {
			for (let k = 0; k < Math.min(spokenCount, 8); k++) {
				wordTimestampsRef.current.push(now);
			}
			if (wordTimestampsRef.current.length > 150) {
				wordTimestampsRef.current = wordTimestampsRef.current.slice(-150);
			}
			const live = computeLiveWpm(wordTimestampsRef.current, now);
			if (live !== null) setDetectedWpm(live);
		}

		// Wait for the user to speak matching words before advancing (including fast multi-word bursts)
		let lineIdx = currentLineIndexRef.current;
		let wordIdx = currentWordIndexRef.current;
		const activeLine = linesRef.current[lineIdx] ?? "";
		const words = splitLineWords(activeLine);
		const nextWordIdx = advanceWordIndexFromSpeech(
			trimmedRecent,
			words,
			wordIdx,
		);

		if (nextWordIdx >= words.length && words.length > 0) {
			if (lineIdx + 1 >= linesRef.current.length) {
				setIsDictating(false);
				setCurrentWordIndex(words.length);
			} else {
				lineIdx += 1;
				const nextWords = splitLineWords(linesRef.current[lineIdx] ?? "");
				const spillWordIdx = advanceWordIndexFromSpeech(
					trimmedRecent,
					nextWords,
					0,
				);
				setCurrentLineIndex(lineIdx);
				setCurrentWordIndex(
					spillWordIdx >= nextWords.length ? nextWords.length : spillWordIdx,
				);
			}
			return;
		}

		if (nextWordIdx !== wordIdx) {
			wordIdx = nextWordIdx;
			setCurrentWordIndex(wordIdx);
			return;
		}

		const nextLineIdx = matchSpokenTextToLineIndex(
			trimmedRecent,
			linesRef.current,
			currentLineIndexRef.current,
		);
		if (nextLineIdx !== currentLineIndexRef.current) {
			setCurrentLineIndex(nextLineIdx);
			setCurrentWordIndex(0);
		}
	}, []);

	// Mic Voice-Activity Detection + Local Whisper STT word-similarity tracking
	useEffect(() => {
		if (!isDictating || !voiceSync || sttActive || lines.length === 0) {
			setIsSpeaking(false);
			setLocalSttActive(false);
			return;
		}
		if (!navigator.mediaDevices?.getUserMedia) {
			setMicUnavailable(true);
			return;
		}

		let cancelled = false;
		let sttTimer: number | null = null;
		let stream: MediaStream | null = null;
		let audioCtx: AudioContext | null = null;
		let highPass: BiquadFilterNode | null = null;
		let processor: ScriptProcessorNode | null = null;
		let pcmChunks: Float32Array[] = [];
		let totalSamples = 0;
		let inFlight = false;
		let lastVoiceAt = 0;
		let noiseFloor = 0.01;

		const startMicPipeline = async () => {
			try {
				stream = await navigator.mediaDevices.getUserMedia({
					audio: {
						echoCancellation: true,
						noiseSuppression: true,
						autoGainControl: true,
						channelCount: 1,
					},
				});
				if (cancelled) {
					for (const t of stream.getTracks()) t.stop();
					return;
				}
				setMicUnavailable(false);
				audioCtx = new AudioContext();
				if (audioCtx.state === "suspended") {
					await audioCtx.resume();
				}
				const src = audioCtx.createMediaStreamSource(stream);
				highPass = audioCtx.createBiquadFilter();
				highPass.type = "highpass";
				highPass.frequency.value = 85;
				src.connect(highPass);

				if (!localSttUnavailable) {
					setLocalSttActive(true);
					processor = audioCtx.createScriptProcessor(4096, 1, 1);
					processor.onaudioprocess = (ev) => {
						if (cancelled) return;
						const input = ev.inputBuffer.getChannelData(0);
						let sumSq = 0;
						for (let i = 0; i < input.length; i++) {
							const sample = input[i] ?? 0;
							sumSq += sample * sample;
						}
						const rms = Math.sqrt(sumSq / Math.max(1, input.length));
						const now = Date.now();
						const speechThreshold = Math.max(0.022, noiseFloor * 2.6);

						if (rms > speechThreshold) {
							lastVoiceAt = now;
							if (!isSpeakingRef.current) {
								isSpeakingRef.current = true;
								setIsSpeaking(true);
							}
						} else {
							// Slowly track ambient room noise floor while silent
							noiseFloor = noiseFloor * 0.94 + rms * 0.06;
							if (isSpeakingRef.current && now - lastVoiceAt > 220) {
								isSpeakingRef.current = false;
								setIsSpeaking(false);
							}
						}

						if (isSpeakingRef.current) {
							pcmChunks.push(new Float32Array(input));
							totalSamples += input.length;
						}
					};
					highPass.connect(processor);
					processor.connect(audioCtx.destination);

					sttTimer = window.setInterval(() => {
						if (cancelled || inFlight || !audioCtx) return;
						const minSamples = Math.floor(audioCtx.sampleRate * 0.35);
						const maxSamples = Math.floor(audioCtx.sampleRate * 1.4);
						if (totalSamples < minSamples) return;
						// Wait for a natural pause unless buffer reached 1.4s, keeping fast speech responsive
						if (isSpeakingRef.current && totalSamples < maxSamples) return;

						const merged = new Float32Array(totalSamples);
						let offset = 0;
						for (const chunk of pcmChunks) {
							merged.set(chunk, offset);
							offset += chunk.length;
						}
						pcmChunks = [];
						totalSamples = 0;

						// Pass ONLY technical identifiers/filenames (never normal prose) to avoid hallucinations
						const wavBlob = encodePcm16Wav(merged, audioCtx.sampleRate);
						const vocabPrompt = techVocabRef.current || undefined;

						inFlight = true;
						void lectureApi
							.transcribeDictationSnippet(wavBlob, vocabPrompt)
							.then(({ text }) => {
								if (cancelled) return;
								setLocalSttActive(true);
								if (text.trim()) {
									applyRecognizedSpeech(text.trim());
								}
							})
							.catch(() => {
								if (!cancelled) {
									setLocalSttActive(false);
									setLocalSttUnavailable(true);
								}
							})
							.finally(() => {
								inFlight = false;
							});
					}, 200);
				}
			} catch {
				if (!cancelled) {
					setMicUnavailable(true);
					setIsSpeaking(false);
				}
			}
		};
		void startMicPipeline();

		return () => {
			cancelled = true;
			if (sttTimer !== null) window.clearInterval(sttTimer);
			highPass?.disconnect();
			processor?.disconnect();
			for (const t of stream?.getTracks() ?? []) t.stop();
			void audioCtx?.close();
			setIsSpeaking(false);
			setLocalSttActive(false);
		};
	}, [
		isDictating,
		voiceSync,
		sttActive,
		localSttUnavailable,
		lines.length,
		applyRecognizedSpeech,
	]);

	// Word-by-word timer ONLY when Voice-sync is turned off (Auto-Pace mode).
	// When Voice-sync is ON, only actual STT word matches may advance words (humming will not advance).
	useEffect(() => {
		if (!isDictating || lines.length === 0) return;
		if (voiceSync) return;

		const wordMs = estimateWordDurationMs(wpm);
		const timer = window.setInterval(() => {
			const activeLine = linesRef.current[currentLineIndexRef.current] ?? "";
			const words = splitLineWords(activeLine);
			const nextWord = currentWordIndexRef.current + 1;
			if (nextWord >= words.length) {
				if (currentLineIndexRef.current + 1 >= linesRef.current.length) {
					setIsDictating(false);
					setCurrentWordIndex(words.length);
				} else {
					setCurrentLineIndex(currentLineIndexRef.current + 1);
					setCurrentWordIndex(0);
				}
			} else {
				setCurrentWordIndex(nextWord);
			}
		}, wordMs);

		return () => window.clearInterval(timer);
	}, [isDictating, lines.length, voiceSync, wpm]);

	// Word-by-word SpeechRecognition voice tracking + live WPM estimation
	useEffect(() => {
		if (
			!isDictating ||
			!voiceSync ||
			!speechSupported ||
			sttUnavailableReason !== null ||
			lines.length === 0
		) {
			setLiveHeard("");
			return;
		}
		const recognition = createSpeechRecognition();
		if (!recognition) {
			setSttUnavailableReason("Speech recognition unavailable");
			return;
		}

		let stoppedByCleanup = false;
		recognition.continuous = true;
		recognition.interimResults = true;
		recognition.lang = "en-US";
		wordTimestampsRef.current = [];
		lastTranscriptWordCountRef.current = 0;

		recognition.onresult = (ev) => {
			let fullTranscript = "";
			let recent = "";
			for (let i = 0; i < ev.results.length; i++) {
				const seg = ev.results[i]?.[0]?.transcript ?? "";
				fullTranscript += ` ${seg}`;
				if (i >= ev.resultIndex) {
					recent += ` ${seg}`;
				}
			}
			const trimmedRecent = recent.trim();
			if (!trimmedRecent) return;
			setLiveHeard(trimmedRecent);

			// Record timestamps for newly spoken words to compute live WPM
			const totalWordsNow = countWords(fullTranscript);
			const delta = Math.max(
				0,
				totalWordsNow - lastTranscriptWordCountRef.current,
			);
			lastTranscriptWordCountRef.current = totalWordsNow;
			const now = Date.now();
			if (delta > 0) {
				for (let k = 0; k < Math.min(delta, 8); k++) {
					wordTimestampsRef.current.push(now);
				}
				if (wordTimestampsRef.current.length > 150) {
					wordTimestampsRef.current = wordTimestampsRef.current.slice(-150);
				}
				const live = computeLiveWpm(wordTimestampsRef.current, now);
				if (live !== null) setDetectedWpm(live);
			}

			// Wait for the user to speak the target word before advancing
			const activeLine = linesRef.current[currentLineIndexRef.current] ?? "";
			const words = splitLineWords(activeLine);
			const nextWordIdx = advanceWordIndexFromSpeech(
				trimmedRecent,
				words,
				currentWordIndexRef.current,
			);

			if (nextWordIdx >= words.length && words.length > 0) {
				if (currentLineIndexRef.current + 1 >= linesRef.current.length) {
					setIsDictating(false);
					setCurrentWordIndex(words.length);
				} else {
					setCurrentLineIndex(currentLineIndexRef.current + 1);
					setCurrentWordIndex(0);
				}
				return;
			}

			if (nextWordIdx !== currentWordIndexRef.current) {
				setCurrentWordIndex(nextWordIdx);
				return;
			}

			// If speaker jumped ahead to a later line, resync line & reset word index
			const nextLineIdx = matchSpokenTextToLineIndex(
				trimmedRecent,
				linesRef.current,
				currentLineIndexRef.current,
			);
			if (nextLineIdx !== currentLineIndexRef.current) {
				setCurrentLineIndex(nextLineIdx);
				setCurrentWordIndex(0);
			}
		};
		recognition.onerror = (ev) => {
			const err = ev?.error ?? "unknown";
			if (
				err === "not-allowed" ||
				err === "service-not-allowed" ||
				err === "audio-capture" ||
				err === "language-not-supported" ||
				err === "network"
			) {
				setSttUnavailableReason(err);
			}
		};
		recognition.onend = () => {
			if (!stoppedByCleanup) {
				try {
					recognition.start();
				} catch {
					// Ignore restart errors
				}
			}
		};

		try {
			recognition.start();
		} catch {
			setSttUnavailableReason("failed-to-start");
			return;
		}
		return () => {
			stoppedByCleanup = true;
			try {
				recognition.stop();
			} catch {
				// Ignore stop errors
			}
		};
	}, [
		isDictating,
		voiceSync,
		speechSupported,
		sttUnavailableReason,
		lines.length,
	]);

	const handleToggleNotch = async () => {
		const visible = await platformAdapter.toggleNotchPrototype();
		if (visible !== null) {
			setNotchOpen(visible);
			if (visible) {
				await platformAdapter.setNotchCaptureProtected(captureProtected);
				await platformAdapter.emitDictationState({
					script,
					currentLineIndex,
					currentWordIndex,
					isDictating,
					wpm,
					detectedWpm,
					voiceFollow: voiceSync && speechSupported,
					captureProtected,
				});
			}
		}
	};

	const handleToggleCaptureProtected = async (next: boolean) => {
		setCaptureProtected(next);
		await platformAdapter.setNotchCaptureProtected(next);
	};

	const mins = Math.floor(estSeconds / 60);
	const secs = String(estSeconds % 60).padStart(2, "0");

	return (
		<div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background">
			{/* Top bar */}
			<div className="flex flex-wrap items-center justify-between gap-3 border-b border-border bg-card/60 px-6 py-3">
				<div>
					<h1 className="flex items-center gap-2 text-base font-semibold tracking-tight">
						<Mic className="size-4 text-primary" />
						Script Dictation &amp; Teleprompter
					</h1>
					<p className="text-xs text-muted-foreground">
						Paste your script and dictate from the app or your Dynamic Notch
						overlay.
					</p>
				</div>

				<div className="flex flex-wrap items-center gap-3">
					{platformAdapter.kind === "tauri-desktop" && (
						<>
							<div className="flex items-center gap-2 rounded-md border border-border bg-background/60 px-2.5 py-1.5">
								<ShieldCheck className="size-3.5 text-primary" />
								<Label
									htmlFor="notch-obs-shield"
									className="cursor-pointer text-xs font-medium"
								>
									Hide Notch from OBS / Capture
								</Label>
								<Switch
									id="notch-obs-shield"
									checked={captureProtected}
									onCheckedChange={(v) => void handleToggleCaptureProtected(v)}
									aria-label="Hide Dynamic Notch from OBS and screen recording"
								/>
							</div>

							<Button
								variant={notchOpen ? "default" : "outline"}
								size="sm"
								onClick={() => void handleToggleNotch()}
								className="gap-1.5"
							>
								<Sparkles className="size-3.5" />
								{notchOpen ? "Hide Dynamic Notch" : "Open Dynamic Notch"}
							</Button>
						</>
					)}
				</div>
			</div>

			{/* Main 2-column workspace */}
			<div className="grid min-h-0 flex-1 grid-cols-1 gap-4 overflow-hidden p-4 lg:grid-cols-2 lg:p-6">
				{/* Left: Script editor */}
				<section
					aria-label="Script editor"
					className="flex min-h-0 flex-col gap-2 rounded-xl border border-border bg-card p-4 shadow-xs"
				>
					<div className="flex items-center justify-between gap-2">
						<Label
							htmlFor="dictation-script-input"
							className="text-sm font-semibold"
						>
							Your Script
						</Label>
						<div className="flex items-center gap-2 text-xs text-muted-foreground">
							<span>{wordCount} words</span>
							<span>•</span>
							<span>
								{lines.length} {lines.length === 1 ? "line" : "lines"}
							</span>
							<span>•</span>
							<span>
								~{mins}:{secs}
							</span>
						</div>
					</div>

					<textarea
						id="dictation-script-input"
						value={script}
						onChange={(e) => setScript(e.target.value)}
						placeholder="Paste your lecture, presentation, or video script here..."
						className="min-h-[220px] flex-1 resize-none rounded-lg border border-input bg-background/70 p-3 text-sm leading-relaxed text-foreground outline-none transition-colors focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50"
					/>

					<div className="flex flex-wrap items-center justify-between gap-3 pt-1">
						<div className="flex items-center gap-2">
							<Label
								htmlFor="dictation-wpm"
								className="text-xs text-muted-foreground"
							>
								Pace: <strong className="text-foreground">{wpm} WPM</strong>
							</Label>
							<input
								id="dictation-wpm"
								type="range"
								min={MIN_WPM}
								max={MAX_WPM}
								step={5}
								value={wpm}
								onChange={(e) => setWpm(clampWpm(Number(e.target.value)))}
								className="h-1.5 w-28 cursor-pointer accent-primary"
							/>
						</div>

						<div className="flex items-center gap-2">
							<Label
								htmlFor="dictation-voice-sync"
								className="cursor-pointer text-xs text-muted-foreground"
							>
								Voice-sync
							</Label>
							<Switch
								id="dictation-voice-sync"
								checked={voiceSync}
								onCheckedChange={setVoiceSync}
								aria-label="Enable voice-synced teleprompter advancement"
							/>
						</div>
					</div>
				</section>

				{/* Right: Live Teleprompter */}
				<section
					aria-label="Live teleprompter"
					className="flex min-h-0 flex-col gap-3 rounded-xl border border-border bg-card p-4 shadow-xs"
				>
					<div className="flex flex-wrap items-center justify-between gap-2">
						<div className="flex items-center gap-2">
							<span className="text-sm font-semibold">Teleprompter</span>
							{lines.length > 0 && (
								<span className="rounded-full bg-muted px-2 py-0.5 font-mono text-[11px] text-muted-foreground">
									Line {currentLineIndex + 1} / {lines.length}
								</span>
							)}
							{detectedWpm !== null && (
								<span className="inline-flex items-center gap-1 rounded-full bg-primary/15 px-2 py-0.5 font-mono text-[11px] font-medium text-primary">
									Live: {detectedWpm} WPM
									<button
										type="button"
										onClick={() => setWpm(clampWpm(detectedWpm))}
										className="underline hover:no-underline"
										title="Set teleprompter pace to your detected speaking WPM"
									>
										Sync
									</button>
								</span>
							)}
						</div>

						<div className="flex items-center gap-1.5">
							<Button
								variant="outline"
								size="icon-sm"
								onClick={() => handleControlAction({ type: "prev" })}
								disabled={lines.length === 0 || currentLineIndex === 0}
								aria-label="Previous line"
								title="Previous line"
							>
								<ChevronLeft className="size-4" />
							</Button>
							<Button
								size="sm"
								onClick={() => handleControlAction({ type: "toggle" })}
								disabled={lines.length === 0}
								className="gap-1.5"
							>
								{isDictating ? (
									<>
										<Pause className="size-3.5" />
										Pause
									</>
								) : (
									<>
										<Play className="size-3.5" />
										Start Dictation
									</>
								)}
							</Button>
							<Button
								variant="outline"
								size="icon-sm"
								onClick={() => handleControlAction({ type: "next" })}
								disabled={
									lines.length === 0 || currentLineIndex >= lines.length - 1
								}
								aria-label="Next line"
								title="Next line"
							>
								<ChevronRight className="size-4" />
							</Button>
							<Button
								variant="ghost"
								size="icon-sm"
								onClick={() => handleControlAction({ type: "reset" })}
								disabled={lines.length === 0}
								aria-label="Reset dictation"
								title="Reset to start"
							>
								<RotateCcw className="size-4" />
							</Button>
						</div>
					</div>

					{liveHeard && (
						<p className="truncate rounded-md bg-primary/10 px-2.5 py-1 text-xs text-primary">
							Heard: “{liveHeard}”
						</p>
					)}

					{isDictating && voiceSync && !sttActive && (
						<p className="flex items-center justify-between rounded-md bg-muted px-2.5 py-1 text-[11px] text-muted-foreground">
							<span>
								{micUnavailable
									? "Microphone unavailable — turn off Voice-sync for Auto-Pace."
									: localSttUnavailable
										? "Local Whisper STT unavailable — start backend or turn off Voice-sync for Auto-Pace."
										: localSttActive
											? isSpeaking
												? "Local Whisper STT listening — matching spoken words..."
												: "Local Whisper STT ready — speak the highlighted word."
											: "Starting microphone & local Whisper STT..."}
							</span>
						</p>
					)}

					<div className="min-h-0 flex-1 space-y-1.5 overflow-y-auto overscroll-contain rounded-lg border border-border/70 bg-background/50 p-3">
						{lines.length === 0 ? (
							<div className="flex h-full flex-col items-center justify-center gap-2 py-12 text-center text-xs text-muted-foreground">
								<EyeOff className="size-7 opacity-40" />
								<p>
									Paste a script on the left to start teleprompter dictation.
								</p>
							</div>
						) : (
							keyedLines.map(({ key, text, index }) => {
								const isActive = index === currentLineIndex;
								const isPast = index < currentLineIndex;
								const wordTokens = isActive ? keyWordTokens(text, key) : [];
								return (
									<button
										key={key}
										ref={isActive ? activeLineRef : undefined}
										type="button"
										onClick={() =>
											handleControlAction({ type: "set-line", index })
										}
										aria-current={isActive ? "step" : undefined}
										className={`block w-full rounded-lg px-3 py-2.5 text-left transition-colors ${
											isActive
												? "bg-primary/15 text-base font-semibold text-foreground ring-1 ring-primary/40"
												: isPast
													? "text-sm text-muted-foreground/60 hover:bg-accent hover:text-accent-foreground dark:hover:bg-accent/50"
													: "text-sm text-foreground/85 hover:bg-accent hover:text-accent-foreground dark:hover:bg-accent/50"
										}`}
									>
										{isActive
											? wordTokens.map(({ key: wKey, word, index: wIdx }) => {
													const isCurrentWord = wIdx === currentWordIndex;
													const isSpokenWord = wIdx < currentWordIndex;
													return (
														<span
															key={wKey}
															className={
																isCurrentWord
																	? "mr-1.5 inline-block rounded bg-primary px-1 py-0.5 text-primary-foreground"
																	: isSpokenWord
																		? "mr-1.5 inline-block text-muted-foreground/70"
																		: "mr-1.5 inline-block"
															}
														>
															{word}
														</span>
													);
												})
											: text}
									</button>
								);
							})
						)}
					</div>
				</section>
			</div>
		</div>
	);
}
