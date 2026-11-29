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
}

const API_URL_STORAGE_KEY = "lecture_transcribe.api_base_url";
const EXPORT_DIR_STORAGE_KEY = "lecture_transcribe.export_dir";
const DEFAULT_LOCAL_API_URL = "http://127.0.0.1:8765";
const STRONGHOLD_CLIENT = "lecture-transcribe";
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

let strongholdCtxPromise: Promise<{
	stronghold: { save: () => Promise<void> };
	store: {
		get: (key: string) => Promise<Uint8Array | null>;
		insert: (key: string, value: number[]) => Promise<void>;
		remove: (key: string) => Promise<Uint8Array | null>;
	};
}> | null = null;

async function getStrongholdStore() {
	if (!strongholdCtxPromise) {
		strongholdCtxPromise = (async () => {
			const { Stronghold } = await import("@tauri-apps/plugin-stronghold");
			const tauri = getTauriInternals();
			if (!tauri) throw new Error("Stronghold requires Tauri runtime");
			const cfg = await tauri.invoke<{
				vault_path: string;
				vault_password: string;
			}>("get_stronghold_vault_config");
			const stronghold = await Stronghold.load(
				cfg.vault_path,
				cfg.vault_password,
			);
			const client = await stronghold
				.loadClient(STRONGHOLD_CLIENT)
				.catch(() => stronghold.createClient(STRONGHOLD_CLIENT));
			return { stronghold, store: client.getStore() };
		})();
	}
	return strongholdCtxPromise;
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
		if (getTauriInternals()) {
			try {
				const { store } = await getStrongholdStore();
				const raw = await store.get(key);
				if (!raw || raw.length === 0) return null;
				return new TextDecoder().decode(new Uint8Array(raw));
			} catch {
				return null;
			}
		}
		return webMemorySecrets.get(key) ?? null;
	},

	async setSecret(key: string, value: string): Promise<void> {
		if (getTauriInternals()) {
			const { stronghold, store } = await getStrongholdStore();
			if (value.trim()) {
				const encoded = Array.from(new TextEncoder().encode(value.trim()));
				await store.insert(key, encoded);
			} else {
				await store.remove(key);
			}
			await stronghold.save();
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
};
