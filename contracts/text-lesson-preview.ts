/** Server-owned delivery policy; hidden bodies, exhibit payloads and URLs are omitted. */
export type TextLessonPreview = {
  rule: "first-point" | "half-text";
  points: Record<string, "full" | "locked">;
  legacy: boolean;
};
