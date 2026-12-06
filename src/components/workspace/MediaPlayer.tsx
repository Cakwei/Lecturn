import { useQuery } from "@tanstack/react-query";
import { useStore } from "@tanstack/react-store";
import {
	Captions,
	CaptionsOff,
	Maximize2,
	Minimize2,
	Pause,
	Play,
	RotateCcw,
	RotateCw,
	Video,
	VideoOff,
	Volume1,
	Volume2,
	VolumeX,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "#/components/ui/button.tsx";
import { formatTimestamp } from "#/lib/ai/windowing.ts";
import { lectureApi } from "#/lib/api/client.ts";
import type { Lecture } from "#/lib/api/types.ts";
import { workspaceStore } from "#/stores/workspace.ts";

interface MediaPlayerProps {
	lecture: Lecture;
	videoMaxHeight?: number;
}

const SPEED_OPTIONS = [0.75, 1, 1.25, 1.5, 1.75, 2, 2.5];
const VIDEO_EXT_RE = /\.(mp4|mkv|mov|webm|m4v|avi)$/i;
const VOLUME_STORAGE_KEY = "lecturn.volume_pct_v1";

function loadVolumePct(): number {
	if (typeof window === "undefined") return 100;
	const raw = Number(window.localStorage.getItem(VOLUME_STORAGE_KEY));
	return Number.isFinite(raw) ? Math.min(200, Math.max(0, raw)) : 100;
}

export function MediaPlayer({ lecture, videoMaxHeight }: MediaPlayerProps) {
	const mediaRef = useRef<HTMLMediaElement>(null);
	const videoContainerRef = useRef<HTMLDivElement>(null);
	const seekRequest = useStore(workspaceStore, (s) => s.seekRequest);

	const isVideo =
		lecture.mime_type.startsWith("video/") ||
		VIDEO_EXT_RE.test(lecture.original_filename);

	const [isPlaying, setIsPlaying] = useState(false);
	const [currentMs, setCurrentMs] = useState(0);
	const [durationMs, setDurationMs] = useState(lecture.duration_ms ?? 0);
	const [playbackRate, setPlaybackRate] = useState(1);
	const [mediaError, setMediaError] = useState(false);
	const [showVideo, setShowVideo] = useState(true);
	const [showSubtitles, setShowSubtitles] = useState(true);
	const [isFullscreen, setIsFullscreen] = useState(false);
	const [volumePct, setVolumePct] = useState(loadVolumePct);
	const prevVolumeRef = useRef(100);
	const audioCtxRef = useRef<AudioContext | null>(null);
	const gainNodeRef = useRef<GainNode | null>(null);
	const sourceConnectedRef = useRef(false);

	const ensureAudioGain = useCallback(() => {
		const el = mediaRef.current;
		if (!el || typeof window === "undefined") return;
		if (!sourceConnectedRef.current) {
			try {
				const Ctx =
					window.AudioContext ||
					(window as unknown as { webkitAudioContext: typeof AudioContext })
						.webkitAudioContext;
				if (!Ctx) return;
				const ctx = new Ctx();
				const src = ctx.createMediaElementSource(el);
				const gain = ctx.createGain();
				src.connect(gain);
				gain.connect(ctx.destination);
				audioCtxRef.current = ctx;
				gainNodeRef.current = gain;
				sourceConnectedRef.current = true;
			} catch {
				// Fallback to native 0-100% element volume if Web Audio is unavailable
				return;
			}
		}
		if (audioCtxRef.current?.state === "suspended") {
			void audioCtxRef.current.resume().catch(() => {});
		}
		if (gainNodeRef.current) {
			el.volume = 1;
			gainNodeRef.current.gain.value = volumePct / 100;
		}
	}, [volumePct]);

	useEffect(() => {
		const el = mediaRef.current;
		if (gainNodeRef.current) {
			gainNodeRef.current.gain.value = volumePct / 100;
		} else if (el) {
			el.volume = Math.min(1, volumePct / 100);
		}
		if (typeof window !== "undefined") {
			window.localStorage.setItem(VOLUME_STORAGE_KEY, String(volumePct));
		}
	}, [volumePct]);

	const { data: segments = [] } = useQuery({
		queryKey: ["segments", lecture.id],
		queryFn: () => lectureApi.getSegments(lecture.id),
		enabled: isVideo,
		staleTime:
			lecture.status === "completed" ? Number.POSITIVE_INFINITY : 30_000,
	});

	const activeSubtitle = useMemo(() => {
		if (!isVideo || !showSubtitles || segments.length === 0) return null;
		const seg = segments.find(
			(s) => currentMs >= s.start_ms && currentMs <= s.end_ms,
		);
		if (!seg) return null;
		return seg.speaker ? `${seg.speaker}: ${seg.text}` : seg.text;
	}, [isVideo, showSubtitles, segments, currentMs]);
	const retryCountRef = useRef(0);
	const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

	const mediaUrl = lectureApi.getMediaUrl(lecture.id);

	// Clean up pending retry timer on unmount
	useEffect(() => {
		return () => {
			if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
		};
	}, []);

	// Sync duration when lecture metadata updates
	useEffect(() => {
		setDurationMs(lecture.duration_ms ?? 0);
	}, [lecture.duration_ms]);

	// Reset AudioContext source flag when switching between <video> and <audio>, and close on unmount
	useEffect(() => {
		void isVideo;
		sourceConnectedRef.current = false;
	}, [isVideo]);

	useEffect(() => {
		return () => {
			void audioCtxRef.current?.close();
			audioCtxRef.current = null;
			gainNodeRef.current = null;
		};
	}, []);

	// Reset playback cleanly whenever switching to a different lecture
	useEffect(() => {
		void mediaUrl;
		if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
		retryCountRef.current = 0;
		setMediaError(false);
		setIsPlaying(false);
		setCurrentMs(0);

		const el = mediaRef.current;
		if (el) {
			el.pause();
			el.currentTime = 0;
			el.load();
			el.playbackRate = playbackRate;
		}
	}, [mediaUrl, playbackRate]);

	// Handle external seek requests (from transcript lines or summary timestamps)
	useEffect(() => {
		if (!seekRequest || !mediaRef.current) return;
		mediaRef.current.currentTime = seekRequest.ms / 1000;
		setCurrentMs(seekRequest.ms);
		if (mediaRef.current.paused) {
			void mediaRef.current.play().catch(() => {});
		}
	}, [seekRequest]);

	const togglePlay = useCallback(() => {
		const el = mediaRef.current;
		if (!el) return;
		if (el.error || el.readyState === 0) {
			el.load();
		}
		if (el.paused) {
			void el.play().catch(() => {});
		} else {
			el.pause();
		}
	}, []);

	const skipBy = useCallback((deltaSec: number) => {
		const el = mediaRef.current;
		if (!el) return;
		const next = Math.max(0, el.currentTime + deltaSec);
		el.currentTime = next;
		const nextMs = Math.round(next * 1000);
		setCurrentMs(nextMs);
		workspaceStore.setState((prev) => ({ ...prev, currentTimeMs: nextMs }));
	}, []);

	const toggleFullscreen = useCallback(async () => {
		if (!isVideo) return;
		try {
			if (document.fullscreenElement) {
				await document.exitFullscreen();
			} else if (videoContainerRef.current) {
				if (!showVideo) setShowVideo(true);
				await videoContainerRef.current.requestFullscreen();
			}
		} catch {
			// Ignore fullscreen errors if unsupported by WebView
		}
	}, [isVideo, showVideo]);

	useEffect(() => {
		const onFullscreenChange = () => {
			setIsFullscreen(Boolean(document.fullscreenElement));
		};
		document.addEventListener("fullscreenchange", onFullscreenChange);
		return () =>
			document.removeEventListener("fullscreenchange", onFullscreenChange);
	}, []);

	// Global playback shortcuts: Space (play/pause), J (-15s), L (+15s), F (fullscreen)
	useEffect(() => {
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.metaKey || e.ctrlKey || e.altKey) return;
			if (document.querySelector("dialog[open], [role='dialog']")) return;
			const target = e.target as HTMLElement | null;
			const role = target?.getAttribute("role");
			if (
				target &&
				(target.tagName === "INPUT" ||
					target.tagName === "TEXTAREA" ||
					target.tagName === "SELECT" ||
					target.isContentEditable ||
					(e.key === " " &&
						(target.tagName === "BUTTON" ||
							target.tagName === "A" ||
							role === "button" ||
							role === "menuitem")))
			) {
				return;
			}
			if (e.key === " ") {
				e.preventDefault();
				togglePlay();
			} else if (e.key === "j" || e.key === "J") {
				e.preventDefault();
				skipBy(-15);
			} else if (e.key === "l" || e.key === "L") {
				e.preventDefault();
				skipBy(15);
			} else if ((e.key === "f" || e.key === "F") && isVideo) {
				e.preventDefault();
				void toggleFullscreen();
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [togglePlay, skipBy, isVideo, toggleFullscreen]);

	const cycleSpeed = () => {
		const idx = SPEED_OPTIONS.indexOf(playbackRate);
		const next = SPEED_OPTIONS[(idx + 1) % SPEED_OPTIONS.length];
		setPlaybackRate(next);
		if (mediaRef.current) {
			mediaRef.current.playbackRate = next;
		}
	};

	const maxSec = Math.max(1, Math.floor(durationMs / 1000));
	const currentSec = Math.min(maxSec, Math.floor(currentMs / 1000));

	const sharedMediaProps = {
		src: mediaUrl,
		crossOrigin: "anonymous" as const,
		preload: "metadata" as const,
		onPlay: () => {
			ensureAudioGain();
			setIsPlaying(true);
		},
		onPause: () => setIsPlaying(false),
		onCanPlay: () => {
			retryCountRef.current = 0;
			setMediaError(false);
		},
		onError: () => {
			if (retryCountRef.current >= 8) {
				setMediaError(true);
				return;
			}
			retryCountRef.current += 1;
			const delayMs = Math.min(2000, 400 * retryCountRef.current);
			if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
			retryTimerRef.current = setTimeout(() => {
				mediaRef.current?.load();
			}, delayMs);
		},
		onLoadedMetadata: (e: React.SyntheticEvent<HTMLMediaElement>) => {
			retryCountRef.current = 0;
			setMediaError(false);
			const dur = e.currentTarget.duration;
			if (Number.isFinite(dur) && dur > 0) {
				setDurationMs(Math.round(dur * 1000));
			}
		},
		onTimeUpdate: (e: React.SyntheticEvent<HTMLMediaElement>) => {
			const ms = Math.round(e.currentTarget.currentTime * 1000);
			setCurrentMs(ms);
			workspaceStore.setState((prev) => ({
				...prev,
				currentTimeMs: ms,
			}));
		},
	};

	const controlsBar = (
		<div className="flex flex-wrap items-center gap-3">
			<div className="flex items-center gap-1">
				<Button
					variant="ghost"
					size="icon-sm"
					onClick={() => skipBy(-15)}
					aria-label="Rewind 15 seconds"
					title="Rewind 15s (J)"
				>
					<RotateCcw className="size-4" />
				</Button>
				<Button
					size="icon-sm"
					onClick={togglePlay}
					aria-label={isPlaying ? "Pause" : "Play"}
				>
					{isPlaying ? (
						<Pause className="size-4" />
					) : (
						<Play className="size-4" />
					)}
				</Button>
				<Button
					variant="ghost"
					size="icon-sm"
					onClick={() => skipBy(15)}
					aria-label="Forward 15 seconds"
					title="Forward 15s (L)"
				>
					<RotateCw className="size-4" />
				</Button>
			</div>

			<div className="flex min-w-[200px] flex-1 items-center gap-2">
				<span
					className={`w-14 shrink-0 text-right font-mono text-xs ${
						isFullscreen ? "text-white/80" : "text-muted-foreground"
					}`}
				>
					{formatTimestamp(currentMs)}
				</span>
				<input
					type="range"
					min={0}
					max={maxSec}
					value={currentSec}
					aria-label="Seek lecture media"
					aria-valuetext={formatTimestamp(currentMs)}
					onChange={(e) => {
						const sec = Number(e.target.value);
						if (mediaRef.current) {
							mediaRef.current.currentTime = sec;
						}
						const ms = sec * 1000;
						setCurrentMs(ms);
						workspaceStore.setState((prev) => ({
							...prev,
							currentTimeMs: ms,
						}));
					}}
					className="h-1.5 min-w-12 flex-1 cursor-pointer accent-primary"
				/>
				<span
					className={`w-14 shrink-0 font-mono text-xs ${
						isFullscreen ? "text-white/80" : "text-muted-foreground"
					}`}
				>
					{formatTimestamp(durationMs)}
				</span>
			</div>
			<div className="flex flex-wrap items-center gap-2">
				{isVideo && (
					<>
						<Button
							variant="ghost"
							size="icon-xs"
							onClick={() => setShowSubtitles((s) => !s)}
							title={showSubtitles ? "Hide subtitles" : "Show subtitles"}
							aria-label={showSubtitles ? "Hide subtitles" : "Show subtitles"}
						>
							{showSubtitles ? (
								<Captions className="size-3.5 text-primary" />
							) : (
								<CaptionsOff className="size-3.5" />
							)}
						</Button>
						{!isFullscreen && (
							<Button
								variant="ghost"
								size="icon-xs"
								onClick={() => setShowVideo((v) => !v)}
								title={showVideo ? "Hide video preview" : "Show video preview"}
								aria-label={
									showVideo ? "Hide video preview" : "Show video preview"
								}
							>
								{showVideo ? (
									<VideoOff className="size-3.5" />
								) : (
									<Video className="size-3.5" />
								)}
							</Button>
						)}
						<Button
							variant="ghost"
							size="icon-xs"
							onClick={() => void toggleFullscreen()}
							title={isFullscreen ? "Exit fullscreen (F)" : "Fullscreen (F)"}
							aria-label={isFullscreen ? "Exit fullscreen" : "Enter fullscreen"}
						>
							{isFullscreen ? (
								<Minimize2 className="size-3.5" />
							) : (
								<Maximize2 className="size-3.5" />
							)}
						</Button>
					</>
				)}

				<div className="flex items-center gap-1.5">
					<Button
						variant="ghost"
						size="icon-xs"
						onClick={() => {
							if (volumePct > 0) {
								prevVolumeRef.current = volumePct;
								setVolumePct(0);
							} else {
								setVolumePct(prevVolumeRef.current || 100);
							}
						}}
						title={volumePct === 0 ? "Unmute" : "Mute"}
						aria-label={volumePct === 0 ? "Unmute" : "Mute"}
					>
						{volumePct === 0 ? (
							<VolumeX className="size-3.5" />
						) : volumePct <= 100 ? (
							<Volume1 className="size-3.5" />
						) : (
							<Volume2 className="size-3.5 text-primary" />
						)}
					</Button>
					<input
						type="range"
						min={0}
						max={200}
						step={5}
						value={volumePct}
						aria-label="Volume (0% to 200%)"
						aria-valuetext={`${volumePct}%`}
						onChange={(e) => {
							ensureAudioGain();
							setVolumePct(Number(e.target.value));
						}}
						className="h-1.5 w-16 cursor-pointer accent-primary"
					/>
					<span
						className={`w-9 font-mono text-[11px] ${
							isFullscreen ? "text-white/80" : "text-muted-foreground"
						}`}
					>
						{volumePct}%
					</span>
				</div>

				<Button
					variant="outline"
					size="xs"
					onClick={cycleSpeed}
					title="Playback speed"
					aria-label={`Playback speed: ${playbackRate}x`}
					className={`font-mono ${isFullscreen ? "border-white/30 bg-black/50 text-white hover:bg-white/20" : ""}`}
				>
					{playbackRate}x
				</Button>
			</div>
		</div>
	);

	return (
		<div className="border-b border-border bg-card px-4 py-3">
			{isVideo ? (
				<div
					ref={videoContainerRef}
					className={
						showVideo
							? "group relative mb-3 flex items-center justify-center overflow-hidden rounded-md bg-black"
							: "hidden"
					}
				>
					<video
						ref={mediaRef as React.RefObject<HTMLVideoElement>}
						playsInline
						onClick={togglePlay}
						onDoubleClick={() => void toggleFullscreen()}
						style={
							!isFullscreen && videoMaxHeight !== undefined
								? { maxHeight: `${videoMaxHeight}px` }
								: undefined
						}
						className={
							isFullscreen
								? "h-full w-full cursor-pointer object-contain"
								: videoMaxHeight === 0
									? "hidden"
									: "max-h-56 w-full cursor-pointer object-contain"
						}
						{...sharedMediaProps}
					>
						<track kind="captions" />
					</video>

					{activeSubtitle && (
						<div
							className={`pointer-events-none absolute inset-x-4 flex justify-center ${
								isFullscreen ? "bottom-16" : "bottom-3"
							}`}
						>
							<span
								className={`max-w-3xl rounded bg-black/80 px-3 py-1 text-center font-medium text-white shadow-sm ${
									isFullscreen ? "text-lg leading-snug" : "text-xs leading-snug"
								}`}
							>
								{activeSubtitle}
							</span>
						</div>
					)}

					{!isFullscreen && (
						<Button
							type="button"
							variant="secondary"
							size="icon-xs"
							onClick={() => void toggleFullscreen()}
							title="Fullscreen (F)"
							aria-label="Enter fullscreen"
							className="absolute right-2 bottom-2 bg-black/60 text-white opacity-0 transition-opacity hover:bg-black/80 group-hover:opacity-100 focus-visible:opacity-100"
						>
							<Maximize2 className="size-3.5" />
						</Button>
					)}

					{isFullscreen && (
						<div
							className={`absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/90 via-black/60 to-transparent px-4 pt-8 pb-3 text-white transition-opacity ${
								isPlaying
									? "opacity-0 group-hover:opacity-100 focus-within:opacity-100"
									: "opacity-100"
							}`}
						>
							{controlsBar}
						</div>
					)}
				</div>
			) : (
				<audio
					ref={mediaRef as React.RefObject<HTMLAudioElement>}
					{...sharedMediaProps}
				>
					<track kind="captions" />
				</audio>
			)}

			{!isFullscreen && controlsBar}

			{mediaError && (
				<p className="mt-2 text-xs text-destructive" role="alert">
					Could not load media stream. Ensure the backend is running and click
					Play to retry.
				</p>
			)}
		</div>
	);
}
