import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useStore } from "@tanstack/react-store";
import { BookOpen, FileAudio, Library } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "#/components/ui/button.tsx";
import { LectureSidebar } from "#/components/workspace/LectureSidebar.tsx";
import { MediaPlayer } from "#/components/workspace/MediaPlayer.tsx";
import { SettingsDialog } from "#/components/workspace/SettingsDialog.tsx";
import { SummaryAndChatPane } from "#/components/workspace/SummaryAndChatPane.tsx";
import { TranscriptViewer } from "#/components/workspace/TranscriptViewer.tsx";
import { lectureApi } from "#/lib/api/client.ts";
import { platformAdapter } from "#/lib/platform/adapter.ts";
import {
	hydrateAiSecrets,
	type MobileTab,
	setActiveLecture,
	workspaceStore,
} from "#/stores/workspace.ts";

export const Route = createFileRoute("/")({ component: LectureWorkspace });

function LectureWorkspace() {
	const activeLectureId = useStore(workspaceStore, (s) => s.activeLectureId);
	const mobileTab = useStore(workspaceStore, (s) => s.mobileTab);
	const [settingsOpen, setSettingsOpen] = useState(false);

	// Initialize API base URL and Stronghold-encrypted BYOK keys on startup
	useEffect(() => {
		void platformAdapter.getApiBaseUrl().then((url) => {
			lectureApi.setBaseUrl(url);
		});
		void hydrateAiSecrets();
	}, []);

	const { data: lectures = [], isLoading } = useQuery({
		queryKey: ["lectures"],
		queryFn: () => lectureApi.listLectures(),
	});

	// Auto-select first lecture if none active
	useEffect(() => {
		if (!activeLectureId && lectures.length > 0) {
			setActiveLecture(lectures[0].id);
		}
	}, [activeLectureId, lectures]);

	const activeLecture = lectures.find((l) => l.id === activeLectureId) ?? null;

	const { data: summaries = [] } = useQuery({
		queryKey: ["summaries", activeLecture?.id ?? "none"],
		queryFn: () =>
			activeLecture ? lectureApi.listSummaries(activeLecture.id) : [],
		enabled: Boolean(activeLecture),
	});

	const setMobileTab = (tab: MobileTab) => {
		workspaceStore.setState((prev) => ({ ...prev, mobileTab: tab }));
	};

	return (
		<div className="flex h-dvh flex-col overflow-hidden bg-background text-foreground">
			{/* Mobile Tab Switcher (hidden on lg+ desktop 3-pane layout) */}
			<nav
				aria-label="Workspace sections"
				className="flex items-center justify-around border-b border-border bg-card px-2 py-1.5 lg:hidden"
			>
				<Button
					variant={mobileTab === "library" ? "secondary" : "ghost"}
					size="sm"
					onClick={() => setMobileTab("library")}
				>
					<Library className="size-4" />
					Library
				</Button>
				<Button
					variant={mobileTab === "transcript" ? "secondary" : "ghost"}
					size="sm"
					onClick={() => setMobileTab("transcript")}
				>
					<FileAudio className="size-4" />
					Transcript
				</Button>
				<Button
					variant={mobileTab === "ai" ? "secondary" : "ghost"}
					size="sm"
					onClick={() => setMobileTab("ai")}
				>
					<BookOpen className="size-4" />
					Summary & Q&A
				</Button>
			</nav>

			{/* Responsive 3-Pane Desktop Grid / Tabbed Mobile View */}
			<div className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[280px_minmax(0,1fr)_minmax(360px,440px)]">
				<div
					className={`min-h-0 ${mobileTab === "library" ? "block" : "hidden"} lg:block`}
				>
					<LectureSidebar
						lectures={lectures}
						isLoading={isLoading}
						onOpenSettings={() => setSettingsOpen(true)}
					/>
				</div>

				<main
					className={`flex min-h-0 flex-col ${mobileTab === "transcript" ? "flex" : "hidden"} lg:flex`}
				>
					{activeLecture ? (
						<>
							<div className="border-b border-border bg-card/50 px-4 py-2.5">
								<h2 className="truncate text-base font-semibold">
									{activeLecture.title}
								</h2>
								<p className="truncate text-xs text-muted-foreground">
									{activeLecture.original_filename}
									{activeLecture.course ? ` • ${activeLecture.course}` : ""}
								</p>
							</div>
							<MediaPlayer lecture={activeLecture} />
							<TranscriptViewer
								key={activeLecture.id}
								lecture={activeLecture}
								latestSummaryMarkdown={summaries[0]?.content_markdown}
							/>
						</>
					) : (
						<div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
							<FileAudio className="size-12 text-muted-foreground/40" />
							<div className="max-w-sm space-y-1">
								<h2 className="text-lg font-semibold">
									Select or Import a Lecture
								</h2>
								<p className="text-sm text-muted-foreground">
									Import a 3+ hour audio or video lecture from the sidebar to
									transcribe with Whisper and generate a structured study guide.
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

				<div
					className={`min-h-0 ${mobileTab === "ai" ? "block" : "hidden"} lg:block`}
				>
					{activeLecture ? (
						<SummaryAndChatPane lecture={activeLecture} />
					) : (
						<aside className="hidden h-full items-center justify-center border-l border-border bg-card p-6 text-center text-xs text-muted-foreground lg:flex">
							Summary & Q&A will appear once a lecture is selected.
						</aside>
					)}
				</div>
			</div>

			<SettingsDialog
				open={settingsOpen}
				onClose={() => setSettingsOpen(false)}
			/>
		</div>
	);
}
