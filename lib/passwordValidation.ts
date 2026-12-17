// Keep the original JavaScript / HTML length unit (UTF-16). Never trim,
// normalize or truncate the string that reaches the password verifier.
export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_LENGTH = 72;

export type PasswordUse = "new" | "current";
export type PasswordIssue = "PASSWORD_INVALID" | "PASSWORD_TOO_SHORT" | "PASSWORD_TOO_LONG";

export function passwordIssue(value: unknown, use: PasswordUse): PasswordIssue | null {
  if (typeof value !== "string") return "PASSWORD_INVALID";
  // Only writes enforce the current length policy. An existing credential
  // must match in full, including ones created before the upper bound.
  if (use === "current") return value.length ? null : "PASSWORD_INVALID";
  if (value.length < PASSWORD_MIN_LENGTH) return "PASSWORD_TOO_SHORT";
  if (value.length > PASSWORD_MAX_LENGTH) return "PASSWORD_TOO_LONG";
  return null;
}

export const passwordDescriptions: Readonly<Record<PasswordIssue, string>> = {
  PASSWORD_INVALID: "Password must be a string.",
  PASSWORD_TOO_SHORT: `Password must contain at least ${PASSWORD_MIN_LENGTH} characters.`,
  PASSWORD_TOO_LONG: `Password must contain no more than ${PASSWORD_MAX_LENGTH} characters.`,
};

export class PasswordValidationError extends Error {
  constructor(readonly code: PasswordIssue) {
    super(passwordDescriptions[code]);
    this.name = "PasswordValidationError";
  }
}

export function validateNewPassword(value: unknown): asserts value is string {
  const issue = passwordIssue(value, "new");
  if (issue) throw new PasswordValidationError(issue);
}
