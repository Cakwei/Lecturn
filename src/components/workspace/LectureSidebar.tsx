import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useStore } from "@tanstack/react-store";
import {
	ChevronDown,
	ChevronRight,
	FileAudio,
	Folder,
	FolderInput,
	FolderPlus,
	Moon,
	Pencil,
	Plus,
	Settings,
	Sun,
	Tag,
	Trash2,
	UploadCloud,
} from "lucide-react";
import type * as React from "react";
import { useId, useRef, useState } from "react";
import { Button } from "#/components/ui/button.tsx";
import {
	ContextMenu,
	ContextMenuContent,
	ContextMenuItem,
	ContextMenuLabel,
	ContextMenuSeparator,
	ContextMenuSub,
	ContextMenuSubContent,
	ContextMenuSubTrigger,
	ContextMenuTrigger,
} from "#/components/ui/context-menu.tsx";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "#/components/ui/dialog.tsx";
import { Input } from "#/components/ui/input.tsx";
import { Label } from "#/components/ui/label.tsx";
import { formatTimestamp } from "#/lib/ai/windowing.ts";
import { lectureApi } from "#/lib/api/client.ts";
import type { Lecture } from "#/lib/api/types.ts";
import { platformAdapter } from "#/lib/platform/adapter.ts";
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

const FOLDERS_STORAGE_KEY = "lecturn.folders.v1";
const SUPPORTED_MEDIA_EXT_RE =
	/\.(mp3|wav|m4a|mp4|mkv|webm|ogg|opus|flac|aac|mov|m4v|avi|wma)$/i;
const SUPPORTED_MEDIA_LABEL =
	"MP3, WAV, M4A, MP4, MKV, WebM, OGG, Opus, FLAC, AAC, MOV, M4V, AVI, WMA";

const STATUS_BADGE: Record<Lecture["status"], string> = {
	uploaded: "bg-secondary text-secondary-foreground",
	chunking: "bg-amber-500/15 text-amber-700 dark:text-amber-300",
	transcribing: "bg-sky-500/15 text-sky-700 dark:text-sky-300",
	paused: "bg-orange-500/15 text-orange-700 dark:text-orange-300",
	completed: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
	failed: "bg-destructive/15 text-destructive",
};

function loadSavedFolders(): string[] {
	if (typeof window === "undefined") return [];
	try {
		const raw = window.localStorage.getItem(FOLDERS_STORAGE_KEY);
		if (!raw) return [];
		const parsed = JSON.parse(raw);
		if (!Array.isArray(parsed)) return [];
		return Array.from(
			new Set(parsed.map((f) => String(f).trim()).filter(Boolean)),
		);
	} catch {
		return [];
	}
}

