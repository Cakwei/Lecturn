import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useStore } from "@tanstack/react-store";
import { CheckCircle2, Download, X } from "lucide-react";
import type * as React from "react";
import { useEffect, useId, useRef, useState } from "react";
import { Button } from "#/components/ui/button.tsx";
import { Input } from "#/components/ui/input.tsx";
import { Label } from "#/components/ui/label.tsx";
import { type AiProviderId, DEFAULT_MODELS } from "#/lib/ai/providers.ts";
import { lectureApi } from "#/lib/api/client.ts";
import { platformAdapter } from "#/lib/platform/adapter.ts";
import { updateAiSettings, workspaceStore } from "#/stores/workspace.ts";

interface SettingsDialogProps {
	open: boolean;
	onClose: () => void;
}

export function SettingsDialog({ open, onClose }: SettingsDialogProps) {
	const queryClient = useQueryClient();
	const dialogRef = useRef<HTMLDialogElement>(null);
	const titleId = useId();
	const serverInputId = useId();
	const modelInputId = useId();
	const keyInputId = useId();

	const storedAi = useStore(workspaceStore, (s) => s.aiSettings);
	const [serverUrl, setServerUrl] = useState(lectureApi.getBaseUrl());
	const [provider, setProvider] = useState<AiProviderId>(storedAi.provider);
	const [model, setModel] = useState(storedAi.model);
	const [apiKeys, setApiKeys] = useState<Partial<Record<AiProviderId, string>>>(
		storedAi.apiKeys,
	);
	const [ollamaHost, setOllamaHost] = useState(storedAi.ollamaHost);
	const [testStatus, setTestStatus] = useState<{
		ok: boolean;
		message: string;
	} | null>(null);

	useEffect(() => {
		const dialog = dialogRef.current;
		if (!dialog) return;

		if (open && !dialog.open) {
			setTestStatus(null);
			setProvider(storedAi.provider);
			setModel(storedAi.model);
			setApiKeys(storedAi.apiKeys);
			setOllamaHost(storedAi.ollamaHost);
			void platformAdapter.getApiBaseUrl().then((url) => {
				setServerUrl(url);
			});
			dialog.showModal();
		} else if (!open && dialog.open) {
			dialog.close();
		}
	}, [open, storedAi]);

	// Fallback light-dismiss for browsers without native <dialog closedby="any">
	useEffect(() => {
		const dialog = dialogRef.current;
		if (!dialog || "closedBy" in HTMLDialogElement.prototype) return;

		let pressedOutside = false;
		const isOutside = (e: PointerEvent) => {
			const r = dialog.getBoundingClientRect();
			return (
				e.clientX < r.left ||
				e.clientX > r.right ||
				e.clientY < r.top ||
				e.clientY > r.bottom
			);
		};
		const onDown = (e: PointerEvent) => {
			pressedOutside = isOutside(e);
		};
		const onUp = (e: PointerEvent) => {
			if (pressedOutside && isOutside(e)) dialog.close();
		};
		dialog.addEventListener("pointerdown", onDown);
		dialog.addEventListener("pointerup", onUp);
		return () => {
			dialog.removeEventListener("pointerdown", onDown);
			dialog.removeEventListener("pointerup", onUp);
		};
	}, []);

	const {
		data: capabilities,
		isLoading: capsLoading,
		isError: capsError,
	} = useQuery({
		queryKey: ["capabilities", serverUrl],
		queryFn: () => lectureApi.capabilities(),
		enabled: open,
		retry: false,
	});

	const installFfmpegMutation = useMutation({
		mutationFn: () => lectureApi.installFfmpeg(),
		onSuccess: () => {
			void queryClient.invalidateQueries({ queryKey: ["capabilities"] });
		},
	});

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

	const handleSave = async (e: React.FormEvent) => {
		e.preventDefault();
		const cleaned = serverUrl.trim().replace(/\/+$/, "");
		if (cleaned) {
			lectureApi.setBaseUrl(cleaned);
			void platformAdapter.setApiBaseUrl(cleaned);
		}
		// Close immediately; Stronghold persistence completes in the background
		const savePromise = updateAiSettings({
			provider,
			model: model.trim() || DEFAULT_MODELS[provider],
			apiKeys,
			ollamaHost: ollamaHost.trim() || "http://127.0.0.1:11434",
		});
		void queryClient.invalidateQueries();
		onClose();
		await savePromise.catch((err) => {
			console.error("Failed to persist Stronghold secrets:", err);
		});
	};

	const currentKey = apiKeys[provider] ?? "";

	return (
		<dialog
			ref={dialogRef}
			aria-labelledby={titleId}
			{...({ closedby: "any" } as Record<string, string>)}
			onClose={() => {
				if (dialogRef.current) {
					dialogRef.current.returnValue = "";
				}
				onClose();
			}}
			className="m-auto w-full max-w-lg rounded-xl border border-border bg-card p-0 text-card-foreground shadow-xl"
		>
			<form onSubmit={handleSave} className="space-y-5 p-6">
				<div className="flex items-center justify-between">
					<h1 id={titleId} className="text-lg font-semibold">
						Settings & Backend Setup
					</h1>
					<Button
						type="button"
						variant="ghost"
						size="icon-sm"
						onClick={onClose}
						aria-label="Close settings"
					>
						<X className="size-4" />
					</Button>
				</div>

				{/* FastAPI Backend Connection */}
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
					) : capsError ? (
						<p className="text-xs text-destructive">
							Cannot reach backend at {serverUrl}. Start FastAPI or check URL.
						</p>
					) : capabilities ? (
						<div className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-muted/60 px-3 py-2 text-xs">
							<span>
								{capabilities.os_name} ({capabilities.arch}) • Device:{" "}
								<strong>{capabilities.recommended_device}</strong>
							</span>
							{capabilities.ffmpeg_available ? (
								<span className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400">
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
					) : null}
				</div>

				{/* AI Summarization Provider (BYOK) */}
				<div className="space-y-3 border-t border-border pt-4">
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
									disabled={!currentKey.trim() || testKeyMutation.isPending}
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

				<div className="flex justify-end gap-2 pt-2">
					<Button type="button" variant="outline" onClick={onClose}>
						Cancel
					</Button>
					<Button type="submit">Save Settings</Button>
				</div>
			</form>
		</dialog>
	);
}
