import { formatTimestamp, type TranscriptBlock } from "./windowing.ts";

export type SummaryPresetId =
	| "academic_study_guide"
	| "executive_brief"
	| "technical_notes";

export interface SummaryPreset {
	id: SummaryPresetId;
	label: string;
	description: string;
	reduceInstructions: string;
}

export const SUMMARY_PRESETS: Record<SummaryPresetId, SummaryPreset> = {
	academic_study_guide: {
		id: "academic_study_guide",
		label: "Academic Study Guide",
		description:
			"Executive overview, timestamped chapter outline, key definitions, formulas/examples, and review questions.",
		reduceInstructions: [
			"Create a comprehensive **Academic Study Guide** in Markdown with these sections:",
			"1. **Executive Overview** (3-5 sentences capturing the lecture's core thesis and scope)",
			"2. **Timestamped Chapter Outline** (chronological sections with clickable `[HH:MM:SS]` timestamps)",
			"3. **Key Concepts & Glossary** (clear definitions of important terms introduced)",
			"4. **Examples, Proofs, or Formulas** (concrete illustrations discussed in class)",
			"5. **Exam Review Questions** (5-8 self-test questions with brief answer hints)",
		].join("\n"),
	},
	executive_brief: {
		id: "executive_brief",
		label: "Executive Brief",
		description:
			"Concise TL;DR, top takeaways, chronological topic breakdown, and action items.",
		reduceInstructions: [
			"Create a crisp **Executive Brief** in Markdown with these sections:",
			"1. **TL;DR** (3-4 bullet points)",
			"2. **Key Takeaways** (ranked by importance)",
			"3. **Topic Breakdown** (with `[HH:MM:SS]` timestamps)",
			"4. **Action Items & Follow-ups**",
		].join("\n"),
	},
	technical_notes: {
		id: "technical_notes",
		label: "Technical / Code Notes",
		description:
			"Architecture, algorithms/APIs, step-by-step walkthrough with timestamps, and edge cases.",
		reduceInstructions: [
			"Create structured **Technical Notes** in Markdown with these sections:",
			"1. **System / Topic Overview**",
			"2. **Core Concepts, APIs & Algorithms** (use code/math blocks where appropriate)",
			"3. **Timestamped Walkthrough** (`[HH:MM:SS]` links to key demonstrations or explanations)",
			"4. **Gotchas, Trade-offs & Edge Cases**",
		].join("\n"),
	},
};

export function buildMapPrompt(
	lectureTitle: string,
	block: TranscriptBlock,
	totalBlocks: number,
): { system: string; user: string } {
	const range = `${formatTimestamp(block.startMs)} - ${formatTimestamp(block.endMs)}`;
	return {
		system:
			"You are an expert academic note-taker. Extract accurate, structured notes from a single segment of a long lecture. Preserve exact `[HH:MM:SS]` timestamps and never invent facts not present in the transcript.",
		user: [
			`Lecture: "${lectureTitle}"`,
			`Segment ${block.index + 1} of ${totalBlocks} (${range})`,
			"",
			"Summarize this segment into:",
			"- **Section Title**",
			"- **Main Ideas & Arguments** (bullet points with `[HH:MM:SS]` timestamps)",
			"- **Key Terms / Definitions / Formulas**",
			"- **Notable Examples or Questions Raised**",
			"",
			"Transcript:",
			block.formattedText,
		].join("\n"),
	};
}

export function buildReducePrompt(
	lectureTitle: string,
	presetId: SummaryPresetId,
	sectionNotes: ReadonlyArray<{
		index: number;
		startMs: number;
		endMs: number;
		notes: string;
	}>,
): { system: string; user: string } {
	const preset = SUMMARY_PRESETS[presetId];
	const combined = sectionNotes
		.map(
			(s) =>
				`### Part ${s.index + 1} (${formatTimestamp(s.startMs)} - ${formatTimestamp(s.endMs)})\n${s.notes}`,
		)
		.join("\n\n");

	return {
		system:
			"You are an expert educator synthesizing section-by-section notes from a long lecture into one cohesive, well-structured Markdown document. Preserve `[HH:MM:SS]` timestamps and eliminate redundancy across overlapping sections.",
		user: [
			`Lecture Title: "${lectureTitle}"`,
			"",
			preset.reduceInstructions,
			"",
			"Section Notes:",
			combined,
		].join("\n"),
	};
}

export function buildDirectPrompt(
	lectureTitle: string,
	presetId: SummaryPresetId,
	transcriptText: string,
): { system: string; user: string } {
	const preset = SUMMARY_PRESETS[presetId];
	return {
		system:
			"You are an expert academic note-taker. Produce an accurate, structured Markdown summary directly from the timestamped lecture transcript. Preserve `[HH:MM:SS]` timestamps and never fabricate details.",
		user: [
			`Lecture Title: "${lectureTitle}"`,
			"",
			preset.reduceInstructions,
			"",
			"Transcript:",
			transcriptText,
		].join("\n"),
	};
}
