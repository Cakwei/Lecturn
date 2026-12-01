import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useStore } from "@tanstack/react-store";
import {
	ArrowLeft,
	CheckCircle2,
	Cpu,
	Download,
	HardDrive,
	RefreshCw,
	Server,
	Sparkles,
	Terminal,
	Trash2,
} from "lucide-react";
import type * as React from "react";
import { useEffect, useId, useState } from "react";
import { Button } from "#/components/ui/button.tsx";
import { Input } from "#/components/ui/input.tsx";
import { Label } from "#/components/ui/label.tsx";
import { type AiProviderId, DEFAULT_MODELS } from "#/lib/ai/providers.ts";
import { lectureApi } from "#/lib/api/client.ts";
import type { OcrInstallProgress } from "#/lib/api/types.ts";
import {
	type FfmpegInstallProgress,
	platformAdapter,
} from "#/lib/platform/adapter.ts";
import { updateAiSettings, workspaceStore } from "#/stores/workspace.ts";

interface SettingsDialogProps {
	open: boolean;
	onClose: () => void;
}

type SettingsTab = "ai" | "models" | "backend" | "storage" | "system";

const SETTINGS_TABS: Array<{
	id: SettingsTab;
	label: string;
	icon: React.ComponentType<{ className?: string }>;
}> = [
	{ id: "ai", label: "AI & Providers", icon: Sparkles },
	{ id: "models", label: "STT Models", icon: Cpu },
	{ id: "backend", label: "Backend & Media", icon: Server },
	{ id: "storage", label: "Storage", icon: HardDrive },
	{ id: "system", label: "System", icon: Terminal },
];

interface WhisperModelCatalogItem {
	id: string;
	name: string;
	size: string;
	summary: string;
}

const WHISPER_MODEL_CATALOG: WhisperModelCatalogItem[] = [
	{
		id: "large-v3-turbo",
		name: "Whisper Large v3 Turbo",
		size: "~1.6 GB",
		summary: "Best balance of speed and multilingual lecture accuracy.",
	},
	{
		id: "distil-large-v3",
		name: "Distil-Whisper Large v3",
		size: "~1.5 GB",
		summary: "5–6x faster for English lectures with near-large-v3 quality.",
	},
	{
		id: "large-v3",
		name: "Whisper Large v3",
		size: "~3.1 GB",
		summary: "Maximum transcription accuracy for heavy accents & jargon.",
	},
	{
		id: "medium",
		name: "Whisper Medium",
		size: "~1.5 GB",
		summary: "Solid multilingual accuracy for mid-range hardware.",
	},
	{
		id: "small",
		name: "Whisper Small",
		size: "~480 MB",
		summary: "Fast CPU-friendly model for everyday recordings.",
	},
	{
		id: "base",
		name: "Whisper Base",
		size: "~145 MB",
		summary: "Lightweight model for older laptops or quick drafts.",
	},
	{
		id: "tiny",
		name: "Whisper Tiny",
		size: "~75 MB",
		summary: "Fastest footprint; basic accuracy for clear audio.",
	},
];

