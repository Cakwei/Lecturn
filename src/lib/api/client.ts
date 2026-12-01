import type {
	ChunkCleanupResult,
	ChunkUploadStatus,
	Lecture,
	OcrInstallProgress,
	OcrStatus,
	SlideFrame,
	StorageUsage,
	SummaryCreatePayload,
	SummaryRecord,
	SystemCapabilities,
	TranscribeOptions,
	TranscriptionEvent,
	TranscriptionProgress,
	TranscriptSegment,
} from "./types";

const DEFAULT_API_BASE_URL = "http://127.0.0.1:8765";
const DEFAULT_CHUNK_SIZE = 5 * 1024 * 1024; // 5 MiB chunks for 3+ hour files & mobile resilience

export class LectureApiClient {
	private baseUrl: string;

	constructor(baseUrl: string = DEFAULT_API_BASE_URL) {
		this.baseUrl = baseUrl.replace(/\/+$/, "");
	}

	setBaseUrl(url: string): void {
		this.baseUrl = url.replace(/\/+$/, "");
	}

	getBaseUrl(): string {
		return this.baseUrl;
	}

	getMediaUrl(lectureId: string): string {
		return `${this.baseUrl}/api/lectures/${encodeURIComponent(lectureId)}/media`;
	}

	private async request<T>(path: string, init?: RequestInit): Promise<T> {
		const res = await fetch(`${this.baseUrl}${path}`, init);
		if (!res.ok) {
			const detail = await res.text();
			throw new Error(`API ${res.status}: ${detail || res.statusText}`);
		}
		if (res.status === 204) {
			return undefined as T;
		}
		return (await res.json()) as T;
	}

	health(): Promise<{ status: string; version: string }> {
		return this.request("/api/system/health");
	}

	capabilities(): Promise<SystemCapabilities> {
		return this.request("/api/system/capabilities");
	}

	ensureStorage(): Promise<{ recreated: boolean }> {
		return this.request("/api/system/ensure-storage", { method: "POST" });
	}

	installFfmpeg(): Promise<{ status: string; ffmpeg_path: string }> {
		return this.request("/api/system/ffmpeg/install", { method: "POST" });
	}

