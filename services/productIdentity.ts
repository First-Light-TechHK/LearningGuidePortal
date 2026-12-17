import { createHash, randomBytes } from "crypto";

export function id(prefix: string) {
  return `${prefix}_${Date.now()}_${randomBytes(4).toString("hex")}`;
}

export function addMonths(iso: string, months: number) {
  const date = new Date(iso);
  date.setUTCMonth(date.getUTCMonth() + months);
  return date.toISOString();
}

export function hashToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}
