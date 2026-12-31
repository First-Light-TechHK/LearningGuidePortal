import type { ProductSession, ProductData, ProductUser } from "@/contracts/product";
import { hasMissingLoginDeviceLabels, mergeLoginDeviceLabels, sameLoginDeviceLabels } from "@/lib/loginDeviceLabels";
import type { LoginDevice, LoginDeviceLabels } from "@/contracts/login-devices";
import { createHash, randomBytes } from "crypto";
import { now } from "@/services/fileStore";
import { editProductData as editData, ensureProductData, readPersistedSession, readSettingsSessionRows } from "@/repositories/productRepository";
import { readEmailBindingSession } from "@/repositories/socialIdentityRows";
import { readOrderedSessionRows, readSessionRows, type SessionRows } from "@/repositories/sessionRead";
import { changeSessionRow, insertSessionRow, type SessionCandidate } from "@/repositories/sessionWrite";
import { id, addMonths, hashToken } from "./productIdentity";

export function activeAccount(user: ProductUser) {
  return user.status === "active" && !user.deactivatedAt && !user.mergedIntoUserId;
}

type SessionOptions = {
  maxAgeSeconds?: number;
  device?: LoginDevice;
  browserDevice?: LoginDeviceLabels;
};

export function prepareSession(userId: string, options?: SessionOptions) {
  const token = randomBytes(32).toString("base64url");
  const createdAt = now();
  const expiresAt = options?.maxAgeSeconds !== undefined
    ? new Date(Date.parse(createdAt) + Math.max(1, options.maxAgeSeconds) * 1000).toISOString()
    : addMonths(createdAt, 1);
  const primary = mergeLoginDeviceLabels(options?.device, undefined);
  const display = mergeLoginDeviceLabels(primary, options?.browserDevice);
  const session: ProductSession = {
    id: id("session"), tokenHash: hashToken(token), userId, expiresAt, createdAt, device: options?.device,
    // Browser-reported labels only fill the display. Replacement still uses the request-derived device.
    ...(!sameLoginDeviceLabels(primary, display) ? { browserDevice: display } : {}),
  };
  return { token, session };
}

export async function createSession(userId: string, options?: SessionOptions & {
  /** Server-side result of authenticateUser. Never serialized with the session. */
  passwordIdentity?: Pick<ProductUser, "id" | "email" | "role" | "passwordHash">;
  replaceExisting?: boolean | "preserve-other-device-type";
}) {
  const { token, session } = prepareSession(userId, options);
  const keep = (item: SessionCandidate, at: number) => {
    if (!activeSessionAt(item, at)) return false;
    if (!options?.replaceExisting || item.userId !== userId) return true;
    if (options.replaceExisting === true) return false;
    const incomingType = options.device?.type;
    const existingType = item.device?.type;
    return Boolean(incomingType && existingType && incomingType !== existingType);
  };
  // A password rotation or account change can commit while scrypt runs.
  // Recheck that exact identity before replacing any existing sessions.
  const checked = options?.passwordIdentity;
  const verify = (current: ProductUser | null) => {
    if (!current || current.id !== userId || !activeAccount(current)) {
      throw new Error(checked ? "Email or password is incorrect." : "This account is not available.");
    }
    if (checked && (current.id !== checked.id || current.email !== checked.email || current.role !== checked.role
      || !current.emailVerifiedAt || !checked.passwordHash || current.passwordHash !== checked.passwordHash)) {
      throw new Error("Email or password is incorrect.");
    }
  };
  if (await insertSessionRow(session, keep, verify) === undefined) {
    await editData(data => {
      verify(data.users.find(user => user.id === userId) ?? null);
      const at = Date.now();
      data.sessions = data.sessions.filter(item => keep(item, at));
      data.sessions.push(session);
    });
  }
  return { token, expiresAt: session.expiresAt };
}

function activeSessionAt(session: Pick<ProductSession, "expiresAt">, at: number) {
  return Date.parse(session.expiresAt) > at;
}

function sessionForToken(data: Pick<ProductData, "sessions">, token: string, at: number) {
  const tokenHash = hashToken(token);
  return data.sessions.find(item => item.tokenHash === tokenHash && activeSessionAt(item, at));
}

function sessionUser(data: Pick<ProductData, "users" | "accounts">, session: ProductSession | undefined, allowEmailBinding = false) {
  if (!session) return null;
  return data.users.find((user) => user.id === session.userId && activeAccount(user) && ((Boolean(user.email) && Boolean(user.emailVerifiedAt)) || (allowEmailBinding && data.accounts.some((account) => account.userId === user.id && account.provider === "wechat")))) || null;
}

