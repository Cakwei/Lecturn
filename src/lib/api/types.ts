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
	original_filename: string;
	mime_type: string;
	file_size_bytes: number;
	duration_ms: number | NoneOrUndefined;
	status: LectureStatus;
	error_message: string | null;
	language: string | null;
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
