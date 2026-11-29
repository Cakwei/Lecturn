import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useStore } from "@tanstack/react-store";
import {
	FileAudio,
	Moon,
	Plus,
	Settings,
	Sun,
	Trash2,
	UploadCloud,
} from "lucide-react";
import type * as React from "react";
import { useEffect, useId, useRef, useState } from "react";
import { Button } from "#/components/ui/button.tsx";
import { Input } from "#/components/ui/input.tsx";
import { formatTimestamp } from "#/lib/ai/windowing.ts";
import { lectureApi } from "#/lib/api/client.ts";
import type { Lecture } from "#/lib/api/types.ts";
import {
	setActiveLecture,
	toggleTheme,
	workspaceStore,
} from "#/stores/workspace.ts";

interface LectureSidebarProps {
	lectures: Lecture[];
	isLoading: boolean;
	onOpenSettings: () => void;
}

const STATUS_BADGE: Record<Lecture["status"], string> = {
	uploaded: "bg-secondary text-secondary-foreground",
	chunking: "bg-amber-500/15 text-amber-700 dark:text-amber-300",
	transcribing: "bg-sky-500/15 text-sky-700 dark:text-sky-300",
	paused: "bg-orange-500/15 text-orange-700 dark:text-orange-300",
	completed: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
	failed: "bg-destructive/15 text-destructive",
};

function nextNumberedTitle(baseTitle: string, lectures: Lecture[]): string {
	const existingTitles = new Set(
		lectures.map((l) => l.title.trim().toLowerCase()),
	);
	let counter = 2;
	while (existingTitles.has(`${baseTitle} (${counter})`.toLowerCase())) {
		counter += 1;
	}
	return `${baseTitle} (${counter})`;
}

