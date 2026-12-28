import type { PasswordIssue } from "@/lib/passwordValidation";

export const educationalBackgroundFields = {
  science: ["mathematics", "physics", "chemistry", "engineering", "economics", "computerScience", "business", "other"],
  humanities: ["philosophy", "history", "sociology", "literature", "other"],
} as const;

export type EducationalBackgroundCategory = keyof typeof educationalBackgroundFields;
export type EducationalBackgroundField = typeof educationalBackgroundFields[EducationalBackgroundCategory][number];
export type EducationalBackground = {
  category: EducationalBackgroundCategory;
  field: EducationalBackgroundField;
};

export function parseEducationalBackground(value: unknown): EducationalBackground | undefined {
  if (!value || typeof value !== "object") return;
  const { category, field } = value as { category?: unknown; field?: unknown };
  if (category !== "science" && category !== "humanities") return;
  const selectedField = educationalBackgroundFields[category].find(option => option === field);
  if (selectedField) return { category, field: selectedField };
}

export type ProfileUpdateRequest = {
  nickname?: string;
  locale?: "en-GB" | "zh-CN";
  country?: string | null;
  /** Browser suggestion only. Explicit selections always use country instead. */
  countryIfUnset?: string;
  ageRange?: string | null;
  education?: string | null;
  educationalBackground?: EducationalBackground | null;
  areasOfInterest?: string[];
  currentPassword?: string;
  newPassword?: string;
};

export type ProfileErrorCode = "ACCOUNT_INACTIVE" | "CURRENT_PASSWORD_INCORRECT" | "EDUCATIONAL_BACKGROUND_INVALID" | `NEW_${PasswordIssue}`;

export class ProfileError extends Error {
  constructor(public readonly code: ProfileErrorCode, message: string) {
    super(message);
    this.name = "ProfileError";
  }
}
