import { isDeepStrictEqual } from "node:util";
import type { ProductSession } from "../contracts/product";
import { readLoginDeviceLabels } from "../lib/loginDeviceLabels";
import { isKnownRegion } from "../lib/loginRegion";
import type { Identified } from "./migrationOrm";

function sessionTime(value: unknown) {
  if (typeof value !== "string") return NaN;
  const date = Date.parse(value);
  return Number.isFinite(date) && new Date(date).toISOString() === value ? date : NaN;
}

// SQL owns the entire row, including explicit nulls. Only a missing property
// can inherit the same login's country from an otherwise identical snapshot.
export function withLegacySessionRegion(row: Identified, snapshot: Identified, at: number): Identified {
  const { id, device, userId, tokenHash, createdAt, expiresAt } = row as Partial<ProductSession>;
  if (!device || Object.hasOwn(device, "countryCode")) return row;
  const countryCode = (snapshot as Partial<ProductSession>).device?.countryCode;
  if (!isKnownRegion(countryCode)) return row;
  // A proxy may forward the country but no recognizable user agent.
  const unclassified = device.type === null && device.system === null && device.browser === null;
  if (!unclassified && !readLoginDeviceLabels(device)) return row;
  if (typeof id !== "string" || !id.trim() || typeof userId !== "string" || !userId.trim()
    || typeof tokenHash !== "string" || !/^[a-f0-9]{64}$/.test(tokenHash)) return row;
  if (!(sessionTime(createdAt) <= at && at < sessionTime(expiresAt))) return row;

  const candidate = { ...row, device: { ...device, countryCode } };
  return isDeepStrictEqual(candidate, snapshot) ? candidate : row;
}
