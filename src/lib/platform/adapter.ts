import type {
	DictationControlAction,
	DictationSyncState,
} from "#/lib/dictation/teleprompter.ts";

/**
 * Platform abstraction layer so the same React/TanStack core runs on
 * Tauri Desktop today and Tauri Mobile / React Native in the future.
 */
export interface FfmpegInstallProgress {
	stage: "starting" | "downloading" | "unpacking" | "done";
	downloaded_bytes: number;
	total_bytes: number;
	percent: number | null;
}

export interface BackendStatus {
	stage: "idle" | "installing" | "starting" | "running" | "error";
	message: string;
}

export interface DiagnosticsLogs {
	backend_log: string;
	app_log: string;
}

export interface PlatformAdapter {
	readonly kind: "tauri-desktop" | "web-or-mobile";
	getApiBaseUrl(): Promise<string>;
	setApiBaseUrl(url: string): Promise<void>;
	getDefaultExportDir(): Promise<string | null>;
	pickExportDirectory(): Promise<string | null>;
	saveExportFile(
		directory: string,
		filename: string,
		content: string,
	): Promise<string>;
	getSecret(key: string): Promise<string | null>;
	setSecret(key: string, value: string): Promise<void>;
	checkFfmpegInstalled(): Promise<string | null>;
	installFfmpeg(
		onProgress?: (progress: FfmpegInstallProgress) => void,
	): Promise<{ status: string; ffmpeg_path: string } | null>;
	getBackendStatus(): Promise<BackendStatus | null>;
	ensureAppStorage(): Promise<boolean>;
	toggleNotchPrototype(): Promise<boolean | null>;
	setNotchCaptureProtected(protectedMode: boolean): Promise<boolean | null>;
	emitDictationState(state: DictationSyncState): Promise<void>;
	onDictationState(
		handler: (state: DictationSyncState) => void,
	): Promise<() => void>;
	emitDictationControl(action: DictationControlAction): Promise<void>;
	onDictationControl(
		handler: (action: DictationControlAction) => void,
	): Promise<() => void>;
	getAppVersion(): Promise<string | null>;
	getDiagnosticsLogs(): Promise<DiagnosticsLogs | null>;
	pickMediaFile(): Promise<string | null>;
}

const API_URL_STORAGE_KEY = "lecture_transcribe.api_base_url";
const EXPORT_DIR_STORAGE_KEY = "lecture_transcribe.export_dir";
const DEFAULT_LOCAL_API_URL = "http://127.0.0.1:8765";
const webMemorySecrets = new Map<string, string>();

interface TauriInternals {
	invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T>;
	metadata?: { currentWindow?: { label?: string } };
}

function getTauriInternals(): TauriInternals | null {
	if (typeof window === "undefined") return null;
	const win = window as unknown as { __TAURI_INTERNALS__?: TauriInternals };
	return win.__TAURI_INTERNALS__ ?? null;
}

