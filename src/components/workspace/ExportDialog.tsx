import { CheckCircle2, FolderOpen, X } from "lucide-react";
import type * as React from "react";
import { useEffect, useId, useRef, useState } from "react";
import { Button } from "#/components/ui/button.tsx";
import { Input } from "#/components/ui/input.tsx";
import { Label } from "#/components/ui/label.tsx";
import type { Lecture, TranscriptSegment } from "#/lib/api/types.ts";
import {
	downloadTextFile,
	toMarkdownExport,
	toPlainTextExport,
	toSrtExport,
	toVttExport,
} from "#/lib/export/formatters.ts";
import { platformAdapter } from "#/lib/platform/adapter.ts";

export type ExportFormat = "md" | "srt" | "vtt" | "txt";

interface ExportDialogProps {
	open: boolean;
	lecture: Lecture;
	segments: TranscriptSegment[];
	latestSummaryMarkdown?: string;
	onClose: () => void;
}

const EXT_LABELS: Record<ExportFormat, string> = {
	md: "Markdown (.md) — Summary + Transcript",
	srt: "SubRip Subtitles (.srt)",
	vtt: "WebVTT Subtitles (.vtt)",
	txt: "Plain Text (.txt)",
};

export function ExportDialog({
	open,
	lecture,
	segments,
	latestSummaryMarkdown,
	onClose,
}: ExportDialogProps) {
	const dialogRef = useRef<HTMLDialogElement>(null);
	const titleId = useId();
	const dirInputId = useId();
	const fileInputId = useId();

	const baseSlug = lecture.title
		.replace(/[^a-z0-9-_]+/gi, "_")
		.replace(/^_+|_+$/g, "")
		.toLowerCase();

	const [format, setFormat] = useState<ExportFormat>("md");
	const [directory, setDirectory] = useState("");
	const [filename, setFilename] = useState(`${baseSlug || "lecture"}.md`);
	const [savedPath, setSavedPath] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [isSaving, setIsSaving] = useState(false);

	const isDesktop = platformAdapter.kind === "tauri-desktop";

	useEffect(() => {
		const dialog = dialogRef.current;
		if (!dialog) return;
		if (open && !dialog.open) {
			setSavedPath(null);
			setError(null);
			setFilename(`${baseSlug || "lecture"}.${format}`);
			void platformAdapter.getDefaultExportDir().then((dir) => {
				if (dir) setDirectory(dir);
			});
			dialog.showModal();
		} else if (!open && dialog.open) {
			dialog.close();
		}
	}, [open, baseSlug, format]);

	const handleFormatChange = (next: ExportFormat) => {
		setFormat(next);
		const stem = filename.replace(/\.[^.]+$/, "") || baseSlug || "lecture";
		setFilename(`${stem}.${next}`);
	};

	const handleBrowse = async () => {
		try {
			const picked = await platformAdapter.pickExportDirectory();
			if (picked) setDirectory(picked);
		} catch (err) {
			setError(err instanceof Error ? err.message : "Failed to pick folder");
		}
	};

	const buildContent = (): string => {
		switch (format) {
			case "md":
				return toMarkdownExport(lecture, segments, latestSummaryMarkdown);
			case "srt":
				return toSrtExport(segments);
			case "vtt":
				return toVttExport(segments);
			case "txt":
				return toPlainTextExport(segments);
		}
	};

	const handleExport = async (e: React.FormEvent) => {
		e.preventDefault();
		setError(null);
		setSavedPath(null);
		setIsSaving(true);

		try {
			const content = buildContent();
			if (isDesktop) {
				if (!directory.trim()) {
					throw new Error("Please specify an output directory.");
				}
				const written = await platformAdapter.saveExportFile(
					directory,
					filename,
					content,
				);
				setSavedPath(written);
			} else {
				downloadTextFile(
					filename,
					content,
					format === "md"
						? "text/markdown;charset=utf-8"
						: "text/plain;charset=utf-8",
				);
				onClose();
			}
		} catch (err) {
			setError(err instanceof Error ? err.message : "Export failed");
		} finally {
			setIsSaving(false);
		}
	};

	return (
		<dialog
			ref={dialogRef}
			aria-labelledby={titleId}
			{...({ closedby: "any" } as Record<string, string>)}
			onClose={() => {
				if (dialogRef.current) dialogRef.current.returnValue = "";
				onClose();
			}}
			className="m-auto w-full max-w-md rounded-xl border border-border bg-card p-0 text-card-foreground shadow-xl"
		>
			<form onSubmit={handleExport} className="space-y-4 p-6">
				<div className="flex items-center justify-between">
					<h2 id={titleId} className="text-lg font-semibold">
						Export Lecture
					</h2>
					<Button
						type="button"
						variant="ghost"
						size="icon-sm"
						onClick={onClose}
						aria-label="Close export dialog"
					>
						<X className="size-4" />
					</Button>
				</div>

				<div className="space-y-1.5">
					<Label htmlFor={`${titleId}-format`}>Format</Label>
					<select
						id={`${titleId}-format`}
						value={format}
						onChange={(e) => handleFormatChange(e.target.value as ExportFormat)}
						className="h-9 w-full rounded-md border border-input bg-background px-2.5 text-sm"
					>
						{Object.entries(EXT_LABELS).map(([k, label]) => (
							<option key={k} value={k}>
								{label}
							</option>
						))}
					</select>
				</div>

				{isDesktop && (
					<div className="space-y-1.5">
						<Label htmlFor={dirInputId}>Output Directory</Label>
						<div className="flex gap-2">
							<Input
								id={dirInputId}
								value={directory}
								onChange={(e) => setDirectory(e.target.value)}
								placeholder="/path/to/export"
								className="flex-1 text-xs"
							/>
							<Button
								type="button"
								variant="outline"
								size="sm"
								onClick={handleBrowse}
							>
								<FolderOpen className="size-4" />
								Browse
							</Button>
						</div>
					</div>
				)}

				<div className="space-y-1.5">
					<Label htmlFor={fileInputId}>Filename</Label>
					<Input
						id={fileInputId}
						value={filename}
						onChange={(e) => setFilename(e.target.value)}
						autoFocus
					/>
				</div>

				{error && (
					<p className="text-xs text-destructive" role="alert">
						{error}
					</p>
				)}

				{savedPath && (
					<div className="flex items-center gap-2 rounded-md bg-emerald-500/10 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-300">
						<CheckCircle2 className="size-4 shrink-0" />
						<span className="truncate">Saved to {savedPath}</span>
					</div>
				)}

				<div className="flex justify-end gap-2 pt-2">
					<Button type="button" variant="outline" onClick={onClose}>
						Close
					</Button>
					<Button type="submit" disabled={isSaving || !filename.trim()}>
						{isSaving ? "Exporting..." : "Export"}
					</Button>
				</div>
			</form>
		</dialog>
	);
}
