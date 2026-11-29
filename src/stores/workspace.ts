import { Store } from "@tanstack/react-store";
import type { AiProviderId } from "#/lib/ai/providers.ts";
import { DEFAULT_MODELS } from "#/lib/ai/providers.ts";
import { platformAdapter } from "#/lib/platform/adapter.ts";

const THEME_STORAGE_KEY = "lecturn.theme_v1";

export type MobileTab = "library" | "transcript" | "ai";

export interface AiSettings {
	provider: AiProviderId;
	model: string;
	apiKeys: Partial<Record<AiProviderId, string>>;
	ollamaHost: string;
}

export interface WorkspaceState {
	activeLectureId: string | null;
	currentTimeMs: number;
	seekRequest: { ms: number; nonce: number } | null;
	autoScroll: boolean;
	searchQuery: string;
	mobileTab: MobileTab;
	theme: "light" | "dark";
	aiSettings: AiSettings;
}

function loadTheme(): "light" | "dark" {
	if (typeof window === "undefined") return "light";
	const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
	if (saved === "dark" || saved === "light") return saved;
	return window.matchMedia?.("(prefers-color-scheme: dark)").matches
		? "dark"
		: "light";
}

const AI_SETTINGS_STORAGE_KEY = "lecture_transcribe.ai_settings";
const ACTIVE_LECTURE_STORAGE_KEY = "lecture_transcribe.active_lecture_id";
const CLOUD_PROVIDERS: AiProviderId[] = ["gemini", "anthropic", "openai"];

function loadActiveLectureId(): string | null {
	if (typeof window === "undefined") return null;
	return window.localStorage.getItem(ACTIVE_LECTURE_STORAGE_KEY);
}

function loadAiSettings(): AiSettings {
	const fallback: AiSettings = {
		provider: "gemini",
		model: DEFAULT_MODELS.gemini,
		apiKeys: {},
		ollamaHost: "http://127.0.0.1:11434",
	};

	if (typeof window === "undefined") return fallback;
	try {
		const raw = window.localStorage.getItem(AI_SETTINGS_STORAGE_KEY);
		if (!raw) return fallback;
		const parsed = JSON.parse(raw) as Partial<AiSettings>;
		const validProviders: AiProviderId[] = [
			"gemini",
			"anthropic",
			"openai",
			"ollama",
		];
		const provider = validProviders.includes(parsed.provider as AiProviderId)
			? (parsed.provider as AiProviderId)
			: fallback.provider;
		return {
			provider,
			model:
				typeof parsed.model === "string" && parsed.model.trim()
					? parsed.model
					: DEFAULT_MODELS[provider],
			// Secrets are hydrated from Tauri Stronghold (or in-memory on web)
			apiKeys: {},
			ollamaHost:
				typeof parsed.ollamaHost === "string" && parsed.ollamaHost.trim()
					? parsed.ollamaHost
					: fallback.ollamaHost,
		};
	} catch {
		return fallback;
	}
}

export const workspaceStore = new Store<WorkspaceState>({
	activeLectureId: loadActiveLectureId(),
	currentTimeMs: 0,
	seekRequest: null,
	autoScroll: true,
	searchQuery: "",
	mobileTab: "transcript",
	theme: loadTheme(),
	aiSettings: loadAiSettings(),
});

export function toggleTheme(): void {
	workspaceStore.setState((prev) => {
		const next = prev.theme === "dark" ? "light" : "dark";
		if (typeof document !== "undefined") {
			document.documentElement.classList.toggle("dark", next === "dark");
		}
		if (typeof window !== "undefined") {
			window.localStorage.setItem(THEME_STORAGE_KEY, next);
		}
		return { ...prev, theme: next };
	});
}

export async function hydrateAiSecrets(): Promise<void> {
	const entries = await Promise.all(
		CLOUD_PROVIDERS.map(async (p) => {
			const val = await platformAdapter.getSecret(`ai_key_${p}`);
			return [p, val] as const;
		}),
	);
	const apiKeys: Partial<Record<AiProviderId, string>> = {};
	for (const [provider, val] of entries) {
		if (val) apiKeys[provider] = val;
	}
	workspaceStore.setState((prev) => ({
		...prev,
		aiSettings: {
			...prev.aiSettings,
			apiKeys: { ...prev.aiSettings.apiKeys, ...apiKeys },
		},
	}));
}

export function setActiveLecture(lectureId: string | null): void {
	if (typeof window !== "undefined") {
		if (lectureId) {
			window.localStorage.setItem(ACTIVE_LECTURE_STORAGE_KEY, lectureId);
		} else {
			window.localStorage.removeItem(ACTIVE_LECTURE_STORAGE_KEY);
		}
	}
	workspaceStore.setState((prev) => ({
		...prev,
		activeLectureId: lectureId,
		currentTimeMs: 0,
		seekRequest: null,
		mobileTab: lectureId ? "transcript" : prev.mobileTab,
	}));
}

export function requestSeekMs(ms: number): void {
	workspaceStore.setState((prev) => ({
		...prev,
		currentTimeMs: ms,
		seekRequest: { ms, nonce: Date.now() + Math.random() },
	}));
}

export async function updateAiSettings(next: AiSettings): Promise<void> {
	const prevKeys = workspaceStore.state.aiSettings.apiKeys;

	if (typeof window !== "undefined") {
		// Persist only non-secret config in localStorage
		window.localStorage.setItem(
			AI_SETTINGS_STORAGE_KEY,
			JSON.stringify({
				provider: next.provider,
				model: next.model,
				ollamaHost: next.ollamaHost,
			}),
		);
	}

	// Update in-memory store immediately so the UI & dialog never block
	workspaceStore.setState((prev) => ({
		...prev,
		aiSettings: next,
	}));

	// Persist changed secrets sequentially to avoid concurrent Stronghold vault saves
	for (const p of CLOUD_PROVIDERS) {
		const nextVal = (next.apiKeys[p] ?? "").trim();
		const prevVal = (prevKeys[p] ?? "").trim();
		if (nextVal === prevVal) continue;
		await platformAdapter.setSecret(`ai_key_${p}`, nextVal);
	}
}
