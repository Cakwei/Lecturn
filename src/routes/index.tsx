import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useStore } from "@tanstack/react-store";
import {
	BookOpen,
	ChevronLeft,
	ChevronRight,
	FileAudio,
	Library,
	Mic,
	Moon,
	RefreshCw,
	Settings,
	ShieldCheck,
	Square,
	Sun,
	X,
} from "lucide-react";
import type * as React from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "#/components/ui/button.tsx";
import { DictationView } from "#/components/workspace/DictationView.tsx";
import { LectureSidebar } from "#/components/workspace/LectureSidebar.tsx";
import { MediaPlayer } from "#/components/workspace/MediaPlayer.tsx";
import { SettingsDialog } from "#/components/workspace/SettingsDialog.tsx";
import { SummaryAndChatPane } from "#/components/workspace/SummaryAndChatPane.tsx";
import { TranscriptViewer } from "#/components/workspace/TranscriptViewer.tsx";
import { lectureApi } from "#/lib/api/client.ts";
import {
	type DictationSyncState,
	keyWordTokens,
	loadDictationScript,
	splitScriptLines,
} from "#/lib/dictation/teleprompter.ts";
import { platformAdapter } from "#/lib/platform/adapter.ts";
import {
	hydrateAiSecrets,
	type MobileTab,
	setActiveLecture,
	toggleTheme,
	workspaceStore,
} from "#/stores/workspace.ts";

const PANE_WIDTHS_STORAGE_KEY = "lecturn.pane_widths_v1";
const DEFAULT_SIDEBAR_WIDTH = 280;
const DEFAULT_AI_WIDTH = 400;
const MIN_SIDEBAR_WIDTH = 200;
const MAX_SIDEBAR_WIDTH = 480;
const MIN_AI_WIDTH = 280;
const MAX_AI_WIDTH = 720;
const MIN_CENTER_WIDTH = 320;
const DEFAULT_VIDEO_HEIGHT = 224;
const MIN_VIDEO_HEIGHT = 0;
const MAX_VIDEO_HEIGHT = 480;
const VIDEO_HEIGHT_STORAGE_KEY = "lecture_transcribe.video_height";

function loadVideoHeight(): number {
	if (typeof window === "undefined") return DEFAULT_VIDEO_HEIGHT;
	try {
		const raw = window.localStorage.getItem(VIDEO_HEIGHT_STORAGE_KEY);
		if (raw === null) return DEFAULT_VIDEO_HEIGHT;
		const n = Number(raw);
		if (Number.isNaN(n)) return DEFAULT_VIDEO_HEIGHT;
		return Math.min(MAX_VIDEO_HEIGHT, Math.max(MIN_VIDEO_HEIGHT, n));
	} catch {
		return DEFAULT_VIDEO_HEIGHT;
	}
}

function loadPaneWidths(): { sidebar: number; ai: number } {
	if (typeof window === "undefined") {
		return { sidebar: DEFAULT_SIDEBAR_WIDTH, ai: DEFAULT_AI_WIDTH };
	}
	try {
		const raw = window.localStorage.getItem(PANE_WIDTHS_STORAGE_KEY);
		if (!raw) return { sidebar: DEFAULT_SIDEBAR_WIDTH, ai: DEFAULT_AI_WIDTH };
		const parsed = JSON.parse(raw) as { sidebar?: number; ai?: number };
		return {
			sidebar: Math.min(
				MAX_SIDEBAR_WIDTH,
				Math.max(
					MIN_SIDEBAR_WIDTH,
					Number(parsed.sidebar) || DEFAULT_SIDEBAR_WIDTH,
				),
			),
			ai: Math.min(
				MAX_AI_WIDTH,
				Math.max(MIN_AI_WIDTH, Number(parsed.ai) || DEFAULT_AI_WIDTH),
			),
		};
	} catch {
		return { sidebar: DEFAULT_SIDEBAR_WIDTH, ai: DEFAULT_AI_WIDTH };
	}
}

export const Route = createFileRoute("/")({ component: RootPage });

