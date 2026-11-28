import { useStore } from "@tanstack/react-store";
import { Pause, Play, RotateCcw, RotateCw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "#/components/ui/button.tsx";
import { formatTimestamp } from "#/lib/ai/windowing.ts";
import { lectureApi } from "#/lib/api/client.ts";
import type { Lecture } from "#/lib/api/types.ts";
import { workspaceStore } from "#/stores/workspace.ts";

interface MediaPlayerProps {
	lecture: Lecture;
}

const SPEED_OPTIONS = [0.75, 1, 1.25, 1.5, 1.75, 2, 2.5];

export function MediaPlayer({ lecture }: MediaPlayerProps) {
	const audioRef = useRef<HTMLAudioElement>(null);
	const seekRequest = useStore(workspaceStore, (s) => s.seekRequest);

	const [isPlaying, setIsPlaying] = useState(false);
	const [currentMs, setCurrentMs] = useState(0);
	const [durationMs, setDurationMs] = useState(lecture.duration_ms ?? 0);
	const [playbackRate, setPlaybackRate] = useState(1);
	const [mediaError, setMediaError] = useState(false);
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

	// Reset playback cleanly whenever switching to a different lecture
	useEffect(() => {
		void mediaUrl;
		if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
		retryCountRef.current = 0;
		setMediaError(false);
		setIsPlaying(false);
		setCurrentMs(0);

		const el = audioRef.current;
		if (el) {
			el.pause();
			el.currentTime = 0;
			el.load();
		}
	}, [mediaUrl]);

	// Handle external seek requests (from transcript lines or summary timestamps)
	useEffect(() => {
		if (!seekRequest || !audioRef.current) return;
		audioRef.current.currentTime = seekRequest.ms / 1000;
		setCurrentMs(seekRequest.ms);
		if (audioRef.current.paused) {
			void audioRef.current.play().catch(() => {});
		}
	}, [seekRequest]);

	const togglePlay = () => {
		const el = audioRef.current;
		if (!el) return;
		if (el.error || el.readyState === 0) {
			el.load();
		}
		if (el.paused) {
			void el.play().catch(() => {});
		} else {
			el.pause();
		}
	};

	const skipBy = (deltaSec: number) => {
		const el = audioRef.current;
		if (!el) return;
		const next = Math.max(0, el.currentTime + deltaSec);
		el.currentTime = next;
		const nextMs = Math.round(next * 1000);
		setCurrentMs(nextMs);
		workspaceStore.setState((prev) => ({ ...prev, currentTimeMs: nextMs }));
	};

	const cycleSpeed = () => {
		const idx = SPEED_OPTIONS.indexOf(playbackRate);
		const next = SPEED_OPTIONS[(idx + 1) % SPEED_OPTIONS.length];
		setPlaybackRate(next);
		if (audioRef.current) {
			audioRef.current.playbackRate = next;
		}
	};

	const maxSec = Math.max(1, Math.floor(durationMs / 1000));
	const currentSec = Math.min(maxSec, Math.floor(currentMs / 1000));

	return (
		<div className="border-b border-border bg-card px-4 py-3">
			<audio
				ref={audioRef}
				src={mediaUrl}
				preload="metadata"
				onPlay={() => setIsPlaying(true)}
				onPause={() => setIsPlaying(false)}
				onCanPlay={() => {
					retryCountRef.current = 0;
					setMediaError(false);
				}}
				onError={() => {
					// On app reopen, local FastAPI may still be booting for 1-2s;
					// retry loading the media stream automatically.
					if (retryCountRef.current >= 8) {
						setMediaError(true);
						return;
					}
					retryCountRef.current += 1;
					const delayMs = Math.min(2000, 400 * retryCountRef.current);
					if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
					retryTimerRef.current = setTimeout(() => {
						audioRef.current?.load();
					}, delayMs);
				}}
				onLoadedMetadata={(e) => {
					retryCountRef.current = 0;
					setMediaError(false);
					const dur = e.currentTarget.duration;
					if (Number.isFinite(dur) && dur > 0) {
						setDurationMs(Math.round(dur * 1000));
					}
				}}
				onTimeUpdate={(e) => {
					const ms = Math.round(e.currentTarget.currentTime * 1000);
					setCurrentMs(ms);
					workspaceStore.setState((prev) => ({
						...prev,
						currentTimeMs: ms,
					}));
				}}
			>
				<track kind="captions" />
			</audio>

			<div className="flex flex-wrap items-center gap-3">
				<div className="flex items-center gap-1">
					<Button
						variant="ghost"
						size="icon-sm"
						onClick={() => skipBy(-15)}
						aria-label="Rewind 15 seconds"
						title="Rewind 15s"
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
						title="Forward 15s"
					>
						<RotateCw className="size-4" />
					</Button>
				</div>

				<div className="flex min-w-[180px] flex-1 items-center gap-2">
					<span className="w-16 text-right font-mono text-xs text-muted-foreground">
						{formatTimestamp(currentMs)}
					</span>
					<input
						type="range"
						min={0}
						max={maxSec}
						value={currentSec}
						aria-label="Seek lecture audio"
						onChange={(e) => {
							const sec = Number(e.target.value);
							if (audioRef.current) {
								audioRef.current.currentTime = sec;
							}
							const ms = sec * 1000;
							setCurrentMs(ms);
							workspaceStore.setState((prev) => ({
								...prev,
								currentTimeMs: ms,
							}));
						}}
						className="h-1.5 flex-1 cursor-pointer accent-primary"
					/>
					<span className="w-16 font-mono text-xs text-muted-foreground">
						{formatTimestamp(durationMs)}
					</span>
				</div>

				<Button
					variant="outline"
					size="xs"
					onClick={cycleSpeed}
					title="Playback speed"
					className="font-mono"
				>
					{playbackRate}x
				</Button>
			</div>

			{mediaError && (
				<p className="mt-2 text-xs text-destructive" role="alert">
					Could not load media stream. Ensure the backend is running and click
					Play to retry.
				</p>
			)}
		</div>
	);
}
