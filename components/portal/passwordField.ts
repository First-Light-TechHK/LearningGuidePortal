import type { FormEvent } from "react";
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH, passwordIssue, type PasswordUse } from "@/lib/passwordValidation";

type PasswordCopy = { passwordRequired: string; passwordTooShort: string; passwordTooLong: string };

// Native maxlength discards the end of a pasted password before validation.
// Keep the entire value, then report errors in the page's language.
export function passwordMessage(value: string, use: PasswordUse, copy: PasswordCopy) {
  if (!value) return copy.passwordRequired;
  const issue = passwordIssue(value, use);
  if (issue === "PASSWORD_TOO_LONG") return copy.passwordTooLong.replace("{max}", String(PASSWORD_MAX_LENGTH));
  if (issue === "PASSWORD_TOO_SHORT") return copy.passwordTooShort;
  return "";
}

export function passwordField(use: PasswordUse, copy: PasswordCopy) {
  return {
    required: true,
    minLength: use === "new" ? PASSWORD_MIN_LENGTH : undefined,
    autoComplete: use === "new" ? "new-password" : "current-password",
    onInput(event: FormEvent<HTMLInputElement>) {
      const input = event.currentTarget;
      // Native required/minLength handle missing and short inputs on submit.
      input.setCustomValidity(use === "new" && input.value.length >= PASSWORD_MIN_LENGTH ? passwordMessage(input.value, use, copy) : "");
    },
    onInvalid(event: FormEvent<HTMLInputElement>) {
      const input = event.currentTarget;
      input.setCustomValidity(passwordMessage(input.value, use, copy));
    },
  };
}