function NotchPillPrototype() {
	const [recording, setRecording] = useState(false);
	const [syncState, setSyncState] = useState<DictationSyncState>(() => ({
		script: loadDictationScript(),
		currentLineIndex: 0,
		currentWordIndex: 0,
		isDictating: false,
		wpm: 140,
		detectedWpm: null,
		voiceFollow: true,
		captureProtected: true,
	}));

	useEffect(() => {
		document.documentElement.classList.add("notch-window");
		return () => document.documentElement.classList.remove("notch-window");
	}, []);

	useEffect(() => {
		let active = true;
		let unlisten: (() => void) | null = null;
		void platformAdapter
			.onDictationState((next) => {
				if (!active) return;
				setSyncState(next);
				setRecording(next.isDictating);
			})
			.then((fn) => {
				if (active) unlisten = fn;
				else fn();
			});
		return () => {
			active = false;
			unlisten?.();
		};
	}, []);

	const scriptLines = useMemo(
		() => splitScriptLines(syncState.script),
		[syncState.script],
	);
	const activeLine = scriptLines[syncState.currentLineIndex] ?? null;
	const nextLine = scriptLines[syncState.currentLineIndex + 1] ?? null;

	const [expanded, setExpanded] = useState(false);
	const [elapsedSec, setElapsedSec] = useState(0);
	const [bars, setBars] = useState<number[]>(() => Array(12).fill(0.18));
	const [micNote, setMicNote] = useState<string>("Hover or click to expand");
	const rafRef = useRef<number | null>(null);
	const streamRef = useRef<MediaStream | null>(null);
	const audioCtxRef = useRef<AudioContext | null>(null);

	useEffect(() => {
		if (!recording) {
			setElapsedSec(0);
			setBars(Array(12).fill(0.18));
			if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
			for (const t of streamRef.current?.getTracks() ?? []) t.stop();
			void audioCtxRef.current?.close();
			streamRef.current = null;
			audioCtxRef.current = null;
			return;
		}

		const timer = window.setInterval(() => {
			setElapsedSec((s) => s + 1);
		}, 1000);

		let cancelled = false;
		const startAudio = async () => {
			try {
				const stream = await navigator.mediaDevices.getUserMedia({
					audio: true,
				});
				if (cancelled) {
					for (const t of stream.getTracks()) t.stop();
					return;
				}
				streamRef.current = stream;
				const ctx = new AudioContext();
				audioCtxRef.current = ctx;
				const src = ctx.createMediaStreamSource(stream);
				const analyser = ctx.createAnalyser();
				analyser.fftSize = 64;
				src.connect(analyser);
				const data = new Uint8Array(analyser.frequencyBinCount);
				setMicNote("Live mic waveform active");

				const tick = () => {
					if (cancelled) return;
					analyser.getByteFrequencyData(data);
					const next = Array.from({ length: 12 }, (_, idx) => {
						const v = data[idx + 1] ?? 0;
						return Math.max(0.16, Math.min(1, v / 180));
					});
					setBars(next);
					rafRef.current = requestAnimationFrame(tick);
				};
				tick();
			} catch {
				setMicNote("Simulated waveform (mic unavailable)");
				const tickFallback = () => {
					if (cancelled) return;
					setBars(Array.from({ length: 12 }, () => 0.25 + Math.random() * 0.7));
					rafRef.current = requestAnimationFrame(tickFallback);
				};
				tickFallback();
			}
		};
		void startAudio();

		return () => {
			cancelled = true;
			window.clearInterval(timer);
			if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
			for (const t of streamRef.current?.getTracks() ?? []) t.stop();
			void audioCtxRef.current?.close();
		};
	}, [recording]);

	const handleToggleDictation = () => {
		const next = !recording;
		setRecording(next);
		void platformAdapter.emitDictationControl({ type: "toggle" });
	};

	const handleStep = (dir: "prev" | "next") => {
		setSyncState((prev) => {
			const total = scriptLines.length;
			if (total === 0) return prev;
			const nextIdx =
				dir === "prev"
					? Math.max(0, prev.currentLineIndex - 1)
					: Math.min(total - 1, prev.currentLineIndex + 1);
			return { ...prev, currentLineIndex: nextIdx };
		});
		void platformAdapter.emitDictationControl({ type: dir });
	};

	const mins = String(Math.floor(elapsedSec / 60)).padStart(2, "0");
	const secs = String(elapsedSec % 60).padStart(2, "0");
	const isOpen = expanded || recording;

	return (
		<div className="flex h-dvh w-full items-start justify-center bg-transparent pt-0.5 select-none">
			<section
				aria-label="Lecturn Dynamic Island"
				onMouseEnter={() => setExpanded(true)}
				onMouseLeave={() => setExpanded(false)}
				className={`overflow-hidden border border-white/12 bg-[#050507]/95 text-white shadow-[0_14px_40px_rgba(0,0,0,0.65)] backdrop-blur-xl transition-all duration-300 ease-[cubic-bezier(0.32,0.72,0,1)] ${
					isOpen
						? "w-[404px] rounded-[28px] px-4 py-3"
						: "w-[230px] rounded-b-[20px] rounded-t-[8px] px-3 py-1.5"
				}`}
			>
				{!isOpen ? (
					<button
						type="button"
						onClick={() => setExpanded(true)}
						className="flex w-full items-center justify-between gap-2 text-[11px]"
					>
						<span className="flex items-center gap-1.5 font-medium text-white/90">
							<span className="size-2 rounded-full bg-teal-400 shadow-[0_0_8px_#2dd4bf]" />
							Lecturn
						</span>
						<span className="font-mono text-[10px] text-white/55">
							{scriptLines.length > 0
								? `${syncState.currentLineIndex + 1}/${scriptLines.length}`
								: "Ready"}
						</span>
					</button>
				) : (
					<div className="space-y-2">
						<div className="flex items-center justify-between gap-2">
							<div className="flex items-center gap-2">
								<img
									src="/lecturn-logo.png"
									alt="Lecturn"
									className="size-5 rounded-md ring-1 ring-white/15"
								/>
								<div>
									<div className="flex items-center gap-1.5 text-xs font-semibold leading-none">
										<span>{recording ? "Dictating" : "Lecturn Island"}</span>
										{recording && (
											<span className="size-1.5 animate-ping rounded-full bg-rose-500" />
										)}
										{syncState.captureProtected && (
											<span
												title="Hidden from OBS & screen recording"
												className="inline-flex items-center gap-0.5 rounded bg-teal-500/20 px-1 py-0.5 text-[9px] font-medium text-teal-300"
											>
												<ShieldCheck className="size-2.5" />
												Private
											</span>
										)}
									</div>
									<p className="mt-0.5 text-[10px] text-white/55">{micNote}</p>
								</div>
							</div>
							<div className="flex items-center gap-1.5">
								{syncState.detectedWpm !== null && (
									<span className="rounded-full bg-teal-500/20 px-2 py-0.5 font-mono text-[10px] text-teal-300">
										{syncState.detectedWpm} WPM
									</span>
								)}
								<span className="rounded-full bg-white/8 px-2 py-0.5 font-mono text-[10px] text-white/80">
									{mins}:{secs}
								</span>
								<button
									type="button"
									aria-label="Hide notch pill"
									onClick={() => void platformAdapter.toggleNotchPrototype()}
									className="rounded-full p-1 text-white/50 transition-colors hover:bg-white/10 hover:text-white"
								>
									<X className="size-3.5" />
								</button>
							</div>
						</div>

						{activeLine && (
							<div className="space-y-0.5 rounded-xl bg-white/[0.06] px-3 py-2 text-left">
								<p className="line-clamp-2 text-xs font-medium leading-snug text-white">
									{keyWordTokens(
										activeLine,
										String(syncState.currentLineIndex),
									).map(({ key: wKey, word, index: wIdx }) => {
										const isCurrent = wIdx === syncState.currentWordIndex;
										const isSpoken = wIdx < syncState.currentWordIndex;
										return (
											<span
												key={wKey}
												className={
													isCurrent
														? "mr-1 inline-block rounded bg-teal-400 px-1 text-black"
														: isSpoken
															? "mr-1 inline-block text-white/40"
															: "mr-1 inline-block text-white/95"
												}
											>
												{word}
											</span>
										);
									})}
								</p>
								{nextLine && (
									<p className="line-clamp-1 text-[10px] text-white/45">
										Next: {nextLine}
									</p>
								)}
							</div>
						)}

						<div className="flex h-6 items-center justify-center gap-1 rounded-xl bg-white/[0.04] px-3">
							{(
								[
									"b0",
									"b1",
									"b2",
									"b3",
									"b4",
									"b5",
									"b6",
									"b7",
									"b8",
									"b9",
									"b10",
									"b11",
								] as const
							).map((barId, idx) => (
								<span
									key={barId}
									style={{
										height: `${Math.round((bars[idx] ?? 0.18) * 18)}px`,
									}}
									className={`w-1.5 rounded-full transition-[height] duration-75 ${
										recording
											? "bg-gradient-to-t from-teal-500 to-cyan-300"
											: "bg-white/25"
									}`}
								/>
							))}
						</div>

						<div className="flex items-center justify-between gap-1.5">
							{scriptLines.length > 0 && (
								<button
									type="button"
									aria-label="Previous script line"
									onClick={() => handleStep("prev")}
									className="rounded-full bg-white/10 p-1.5 text-white/80 transition-colors hover:bg-white/20"
								>
									<ChevronLeft className="size-3.5" />
								</button>
							)}
							<button
								type="button"
								onClick={handleToggleDictation}
								className={`inline-flex flex-1 items-center justify-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium transition-all ${
									recording
										? "bg-rose-500 text-white shadow-[0_0_16px_rgba(244,63,94,0.45)] hover:bg-rose-600"
										: "bg-white text-black hover:bg-white/90"
								}`}
							>
								{recording ? (
									<Square className="size-3 fill-current" />
								) : (
									<Mic className="size-3" />
								)}
								{recording ? "Stop Dictation" : "Start Dictation"}
							</button>
							{scriptLines.length > 0 && (
								<button
									type="button"
									aria-label="Next script line"
									onClick={() => handleStep("next")}
									className="rounded-full bg-white/10 p-1.5 text-white/80 transition-colors hover:bg-white/20"
								>
									<ChevronRight className="size-3.5" />
								</button>
							)}
						</div>
					</div>
				)}
			</section>
		</div>
	);
}

