import { isBusinessEmail, normaliseEmail } from "./emailValidation";

const REMEMBERED_EMAIL_KEY = "learning-guide.remembered-credentials";
const REMEMBERED_EMAIL_MAX_AGE_MS = 30 * 60 * 1000;

export function getRememberedEmail(): string {
  try {
    const saved = window.localStorage.getItem(REMEMBERED_EMAIL_KEY);
    if (saved === null) return "";

    const entry = JSON.parse(saved) as { email?: unknown; expiresAt?: unknown; password?: unknown } | null;
    if (entry && typeof entry.email === "string" && isBusinessEmail(entry.email)
      && !("password" in entry) && typeof entry.expiresAt === "number"
      && Number.isFinite(entry.expiresAt) && entry.expiresAt > Date.now()) {
      return normaliseEmail(entry.email);
    }
  } catch {
    // Storage may be unavailable or contain malformed data.
  }
  setRememberedEmail(null);
  return "";
}

export function setRememberedEmail(email: string | null) {
  try {
    if (email === null) {
      window.localStorage.removeItem(REMEMBERED_EMAIL_KEY);
      return;
    }

    window.localStorage.setItem(REMEMBERED_EMAIL_KEY, JSON.stringify({
      email: normaliseEmail(email),
      expiresAt: Date.now() + REMEMBERED_EMAIL_MAX_AGE_MS,
    }));
  } catch {
    // Remembering an email is optional, even when storage is unavailable.
  }
}