export function SettingsDialog({ open, onClose }: SettingsDialogProps) {
	const queryClient = useQueryClient();
	const titleId = useId();
	const serverInputId = useId();
	const modelInputId = useId();
	const keyInputId = useId();

	const [activeTab, setActiveTab] = useState<SettingsTab>("ai");

	const storedAi = useStore(workspaceStore, (s) => s.aiSettings);
	const [serverUrl, setServerUrl] = useState(lectureApi.getBaseUrl());
	const [provider, setProvider] = useState<AiProviderId>(storedAi.provider);
	const [model, setModel] = useState(storedAi.model);
	const [apiKeys, setApiKeys] = useState<Partial<Record<AiProviderId, string>>>(
		storedAi.apiKeys,
	);
	const [ollamaHost, setOllamaHost] = useState(storedAi.ollamaHost);
	const [ffmpegProgress, setFfmpegProgress] =
		useState<FfmpegInstallProgress | null>(null);
	const [ocrProgress, setOcrProgress] = useState<OcrInstallProgress | null>(
		null,
	);
	const [sttModelToInstall, setSttModelToInstall] = useState("large-v3-turbo");
	const [sttInstallMsg, setSttInstallMsg] = useState<string | null>(null);
	const [showLogs, setShowLogs] = useState(false);
	const [updateStatus, setUpdateStatus] = useState<string | null>(null);
	const [updateUrl, setUpdateUrl] = useState<string | null>(null);
	const [checkingUpdate, setCheckingUpdate] = useState(false);
	const [cleanupMessage, setCleanupMessage] = useState<string | null>(null);
	const [testStatus, setTestStatus] = useState<{
		ok: boolean;
		message: string;
	} | null>(null);

	useEffect(() => {
		if (!open) return;
		setTestStatus(null);
		setProvider(storedAi.provider);
		setModel(storedAi.model);
		setApiKeys(storedAi.apiKeys);
		setOllamaHost(storedAi.ollamaHost);
		void platformAdapter.getApiBaseUrl().then((url) => {
			setServerUrl(url);
		});
	}, [open, storedAi]);

	useEffect(() => {
		if (!open) return;
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key === "Escape") {
				onClose();
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [open, onClose]);

	const {
		data: capabilities,
		isLoading: capsLoading,
		isError: capsError,
		refetch: refetchCaps,
	} = useQuery({
		queryKey: ["capabilities", serverUrl],
		queryFn: () => lectureApi.capabilities(),
		enabled: open,
		staleTime: 0,
		retry: false,
	});

	const { data: localFfmpegPath, refetch: refetchLocalFfmpeg } = useQuery({
		queryKey: ["local-ffmpeg"],
		queryFn: () => platformAdapter.checkFfmpegInstalled(),
		enabled: open && platformAdapter.kind === "tauri-desktop",
		staleTime: 0,
	});

	useEffect(() => {
		if (!open) return;
		void refetchCaps();
		if (platformAdapter.kind === "tauri-desktop") {
			void refetchLocalFfmpeg();
		}
	}, [open, refetchCaps, refetchLocalFfmpeg]);

	const ffmpegReady = Boolean(
		capabilities?.ffmpeg_available || localFfmpegPath,
	);

	const installFfmpegMutation = useMutation({
		mutationFn: async () => {
			setFfmpegProgress({
				stage: "starting",
				downloaded_bytes: 0,
				total_bytes: 0,
				percent: 0,
			});
			const nativeRes = await platformAdapter.installFfmpeg((progress) => {
				setFfmpegProgress(progress);
			});
			return nativeRes ?? lectureApi.installFfmpeg();
		},
		onSuccess: () => {
			void queryClient.invalidateQueries({ queryKey: ["capabilities"] });
			void queryClient.invalidateQueries({ queryKey: ["local-ffmpeg"] });
		},
		onSettled: () => {
			setFfmpegProgress(null);
		},
	});

	const { data: ocrStatus } = useQuery({
		queryKey: ["ocr-status", serverUrl],
		queryFn: () => lectureApi.getOcrStatus(),
		enabled: open && !capsError,
		staleTime: 0,
		retry: false,
	});

	const installOcrMutation = useMutation({
		mutationFn: async () => {
			setOcrProgress({ stage: "downloading", percent: 0 });
			await lectureApi.installOcrModels((p) => setOcrProgress(p));
		},
		onSuccess: () => {
			void queryClient.invalidateQueries({ queryKey: ["ocr-status"] });
		},
		onSettled: () => {
			setOcrProgress(null);
		},
	});

	const installSttMutation = useMutation({
		mutationFn: (m: string) => lectureApi.installSttModel(m),
		onSuccess: (res) => {
			setSttInstallMsg(`Model "${res.model}" cached and ready.`);
		},
		onError: (err) => {
			setSttInstallMsg(
				err instanceof Error ? err.message : "Failed to download Whisper model",
			);
		},
	});

	const { data: storageUsage, refetch: refetchStorage } = useQuery({
		queryKey: ["storage-usage", serverUrl],
		queryFn: () => lectureApi.getStorageUsage(),
		enabled: open && !capsError,
		retry: false,
	});

	const cleanupChunksMutation = useMutation({
		mutationFn: () => lectureApi.cleanupCompletedChunks(),
		onSuccess: (res) => {
			const mb = (res.freed_bytes / (1024 * 1024)).toFixed(1);
			setCleanupMessage(
				`Cleaned ${res.cleaned_lectures} lecture(s), freed ${mb} MB.`,
			);
			void refetchStorage();
		},
	});

	const { data: appVersion } = useQuery({
		queryKey: ["app-version"],
		queryFn: () => platformAdapter.getAppVersion(),
		enabled: open && platformAdapter.kind === "tauri-desktop",
	});

	const { data: diagnosticsLogs, refetch: refetchLogs } = useQuery({
		queryKey: ["diagnostics-logs"],
		queryFn: () => platformAdapter.getDiagnosticsLogs(),
		enabled: open && showLogs && platformAdapter.kind === "tauri-desktop",
	});

	const handleCheckUpdates = async () => {
		setCheckingUpdate(true);
		setUpdateStatus(null);
		setUpdateUrl(null);
		try {
			const res = await fetch(
				"https://api.github.com/repos/Cakwei/Lecturn/releases/latest",
			);
			if (!res.ok) {
				setUpdateStatus(`Could not check releases (HTTP ${res.status})`);
				return;
			}
			const data = (await res.json()) as {
				tag_name?: string;
				html_url?: string;
			};
			const latest = (data.tag_name ?? "").replace(/^v/, "");
			const current = (appVersion ?? "").replace(/^v/, "");
			if (!latest) {
				setUpdateStatus("No published releases found yet.");
			} else if (current && latest === current) {
				setUpdateStatus(`You are on the latest version (v${current}).`);
			} else {
				setUpdateStatus(`Update available: v${latest}`);
				setUpdateUrl(
					data.html_url ?? "https://github.com/Cakwei/Lecturn/releases",
				);
			}
		} catch {
			setUpdateStatus("Unable to reach GitHub Releases.");
		} finally {
			setCheckingUpdate(false);
		}
	};

	const testKeyMutation = useMutation({
		mutationFn: () =>
			lectureApi.testAiKey({
				provider,
				model: model.trim() || DEFAULT_MODELS[provider],
				apiKey: apiKeys[provider],
				ollamaHost: ollamaHost.trim() || "http://127.0.0.1:11434",
			}),
		onSuccess: (res) => {
			setTestStatus({
				ok: true,
				message: `Connected (${res.reply || "OK"})`,
			});
		},
		onError: (err) => {
			setTestStatus({
				ok: false,
				message: err instanceof Error ? err.message : "Connection failed",
			});
		},
	});

	const validateHttpUrl = (raw: string, label: string): string => {
		const cleaned = raw.trim().replace(/\/+$/, "");
		let parsed: URL;
		try {
			parsed = new URL(cleaned);
		} catch {
			throw new Error(`Invalid ${label} URL`);
		}
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
			throw new Error(`${label} must use http:// or https://`);
		}
		if (parsed.username || parsed.password) {
			throw new Error(`${label} must not contain embedded credentials`);
		}
		return cleaned;
	};

	const handleSave = async (e: React.FormEvent) => {
		e.preventDefault();
		let cleanedServer: string;
		let cleanedOllama: string;
		try {
			cleanedServer = validateHttpUrl(
				serverUrl || "http://127.0.0.1:8765",
				"FastAPI Backend URL",
			);
			cleanedOllama = validateHttpUrl(
				ollamaHost || "http://127.0.0.1:11434",
				"Ollama Host",
			);
		} catch (err) {
			setTestStatus({
				ok: false,
				message: err instanceof Error ? err.message : "Invalid URL",
			});
			return;
		}
		lectureApi.setBaseUrl(cleanedServer);
		void platformAdapter.setApiBaseUrl(cleanedServer);
		// Close immediately; Stronghold persistence completes in the background
		const savePromise = updateAiSettings({
			provider,
			model: model.trim() || DEFAULT_MODELS[provider],
			apiKeys,
			ollamaHost: cleanedOllama,
		});
		void queryClient.invalidateQueries();
		onClose();
		await savePromise.catch((err) => {
			console.error("Failed to persist Stronghold secrets:", err);
		});
	};

	const currentKey = apiKeys[provider] ?? "";

	if (!open) return null;

	const hasGpu = Boolean(
		capabilities?.cuda_available || capabilities?.mps_available,
	);
	const cpuCount = capabilities?.cpu_count ?? 4;
	const getModelBadge = (modelId: string): string | null => {
		if (hasGpu) {
			if (modelId === "large-v3-turbo" || modelId === "distil-large-v3") {
				return "Highly Recommended";
			}
			if (modelId === "large-v3") return "Best Accuracy";
		} else if (cpuCount >= 8) {
			if (modelId === "distil-large-v3" || modelId === "small") {
				return "Highly Recommended";
			}
		} else if (modelId === "small" || modelId === "base") {
			return "Highly Recommended";
		}
		return null;
	};

	return (
		<section
			aria-labelledby={titleId}
			className="fixed inset-0 z-40 flex flex-col bg-background text-foreground"
		>
			<form onSubmit={handleSave} className="flex min-h-0 flex-1 flex-col">
				<header className="flex items-center justify-between border-b border-border bg-card/60 px-6 py-3.5">
					<div className="flex items-center gap-3">
						<Button
							type="button"
							variant="ghost"
							size="sm"
							onClick={onClose}
							className="gap-1.5"
						>
							<ArrowLeft className="size-4" />
							Back
						</Button>
						<div className="h-5 w-px bg-border" />
						<div>
							<h1
								id={titleId}
								className="text-base font-semibold tracking-tight"
							>
								Settings
							</h1>
							<p className="text-xs text-muted-foreground">
								Configure AI providers, Whisper STT models, local tools, and
								storage.
							</p>
						</div>
					</div>
					<div className="flex items-center gap-2">
						<Button type="button" variant="outline" size="sm" onClick={onClose}>
							Cancel
						</Button>
						<Button type="submit" size="sm">
							Save Settings
						</Button>
					</div>
				</header>

				<div className="mx-auto flex min-h-0 w-full max-w-5xl flex-1 flex-col sm:flex-row">
					<nav
						aria-label="Settings sections"
						className="flex gap-1 overflow-x-auto border-b border-border bg-muted/20 p-3 sm:w-52 sm:shrink-0 sm:flex-col sm:border-r sm:border-b-0"
					>
						{SETTINGS_TABS.map((tab) => {
							const Icon = tab.icon;
							const isActive = activeTab === tab.id;
							return (
								<button
									key={tab.id}
									type="button"
									onClick={() => setActiveTab(tab.id)}
									className={`flex items-center gap-2 whitespace-nowrap rounded-md px-3 py-2 text-left text-xs font-medium transition-colors ${
										isActive
											? "bg-card text-foreground shadow-xs ring-1 ring-border/60"
											: "text-muted-foreground hover:bg-card/60 hover:text-foreground"
									}`}
								>
									<Icon className="size-3.5 shrink-0" />
									{tab.label}
								</button>
							);
						})}
					</nav>

					<div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-6">
						{activeTab === "models" && (
							<div className="space-y-4">
								<div className="rounded-lg border border-border bg-muted/30 p-4 text-xs">
									<div className="flex flex-wrap items-center justify-between gap-2">
										<div className="space-y-0.5">
											<h2 className="text-sm font-semibold">
												Hardware-Aware Model Recommendations
											</h2>
											<p className="text-muted-foreground">
												{capabilities
													? `${capabilities.os_name} (${capabilities.arch}) • ${capabilities.cpu_count} CPU cores • Recommended device: ${capabilities.recommended_device.toUpperCase()} (${capabilities.recommended_compute_type})`
													: "Connect to the backend to inspect your hardware profile."}
											</p>
										</div>
										{capabilities && (
											<span className="rounded-full bg-primary/15 px-2.5 py-0.5 text-[11px] font-medium text-primary">
												{capabilities.cuda_available
													? "NVIDIA CUDA GPU"
													: capabilities.mps_available
														? "Apple Silicon MPS"
														: "CPU Mode"}
											</span>
										)}
									</div>
								</div>

								{sttInstallMsg && (
									<p
										className={`rounded-md border px-3 py-2 text-xs ${
											installSttMutation.isError
												? "border-destructive/40 bg-destructive/10 text-destructive"
												: "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
										}`}
									>
										{sttInstallMsg}
									</p>
								)}

								<div className="grid gap-2.5">
									{WHISPER_MODEL_CATALOG.map((item) => {
										const badge = getModelBadge(item.id);
										const isDownloadingThis =
											installSttMutation.isPending &&
											sttModelToInstall === item.id;
										return (
											<div
												key={item.id}
												className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-card p-3.5 text-xs"
											>
												<div className="min-w-0 flex-1 space-y-1">
													<div className="flex flex-wrap items-center gap-2">
														<span className="text-sm font-semibold">
															{item.name}
														</span>
														<span className="rounded bg-secondary px-1.5 py-0.5 font-mono text-[10px] text-secondary-foreground">
															{item.size}
														</span>
														{badge && (
															<span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
																{badge}
															</span>
														)}
													</div>
													<p className="text-muted-foreground">
														{item.summary}
													</p>
												</div>
												<Button
													type="button"
													size="xs"
													variant={badge ? "default" : "outline"}
													disabled={installSttMutation.isPending || capsError}
													onClick={() => {
														setSttModelToInstall(item.id);
														setSttInstallMsg(null);
														installSttMutation.mutate(item.id);
													}}
												>
													<Download className="size-3" />
													{isDownloadingThis ? "Downloading..." : "Download"}
												</Button>
											</div>
										);
									})}
								</div>
							</div>
						)}
						{/* FastAPI Backend Connection */}
						{activeTab === "backend" && (
							<div className="space-y-2">
								<Label htmlFor={serverInputId}>FastAPI Backend URL</Label>
								<Input
									id={serverInputId}
									value={serverUrl}
									onChange={(e) => setServerUrl(e.target.value)}
									placeholder="http://127.0.0.1:8765"
									autoFocus
								/>
								{capsLoading ? (
									<div className="h-9 animate-pulse rounded-md bg-muted/60" />
								) : (
									<div className="space-y-2">
										{capsError ? (
											<p className="text-xs text-destructive">
												Cannot reach backend at {serverUrl}. Start FastAPI or
												check URL.
											</p>
										) : null}
										{(capabilities ||
											platformAdapter.kind === "tauri-desktop") && (
											<div className="space-y-2 rounded-md bg-muted/60 px-3 py-2 text-xs">
												<div className="flex flex-wrap items-center justify-between gap-2">
													<span>
														{capabilities
															? `${capabilities.os_name} (${capabilities.arch}) • Device: `
															: "Local Desktop Runtime • "}
														{capabilities ? (
															<strong>{capabilities.recommended_device}</strong>
														) : (
															"FFmpeg Check"
														)}
													</span>
													{ffmpegReady ? (
														<span
															className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400"
															title={
																capabilities?.ffmpeg_path ??
																localFfmpegPath ??
																undefined
															}
														>
															<CheckCircle2 className="size-3.5" />
															FFmpeg Ready
														</span>
													) : (
														<Button
															type="button"
															size="xs"
															variant="outline"
															disabled={installFfmpegMutation.isPending}
															onClick={() => installFfmpegMutation.mutate()}
														>
															<Download className="size-3" />
															{installFfmpegMutation.isPending
																? "Installing FFmpeg..."
																: "Install FFmpeg"}
														</Button>
													)}
												</div>

												{installFfmpegMutation.isPending && (
													<div className="space-y-1">
														<div className="flex items-center justify-between text-[11px] text-muted-foreground">
															<span>
																{ffmpegProgress?.stage === "unpacking"
																	? "Unpacking FFmpeg..."
																	: ffmpegProgress?.stage === "downloading"
																		? `Downloading FFmpeg${
																				ffmpegProgress.percent !== null
																					? ` (${ffmpegProgress.percent}%)`
																					: "..."
																			}`
																		: "Preparing FFmpeg download..."}
															</span>
															{ffmpegProgress &&
															ffmpegProgress.total_bytes > 0 ? (
																<span>
																	{(
																		ffmpegProgress.downloaded_bytes /
																		(1024 * 1024)
																	).toFixed(1)}{" "}
																	/{" "}
																	{(
																		ffmpegProgress.total_bytes /
																		(1024 * 1024)
																	).toFixed(1)}{" "}
																	MB
																</span>
															) : null}
														</div>
														<div
															role="progressbar"
															aria-label="FFmpeg installation progress"
															aria-valuemin={0}
															aria-valuemax={100}
															aria-valuenow={
																ffmpegProgress?.percent ?? undefined
															}
															className="h-1.5 w-full overflow-hidden rounded-full bg-background/80"
														>
															{ffmpegProgress?.percent !== null &&
															ffmpegProgress?.percent !== undefined ? (
																<div
																	className="h-full bg-primary transition-[width] duration-150"
																	style={{
																		width: `${ffmpegProgress.percent}%`,
																	}}
																/>
															) : (
																<div className="h-full w-1/3 animate-pulse rounded-full bg-primary" />
															)}
														</div>
													</div>
												)}
											</div>
										)}
									</div>
								)}
								{installFfmpegMutation.isError ? (
									<p className="text-xs text-destructive">
										{installFfmpegMutation.error instanceof Error
											? installFfmpegMutation.error.message
											: "Failed to install FFmpeg"}
									</p>
								) : null}

								{ocrStatus && (
									<div className="space-y-2 rounded-md bg-muted/60 px-3 py-2 text-xs">
										<div className="flex flex-wrap items-center justify-between gap-2">
											<span>
												PaddleOCR Models •{" "}
												<span className="text-muted-foreground">
													{ocrStatus.engine}
												</span>
											</span>
											{ocrStatus.available ? (
												<span className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400">
													<CheckCircle2 className="size-3.5" />
													PaddleOCR Ready
												</span>
											) : (
												<Button
													type="button"
													size="xs"
													variant="outline"
													disabled={installOcrMutation.isPending}
													onClick={() => installOcrMutation.mutate()}
												>
													<Download className="size-3" />
													{installOcrMutation.isPending
														? "Installing PaddleOCR..."
														: "Install PaddleOCR"}
												</Button>
											)}
										</div>

										{installOcrMutation.isPending && (
											<div className="space-y-1">
												<div className="flex items-center justify-between text-[11px] text-muted-foreground">
													<span className="truncate">
														{ocrProgress?.file
															? `Downloading ${ocrProgress.file}...`
															: "Preparing PaddleOCR models..."}
													</span>
													{ocrProgress?.percent !== undefined ? (
														<span>{ocrProgress.percent}%</span>
													) : null}
												</div>
												<div
													role="progressbar"
													aria-label="PaddleOCR installation progress"
													aria-valuemin={0}
													aria-valuemax={100}
													aria-valuenow={ocrProgress?.percent ?? 0}
													className="h-1.5 w-full overflow-hidden rounded-full bg-background/80"
												>
													<div
														className="h-full bg-primary transition-[width] duration-150"
														style={{ width: `${ocrProgress?.percent ?? 0}%` }}
													/>
												</div>
											</div>
										)}
									</div>
								)}
								{installOcrMutation.isError ? (
									<p className="text-xs text-destructive">
										{installOcrMutation.error instanceof Error
											? installOcrMutation.error.message
											: "Failed to install PaddleOCR models"}
									</p>
								) : null}

								<div className="space-y-2 rounded-md bg-muted/60 px-3 py-2 text-xs">
									<div className="flex flex-wrap items-center justify-between gap-2">
										<span className="font-medium">Whisper STT Model</span>
										<div className="flex items-center gap-1.5">
											<select
												aria-label="Whisper model to download"
												value={sttModelToInstall}
												onChange={(e) => {
													setSttModelToInstall(e.target.value);
													setSttInstallMsg(null);
												}}
												className="h-7 rounded-md border border-input bg-background px-2 text-xs"
											>
												<option value="large-v3-turbo">large-v3-turbo</option>
												<option value="large-v3">large-v3</option>
												<option value="distil-large-v3">distil-large-v3</option>
												<option value="medium">medium</option>
												<option value="small">small</option>
												<option value="base">base</option>
												<option value="tiny">tiny</option>
											</select>
											<Button
												type="button"
												size="xs"
												variant="outline"
												disabled={installSttMutation.isPending || capsError}
												onClick={() => {
													setSttInstallMsg(null);
													installSttMutation.mutate(sttModelToInstall);
												}}
											>
												<Download className="size-3" />
												{installSttMutation.isPending
													? "Downloading..."
													: "Download Model"}
											</Button>
										</div>
									</div>
									{sttInstallMsg && (
										<p
											className={`text-[11px] ${
												installSttMutation.isError
													? "text-destructive"
													: "text-emerald-600 dark:text-emerald-400"
											}`}
										>
											{sttInstallMsg}
										</p>
									)}
								</div>
							</div>
						)}

						{activeTab === "storage" && (
							<div className="space-y-3">
								{storageUsage ? (
									<div className="space-y-2 rounded-md bg-muted/60 px-3 py-2 text-xs">
										<div className="flex flex-wrap items-center justify-between gap-2">
											<span className="inline-flex items-center gap-1.5 font-medium">
												<HardDrive className="size-3.5 text-muted-foreground" />
												Storage:{" "}
												{(storageUsage.total_bytes / (1024 * 1024)).toFixed(1)}{" "}
												MB
											</span>
											<Button
												type="button"
												size="xs"
												variant="outline"
												disabled={
													cleanupChunksMutation.isPending ||
													storageUsage.chunks_bytes === 0
												}
												onClick={() => cleanupChunksMutation.mutate()}
											>
												<Trash2 className="size-3" />
												{cleanupChunksMutation.isPending
													? "Cleaning..."
													: `Clean Chunks (${(
															storageUsage.chunks_bytes / (1024 * 1024)
														).toFixed(1)} MB)`}
											</Button>
										</div>
										<p className="text-[11px] text-muted-foreground">
											Media:{" "}
											{(storageUsage.media_bytes / (1024 * 1024)).toFixed(1)} MB
											• Slides:{" "}
											{(storageUsage.slides_bytes / (1024 * 1024)).toFixed(1)}{" "}
											MB • OCR Models:{" "}
											{(storageUsage.models_bytes / (1024 * 1024)).toFixed(1)}{" "}
											MB
										</p>
										{cleanupMessage && (
											<p className="text-[11px] text-emerald-600 dark:text-emerald-400">
												{cleanupMessage}
											</p>
										)}
									</div>
								) : (
									<p className="text-xs text-muted-foreground">
										Connect to the FastAPI backend to inspect disk usage.
									</p>
								)}
							</div>
						)}

						{activeTab === "system" && (
							<div className="space-y-3">
								{platformAdapter.kind === "tauri-desktop" ? (
									<div className="space-y-2 rounded-md bg-muted/60 px-3 py-2 text-xs">
										<div className="flex flex-wrap items-center justify-between gap-2">
											<span>
												Lecturn{" "}
												{appVersion ? (
													<span className="font-mono text-muted-foreground">
														v{appVersion}
													</span>
												) : null}
											</span>
											<div className="flex items-center gap-1.5">
												<Button
													type="button"
													size="xs"
													variant="outline"
													disabled={checkingUpdate}
													onClick={() => void handleCheckUpdates()}
												>
													<RefreshCw className="size-3" />
													{checkingUpdate ? "Checking..." : "Check Updates"}
												</Button>
												<Button
													type="button"
													size="xs"
													variant="ghost"
													onClick={() => setShowLogs((v) => !v)}
												>
													<Terminal className="size-3" />
													{showLogs ? "Hide Logs" : "View Logs"}
												</Button>
											</div>
										</div>
										{updateStatus && (
											<p className="text-[11px] text-muted-foreground">
												{updateStatus}{" "}
												{updateUrl ? (
													<a
														href={updateUrl}
														target="_blank"
														rel="noopener noreferrer"
														className="font-medium text-primary underline"
													>
														Open Release
													</a>
												) : null}
											</p>
										)}
										{showLogs && (
											<div className="space-y-1.5 pt-1">
												<div className="flex items-center justify-between text-[11px] text-muted-foreground">
													<span>backend.log & app.log</span>
													<Button
														type="button"
														size="xs"
														variant="ghost"
														onClick={() => void refetchLogs()}
													>
														Refresh
													</Button>
												</div>
												<pre className="max-h-36 overflow-auto rounded bg-background p-2 font-mono text-[10px] leading-relaxed text-foreground">
													{diagnosticsLogs?.backend_log ||
														diagnosticsLogs?.app_log ||
														"No log entries recorded yet."}
												</pre>
											</div>
										)}
									</div>
								) : (
									<p className="text-xs text-muted-foreground">
										App version & diagnostics logs are available in the Tauri
										desktop app.
									</p>
								)}
							</div>
						)}

						{/* AI Summarization Provider (BYOK) */}
						{activeTab === "ai" && (
							<div className="space-y-3">
								{/*
					<div className="flex items-center justify-between text-xs text-muted-foreground">
						<span className="inline-flex items-center gap-1">
							<ShieldCheck className="size-3.5 text-emerald-600 dark:text-emerald-400" />
							{platformAdapter.kind === "tauri-desktop"
								? "Keys encrypted with Stronghold"
								: "Keys stored in session only"}
						</span>
					</div>
					*/}

								<div className="grid grid-cols-2 gap-3">
									<div className="space-y-1.5">
										<Label>AI Provider</Label>
										<select
											value={provider}
											onChange={(e) => {
												const next = e.target.value as AiProviderId;
												setProvider(next);
												setModel(DEFAULT_MODELS[next]);
												setTestStatus(null);
											}}
											className="h-9 w-full rounded-md border border-input bg-background px-2.5 text-sm"
										>
											<option value="gemini">Google Gemini</option>
											<option value="anthropic">Anthropic Claude</option>
											<option value="openai">OpenAI</option>
											<option value="ollama">Ollama (Local)</option>
										</select>
									</div>

									<div className="space-y-1.5">
										<Label htmlFor={modelInputId}>Model</Label>
										<Input
											id={modelInputId}
											value={model}
											onChange={(e) => setModel(e.target.value)}
										/>
									</div>
								</div>

								{provider === "ollama" ? (
									<div className="space-y-1.5">
										<Label htmlFor={keyInputId}>Ollama Host</Label>
										<div className="flex gap-2">
											<Input
												id={keyInputId}
												value={ollamaHost}
												onChange={(e) => setOllamaHost(e.target.value)}
												placeholder="http://127.0.0.1:11434"
												className="flex-1"
											/>
											<Button
												type="button"
												variant="outline"
												size="sm"
												disabled={testKeyMutation.isPending}
												onClick={() => testKeyMutation.mutate()}
											>
												{testKeyMutation.isPending ? "Testing..." : "Test"}
											</Button>
										</div>
									</div>
								) : (
									<div className="space-y-1.5">
										<Label htmlFor={keyInputId}>API Key ({provider})</Label>
										<div className="flex gap-2">
											<Input
												id={keyInputId}
												type="password"
												value={currentKey}
												onChange={(e) => {
													const val = e.target.value;
													setApiKeys((prev) => ({ ...prev, [provider]: val }));
													setTestStatus(null);
												}}
												placeholder={`Enter ${provider} API key`}
												className="flex-1"
											/>
											<Button
												type="button"
												variant="outline"
												size="sm"
												disabled={
													!currentKey.trim() || testKeyMutation.isPending
												}
												onClick={() => testKeyMutation.mutate()}
											>
												{testKeyMutation.isPending ? "Testing..." : "Test Key"}
											</Button>
										</div>
									</div>
								)}

								{testStatus && (
									<output
										className={`block text-xs ${
											testStatus.ok
												? "text-emerald-600 dark:text-emerald-400"
												: "text-destructive"
										}`}
									>
										{testStatus.message}
									</output>
								)}
							</div>
						)}
					</div>
				</div>
			</form>
		</section>
	);
}
