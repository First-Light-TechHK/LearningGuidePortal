import type { ProductSession, ProductData } from "@/contracts/product";
import { hasMissingLoginDeviceLabels, mergeLoginDeviceLabels, sameLoginDeviceLabels } from "@/lib/loginDeviceLabels";
import type { LoginDevice, LoginDeviceLabels } from "@/contracts/login-devices";
import { createHash, randomBytes } from "crypto";
import { now } from "@/services/fileStore";
import { editProductData as editData, ensureProductData } from "@/repositories/productRepository";
import { id, addMonths, hashToken } from "./productIdentity";

export async function createSession(userId: string, options?: {
  replaceExisting?: boolean | "preserve-other-device-type";
  maxAgeSeconds?: number;
  device?: LoginDevice;
  browserDevice?: LoginDeviceLabels;
}) {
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
  await editData((data) => {
    const at = Date.now();
    data.sessions = data.sessions.filter((item) => {
      if (!activeSessionAt(item, at)) return false;
      if (!options?.replaceExisting || item.userId !== userId) return true;
      if (options.replaceExisting === true) return false;
      const incomingType = options.device?.type;
      const existingType = item.device?.type;
      return Boolean(incomingType && existingType && incomingType !== existingType);
    });
    data.sessions.push(session);
  });
  return { token, expiresAt: session.expiresAt };
}

function activeSessionAt(session: ProductSession, at: number) {
  return Date.parse(session.expiresAt) > at;
}

function sessionForToken(data: ProductData, token: string, at: number) {
  const tokenHash = hashToken(token);
  return data.sessions.find(item => item.tokenHash === tokenHash && activeSessionAt(item, at));
}

function sessionUser(data: ProductData, session: ProductSession | undefined, allowEmailBinding = false) {
  if (!session) return null;
  return data.users.find((user) => user.id === session.userId && user.status === "active" && !user.deactivatedAt && ((Boolean(user.email) && Boolean(user.emailVerifiedAt)) || (allowEmailBinding && data.accounts.some((account) => account.userId === user.id && account.provider === "wechat")))) || null;
}

export async function getUserBySessionToken(token: string | undefined, allowEmailBinding = false, readData = ensureProductData) {
  if (!token) return null;
  const data = await readData();
  return sessionUser(data, sessionForToken(data, token, Date.now()), allowEmailBinding);
}

function loginDeviceProof(token: string) {
  // This receipt is scoped to display completion and never used to authenticate.
  return createHash("sha256").update("portal-login-device\0").update(token).digest("base64url");
}

export async function getPortalSessionByToken(token: string | undefined) {
  if (!token) return null;
  const data = await ensureProductData();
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
  try {
    await editData(data => {
      const session = sessionForToken(data, token, Date.now());
      if (!session || !sessionUser(data, session)) throw invalidSession;
      const current = mergeLoginDeviceLabels(session.device, session.browserDevice);
      const labels = mergeLoginDeviceLabels(current, browserDevice);
      // Abort the transaction on retries and conflicts to avoid rewriting rows.
      if (sameLoginDeviceLabels(current, labels)) throw unchanged;
      session.browserDevice = labels;
    });
    return true;
  } catch (error) {
    if (error === invalidSession) return false;
    if (error === unchanged) return true;
    throw error;
  }
}

export async function getSettingsAccountBySessionToken(token: string | undefined, currentBrowser?: LoginDeviceLabels) {
  if (!token) return null;
  const data = await ensureProductData();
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
  await editData((data) => { data.sessions = data.sessions.filter((item) => item.tokenHash !== hashToken(token)); });
}