function persistFolders(folders: string[]) {
	if (typeof window === "undefined") return;
	try {
		window.localStorage.setItem(FOLDERS_STORAGE_KEY, JSON.stringify(folders));
	} catch {
		// Ignore storage errors
	}
}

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
	const courseInputId = useId();
	const newFolderInputId = useId();
	const renameFolderInputId = useId();
	const editTitleInputId = useId();
	const editCourseInputId = useId();
	const editTagsInputId = useId();

	const [courseFilter, setCourseFilter] = useState("");
	const [selectedTag, setSelectedTag] = useState<string | null>(null);
	const [customFolders, setCustomFolders] =
		useState<string[]>(loadSavedFolders);
	const [collapsedCourses, setCollapsedCourses] = useState<
		Record<string, boolean>
	>({});
	const [importTargetCourse, setImportTargetCourse] = useState<string | null>(
		null,
	);
	const [dragOverFolder, setDragOverFolder] = useState<string | null>(null);
	const [uploadPct, setUploadPct] = useState<number | null>(null);
	const [uploadError, setUploadError] = useState<string | null>(null);
	const [isDragging, setIsDragging] = useState(false);
	const dragDepthRef = useRef(0);

	// Dialog states
	const [pendingDuplicate, setPendingDuplicate] = useState<{
		file: File;
		existing: Lecture;
		numberedTitle: string;
	} | null>(null);
	const [pendingDelete, setPendingDelete] = useState<Lecture | null>(null);
	const [newFolderOpen, setNewFolderOpen] = useState(false);
	const [newFolderName, setNewFolderName] = useState("");
	const [moveAfterCreateLectureId, setMoveAfterCreateLectureId] = useState<
		string | null
	>(null);

	const [renamingFolder, setRenamingFolder] = useState<string | null>(null);
	const [renameFolderValue, setRenameFolderValue] = useState("");
	const [deletingFolder, setDeletingFolder] = useState<string | null>(null);

	const [editingLecture, setEditingLecture] = useState<Lecture | null>(null);
	const [editTitle, setEditTitle] = useState("");
	const [editCourse, setEditCourse] = useState("");
	const [editTags, setEditTags] = useState("");

	const saveFolders = (updater: (prev: string[]) => string[]) => {
		setCustomFolders((prev) => {
			const next = Array.from(
				new Set(
					updater(prev)
						.map((f) => f.trim())
						.filter(Boolean),
				),
			);
			persistFolders(next);
			return next;
		});
	};

	const uploadMutation = useMutation({
		mutationFn: async (vars: {
			file: File;
			title: string;
			course?: string;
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
				{
					title: vars.title,
					course: vars.course,
				},
				(done, total) => {
					setUploadPct(Math.round((done / Math.max(1, total)) * 100));
				},
			);
		},
		onSuccess: async (lecture) => {
			setUploadPct(null);
			setImportTargetCourse(null);
			await queryClient.invalidateQueries({ queryKey: ["lectures"] });
			setActiveLecture(lecture.id);
		},
		onError: (err) => {
			setUploadPct(null);
			setImportTargetCourse(null);
			setUploadError(err instanceof Error ? err.message : "Upload failed");
		},
	});

	const localImportMutation = useMutation({
		mutationFn: (vars: { filePath: string; title: string; course?: string }) =>
			lectureApi.registerLocalLecture({
				file_path: vars.filePath,
				title: vars.title,
				course: vars.course,
			}),
		onSuccess: async (lecture) => {
			setUploadError(null);
			setImportTargetCourse(null);
			await queryClient.invalidateQueries({ queryKey: ["lectures"] });
			setActiveLecture(lecture.id);
		},
		onError: (err) => {
			setImportTargetCourse(null);
			setUploadError(
				err instanceof Error ? err.message : "Local file import failed",
			);
		},
	});

	const handleImportClick = async (targetCourse?: string | null) => {
		const resolvedCourse = targetCourse ?? null;
		setImportTargetCourse(resolvedCourse);
		if (platformAdapter.kind === "tauri-desktop") {
			try {
				const picked = await platformAdapter.pickMediaFile();
				if (!picked) {
					setImportTargetCourse(null);
					return;
				}
				const filename = picked.split(/[\\/]/).pop() || "lecture";
				if (!SUPPORTED_MEDIA_EXT_RE.test(filename)) {
					setImportTargetCourse(null);
					setUploadError(
						`Unsupported file format. Please select an audio or video file (${SUPPORTED_MEDIA_LABEL}).`,
					);
					return;
				}
				const title = filename.replace(/\.[^.]+$/, "") || filename;
				localImportMutation.mutate({
					filePath: picked,
					title,
					course: resolvedCourse ?? undefined,
				});
				return;
			} catch {
				// Fall back to standard file input if native picker fails
			}
		}
		fileInputRef.current?.click();
	};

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

	const updateLectureMutation = useMutation({
		mutationFn: (vars: {
			id: string;
			title?: string;
			course?: string | null;
			tags?: string[];
		}) =>
			lectureApi.updateLecture(vars.id, {
				title: vars.title,
				course: vars.course,
				tags: vars.tags,
			}),
		onSuccess: async (_lec, vars) => {
			const trimmedCourse = vars.course?.trim();
			if (trimmedCourse) {
				saveFolders((prev) => [...prev, trimmedCourse]);
			}
			setEditingLecture(null);
			await queryClient.invalidateQueries({ queryKey: ["lectures"] });
		},
	});

	const folderBatchMutation = useMutation({
		mutationFn: async (vars: { oldName: string; newName: string | null }) => {
			const affected = lectures.filter(
				(l) => (l.course?.trim() || "") === vars.oldName,
			);
			await Promise.all(
				affected.map((l) =>
					lectureApi.updateLecture(l.id, { course: vars.newName }),
				),
			);
			return vars;
		},
		onSuccess: async ({ oldName, newName }) => {
			saveFolders((prev) => {
				const withoutOld = prev.filter((f) => f !== oldName);
				return newName ? [...withoutOld, newName] : withoutOld;
			});
			setRenamingFolder(null);
			setDeletingFolder(null);
			await queryClient.invalidateQueries({ queryKey: ["lectures"] });
		},
	});

	const queueFileImport = (file: File) => {
		if (!isSupportedMedia(file)) {
			setImportTargetCourse(null);
			setUploadError(
				`Unsupported file format. Please select an audio or video file (${SUPPORTED_MEDIA_LABEL}).`,
			);
			return;
		}
		setUploadError(null);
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
		uploadMutation.mutate({
			file,
			title: baseTitle,
			course: importTargetCourse ?? undefined,
		});
	};

	const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
		const file = e.target.files?.[0];
		if (file) {
			queueFileImport(file);
		}
		e.target.value = "";
	};

	const isSupportedMedia = (file: File): boolean => {
		if (SUPPORTED_MEDIA_EXT_RE.test(file.name)) {
			return true;
		}
		return file.type.startsWith("audio/") || file.type.startsWith("video/");
	};

	const handleDragEnter = (e: React.DragEvent) => {
		if (e.dataTransfer.types.includes("application/x-lecturn-lecture-id")) {
			return;
		}
		e.preventDefault();
		e.stopPropagation();
		dragDepthRef.current += 1;
		setIsDragging(true);
	};

	const handleDragOver = (e: React.DragEvent) => {
		if (e.dataTransfer.types.includes("application/x-lecturn-lecture-id")) {
			return;
		}
		e.preventDefault();
		e.stopPropagation();
	};

	const handleDragLeave = (e: React.DragEvent) => {
		if (e.dataTransfer.types.includes("application/x-lecturn-lecture-id")) {
			return;
		}
		e.preventDefault();
		e.stopPropagation();
		dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
		if (dragDepthRef.current === 0) {
			setIsDragging(false);
		}
	};

	const handleDrop = (e: React.DragEvent) => {
		if (e.dataTransfer.types.includes("application/x-lecturn-lecture-id")) {
			return;
		}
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

	const allFolders = Array.from(
		new Set([
			...customFolders,
			...lectures.map((l) => l.course?.trim() || "").filter(Boolean),
		]),
	).sort((a, b) => a.localeCompare(b));

	const allTags = Array.from(
		new Set(lectures.flatMap((l) => l.tags ?? [])),
	).sort((a, b) => a.localeCompare(b));

	const filtered = lectures.filter((l) => {
		if (selectedTag && !(l.tags ?? []).includes(selectedTag)) {
			return false;
		}
		const q = courseFilter.trim().toLowerCase();
		if (!q) return true;
		return (
			l.title.toLowerCase().includes(q) ||
			(l.course?.toLowerCase().includes(q) ?? false) ||
			(l.tags ?? []).some((t) => t.toLowerCase().includes(q))
		);
	});

	const hasAnyFolders = allFolders.length > 0;
	const groupedLectures = (() => {
		if (!hasAnyFolders) {
			return [{ course: null as string | null, items: filtered }];
		}
		const map = new Map<string, Lecture[]>();
		for (const folder of allFolders) {
			if (
				!courseFilter.trim() ||
				folder.toLowerCase().includes(courseFilter.trim().toLowerCase())
			) {
				map.set(folder, []);
			}
		}
		for (const lec of filtered) {
			const key = lec.course?.trim() || "Uncategorized";
			const list = map.get(key) ?? [];
			list.push(lec);
			map.set(key, list);
		}
		return Array.from(map.entries())
			.sort(([a], [b]) => {
				if (a === "Uncategorized") return 1;
				if (b === "Uncategorized") return -1;
				return a.localeCompare(b);
			})
			.map(([course, items]) => ({ course, items }));
	})();

	const openEditDialog = (lec: Lecture) => {
		setEditingLecture(lec);
		setEditTitle(lec.title);
		setEditCourse(lec.course ?? "");
		setEditTags((lec.tags ?? []).join(", "));
	};

	return (
		<aside
			aria-label="Lecture library"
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
						{/* 
					<p className="text-xs text-muted-foreground">
							3+ hour study workspace
						</p>
					*/}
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
					accept="audio/*,video/*,.mp3,.wav,.m4a,.mp4,.mkv,.webm,.ogg,.opus,.flac,.aac,.mov,.m4v,.avi,.wma"
					className="hidden"
					onChange={handleFileChange}
				/>
				<div className="flex items-center gap-1.5">
					<Button
						className="flex-1 justify-start gap-2"
						disabled={uploadMutation.isPending || localImportMutation.isPending}
						onClick={() => void handleImportClick(null)}
					>
						{uploadMutation.isPending || localImportMutation.isPending ? (
							<UploadCloud className="size-4 animate-pulse" />
						) : (
							<Plus className="size-4" />
						)}
						{uploadMutation.isPending
							? `Uploading (${uploadPct ?? 0}%)...`
							: localImportMutation.isPending
								? "Importing..."
								: "Import Lecture"}
					</Button>
					<Button
						type="button"
						variant="outline"
						size="icon"
						title="New Folder"
						aria-label="New Folder"
						onClick={() => {
							setMoveAfterCreateLectureId(null);
							setNewFolderName("");
							setNewFolderOpen(true);
						}}
					>
						<FolderPlus className="size-4" />
					</Button>
				</div>

				{uploadError && (
					<p className="text-xs text-destructive" role="alert">
						{uploadError}
					</p>
				)}

				<Input
					id={courseInputId}
					type="search"
					aria-label="Filter lectures by title, folder, or tag"
					placeholder="Filter by title, folder, or tag..."
					value={courseFilter}
					onChange={(e) => setCourseFilter(e.target.value)}
					className="h-8 text-xs"
				/>

				{allTags.length > 0 && (
					<div className="flex flex-wrap gap-1 pt-0.5">
						{allTags.map((tag) => {
							const active = selectedTag === tag;
							return (
								<button
									key={tag}
									type="button"
									aria-pressed={active}
									onClick={() => setSelectedTag(active ? null : tag)}
									className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium transition-colors ${
										active
											? "bg-primary text-primary-foreground"
											: "bg-secondary text-secondary-foreground hover:bg-secondary/80"
									}`}
								>
									<Tag className="size-2.5" />
									{tag}
								</button>
							);
						})}
					</div>
				)}
			</div>

			<ContextMenu>
				<ContextMenuTrigger asChild>
					<div className="flex-1 overflow-y-auto overscroll-contain p-2">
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
						) : groupedLectures.length === 0 ||
							(groupedLectures.length === 1 &&
								groupedLectures[0].course === null &&
								groupedLectures[0].items.length === 0) ? (
							<div className="flex flex-col items-center justify-center gap-2 p-6 text-center text-xs text-muted-foreground">
								<FileAudio className="size-8 opacity-40" />
								<p>
									No lectures yet. Right-click to create a folder or drag &amp;
									drop an audio/video file.
								</p>
							</div>
						) : (
							<div className="space-y-2">
								{groupedLectures.map(({ course, items }) => {
									const isCollapsed = course
										? Boolean(collapsedCourses[course])
										: false;
									const isRealFolder =
										course !== null && course !== "Uncategorized";
									const isDropTarget =
										course !== null && dragOverFolder === course;

									const folderHeader = course ? (
										<section
											aria-label={`${course} folder`}
											onDragOver={(e) => {
												if (
													e.dataTransfer.types.includes(
														"application/x-lecturn-lecture-id",
													)
												) {
													e.preventDefault();
													setDragOverFolder(course);
												}
											}}
											onDragLeave={() => {
												if (dragOverFolder === course) setDragOverFolder(null);
											}}
											onDrop={(e) => {
												const lecId = e.dataTransfer.getData(
													"application/x-lecturn-lecture-id",
												);
												setDragOverFolder(null);
												if (!lecId) return;
												e.preventDefault();
												updateLectureMutation.mutate({
													id: lecId,
													course: isRealFolder ? course : null,
												});
											}}
											className={`group/folder flex items-center gap-1 rounded px-2 py-1 transition-colors ${
												isDropTarget
													? "bg-primary/15 text-primary ring-1 ring-primary/40"
													: "text-muted-foreground hover:bg-accent/40 hover:text-foreground"
											}`}
										>
											<button
												type="button"
												aria-expanded={!isCollapsed}
												onClick={() =>
													setCollapsedCourses((prev) => ({
														...prev,
														[course]: !prev[course],
													}))
												}
												className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-[11px] font-semibold uppercase tracking-wider"
											>
												{isCollapsed ? (
													<ChevronRight className="size-3.5 shrink-0" />
												) : (
													<ChevronDown className="size-3.5 shrink-0" />
												)}
												<Folder className="size-3.5 shrink-0" />
												<span className="truncate">{course}</span>
												<span className="ml-auto text-[10px] font-normal">
													{items.length}
												</span>
											</button>
											{isRealFolder && (
												<Button
													type="button"
													variant="ghost"
													size="icon-xs"
													className="size-5 opacity-0 transition-opacity group-hover/folder:opacity-100 focus-visible:opacity-100"
													title={`Import into ${course}`}
													aria-label={`Import into ${course}`}
													onClick={() => void handleImportClick(course)}
												>
													<Plus className="size-3" />
												</Button>
											)}
										</section>
									) : null;

									return (
										<div key={course ?? "__all__"} className="space-y-1">
											{course ? (
												<ContextMenu>
													<ContextMenuTrigger asChild>
														{folderHeader}
													</ContextMenuTrigger>
													<ContextMenuContent>
														<ContextMenuLabel>{course}</ContextMenuLabel>
														<ContextMenuSeparator />
														{isRealFolder && (
															<ContextMenuItem
																onSelect={() => void handleImportClick(course)}
															>
																<Plus />
																Import Lecture Here
															</ContextMenuItem>
														)}
														<ContextMenuItem
															onSelect={() => {
																setMoveAfterCreateLectureId(null);
																setNewFolderName("");
																setNewFolderOpen(true);
															}}
														>
															<FolderPlus />
															New Folder
														</ContextMenuItem>
														{isRealFolder && (
															<>
																<ContextMenuItem
																	onSelect={() => {
																		setRenamingFolder(course);
																		setRenameFolderValue(course);
																	}}
																>
																	<Pencil />
																	Rename Folder
																</ContextMenuItem>
																<ContextMenuSeparator />
																<ContextMenuItem
																	variant="destructive"
																	onSelect={() => setDeletingFolder(course)}
																>
																	<Trash2 />
																	Delete Folder
																</ContextMenuItem>
															</>
														)}
													</ContextMenuContent>
												</ContextMenu>
											) : null}

											{!isCollapsed && (
												<ul className="space-y-1">
													{items.map((lec) => {
														const isSelected = lec.id === activeLectureId;
														return (
															<li key={lec.id}>
																<ContextMenu>
																	<ContextMenuTrigger asChild>
																		<section
																			aria-label={lec.title}
																			draggable
																			onDragStart={(e) => {
																				e.dataTransfer.setData(
																					"application/x-lecturn-lecture-id",
																					lec.id,
																				);
																				e.dataTransfer.effectAllowed = "move";
																			}}
																			className={`group flex items-start justify-between gap-2 rounded-md px-2.5 py-2 transition-colors ${
																				isSelected
																					? "bg-accent text-accent-foreground"
																					: "hover:bg-accent/50"
																			}`}
																		>
																			<button
																				type="button"
																				aria-current={
																					isSelected ? "true" : undefined
																				}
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
																					{lec.duration_ms ? (
																						<span>
																							{formatTimestamp(lec.duration_ms)}
																						</span>
																					) : null}
																				</div>
																				{(lec.tags ?? []).length > 0 && (
																					<div className="mt-1.5 flex flex-wrap gap-1">
																						{(lec.tags ?? []).map((t) => (
																							<span
																								key={t}
																								className="rounded bg-secondary px-1.5 py-0.5 text-[10px] text-secondary-foreground"
																							>
																								#{t}
																							</span>
																						))}
																					</div>
																				)}
																			</button>
																			<div className="flex items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
																				<Button
																					variant="ghost"
																					size="icon-xs"
																					aria-label={`Edit ${lec.title}`}
																					title="Edit details & tags"
																					onClick={() => openEditDialog(lec)}
																				>
																					<Pencil className="size-3 text-muted-foreground" />
																				</Button>
																				<Button
																					variant="ghost"
																					size="icon-xs"
																					aria-label={`Delete ${lec.title}`}
																					onClick={() => setPendingDelete(lec)}
																				>
																					<Trash2 className="size-3.5 text-muted-foreground hover:text-destructive" />
																				</Button>
																			</div>
																		</section>
																	</ContextMenuTrigger>
																	<ContextMenuContent>
																		<ContextMenuItem
																			onSelect={() => openEditDialog(lec)}
																		>
																			<Pencil />
																			Edit Title, Folder &amp; Tags
																		</ContextMenuItem>
																		<ContextMenuSub>
																			<ContextMenuSubTrigger>
																				<FolderInput />
																				Move to Folder
																			</ContextMenuSubTrigger>
																			<ContextMenuSubContent>
																				<ContextMenuItem
																					onSelect={() =>
																						updateLectureMutation.mutate({
																							id: lec.id,
																							course: null,
																						})
																					}
																				>
																					Uncategorized
																				</ContextMenuItem>
																				{allFolders.length > 0 && (
																					<ContextMenuSeparator />
																				)}
																				{allFolders.map((folder) => (
																					<ContextMenuItem
																						key={folder}
																						disabled={
																							(lec.course?.trim() || "") ===
																							folder
																						}
																						onSelect={() =>
																							updateLectureMutation.mutate({
																								id: lec.id,
																								course: folder,
																							})
																						}
																					>
																						<Folder />
																						{folder}
																					</ContextMenuItem>
																				))}
																				<ContextMenuSeparator />
																				<ContextMenuItem
																					onSelect={() => {
																						setMoveAfterCreateLectureId(lec.id);
																						setNewFolderName("");
																						setNewFolderOpen(true);
																					}}
																				>
																					<FolderPlus />
																					New Folder...
																				</ContextMenuItem>
																			</ContextMenuSubContent>
																		</ContextMenuSub>
																		<ContextMenuSeparator />
																		<ContextMenuItem
																			variant="destructive"
																			onSelect={() => setPendingDelete(lec)}
																		>
																			<Trash2 />
																			Delete Lecture
																		</ContextMenuItem>
																	</ContextMenuContent>
																</ContextMenu>
															</li>
														);
													})}
												</ul>
											)}
										</div>
									);
								})}
							</div>
						)}
					</div>
				</ContextMenuTrigger>
				<ContextMenuContent>
					<ContextMenuItem
						onSelect={() => {
							setMoveAfterCreateLectureId(null);
							setNewFolderName("");
							setNewFolderOpen(true);
						}}
					>
						<FolderPlus />
						New Folder
					</ContextMenuItem>
					<ContextMenuItem onSelect={() => void handleImportClick(null)}>
						<Plus />
						Import Lecture
					</ContextMenuItem>
				</ContextMenuContent>
			</ContextMenu>

			{/* New Folder Dialog */}
			<Dialog open={newFolderOpen} onOpenChange={setNewFolderOpen}>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>New Folder</DialogTitle>
						<DialogDescription>
							Create a course or topic folder to organize your lectures.
						</DialogDescription>
					</DialogHeader>
					<form
						onSubmit={(e) => {
							e.preventDefault();
							const trimmed = newFolderName.trim();
							if (!trimmed) return;
							saveFolders((prev) => [...prev, trimmed]);
							if (moveAfterCreateLectureId) {
								updateLectureMutation.mutate({
									id: moveAfterCreateLectureId,
									course: trimmed,
								});
							}
							setMoveAfterCreateLectureId(null);
							setNewFolderOpen(false);
						}}
						className="space-y-4"
					>
						<div className="space-y-1.5">
							<Label htmlFor={newFolderInputId}>Folder Name</Label>
							<Input
								id={newFolderInputId}
								value={newFolderName}
								onChange={(e) => setNewFolderName(e.target.value)}
								placeholder="e.g. CS 229 — Machine Learning"
								autoFocus
							/>
						</div>
						<DialogFooter>
							<Button
								type="button"
								variant="outline"
								onClick={() => setNewFolderOpen(false)}
							>
								Cancel
							</Button>
							<Button type="submit" disabled={!newFolderName.trim()}>
								Create Folder
							</Button>
						</DialogFooter>
					</form>
				</DialogContent>
			</Dialog>

			{/* Rename Folder Dialog */}
			<Dialog
				open={Boolean(renamingFolder)}
				onOpenChange={(open) => {
					if (!open) setRenamingFolder(null);
				}}
			>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>Rename Folder</DialogTitle>
						<DialogDescription>
							All lectures inside &ldquo;{renamingFolder}&rdquo; will be moved
							to the new folder name.
						</DialogDescription>
					</DialogHeader>
					<form
						onSubmit={(e) => {
							e.preventDefault();
							const trimmed = renameFolderValue.trim();
							if (!renamingFolder || !trimmed || trimmed === renamingFolder) {
								setRenamingFolder(null);
								return;
							}
							folderBatchMutation.mutate({
								oldName: renamingFolder,
								newName: trimmed,
							});
						}}
						className="space-y-4"
					>
						<div className="space-y-1.5">
							<Label htmlFor={renameFolderInputId}>Folder Name</Label>
							<Input
								id={renameFolderInputId}
								value={renameFolderValue}
								onChange={(e) => setRenameFolderValue(e.target.value)}
								autoFocus
							/>
						</div>
						<DialogFooter>
							<Button
								type="button"
								variant="outline"
								onClick={() => setRenamingFolder(null)}
							>
								Cancel
							</Button>
							<Button
								type="submit"
								disabled={
									!renameFolderValue.trim() || folderBatchMutation.isPending
								}
							>
								{folderBatchMutation.isPending ? "Saving..." : "Rename"}
							</Button>
						</DialogFooter>
					</form>
				</DialogContent>
			</Dialog>

			{/* Delete Folder Dialog */}
			<Dialog
				open={Boolean(deletingFolder)}
				onOpenChange={(open) => {
					if (!open) setDeletingFolder(null);
				}}
			>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>Delete Folder?</DialogTitle>
						<DialogDescription>
							This removes the folder &ldquo;{deletingFolder}&rdquo;. Any
							lectures inside will be kept under Uncategorized.
						</DialogDescription>
					</DialogHeader>
					<DialogFooter>
						<Button
							type="button"
							variant="outline"
							onClick={() => setDeletingFolder(null)}
						>
							Cancel
						</Button>
						<Button
							type="button"
							variant="destructive"
							disabled={folderBatchMutation.isPending}
							onClick={() => {
								if (!deletingFolder) return;
								folderBatchMutation.mutate({
									oldName: deletingFolder,
									newName: null,
								});
							}}
						>
							{folderBatchMutation.isPending ? "Deleting..." : "Delete Folder"}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>

			{/* Edit Lecture Dialog */}
			<Dialog
				open={Boolean(editingLecture)}
				onOpenChange={(open) => {
					if (!open) setEditingLecture(null);
				}}
			>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>Edit Lecture</DialogTitle>
						<DialogDescription>
							Update the lecture title, folder, and tags.
						</DialogDescription>
					</DialogHeader>
					<form
						onSubmit={(e) => {
							e.preventDefault();
							if (!editingLecture || !editTitle.trim()) return;
							const parsedTags = editTags
								.split(",")
								.map((t) => t.trim())
								.filter(Boolean);
							updateLectureMutation.mutate({
								id: editingLecture.id,
								title: editTitle.trim(),
								course: editCourse.trim() || null,
								tags: parsedTags,
							});
						}}
						className="space-y-3"
					>
						<div className="space-y-1.5">
							<Label htmlFor={editTitleInputId}>Title</Label>
							<Input
								id={editTitleInputId}
								value={editTitle}
								onChange={(e) => setEditTitle(e.target.value)}
								autoFocus
							/>
						</div>
						<div className="space-y-1.5">
							<Label htmlFor={editCourseInputId}>Folder / Course</Label>
							<Input
								id={editCourseInputId}
								value={editCourse}
								onChange={(e) => setEditCourse(e.target.value)}
								placeholder="Leave blank for Uncategorized"
							/>
						</div>
						<div className="space-y-1.5">
							<Label htmlFor={editTagsInputId}>Tags (comma-separated)</Label>
							<Input
								id={editTagsInputId}
								value={editTags}
								onChange={(e) => setEditTags(e.target.value)}
								placeholder="e.g. midterm, neural-nets"
							/>
						</div>
						<DialogFooter className="pt-2">
							<Button
								type="button"
								variant="outline"
								onClick={() => setEditingLecture(null)}
							>
								Cancel
							</Button>
							<Button
								type="submit"
								disabled={!editTitle.trim() || updateLectureMutation.isPending}
							>
								{updateLectureMutation.isPending ? "Saving..." : "Save Changes"}
							</Button>
						</DialogFooter>
					</form>
				</DialogContent>
			</Dialog>

			{/* Duplicate File Prompt */}
			<Dialog
				open={Boolean(pendingDuplicate)}
				onOpenChange={(open) => {
					if (!open) setPendingDuplicate(null);
				}}
			>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>Duplicate Lecture Found</DialogTitle>
						<DialogDescription>
							A lecture named{" "}
							<strong className="text-foreground">
								{pendingDuplicate?.existing.title}
							</strong>{" "}
							already exists. Would you like to overwrite it or keep both?
						</DialogDescription>
					</DialogHeader>
					<DialogFooter>
						<Button
							type="button"
							variant="outline"
							onClick={() => setPendingDuplicate(null)}
						>
							Cancel
						</Button>
						<Button
							type="button"
							variant="secondary"
							onClick={() => {
								if (!pendingDuplicate) return;
								const { file, numberedTitle } = pendingDuplicate;
								setPendingDuplicate(null);
								uploadMutation.mutate({ file, title: numberedTitle });
							}}
						>
							Save as &ldquo;{pendingDuplicate?.numberedTitle}&rdquo;
						</Button>
						<Button
							type="button"
							variant="destructive"
							onClick={() => {
								if (!pendingDuplicate) return;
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
					</DialogFooter>
				</DialogContent>
			</Dialog>

			{/* Confirm Delete Lecture Prompt */}
			<Dialog
				open={Boolean(pendingDelete)}
				onOpenChange={(open) => {
					if (!open) setPendingDelete(null);
				}}
			>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>Delete Lecture?</DialogTitle>
						<DialogDescription>
							This will permanently delete{" "}
							<strong className="text-foreground">
								{pendingDelete?.title}
							</strong>{" "}
							and its transcript.
						</DialogDescription>
					</DialogHeader>
					<DialogFooter>
						<Button
							type="button"
							variant="outline"
							onClick={() => setPendingDelete(null)}
						>
							Cancel
						</Button>
						<Button
							type="button"
							variant="destructive"
							disabled={deleteMutation.isPending}
							onClick={() => {
								if (pendingDelete) deleteMutation.mutate(pendingDelete.id);
							}}
						>
							{deleteMutation.isPending ? "Deleting..." : "Delete"}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</aside>
	);
}