async function sessionData(token: string, settings = false) {
  const tokenHash = hashToken(token);
  const typed = settings ? await readSettingsSessionRows(tokenHash) : await readSessionRows(tokenHash);
  const rows = typed ?? (settings ? undefined : await readOrderedSessionRows(tokenHash));
  return rows ? { ...rows, accounts: [] } : ensureProductData();
}

export async function getUserBySessionToken(token: string | undefined, allowEmailBinding = false, readData = ensureProductData) {
  if (!token) return null;
  // A caller-supplied reader owns its snapshot. For binding-only access,
  // resolve the provider and the current session in the same covered read.
  const data = readData !== ensureProductData ? await readData() : allowEmailBinding
    ? await readEmailBindingSession(hashToken(token)) ?? await readData() : await sessionData(token);
  return sessionUser(data, sessionForToken(data, token, Date.now()), allowEmailBinding);
}

export async function getPersistedSessionUser(token: string | undefined) {
  if (!token) return null;
  return learnerFromSessionRows(await readPersistedSession(hashToken(token)), token);
}

export function learnerFromSessionRows(data: SessionRows, token: string) {
  return sessionUser({ users: data.users, accounts: [] }, sessionForToken(data, token, Date.now()));
}

function loginDeviceProof(token: string) {
  // This receipt is scoped to display completion and never used to authenticate.
  return createHash("sha256").update("portal-login-device\0").update(token).digest("base64url");
}

export async function getPortalSessionByToken(token: string | undefined) {
  if (!token) return null;
  const data = await sessionData(token);
  const session = sessionForToken(data, token, Date.now());
  const user = sessionUser(data, session);
  if (!user || !session) return null;
  const labels = mergeLoginDeviceLabels(session.device, session.browserDevice);
  const deviceCompletion = hasMissingLoginDeviceLabels(labels) ? { proof: loginDeviceProof(token), labels } : undefined;
  return { user, deviceCompletion };
}

export async function completePortalSessionDevice(token: string | undefined, proof: string, browserDevice: LoginDeviceLabels) {
  if (!token || proof !== loginDeviceProof(token)) return false;
  const invalidSession = Symbol();
  const unchanged = Symbol();
  const complete = (data: SessionRows) => {
    const session = sessionForToken(data, token, Date.now());
    if (!session || !sessionUser({ users: data.users, accounts: [] }, session)) throw invalidSession;
    const current = mergeLoginDeviceLabels(session.device, session.browserDevice);
    const labels = mergeLoginDeviceLabels(current, browserDevice);
    // Abort the transaction on retries and conflicts to avoid rewriting rows.
    if (sameLoginDeviceLabels(current, labels)) throw unchanged;
    session.browserDevice = labels;
    return session;
  };
  try {
    const changed = await changeSessionRow(hashToken(token), complete);
    if (changed === undefined) await editData(complete);
    return changed ?? true;
  } catch (error) {
    if (error === invalidSession) return false;
    if (error === unchanged) return true;
    throw error;
  }
}

export async function getSettingsAccountBySessionToken(token: string | undefined, currentBrowser?: LoginDeviceLabels) {
  if (!token) return null;
  const data = await sessionData(token, true);
  const at = Date.now();
  const current = sessionForToken(data, token, at);
  const user = sessionUser(data, current);
  if (!user) return null;
  const sessions = data.sessions
    .filter(session => session.userId === user.id && activeSessionAt(session, at))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const devices = sessions.map((session): LoginDevice => {
    const { device, browserDevice } = session;
    const saved = mergeLoginDeviceLabels(device, browserDevice);
    const labels = session === current ? mergeLoginDeviceLabels(saved, currentBrowser) : saved;
    return { ...labels, countryCode: device?.countryCode ?? null };
  });
  return { user, devices, currentDeviceIndex: sessions.findIndex(session => session === current) };
}

export async function deleteSession(token: string | undefined) {
  if (!token) return;
  const tokenHash = hashToken(token);
  if (await changeSessionRow(tokenHash) !== undefined) return;
  // A definitive miss is already a completed logout. A live or ambiguous
  // match still goes through the compatibility writer and its fresh snapshot.
  const ordered = await readOrderedSessionRows(tokenHash);
  if (ordered?.sessions.length === 0) return;
  await editData(data => { data.sessions = data.sessions.filter(item => item.tokenHash !== tokenHash); });
}