function RootPage() {
	const isNotchWindow =
		typeof window !== "undefined" &&
		new URLSearchParams(window.location.search).get("window") === "notch";
	if (isNotchWindow) {
		return <NotchPillPrototype />;
	}
	return <LectureWorkspace />;
}

function LectureWorkspace() {
	const queryClient = useQueryClient();
	const activeLectureId = useStore(workspaceStore, (s) => s.activeLectureId);
	const mobileTab = useStore(workspaceStore, (s) => s.mobileTab);
	const theme = useStore(workspaceStore, (s) => s.theme);

	useEffect(() => {
		document.documentElement.classList.toggle("dark", theme === "dark");
	}, [theme]);
	const [settingsOpen, setSettingsOpen] = useState(false);
	const [workspaceMode, setWorkspaceMode] = useState<"lectures" | "dictation">(
		"lectures",
	);
	const [baseUrlReady, setBaseUrlReady] = useState(false);
	const [backendReady, setBackendReady] = useState(false);
	const [bypassLoadingScreen, setBypassLoadingScreen] = useState(false);
	const [showStartupSplash, setShowStartupSplash] = useState(false);
	const [recreatingStorage, setRecreatingStorage] = useState(false);
	const [paneWidths, setPaneWidths] = useState(loadPaneWidths);
	const [videoMaxHeight, setVideoMaxHeight] = useState(loadVideoHeight);
	const containerRef = useRef<HTMLDivElement>(null);
	const resizeCleanupRef = useRef<(() => void) | null>(null);
	const storageCheckInFlightRef = useRef(false);

	useEffect(() => {
		return () => {
			resizeCleanupRef.current?.();
		};
	}, []);

	const updatePaneWidths = (
		updater: (prev: { sidebar: number; ai: number }) => {
			sidebar: number;
			ai: number;
		},
	) => {
		setPaneWidths((prev) => {
			const next = updater(prev);
			if (typeof window !== "undefined") {
				try {
					window.localStorage.setItem(
						PANE_WIDTHS_STORAGE_KEY,
						JSON.stringify(next),
					);
				} catch {
					// Ignore storage errors
				}
			}
			return next;
		});
	};

	const updateVideoHeight = (updater: (prev: number) => number) => {
		setVideoMaxHeight((prev) => {
			const next = Math.min(
				MAX_VIDEO_HEIGHT,
				Math.max(MIN_VIDEO_HEIGHT, updater(prev)),
			);
			if (typeof window !== "undefined") {
				try {
					window.localStorage.setItem(VIDEO_HEIGHT_STORAGE_KEY, String(next));
				} catch {
					// Ignore storage errors
				}
			}
			return next;
		});
	};

	const startVideoResize = (e: React.PointerEvent<HTMLHRElement>) => {
		e.preventDefault();
		const startY = e.clientY;
		const startHeight = videoMaxHeight;
		resizeCleanupRef.current?.();

		const onMove = (ev: PointerEvent) => {
			const dy = ev.clientY - startY;
			updateVideoHeight(() => startHeight + dy);
		};

		const onUp = () => {
			cleanup();
			resizeCleanupRef.current = null;
		};

		const cleanup = () => {
			window.removeEventListener("pointermove", onMove);
			window.removeEventListener("pointerup", onUp);
			window.removeEventListener("pointercancel", onUp);
			document.body.style.cursor = "";
			document.body.style.userSelect = "";
		};

		document.body.style.cursor = "row-resize";
		document.body.style.userSelect = "none";
		window.addEventListener("pointermove", onMove);
		window.addEventListener("pointerup", onUp);
		window.addEventListener("pointercancel", onUp);
		resizeCleanupRef.current = cleanup;
	};

	const startResize = (
		side: "left" | "right",
		e: React.PointerEvent<HTMLDivElement>,
	) => {
		e.preventDefault();
		const startX = e.clientX;
		const startWidths = paneWidths;
		const totalWidth =
			containerRef.current?.clientWidth ??
			(typeof window !== "undefined" ? window.innerWidth : 1280);

		const onMove = (ev: PointerEvent) => {
			const dx = ev.clientX - startX;
			updatePaneWidths(() => {
				if (side === "left") {
					const maxAllowed = Math.min(
						MAX_SIDEBAR_WIDTH,
						totalWidth - startWidths.ai - MIN_CENTER_WIDTH,
					);
					const clamped = Math.max(
						MIN_SIDEBAR_WIDTH,
						Math.min(maxAllowed, startWidths.sidebar + dx),
					);
					return { ...startWidths, sidebar: clamped };
				}
				const maxAllowed = Math.min(
					MAX_AI_WIDTH,
					totalWidth - startWidths.sidebar - MIN_CENTER_WIDTH,
				);
				const clamped = Math.max(
					MIN_AI_WIDTH,
					Math.min(maxAllowed, startWidths.ai - dx),
				);
				return { ...startWidths, ai: clamped };
			});
		};

		const onUp = () => {
			window.removeEventListener("pointermove", onMove);
			window.removeEventListener("pointerup", onUp);
			document.body.style.cursor = "";
			document.body.style.userSelect = "";
			resizeCleanupRef.current = null;
		};

		resizeCleanupRef.current?.();
		resizeCleanupRef.current = onUp;
		document.body.style.cursor = "col-resize";
		document.body.style.userSelect = "none";
		window.addEventListener("pointermove", onMove);
		window.addEventListener("pointerup", onUp);
	};

	// Initialize API base URL and Stronghold-encrypted BYOK keys on startup
	useEffect(() => {
		void platformAdapter
			.getApiBaseUrl()
			.then((url) => {
				lectureApi.setBaseUrl(url);
			})
			.finally(() => {
				setBaseUrlReady(true);
			});
		void hydrateAiSecrets();
	}, []);

	const {
		data: lectures = [],
		isLoading,
		isSuccess: lecturesSuccess,
		isError: lecturesError,
		isFetchedAfterMount: lecturesFetchedLive,
		refetch: refetchLectures,
	} = useQuery({
		queryKey: ["lectures"],
		queryFn: () => lectureApi.listLectures(),
		enabled: baseUrlReady,
		retry: 1,
		refetchInterval: (q) => {
			if (q.state.status === "error") return 2000;
			const hasActive = q.state.data?.some(
				(l) => l.status === "chunking" || l.status === "transcribing",
			);
			return hasActive ? 4000 : false;
		},
	});

	useEffect(() => {
		if (lecturesSuccess && lecturesFetchedLive) {
			setBackendReady(true);
		} else if (lecturesError) {
			setBackendReady(false);
		}
	}, [lecturesSuccess, lecturesFetchedLive, lecturesError]);

	const { data: backendStatus, refetch: refetchBackendStatus } = useQuery({
		queryKey: ["tauri-backend-status"],
		queryFn: () => platformAdapter.getBackendStatus(),
		enabled:
			baseUrlReady && platformAdapter.kind === "tauri-desktop" && !backendReady,
		refetchInterval: 1500,
	});

	useEffect(() => {
		if (backendStatus?.stage === "running" && !backendReady) {
			void refetchLectures();
		}
	}, [backendStatus?.stage, backendReady, refetchLectures]);

	// Auto-select first lecture if none active
	useEffect(() => {
		if (!lecturesSuccess) return;
		if (activeLectureId && !lectures.some((l) => l.id === activeLectureId)) {
			setActiveLecture(null);
		} else if (!activeLectureId && lectures.length > 0) {
			setActiveLecture(lectures[0].id);
		}
	}, [lecturesSuccess, activeLectureId, lectures]);

	useEffect(() => {
		if (backendReady || bypassLoadingScreen) {
			setShowStartupSplash(false);
			return;
		}
		const timer = window.setTimeout(() => setShowStartupSplash(true), 400);
		return () => window.clearTimeout(timer);
	}, [backendReady, bypassLoadingScreen]);

	useEffect(() => {
		const checkStorageOnFocus = async () => {
			if (!backendReady || storageCheckInFlightRef.current) return;
			storageCheckInFlightRef.current = true;
			const splashTimer = window.setTimeout(
				() => setRecreatingStorage(true),
				400,
			);
			try {
				const venvRestarting = await platformAdapter.ensureAppStorage();
				if (venvRestarting) {
					setActiveLecture(null);
					queryClient.clear();
					setBackendReady(false);
					return;
				}
				const res = await lectureApi.ensureStorage();
				if (res.recreated) {
					setActiveLecture(null);
					queryClient.clear();
					await refetchLectures();
				}
			} catch {
				// Ignore transient backend connection errors on focus
			} finally {
				window.clearTimeout(splashTimer);
				setRecreatingStorage(false);
				storageCheckInFlightRef.current = false;
			}
		};
		window.addEventListener("focus", checkStorageOnFocus);
		return () => window.removeEventListener("focus", checkStorageOnFocus);
	}, [backendReady, queryClient, refetchLectures]);

	const activeLecture = lectures.find((l) => l.id === activeLectureId) ?? null;
	const isActiveVideo = activeLecture
		? activeLecture.mime_type.startsWith("video/") ||
			/\.(mp4|mkv|mov|webm|m4v|avi)$/i.test(activeLecture.original_filename)
		: false;

	const { data: summaries = [] } = useQuery({
		queryKey: ["summaries", activeLecture?.id ?? "none"],
		queryFn: () =>
			activeLecture ? lectureApi.listSummaries(activeLecture.id) : [],
		enabled: Boolean(activeLecture),
	});

	const setMobileTab = (tab: MobileTab) => {
		workspaceStore.setState((prev) => ({ ...prev, mobileTab: tab }));
	};

	const backendInstallingOrStarting =
		platformAdapter.kind === "tauri-desktop" &&
		(backendStatus?.stage === "installing" ||
			backendStatus?.stage === "starting");

	if (
		(!backendReady && !bypassLoadingScreen && showStartupSplash) ||
		recreatingStorage ||
		(backendInstallingOrStarting && !bypassLoadingScreen)
	) {
		const isErr = !recreatingStorage && backendStatus?.stage === "error";
		const statusMessage = recreatingStorage
			? "Recreating local workspace directory and database..."
			: backendStatus?.message ||
				(baseUrlReady
					? "Connecting to Lecturn backend..."
					: "Loading workspace configuration...");
		const stageLabel = recreatingStorage
			? "Rebuilding Workspace"
			: isErr
				? "Connection Issue"
				: backendStatus?.stage === "installing"
					? "Initializing"
					: "Starting Up";

		return (
			<>
				<main className="relative flex h-dvh flex-col items-center justify-center overflow-hidden bg-background p-6 text-foreground">
					{/* Subtle ambient glow */}
					<div
						aria-hidden="true"
						className="pointer-events-none absolute inset-0 bg-[radial-gradient(ellipse_at_top,hsl(var(--primary)/0.16),transparent_65%)]"
					/>

					<div className="relative w-full max-w-md space-y-6 rounded-2xl border border-border/60 bg-card/90 p-8 shadow-2xl ring-1 ring-border/40 backdrop-blur-xl">
						<div className="flex items-center justify-between">
							<div className="flex items-center gap-3">
								<img
									src="/lecturn-logo.png"
									alt="Lecturn"
									className="size-9 rounded-xl shadow-sm ring-1 ring-border/50"
								/>
								<div>
									<h1 className="text-base font-semibold tracking-tight">
										Lecturn
									</h1>
									<span className="block text-[11px] text-muted-foreground">
										3+ hour lecture workspace
									</span>
								</div>
							</div>
							<div className="flex items-center gap-1.5">
								<span
									className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
										isErr
											? "bg-destructive/15 text-destructive"
											: "bg-primary/15 text-primary"
									}`}
								>
									<span
										className={`size-1.5 rounded-full ${
											isErr ? "bg-destructive" : "animate-pulse bg-primary"
										}`}
									/>
									{stageLabel}
								</span>
								<Button
									type="button"
									variant="ghost"
									size="icon-xs"
									onClick={toggleTheme}
									aria-label={
										theme === "dark"
											? "Switch to light mode"
											: "Switch to dark mode"
									}
									title={
										theme === "dark"
											? "Switch to light mode"
											: "Switch to dark mode"
									}
								>
									{theme === "dark" ? (
										<Sun className="size-3.5" />
									) : (
										<Moon className="size-3.5" />
									)}
								</Button>
							</div>
						</div>

						{/* Animated Pixel Character Track */}
						<div className="relative h-16 w-full overflow-hidden rounded-xl border border-border/60 bg-muted/40">
							{/* Pixel ground line */}
							<div className="absolute inset-x-4 bottom-2.5 h-0.5 bg-[repeating-linear-gradient(to_right,hsl(var(--muted-foreground)/0.3)_0_6px,transparent_6px_12px)]" />

							<div
								className={`absolute bottom-2.5 left-0 ${
									isErr ? "translate-x-36" : "animate-pixel-walk"
								}`}
							>
								<svg
									width="32"
									height="32"
									viewBox="0 0 16 16"
									shapeRendering="crispEdges"
									aria-hidden="true"
									className="drop-shadow-sm"
								>
									{/* Head / Hood */}
									<rect x="5" y="1" width="6" height="1" fill="#0f766e" />
									<rect x="4" y="2" width="8" height="4" fill="#14b8a6" />
									{/* Face + Visor */}
									<rect x="6" y="3" width="5" height="2" fill="#0f172a" />
									<rect x="9" y="3" width="1" height="1" fill="#5eead4" />
									{/* Body / Backpack */}
									<rect x="3" y="6" width="2" height="4" fill="#0f766e" />
									<rect x="5" y="6" width="6" height="5" fill="#2dd4bf" />
									{/* Tiny glowing note/arm */}
									<rect x="11" y="7" width="2" height="2" fill="#99f6e4" />
									{/* Alternating pixel legs */}
									<rect
										x="5"
										y="11"
										width="2"
										height="3"
										fill="#0f172a"
										className={isErr ? "" : "animate-pixel-leg-a"}
									/>
									<rect
										x="9"
										y="11"
										width="2"
										height="3"
										fill="#0f172a"
										className={isErr ? "" : "animate-pixel-leg-b"}
									/>
								</svg>
							</div>
						</div>

						<div
							role={isErr ? "alert" : "status"}
							aria-live={isErr ? "assertive" : "polite"}
							className="space-y-1.5 text-center"
						>
							<p
								className={`text-sm font-medium ${
									isErr ? "text-destructive" : "text-foreground"
								}`}
							>
								{isErr ? "Backend could not start" : "Preparing your workspace"}
							</p>
							<p className="text-xs leading-relaxed text-muted-foreground">
								{statusMessage}
							</p>
							{!isErr && (
								<div
									role="progressbar"
									aria-label={statusMessage}
									className="mx-auto mt-2 h-1 w-48 overflow-hidden rounded-full bg-secondary"
								>
									<div className="animate-indeterminate-bar h-full w-1/3 rounded-full bg-primary" />
								</div>
							)}
						</div>

						<div className="flex flex-wrap items-center justify-center gap-2 pt-1">
							<Button
								variant="outline"
								size="sm"
								onClick={() => {
									void refetchBackendStatus();
									void refetchLectures();
								}}
							>
								<RefreshCw className="size-3.5" />
								Retry
							</Button>
							<Button
								variant="outline"
								size="sm"
								onClick={() => setSettingsOpen(true)}
							>
								<Settings className="size-3.5" />
								Settings
							</Button>
							<Button
								variant="ghost"
								size="sm"
								onClick={() => setBypassLoadingScreen(true)}
							>
								Continue
							</Button>
						</div>
					</div>
				</main>

				<SettingsDialog
					open={settingsOpen}
					onClose={() => setSettingsOpen(false)}
				/>
			</>
		);
	}

	return (
		<div className="flex h-dvh flex-col overflow-hidden bg-background text-foreground">
			<a
				href="#main-content"
				className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:rounded-md focus:bg-primary focus:px-3 focus:py-1.5 focus:text-xs focus:font-medium focus:text-primary-foreground"
			>
				Skip to main content
			</a>
			{lecturesError && backendStatus && backendStatus.stage !== "running" && (
				<output
					className={`block border-b px-4 py-2 text-xs ${
						backendStatus.stage === "error"
							? "border-destructive/40 bg-destructive/10 text-destructive"
							: "border-primary/30 bg-primary/10 text-primary"
					}`}
				>
					{backendStatus.message || "Starting local backend..."}
				</output>
			)}

			{/* Top Mode Bar */}
			<nav
				aria-label="Primary workspace mode"
				className="flex items-center justify-between border-b border-border bg-card/60 px-3 py-1.5"
			>
				<div className="flex items-center gap-1">
					<Button
						variant={workspaceMode === "lectures" ? "secondary" : "ghost"}
						size="xs"
						onClick={() => setWorkspaceMode("lectures")}
						className="gap-1.5"
					>
						<Library className="size-3.5" />
						Lectures
					</Button>
					<Button
						variant={workspaceMode === "dictation" ? "secondary" : "ghost"}
						size="xs"
						onClick={() => setWorkspaceMode("dictation")}
						className="gap-1.5"
					>
						<Mic className="size-3.5" />
						Dictation
					</Button>
				</div>
			</nav>

			{workspaceMode === "dictation" ? (
				<DictationView />
			) : (
				<>
					{/* Mobile Tab Switcher (hidden on lg+ desktop 3-pane layout) */}
					<div
						aria-label="Workspace sections"
						role="tablist"
						className="flex items-center justify-around border-b border-border bg-card px-2 py-1.5 lg:hidden"
					>
						<Button
							role="tab"
							aria-selected={mobileTab === "library"}
							variant={mobileTab === "library" ? "secondary" : "ghost"}
							size="sm"
							onClick={() => setMobileTab("library")}
						>
							<Library className="size-4" />
							Library
						</Button>
						<Button
							role="tab"
							aria-selected={mobileTab === "transcript"}
							variant={mobileTab === "transcript" ? "secondary" : "ghost"}
							size="sm"
							onClick={() => setMobileTab("transcript")}
						>
							<FileAudio className="size-4" />
							Transcript
						</Button>
						<Button
							role="tab"
							aria-selected={mobileTab === "ai"}
							variant={mobileTab === "ai" ? "secondary" : "ghost"}
							size="sm"
							onClick={() => setMobileTab("ai")}
						>
							<BookOpen className="size-4" />
							Summary &amp; Q&amp;A
						</Button>
					</div>

					{/* Responsive 3-Pane Resizable Desktop Flex / Tabbed Mobile View */}
					<div
						ref={containerRef}
						style={
							{
								"--sidebar-w": `${paneWidths.sidebar}px`,
								"--ai-w": `${paneWidths.ai}px`,
							} as React.CSSProperties
						}
						className="flex min-h-0 flex-1 flex-col lg:flex-row"
					>
						<div
							className={`min-h-0 w-full lg:w-[var(--sidebar-w)] lg:shrink-0 ${mobileTab === "library" ? "flex-1 lg:flex-initial" : "hidden"} lg:block`}
						>
							<LectureSidebar
								lectures={lectures}
								isLoading={isLoading}
								onOpenSettings={() => setSettingsOpen(true)}
							/>
						</div>

						{/* Left-Center Resize Handle */}
						<hr
							aria-orientation="vertical"
							aria-label="Resize lecture library"
							aria-valuenow={paneWidths.sidebar}
							aria-valuemin={MIN_SIDEBAR_WIDTH}
							aria-valuemax={MAX_SIDEBAR_WIDTH}
							tabIndex={0}
							title="Drag to resize (double-click to reset)"
							onPointerDown={(e) => startResize("left", e)}
							onDoubleClick={() =>
								updatePaneWidths((p) => ({
									...p,
									sidebar: DEFAULT_SIDEBAR_WIDTH,
								}))
							}
							onKeyDown={(e) => {
								if (e.key === "ArrowLeft") {
									updatePaneWidths((p) => ({
										...p,
										sidebar: Math.max(MIN_SIDEBAR_WIDTH, p.sidebar - 16),
									}));
								} else if (e.key === "ArrowRight") {
									updatePaneWidths((p) => ({
										...p,
										sidebar: Math.min(MAX_SIDEBAR_WIDTH, p.sidebar + 16),
									}));
								}
							}}
							className="m-0 hidden h-auto w-1.5 shrink-0 cursor-col-resize border-0 bg-transparent transition-colors hover:bg-primary/25 focus-visible:bg-primary/30 focus-visible:outline-none lg:block"
						/>

						<main
							id="main-content"
							tabIndex={-1}
							className={`flex min-h-0 min-w-0 flex-1 flex-col focus:outline-none ${mobileTab === "transcript" ? "flex" : "hidden"} lg:flex`}
						>
							{activeLecture ? (
								<>
									<div className="border-b border-border bg-card/50 px-4 py-2.5">
										<h1 className="truncate text-base font-semibold">
											{activeLecture.title}
										</h1>
										<p className="truncate text-xs text-muted-foreground">
											{activeLecture.original_filename}
											{activeLecture.course ? ` • ${activeLecture.course}` : ""}
										</p>
									</div>
									<MediaPlayer
										lecture={activeLecture}
										videoMaxHeight={videoMaxHeight}
									/>
									{isActiveVideo && (
										<hr
											aria-orientation="horizontal"
											aria-label="Resize video player height"
											aria-valuemin={MIN_VIDEO_HEIGHT}
											aria-valuemax={MAX_VIDEO_HEIGHT}
											aria-valuenow={videoMaxHeight}
											tabIndex={0}
											title="Drag to resize video (double-click to reset)"
											onPointerDown={startVideoResize}
											onDoubleClick={() =>
												updateVideoHeight(() => DEFAULT_VIDEO_HEIGHT)
											}
											onKeyDown={(e) => {
												if (e.key === "ArrowUp") {
													e.preventDefault();
													updateVideoHeight((h) => h - 16);
												} else if (e.key === "ArrowDown") {
													e.preventDefault();
													updateVideoHeight((h) => h + 16);
												} else if (e.key === "Home") {
													e.preventDefault();
													updateVideoHeight(() => DEFAULT_VIDEO_HEIGHT);
												}
											}}
											className="m-0 h-1.5 w-full shrink-0 cursor-row-resize border-0 bg-transparent transition-colors hover:bg-primary/25 focus-visible:bg-primary/30 focus-visible:ring-2 focus-visible:ring-ring"
										/>
									)}
									<TranscriptViewer
										key={activeLecture.id}
										lecture={activeLecture}
										latestSummaryMarkdown={summaries[0]?.content_markdown}
										onOpenSettings={() => setSettingsOpen(true)}
									/>
								</>
							) : (
								<div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
									<FileAudio className="size-12 text-muted-foreground/40" />
									<div className="max-w-sm space-y-1">
										<h1 className="text-lg font-semibold">
											Select or Import a Lecture
										</h1>
										<p className="text-sm text-muted-foreground">
											Import a 3+ hour audio or video lecture from the sidebar
											to transcribe with Whisper and generate a structured study
											guide.
										</p>
									</div>
									<Button
										variant="outline"
										size="sm"
										onClick={() => setSettingsOpen(true)}
									>
										Configure Backend & AI Keys
									</Button>
								</div>
							)}
						</main>

						{/* Center-Right Resize Handle */}
						<hr
							aria-orientation="vertical"
							aria-label="Resize summary and Q&A pane"
							aria-valuenow={paneWidths.ai}
							aria-valuemin={MIN_AI_WIDTH}
							aria-valuemax={MAX_AI_WIDTH}
							tabIndex={0}
							title="Drag to resize (double-click to reset)"
							onPointerDown={(e) => startResize("right", e)}
							onDoubleClick={() =>
								updatePaneWidths((p) => ({ ...p, ai: DEFAULT_AI_WIDTH }))
							}
							onKeyDown={(e) => {
								if (e.key === "ArrowLeft") {
									updatePaneWidths((p) => ({
										...p,
										ai: Math.min(MAX_AI_WIDTH, p.ai + 16),
									}));
								} else if (e.key === "ArrowRight") {
									updatePaneWidths((p) => ({
										...p,
										ai: Math.max(MIN_AI_WIDTH, p.ai - 16),
									}));
								}
							}}
							className="m-0 hidden h-auto w-1.5 shrink-0 cursor-col-resize border-0 bg-transparent transition-colors hover:bg-primary/25 focus-visible:bg-primary/30 focus-visible:outline-none lg:block"
						/>

						<div
							className={`min-h-0 w-full min-w-[280px] lg:w-[var(--ai-w)] lg:shrink-0 ${mobileTab === "ai" ? "flex-1 lg:flex-initial" : "hidden"} lg:block`}
						>
							{activeLecture ? (
								<SummaryAndChatPane
									key={activeLecture.id}
									lecture={activeLecture}
								/>
							) : (
								<aside
									aria-label="Summary and Q&A"
									className="hidden h-full items-center justify-center border-l border-border bg-card p-6 text-center text-xs text-muted-foreground lg:flex"
								>
									Summary & Q&A will appear once a lecture is selected.
								</aside>
							)}
						</div>
					</div>
				</>
			)}

			<SettingsDialog
				open={settingsOpen}
				onClose={() => setSettingsOpen(false)}
			/>
		</div>
	);
}