export const platformAdapter: PlatformAdapter = {
	kind: getTauriInternals() ? "tauri-desktop" : "web-or-mobile",

	async getApiBaseUrl(): Promise<string> {
		if (typeof window !== "undefined") {
			const saved = window.localStorage.getItem(API_URL_STORAGE_KEY);
			if (saved) return saved;
		}
		return DEFAULT_LOCAL_API_URL;
	},

	async setApiBaseUrl(url: string): Promise<void> {
		if (typeof window !== "undefined") {
			window.localStorage.setItem(API_URL_STORAGE_KEY, url.trim());
		}
	},

	async getDefaultExportDir(): Promise<string | null> {
		if (typeof window !== "undefined") {
			const saved = window.localStorage.getItem(EXPORT_DIR_STORAGE_KEY);
			if (saved) return saved;
		}
		const tauri = getTauriInternals();
		if (!tauri) return null;
		try {
			return await tauri.invoke<string>("get_default_export_dir");
		} catch {
			return null;
		}
	},

	async pickExportDirectory(): Promise<string | null> {
		const tauri = getTauriInternals();
		if (!tauri) return null;
		const picked = await tauri.invoke<string | null>("pick_export_directory");
		if (picked && typeof window !== "undefined") {
			window.localStorage.setItem(EXPORT_DIR_STORAGE_KEY, picked);
		}
		return picked;
	},

	async saveExportFile(
		directory: string,
		filename: string,
		content: string,
	): Promise<string> {
		const tauri = getTauriInternals();
		if (!tauri) {
			throw new Error("Native file export requires Tauri desktop runtime.");
		}
		if (typeof window !== "undefined" && directory.trim()) {
			window.localStorage.setItem(EXPORT_DIR_STORAGE_KEY, directory.trim());
		}
		return tauri.invoke<string>("save_export_file", {
			directory,
			filename,
			content,
		});
	},

	async getSecret(key: string): Promise<string | null> {
		const tauri = getTauriInternals();
		if (tauri) {
			try {
				return await tauri.invoke<string | null>("get_secret", { key });
			} catch {
				return null;
			}
		}
		return webMemorySecrets.get(key) ?? null;
	},

	async setSecret(key: string, value: string): Promise<void> {
		const tauri = getTauriInternals();
		if (tauri) {
			await tauri.invoke("set_secret", { key, value });
			return;
		}
		if (value.trim()) {
			webMemorySecrets.set(key, value.trim());
		} else {
			webMemorySecrets.delete(key);
		}
	},

	async checkFfmpegInstalled(): Promise<string | null> {
		const tauri = getTauriInternals();
		if (!tauri) return null;
		try {
			return await tauri.invoke<string | null>("check_ffmpeg_installed");
		} catch {
			return null;
		}
	},

	async installFfmpeg(
		onProgress?: (progress: FfmpegInstallProgress) => void,
	): Promise<{
		status: string;
		ffmpeg_path: string;
	} | null> {
		const tauri = getTauriInternals();
		if (!tauri) return null;

		let unlisten: (() => void) | null = null;
		if (onProgress) {
			try {
				const { listen } = await import("@tauri-apps/api/event");
				unlisten = await listen<FfmpegInstallProgress>(
					"ffmpeg-install-progress",
					(event) => {
						onProgress(event.payload);
					},
				);
			} catch {
				// Ignore event subscription failure; command still runs
			}
		}

		try {
			const ffmpeg_path = await tauri.invoke<string>("install_ffmpeg");
			return { status: "installed", ffmpeg_path };
		} finally {
			unlisten?.();
		}
	},

	async getBackendStatus(): Promise<BackendStatus | null> {
		const tauri = getTauriInternals();
		if (!tauri) return null;
		try {
			return await tauri.invoke<BackendStatus>("get_backend_status");
		} catch {
			return null;
		}
	},

	async ensureAppStorage(): Promise<boolean> {
		const tauri = getTauriInternals();
		if (!tauri) return false;
		try {
			return await tauri.invoke<boolean>("ensure_app_storage");
		} catch {
			return false;
		}
	},

	async toggleNotchPrototype(): Promise<boolean | null> {
		const tauri = getTauriInternals();
		if (!tauri) return null;
		try {
			return await tauri.invoke<boolean>("toggle_notch_prototype");
		} catch {
			return null;
		}
	},

	async setNotchCaptureProtected(
		protectedMode: boolean,
	): Promise<boolean | null> {
		const tauri = getTauriInternals();
		if (!tauri) return null;
		try {
			return await tauri.invoke<boolean>("set_notch_capture_protected", {
				protected: protectedMode,
			});
		} catch {
			return null;
		}
	},

	async emitDictationState(state: DictationSyncState): Promise<void> {
		if (typeof BroadcastChannel !== "undefined") {
			try {
				const ch = new BroadcastChannel("lecturn-dictation");
				ch.postMessage({ channel: "state", payload: state });
				ch.close();
			} catch {
				// Ignore BroadcastChannel errors
			}
		}
		const tauri = getTauriInternals();
		if (!tauri) return;
		try {
			const { emit } = await import("@tauri-apps/api/event");
			await emit("dictation://state", state);
		} catch {
			// Ignore event emission errors
		}
	},

	async onDictationState(
		handler: (state: DictationSyncState) => void,
	): Promise<() => void> {
		const cleanups: Array<() => void> = [];
		if (typeof BroadcastChannel !== "undefined") {
			try {
				const ch = new BroadcastChannel("lecturn-dictation");
				ch.onmessage = (ev: MessageEvent) => {
					if (ev.data?.channel === "state" && ev.data?.payload) {
						handler(ev.data.payload as DictationSyncState);
					}
				};
				cleanups.push(() => ch.close());
			} catch {
				// Ignore BroadcastChannel errors
			}
		}
		const tauri = getTauriInternals();
		if (tauri) {
			try {
				const { listen } = await import("@tauri-apps/api/event");
				const unlisten = await listen<DictationSyncState>(
					"dictation://state",
					(event) => handler(event.payload),
				);
				cleanups.push(unlisten);
			} catch {
				// Ignore listener errors
			}
		}
		return () => {
			for (const fn of cleanups) fn();
		};
	},

	async emitDictationControl(action: DictationControlAction): Promise<void> {
		if (typeof BroadcastChannel !== "undefined") {
			try {
				const ch = new BroadcastChannel("lecturn-dictation");
				ch.postMessage({ channel: "control", payload: action });
				ch.close();
			} catch {
				// Ignore BroadcastChannel errors
			}
		}
		const tauri = getTauriInternals();
		if (!tauri) return;
		try {
			const { emit } = await import("@tauri-apps/api/event");
			await emit("dictation://control", action);
		} catch {
			// Ignore event emission errors
		}
	},

	async onDictationControl(
		handler: (action: DictationControlAction) => void,
	): Promise<() => void> {
		const cleanups: Array<() => void> = [];
		if (typeof BroadcastChannel !== "undefined") {
			try {
				const ch = new BroadcastChannel("lecturn-dictation");
				ch.onmessage = (ev: MessageEvent) => {
					if (ev.data?.channel === "control" && ev.data?.payload) {
						handler(ev.data.payload as DictationControlAction);
					}
				};
				cleanups.push(() => ch.close());
			} catch {
				// Ignore BroadcastChannel errors
			}
		}
		const tauri = getTauriInternals();
		if (tauri) {
			try {
				const { listen } = await import("@tauri-apps/api/event");
				const unlisten = await listen<DictationControlAction>(
					"dictation://control",
					(event) => handler(event.payload),
				);
				cleanups.push(unlisten);
			} catch {
				// Ignore listener errors
			}
		}
		return () => {
			for (const fn of cleanups) fn();
		};
	},

	async getAppVersion(): Promise<string | null> {
		const tauri = getTauriInternals();
		if (!tauri) return null;
		try {
			return await tauri.invoke<string>("get_app_version");
		} catch {
			return null;
		}
	},

	async getDiagnosticsLogs(): Promise<DiagnosticsLogs | null> {
		const tauri = getTauriInternals();
		if (!tauri) return null;
		try {
			return await tauri.invoke<DiagnosticsLogs>("get_diagnostics_logs");
		} catch {
			return null;
		}
	},

	async pickMediaFile(): Promise<string | null> {
		const tauri = getTauriInternals();
		if (!tauri) return null;
		return tauri.invoke<string | null>("pick_media_file");
	},
};
