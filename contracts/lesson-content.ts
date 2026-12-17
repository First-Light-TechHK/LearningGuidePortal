export type LessonNode = {
  id: string;
  title: string;
  type: "text" | "video" | "image" | "audio" | "model3d" | "exercise";
  active?: boolean;
  html?: string;
  url?: string;
  triggerTime: number;
  /** End of the clip-local exhibit window. Older content defaults to 15 seconds. */
  triggerEndTime?: number;
  thumbnail?: string;
  description?: string;
  source?: string;
  question?: string;
  answer?: string;
  options?: string[];
  correctOptions?: number[];
};

export type VideoSegmentIdentity = {
  id: string;
  index: number;
  offsetSeconds: number;
  durationSeconds: number | null;
};

export type LessonContent = {
  id: string;
  title: string;
  type: "text" | "video" | "pdf";
  mode: "lecture" | "interactive";
  active?: boolean;
  /** Read-only delivery failure. Never a substitute for an entitlement decision. */
  mediaUnavailable?: true;
  /** Authored text can place top-level div[data-exhibit-card] markers for its own nodes. */
  html?: string;
  /** Admin-selected preview excerpt; absent from authorised learner responses. */
  previewHtml?: string;
  url?: string;
  nodes: LessonNode[];
  videoSegment?: VideoSegmentIdentity;
  /** Position within the source video, in seconds. */
  startSeconds?: number;
  exhibitMode?: "authored" | "samples";
};

export { LESSON_CONTENT_LIMITS } from "./lesson-delivery";

export const COURSE_MEDIA_MAX_BYTES = 200 * 1024 * 1024;

export type CourseMediaAsset = {
  id: string;
  courseId: string;
  url: string;
  originalName: string;
  mimeType: string;
  fileType: "image" | "video" | "pdf" | "audio" | "model3d";
  extension: string;
  size: number;
  createdAt: string;
};
