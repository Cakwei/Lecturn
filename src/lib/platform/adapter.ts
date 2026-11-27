/**
 * Platform abstraction layer so the same React/TanStack core runs on
 * Tauri Desktop today and Tauri Mobile / React Native in the future.
 */
export interface PlatformAdapter {
	readonly kind: "tauri-desktop" | "web-or-mobile";
	getApiBaseUrl(): Promise<string>;
	setApiBaseUrl(url: string): Promise<void>;
}

const API_URL_STORAGE_KEY = "lecture_transcribe.api_base_url";
const DEFAULT_LOCAL_API_URL = "http://127.0.0.1:8765";

function isTauriRuntime(): boolean {
	return (
		typeof window !== "undefined" &&
		"__TAURI_INTERNALS__" in (window as unknown as Record<string, unknown>)
	);
}

export const platformAdapter: PlatformAdapter = {
	kind: isTauriRuntime() ? "tauri-desktop" : "web-or-mobile",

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
};
