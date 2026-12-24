/** Font ids authored into course text HTML via `data-font` (BUG-0475).
 * Keep in sync with the Admin repository's whitelist and app/course-fonts.css. */
export const COURSE_FONT_IDS = ["albert-sans", "jost", "castoro-titling", "libre-baskerville"] as const;

/** `default` resets text inside a styled ancestor back to the application stack. */
export const COURSE_FONT_VALUES = [...COURSE_FONT_IDS, "default"] as const;

export type CourseFontId = (typeof COURSE_FONT_IDS)[number];
export type CourseFontValue = (typeof COURSE_FONT_VALUES)[number];

const fontValues = new Set<string>(COURSE_FONT_VALUES);

/** Tags that may carry data-font. Mirrors the storage contract in BRIEF §2.2. */
export const COURSE_FONT_TAGS: ReadonlySet<string> = new Set([
  "span", "p", "h1", "h2", "h3", "h4", "h5", "h6", "li", "blockquote", "div", "td", "th",
  "em", "strong", "b", "i", "u", "s", "mark", "sub", "sup", "a", "code", "pre",
]);

export function isCourseFontValue(value: unknown): value is CourseFontValue {
  return typeof value === "string" && fontValues.has(value);
}
