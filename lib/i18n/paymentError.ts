import type { Locale } from "./config";
import { getMessages } from "./messages";

// The API may send copy in the account locale. Use the page locale for known errors.
export function paymentErrorMessage(locale: Locale, code: string | undefined, fallback: string): string {
  const errors = getMessages(locale).paymentErrors;
  return code && Object.hasOwn(errors, code) ? errors[code as keyof typeof errors] : fallback;
}
