import type { PasswordIssue } from "@/lib/passwordValidation";

export type ProfileErrorCode = "CURRENT_PASSWORD_INCORRECT" | `NEW_${PasswordIssue}`;

export class ProfileError extends Error {
  constructor(public readonly code: ProfileErrorCode, message: string) {
    super(message);
    this.name = "ProfileError";
  }
}
