export type LectureStatus =
	| "uploaded"
	| "chunking"
	| "transcribing"
	| "paused"
	| "completed"
	| "failed";

export interface SystemCapabilities {
	app_name: string;
	version: string;
	os_name: string;
	arch: string;
	cpu_count: number;
	ffmpeg_available: boolean;
	ffmpeg_path: string | null;
	cuda_available: boolean;
	mps_available: boolean;
	recommended_device: "cuda" | "mps" | "cpu" | string;
	recommended_compute_type: string;
	default_whisper_model: string;
}

export interface Lecture {
	id: string;
	title: string;
	course: string | null;
	tags: string[];
	original_filename: string;
	mime_type: string;
	file_size_bytes: number;
	duration_ms: number | NoneOrUndefined;
	status: LectureStatus;
	error_message: string | null;
	language: string | null;
	vocabulary_prompt?: string | null;
	created_at: string;
	updated_at: string;
}

type NoneOrUndefined = null;

export interface ChunkUploadStatus {
	upload_id: string;
	lecture_id: string | null;
	received_bytes: number;
	total_bytes: number;
	completed: boolean;
}

export interface TranscriptSegment {
	id: number;
	lecture_id: string;
	chunk_index: number;
	start_ms: number;
	end_ms: number;
	text: string;
	speaker: string | null;
	confidence: number | null;
}

export interface TranscribeOptions {
	model?: string;
	device?: "auto" | "cuda" | "mps" | "cpu";
	compute_type?: "auto" | "int8" | "float16" | "float32";
	language?: string;
	vocabulary_prompt?: string;
	diarize?: boolean;
	vad_filter?: boolean;
	beam_size?: number;
	no_speech_threshold?: number;
	condition_on_previous_text?: boolean;
	temperature?: number;
}

export interface SlideFrame {
	id: string;
	lecture_id: string;
	timestamp_ms: number;
	extracted_text: string;
	is_edited: boolean;
	created_at: string;
}

export interface OcrStatus {
	available: boolean;
	engine: string;
	models_dir: string;
	installed_files: string[];
}

export interface OcrInstallProgress {
	stage: "downloading" | "done" | "error";
	file?: string;
	file_index?: number;
	total_files?: number;
	downloaded_bytes?: number;
	total_bytes?: number;
	percent?: number;
	detail?: string;
}

export interface StorageUsage {
	media_bytes: number;
	chunks_bytes: number;
	slides_bytes: number;
	models_bytes: number;
	db_bytes: number;
	total_bytes: number;
}

export interface ChunkCleanupResult {
	freed_bytes: number;
	cleaned_lectures: number;
}

export interface TranscriptionProgress {
	lecture_id: string;
	status: LectureStatus;
	total_chunks: number;
	completed_chunks: number;
	failed_chunks: number;
	percent: number;
	error_message: string | null;
}

export type TranscriptionEvent =
	| {
			type: "status";
			data: {
				lecture_id: string;
				status: LectureStatus;
				total_chunks?: number;
			};
	  }
	| {
			type: "chunk_done";
			data: {
				lecture_id: string;
				chunk_index: number;
				completed_chunks: number;
				total_chunks: number;
				percent: number;
			};
	  }
	| {
			type: "completed";
			data: { lecture_id: string; status: "completed"; total_chunks: number };
	  }
	| { type: "paused"; data: { lecture_id: string; status: "paused" } }
	| {
			type: "error";
			data: { lecture_id: string; status: "failed"; detail: string };
	  };

export interface SummaryRecord {
	id: string;
	lecture_id: string;
	preset: string;
	model_name: string;
	content_markdown: string;
	created_at: string;
}

export interface SummaryCreatePayload {
	preset: string;
	model_name: string;
	content_markdown: string;
}