	installSttModel(model: string): Promise<{ status: string; model: string }> {
		return this.request("/api/system/stt/install", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ model }),
		});
	}

	getOcrStatus(): Promise<OcrStatus> {
		return this.request("/api/system/ocr/status");
	}

	getStorageUsage(): Promise<StorageUsage> {
		return this.request("/api/system/storage");
	}

	cleanupCompletedChunks(): Promise<ChunkCleanupResult> {
		return this.request("/api/system/storage/cleanup-chunks", {
			method: "POST",
		});
	}

	registerLocalLecture(payload: {
		file_path: string;
		title: string;
		course?: string;
		language?: string;
	}): Promise<Lecture> {
		return this.request("/api/lectures/local", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(payload),
		});
	}

	async installOcrModels(
		onProgress?: (progress: OcrInstallProgress) => void,
	): Promise<void> {
		const res = await fetch(`${this.baseUrl}/api/system/ocr/install/stream`, {
			method: "POST",
		});
		if (!res.ok) {
			const detail = await res.text();
			throw new Error(`OCR ${res.status}: ${detail || res.statusText}`);
		}
		const reader = res.body?.getReader();
		if (!reader) return;
		const decoder = new TextDecoder();
		let buffer = "";
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });
			const lines = buffer.split("\n");
			buffer = lines.pop() ?? "";
			for (const line of lines) {
				if (!line.trim()) continue;
				const parsed = JSON.parse(line) as OcrInstallProgress;
				if (parsed.stage === "error") {
					throw new Error(
						parsed.detail || "Failed to install PaddleOCR models",
					);
				}
				onProgress?.(parsed);
			}
		}
		const tail = buffer + decoder.decode();
		if (tail.trim()) {
			const parsed = JSON.parse(tail) as OcrInstallProgress;
			if (parsed.stage === "error") {
				throw new Error(parsed.detail || "Failed to install PaddleOCR models");
			}
			onProgress?.(parsed);
		}
	}

	listSlides(lectureId: string): Promise<SlideFrame[]> {
		return this.request(
			`/api/lectures/${encodeURIComponent(lectureId)}/slides`,
		);
	}

	extractSlides(lectureId: string): Promise<SlideFrame[]> {
		return this.request(
			`/api/lectures/${encodeURIComponent(lectureId)}/slides/extract`,
			{ method: "POST" },
		);
	}

	getSlideImageUrl(lectureId: string, slideId: string): string {
		return `${this.baseUrl}/api/lectures/${encodeURIComponent(lectureId)}/slides/${encodeURIComponent(slideId)}/image`;
	}

	updateSlide(
		lectureId: string,
		slideId: string,
		extractedText: string,
	): Promise<SlideFrame> {
		return this.request(
			`/api/lectures/${encodeURIComponent(lectureId)}/slides/${encodeURIComponent(slideId)}`,
			{
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ extracted_text: extractedText }),
			},
		);
	}

	deleteSlide(lectureId: string, slideId: string): Promise<void> {
		return this.request(
			`/api/lectures/${encodeURIComponent(lectureId)}/slides/${encodeURIComponent(slideId)}`,
			{ method: "DELETE" },
		);
	}

	listLectures(): Promise<Lecture[]> {
		return this.request("/api/lectures");
	}

	getLecture(lectureId: string): Promise<Lecture> {
		return this.request(`/api/lectures/${encodeURIComponent(lectureId)}`);
	}

	getSegments(lectureId: string): Promise<TranscriptSegment[]> {
		return this.request(
			`/api/lectures/${encodeURIComponent(lectureId)}/segments`,
		);
	}

	updateSegment(
		lectureId: string,
		segmentId: number,
		text: string,
	): Promise<TranscriptSegment> {
		return this.request(
			`/api/lectures/${encodeURIComponent(lectureId)}/segments/${segmentId}`,
			{
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ text }),
			},
		);
	}

	updateLecture(
		lectureId: string,
		payload: {
			title?: string;
			course?: string | null;
			tags?: string[];
			language?: string | null;
			vocabulary_prompt?: string | null;
		},
	): Promise<Lecture> {
		return this.request(`/api/lectures/${encodeURIComponent(lectureId)}`, {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(payload),
		});
	}

	deleteLecture(lectureId: string): Promise<void> {
		return this.request(`/api/lectures/${encodeURIComponent(lectureId)}`, {
			method: "DELETE",
		});
	}

	startTranscription(
		lectureId: string,
		options?: TranscribeOptions,
	): Promise<TranscriptionProgress> {
		return this.request(
			`/api/lectures/${encodeURIComponent(lectureId)}/transcribe`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(options ?? {}),
			},
		);
	}

	pauseTranscription(lectureId: string): Promise<TranscriptionProgress> {
		return this.request(
			`/api/lectures/${encodeURIComponent(lectureId)}/pause`,
			{ method: "POST" },
		);
	}

	getTranscriptionProgress(lectureId: string): Promise<TranscriptionProgress> {
		return this.request(
			`/api/lectures/${encodeURIComponent(lectureId)}/progress`,
		);
	}

	subscribeLectureEvents(
		lectureId: string,
		onEvent: (event: TranscriptionEvent) => void,
		onError?: (err: Event) => void,
	): () => void {
		const url = `${this.baseUrl}/api/lectures/${encodeURIComponent(lectureId)}/events`;
		const source = new EventSource(url);
		const eventNames: TranscriptionEvent["type"][] = [
			"status",
			"chunk_done",
			"completed",
			"paused",
			"error",
		];

		for (const name of eventNames) {
			source.addEventListener(name, (ev) => {
				const message = ev as MessageEvent<string>;
				try {
					onEvent({
						type: name,
						data: JSON.parse(message.data),
					} as TranscriptionEvent);
				} catch {
					// Ignore malformed SSE JSON frames
				}
			});
		}

		if (onError) {
			source.onerror = onError;
		}

		return () => source.close();
	}

	listSummaries(lectureId: string): Promise<SummaryRecord[]> {
		return this.request(
			`/api/lectures/${encodeURIComponent(lectureId)}/summaries`,
		);
	}

	saveSummary(
		lectureId: string,
		payload: SummaryCreatePayload,
	): Promise<SummaryRecord> {
		return this.request(
			`/api/lectures/${encodeURIComponent(lectureId)}/summaries`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(payload),
			},
		);
	}

	deleteSummary(lectureId: string, summaryId: string): Promise<void> {
		return this.request(
			`/api/lectures/${encodeURIComponent(lectureId)}/summaries/${encodeURIComponent(summaryId)}`,
			{ method: "DELETE" },
		);
	}

	async testAiKey(params: {
		provider: "gemini" | "anthropic" | "openai" | "ollama";
		model: string;
		apiKey?: string;
		ollamaHost?: string;
	}): Promise<{ status: string; reply: string }> {
		const headers: Record<string, string> = {
			"Content-Type": "application/json",
		};
		if (params.apiKey) {
			headers["X-API-Key"] = params.apiKey;
		}
		return this.request("/api/ai/test", {
			method: "POST",
			headers,
			body: JSON.stringify({
				provider: params.provider,
				model: params.model,
				ollama_host: params.ollamaHost ?? "http://127.0.0.1:11434",
			}),
		});
	}

	async aiChatStream(params: {
		provider: "gemini" | "anthropic" | "openai" | "ollama";
		model: string;
		apiKey?: string;
		ollamaHost?: string;
		system: string;
		messages: Array<{ role: "user" | "assistant"; content: string }>;
		signal?: AbortSignal;
		onToken?: (delta: string) => void;
	}): Promise<string> {
		const headers: Record<string, string> = {
			"Content-Type": "application/json",
		};
		if (params.apiKey) {
			headers["X-API-Key"] = params.apiKey;
		}
		const res = await fetch(`${this.baseUrl}/api/ai/chat`, {
			method: "POST",
			headers,
			signal: params.signal,
			body: JSON.stringify({
				provider: params.provider,
				model: params.model,
				system: params.system,
				messages: params.messages,
				ollama_host: params.ollamaHost ?? "http://127.0.0.1:11434",
				stream: true,
			}),
		});
		if (!res.ok) {
			const detail = await res.text();
			throw new Error(`AI ${res.status}: ${detail || res.statusText}`);
		}
		const reader = res.body?.getReader();
		if (!reader) return "";
		const decoder = new TextDecoder();
		let full = "";
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			const chunk = decoder.decode(value, { stream: true });
			if (chunk) {
				full += chunk;
				params.onToken?.(chunk);
			}
		}
		const tail = decoder.decode();
		if (tail) {
			full += tail;
			params.onToken?.(tail);
		}
		return full;
	}

	/**
	 * Upload a large lecture file in resumable chunks so 3+ hour files work
	 * reliably on both desktop and future mobile clients.
	 */
	async uploadLectureChunked(
		file: File,
		metadata: { title: string; course?: string; language?: string },
		onProgress?: (uploadedBytes: number, totalBytes: number) => void,
		chunkSize: number = DEFAULT_CHUNK_SIZE,
	): Promise<Lecture> {
		const initForm = new FormData();
		initForm.append("filename", file.name);
		initForm.append("total_bytes", String(file.size));
		initForm.append("title", metadata.title);
		if (metadata.course) initForm.append("course", metadata.course);
		if (metadata.language) initForm.append("language", metadata.language);
		if (file.type) initForm.append("mime_type", file.type);

		const session = await this.request<ChunkUploadStatus>(
			"/api/lectures/uploads/init",
			{ method: "POST", body: initForm },
		);

		let offset = 0;
		let finalLectureId: string | null = null;

		while (offset < file.size) {
			const slice = file.slice(offset, offset + chunkSize);
			const chunkForm = new FormData();
			chunkForm.append("offset", String(offset));
			chunkForm.append("chunk", slice, file.name);

			const status = await this.request<ChunkUploadStatus>(
				`/api/lectures/uploads/${encodeURIComponent(session.upload_id)}`,
				{ method: "PATCH", body: chunkForm },
			);

			offset = status.received_bytes;
			onProgress?.(offset, status.total_bytes);
			if (status.completed && status.lecture_id) {
				finalLectureId = status.lecture_id;
			}
		}

		if (!finalLectureId) {
			throw new Error("Chunked upload completed without lecture_id");
		}
		return this.getLecture(finalLectureId);
	}
}

export const lectureApi = new LectureApiClient();
