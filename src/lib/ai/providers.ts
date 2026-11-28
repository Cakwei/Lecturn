import type { AnyTextAdapter } from "@tanstack/ai";
import { createAnthropicChat } from "@tanstack/ai-anthropic";
import { createGeminiChat } from "@tanstack/ai-gemini";
import { createOllamaChat } from "@tanstack/ai-ollama";
import { createOpenaiChat } from "@tanstack/ai-openai";

export type AiProviderId = "gemini" | "anthropic" | "openai" | "ollama";

export interface ProviderAdapterConfig {
	provider: AiProviderId;
	model: string;
	apiKey?: string;
	ollamaHost?: string;
}

export const DEFAULT_MODELS: Record<AiProviderId, string> = {
	gemini: "gemini-2.5-flash",
	anthropic: "claude-sonnet-4-20250514",
	openai: "gpt-4o-mini",
	ollama: "llama3.1",
};

/**
 * Create a TanStack AI text adapter for the user's selected cloud or local provider.
 */
export function createTextAdapter(
	config: ProviderAdapterConfig,
): AnyTextAdapter {
	const model = config.model.trim() || DEFAULT_MODELS[config.provider];

	switch (config.provider) {
		case "gemini": {
			if (!config.apiKey) {
				throw new Error("Gemini API key is required.");
			}
			return createGeminiChat(
				model as Parameters<typeof createGeminiChat>[0],
				config.apiKey,
			);
		}
		case "anthropic": {
			if (!config.apiKey) {
				throw new Error("Anthropic API key is required.");
			}
			return createAnthropicChat(
				model as Parameters<typeof createAnthropicChat>[0],
				config.apiKey,
			);
		}
		case "openai": {
			if (!config.apiKey) {
				throw new Error("OpenAI API key is required.");
			}
			return createOpenaiChat(
				model as Parameters<typeof createOpenaiChat>[0],
				config.apiKey,
			);
		}
		case "ollama": {
			return createOllamaChat(
				model as Parameters<typeof createOllamaChat>[0],
				config.ollamaHost || "http://127.0.0.1:11434",
			);
		}
	}
}