export function LectureSidebar({
	lectures,
	isLoading,
	onOpenSettings,
}: LectureSidebarProps) {
	const queryClient = useQueryClient();
	const activeLectureId = useStore(workspaceStore, (s) => s.activeLectureId);
	const theme = useStore(workspaceStore, (s) => s.theme);
	const fileInputRef = useRef<HTMLInputElement>(null);
	const dupDialogRef = useRef<HTMLDialogElement>(null);
	const deleteDialogRef = useRef<HTMLDialogElement>(null);
	const courseInputId = useId();
	const dupTitleId = useId();
	const deleteTitleId = useId();

	const [courseFilter, setCourseFilter] = useState("");
	const [uploadPct, setUploadPct] = useState<number | null>(null);
	const [uploadError, setUploadError] = useState<string | null>(null);
	const [isDragging, setIsDragging] = useState(false);
	const dragDepthRef = useRef(0);

	const [pendingDuplicate, setPendingDuplicate] = useState<{
		file: File;
		existing: Lecture;
		numberedTitle: string;
	} | null>(null);
	const [pendingDelete, setPendingDelete] = useState<Lecture | null>(null);

	useEffect(() => {
		const dialog = dupDialogRef.current;
		if (!dialog) return;
		if (pendingDuplicate && !dialog.open) {
			dialog.showModal();
		} else if (!pendingDuplicate && dialog.open) {
			dialog.close();
		}
	}, [pendingDuplicate]);

	useEffect(() => {
		const dialog = deleteDialogRef.current;
		if (!dialog) return;
		if (pendingDelete && !dialog.open) {
			dialog.showModal();
		} else if (!pendingDelete && dialog.open) {
			dialog.close();
		}
	}, [pendingDelete]);

	const uploadMutation = useMutation({
		mutationFn: async (vars: {
			file: File;
			title: string;
			overwriteId?: string;
		}) => {
			setUploadError(null);
			setUploadPct(0);
			if (vars.overwriteId) {
				await lectureApi.deleteLecture(vars.overwriteId);
				if (activeLectureId === vars.overwriteId) {
					setActiveLecture(null);
				}
			}
			return lectureApi.uploadLectureChunked(
				vars.file,
				{ title: vars.title, course: courseFilter.trim() || undefined },
				(done, total) => {
					setUploadPct(Math.round((done / Math.max(1, total)) * 100));
				},
			);
		},
		onSuccess: async (lecture) => {
			setUploadPct(null);
			await queryClient.invalidateQueries({ queryKey: ["lectures"] });
			setActiveLecture(lecture.id);
		},
		onError: (err) => {
			setUploadPct(null);
			setUploadError(err instanceof Error ? err.message : "Upload failed");
		},
	});

	const deleteMutation = useMutation({
		mutationFn: (id: string) => lectureApi.deleteLecture(id),
		onSuccess: async (_, deletedId) => {
			if (activeLectureId === deletedId) {
				setActiveLecture(null);
			}
			setPendingDelete(null);
			await queryClient.invalidateQueries({ queryKey: ["lectures"] });
		},
	});

	const queueFileImport = (file: File) => {
		const baseTitle = file.name.replace(/\.[^.]+$/, "");
		const existing = lectures.find(
			(l) =>
				l.original_filename.toLowerCase() === file.name.toLowerCase() ||
				l.title.toLowerCase() === baseTitle.toLowerCase(),
		);
		if (existing) {
			setPendingDuplicate({
				file,
				existing,
				numberedTitle: nextNumberedTitle(baseTitle, lectures),
			});
			return;
		}
		uploadMutation.mutate({ file, title: baseTitle });
	};

	const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
		const file = e.target.files?.[0];
		if (file) {
			queueFileImport(file);
		}
		e.target.value = "";
	};

	const isSupportedMedia = (file: File): boolean => {
		if (file.type.startsWith("audio/") || file.type.startsWith("video/")) {
			return true;
		}
		return /\.(mp3|wav|m4a|mp4|mkv|webm|ogg|flac|aac|mov)$/i.test(file.name);
	};

	const handleDragEnter = (e: React.DragEvent) => {
		e.preventDefault();
		e.stopPropagation();
		dragDepthRef.current += 1;
		setIsDragging(true);
	};

	const handleDragOver = (e: React.DragEvent) => {
		e.preventDefault();
		e.stopPropagation();
	};

	const handleDragLeave = (e: React.DragEvent) => {
		e.preventDefault();
		e.stopPropagation();
		dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
		if (dragDepthRef.current === 0) {
			setIsDragging(false);
		}
	};

	const handleDrop = (e: React.DragEvent) => {
		e.preventDefault();
		e.stopPropagation();
		dragDepthRef.current = 0;
		setIsDragging(false);

		if (uploadMutation.isPending) return;
		const file = e.dataTransfer.files?.[0];
		if (!file) return;
		if (!isSupportedMedia(file)) {
			setUploadError("Please drop an audio or video file.");
			return;
		}
		queueFileImport(file);
	};

	const filtered = lectures.filter((l) => {
		const q = courseFilter.trim().toLowerCase();
		if (!q) return true;
		return (
			l.title.toLowerCase().includes(q) ||
			(l.course?.toLowerCase().includes(q) ?? false)
		);
	});

	return (
		<aside
			onDragEnter={handleDragEnter}
			onDragOver={handleDragOver}
			onDragLeave={handleDragLeave}
			onDrop={handleDrop}
			className={`relative flex h-full flex-col border-r border-border bg-sidebar text-sidebar-foreground transition-colors ${
				isDragging ? "ring-2 ring-inset ring-primary bg-primary/5" : ""
			}`}
		>
			{isDragging && (
				<div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center bg-background/80 p-4 text-center backdrop-blur-xs">
					<div className="rounded-lg border-2 border-dashed border-primary px-4 py-6 text-xs font-medium text-primary">
						Drop audio or video file to import
					</div>
				</div>
			)}

			<div className="flex items-center justify-between border-b border-border px-4 py-3">
				<div className="flex items-center gap-2.5">
					<img
						src="/lecturn-logo.png"
						alt="Lecturn"
						className="size-7 rounded-md shadow-xs"
					/>
					<div>
						<h1 className="text-sm font-semibold tracking-tight">Lecturn</h1>
						<p className="text-xs text-muted-foreground">
							3+ hour study workspace
						</p>
					</div>
				</div>
				<div className="flex items-center gap-1">
					<Button
						variant="ghost"
						size="icon-sm"
						onClick={toggleTheme}
						aria-label={
							theme === "dark" ? "Switch to light mode" : "Switch to dark mode"
						}
						title={
							theme === "dark" ? "Switch to light mode" : "Switch to dark mode"
						}
					>
						{theme === "dark" ? (
							<Sun className="size-4" />
						) : (
							<Moon className="size-4" />
						)}
					</Button>
					<Button
						variant="ghost"
						size="icon-sm"
						onClick={onOpenSettings}
						aria-label="Open settings"
						title="Settings & FFmpeg Setup"
					>
						<Settings className="size-4" />
					</Button>
				</div>
			</div>

			<div className="space-y-2 border-b border-border p-3">
				<input
					ref={fileInputRef}
					type="file"
					accept="audio/*,video/*,.mp3,.wav,.m4a,.mp4,.mkv,.webm"
					className="hidden"
					onChange={handleFileChange}
				/>
				<Button
					className="w-full justify-start gap-2"
					disabled={uploadMutation.isPending}
					onClick={() => fileInputRef.current?.click()}
				>
					{uploadMutation.isPending ? (
						<UploadCloud className="size-4 animate-pulse" />
					) : (
						<Plus className="size-4" />
					)}
					{uploadMutation.isPending
						? `Uploading (${uploadPct ?? 0}%)...`
						: "Import Lecture"}
				</Button>

				{uploadError && (
					<p className="text-xs text-destructive" role="alert">
						{uploadError}
					</p>
				)}

				<Input
					id={courseInputId}
					type="search"
					placeholder="Filter by title or course..."
					value={courseFilter}
					onChange={(e) => setCourseFilter(e.target.value)}
					className="h-8 text-xs"
				/>
			</div>

			<div className="flex-1 overflow-y-auto p-2">
				{isLoading ? (
					<ul className="space-y-2 p-1" aria-label="Loading lectures">
						{[0, 1, 2, 3].map((i) => (
							<li
								key={i}
								className="animate-pulse space-y-2 rounded-md bg-muted/50 p-2.5"
							>
								<div className="h-3.5 w-3/4 rounded bg-muted" />
								<div className="h-3 w-1/2 rounded bg-muted" />
							</li>
						))}
					</ul>
				) : filtered.length === 0 ? (
					<div className="flex flex-col items-center justify-center gap-2 p-6 text-center text-xs text-muted-foreground">
						<FileAudio className="size-8 opacity-40" />
						<p>No lectures yet. Drag & drop or import an audio/video file.</p>
					</div>
				) : (
					<ul className="space-y-1">
						{filtered.map((lec) => {
							const isSelected = lec.id === activeLectureId;
							return (
								<li key={lec.id}>
									<div
										className={`group flex items-start justify-between gap-2 rounded-md px-2.5 py-2 transition-colors ${
											isSelected
												? "bg-accent text-accent-foreground"
												: "hover:bg-accent/50"
										}`}
									>
										<button
											type="button"
											onClick={() => setActiveLecture(lec.id)}
											className="min-w-0 flex-1 text-left"
										>
											<div className="truncate text-sm font-medium">
												{lec.title}
											</div>
											<div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
												<span
													className={`rounded px-1.5 py-0.5 font-medium capitalize ${STATUS_BADGE[lec.status]}`}
												>
													{lec.status}
												</span>
												{lec.course && (
													<span className="truncate">{lec.course}</span>
												)}
												{lec.duration_ms ? (
													<span>{formatTimestamp(lec.duration_ms)}</span>
												) : null}
											</div>
										</button>
										<Button
											variant="ghost"
											size="icon-xs"
											className="opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
											aria-label={`Delete ${lec.title}`}
											onClick={() => setPendingDelete(lec)}
										>
											<Trash2 className="size-3.5 text-muted-foreground hover:text-destructive" />
										</Button>
									</div>
								</li>
							);
						})}
					</ul>
				)}
			</div>

			{/* Duplicate File Prompt */}
			<dialog
				ref={dupDialogRef}
				aria-labelledby={dupTitleId}
				{...({ closedby: "any" } as Record<string, string>)}
				onClose={() => {
					if (dupDialogRef.current) dupDialogRef.current.returnValue = "";
					setPendingDuplicate(null);
				}}
				className="m-auto w-full max-w-md rounded-xl border border-border bg-card p-6 text-card-foreground shadow-xl"
			>
				{pendingDuplicate && (
					<div className="space-y-4">
						<h1 id={dupTitleId} className="text-base font-semibold">
							Duplicate Lecture Found
						</h1>
						<p className="text-sm text-muted-foreground">
							A lecture named{" "}
							<strong className="text-foreground">
								{pendingDuplicate.existing.title}
							</strong>{" "}
							already exists. Would you like to overwrite it or keep both?
						</p>
						<div className="flex flex-wrap justify-end gap-2 pt-2">
							<Button
								type="button"
								variant="outline"
								autoFocus
								onClick={() => setPendingDuplicate(null)}
							>
								Cancel
							</Button>
							<Button
								type="button"
								variant="secondary"
								onClick={() => {
									const { file, numberedTitle } = pendingDuplicate;
									setPendingDuplicate(null);
									uploadMutation.mutate({ file, title: numberedTitle });
								}}
							>
								Save as &ldquo;{pendingDuplicate.numberedTitle}&rdquo;
							</Button>
							<Button
								type="button"
								variant="destructive"
								onClick={() => {
									const { file, existing } = pendingDuplicate;
									setPendingDuplicate(null);
									uploadMutation.mutate({
										file,
										title: existing.title,
										overwriteId: existing.id,
									});
								}}
							>
								Overwrite
							</Button>
						</div>
					</div>
				)}
			</dialog>

			{/* Confirm Delete Prompt */}
			<dialog
				ref={deleteDialogRef}
				aria-labelledby={deleteTitleId}
				{...({ closedby: "any" } as Record<string, string>)}
				onClose={() => {
					if (deleteDialogRef.current) deleteDialogRef.current.returnValue = "";
					setPendingDelete(null);
				}}
				className="m-auto w-full max-w-sm rounded-xl border border-border bg-card p-6 text-card-foreground shadow-xl"
			>
				{pendingDelete && (
					<div className="space-y-4">
						<h1 id={deleteTitleId} className="text-base font-semibold">
							Delete Lecture?
						</h1>
						<p className="text-sm text-muted-foreground">
							This will permanently delete{" "}
							<strong className="text-foreground">{pendingDelete.title}</strong>{" "}
							and its transcript.
						</p>
						<div className="flex justify-end gap-2 pt-2">
							<Button
								type="button"
								variant="outline"
								autoFocus
								onClick={() => setPendingDelete(null)}
							>
								Cancel
							</Button>
							<Button
								type="button"
								variant="destructive"
								disabled={deleteMutation.isPending}
								onClick={() => deleteMutation.mutate(pendingDelete.id)}
							>
								{deleteMutation.isPending ? "Deleting..." : "Delete"}
							</Button>
						</div>
					</div>
				)}
			</dialog>
		</aside>
	);
}
