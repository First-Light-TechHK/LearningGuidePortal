import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { NextRequest, NextResponse } from "next/server";
import { classifyLoginDevice } from "@/lib/loginDeviceLabels";
import type { LoginDeviceLabels } from "@/contracts/login-devices";
import type { Locale } from "@/lib/i18n/config";
import { adminHosts, isAdminHost, isKnowledgeAdminPath, requestOriginMatches } from "./adminHost";
import { devicesForDisplay } from "./loginDevice";
import { completePortalSessionDevice, getPersistedSessionUser, getPortalSessionByToken, getSettingsAccountBySessionToken, getUserBySessionToken } from "./loginSessions";
import type { ProductData, ProductUser } from "@/contracts/product";
import { canAuthorCourses, canOperateBackoffice } from "./backofficeAccess";

export const SESSION_COOKIE = "learning_guide_session";
export const ADMIN_SESSION_COOKIE = "learning_guide_admin_session";
export const SESSION_MAX_AGE = 60 * 60 * 24 * 30;
export const AUTH_SESSION_MAX_AGE = 60 * 60 * 24 * 14;

async function headerHostname() {
  const headerStore = await headers();
  const raw = headerStore.get("x-forwarded-host")?.split(",")[0].trim() || headerStore.get("host") || "";
  return raw.split(":")[0].toLowerCase();
}

export async function currentProductUser(request?: Request): Promise<ProductUser | null> {
  const cookieStore = request instanceof NextRequest ? request.cookies : await cookies();
  return getUserBySessionToken(cookieStore.get(SESSION_COOKIE)?.value);
}

export async function currentPortalSession(request?: Request) {
  const cookieStore = request instanceof NextRequest ? request.cookies : await cookies();
  return getPortalSessionByToken(cookieStore.get(SESSION_COOKIE)?.value);
}

export function completeCurrentPortalSessionDevice(request: Request, proof: string, browserDevice: LoginDeviceLabels) {
  return completePortalSessionDevice(requestCookie(request, SESSION_COOKIE), proof, browserDevice);
}

export async function currentSettingsAccount() {
  const cookieStore = await cookies();
  const requestHeaders = await headers();
  const account = await getSettingsAccountBySessionToken(cookieStore.get(SESSION_COOKIE)?.value, classifyLoginDevice(requestHeaders.get("user-agent")));
  if (!account) return null;
  return { ...account, displayDevices: devicesForDisplay(account.devices, account.currentDeviceIndex, requestHeaders) };
}

export async function currentOperatorUser(): Promise<ProductUser | null> {
  if (!adminHosts().includes(await headerHostname())) return null;
  const cookieStore = await cookies();
  const user = await getUserBySessionToken(cookieStore.get(ADMIN_SESSION_COOKIE)?.value);
  if (!user || !canOperateBackoffice(user)) return null;
  return user;
}

export async function currentBackofficeAuthor(): Promise<ProductUser | null> {
  if (!adminHosts().includes(await headerHostname())) return null;
  const cookieStore = await cookies();
  const user = await getUserBySessionToken(cookieStore.get(ADMIN_SESSION_COOKIE)?.value);
  return user && canAuthorCourses(user) ? user : null;
}

export async function requireBackofficeOperator(locale: Locale): Promise<ProductUser> {
  const operator = await currentOperatorUser();
  if (operator) return operator;
  if (await currentBackofficeAuthor()) redirect(`/${locale}/backoffice/courses`);
  redirect(`/${locale}/backoffice/sign-in`);
}

function requestCookie(request: Request, name: string) {
  return (request.headers.get("cookie") || "").split(";").map(part => part.trim()).find(part => part.startsWith(name + "="))?.slice(name.length + 1);
}

export async function currentAuthorRequest(request: Request): Promise<ProductUser | null> {
  if (!isAdminHost(request)) return null;
  const user = await getUserBySessionToken(requestCookie(request, ADMIN_SESSION_COOKIE));
  return user && canAuthorCourses(user) ? user : null;
}

export async function currentOperatorRequest(request: Request): Promise<ProductUser | null> {
  const user = await currentAuthorRequest(request);
  return user && canOperateBackoffice(user) ? user : null;
}

export async function currentCourseMediaUser(request: Request): Promise<ProductUser | null> {
  return isAdminHost(request) ? currentAuthorRequest(request) : currentProductUserFromRequest(request);
}

export async function isCurrentAdminHost() {
  return adminHosts().includes(await headerHostname());
}

export function learnerSessionToken(request: Request) {
  return requestCookie(request, SESSION_COOKIE);
}

export async function currentProductUserFromRequest(request: Request, allowEmailBinding = false, readData?: () => Promise<ProductData>): Promise<ProductUser | null> {
  return getUserBySessionToken(learnerSessionToken(request), allowEmailBinding, readData);
}

export function currentPersistedUserFromRequest(request: Request) {
  return getPersistedSessionUser(requestCookie(request, SESSION_COOKIE));
}

export async function currentEmailBindingUser() {
  const cookieStore = await cookies();
  return getUserBySessionToken(cookieStore.get(SESSION_COOKIE)?.value, true);
}

export async function rejectIfUnauthenticated(request: Request) {
  if (isKnowledgeAdminPath(new URL(request.url).pathname)) {
    if (!isAdminHost(request)) {
      const learner = await currentProductUserFromRequest(request);
      return NextResponse.json({ ok: false, error: learner ? "Operator access is required." : "Sign in is required." }, { status: learner ? 403 : 401, headers: { "Cache-Control": "private, no-store", Vary: "Cookie" } });
    }
    const user = await currentAuthorRequest(request);
    if (user && canOperateBackoffice(user) && (["GET", "HEAD", "OPTIONS"].includes(request.method) || requestOriginMatches(request))) return null;
    return NextResponse.json({ ok: false, error: "Operator access is required." }, { status: user ? 403 : 401, headers: { "Cache-Control": "private, no-store", Vary: "Cookie" } });
  }
  const user = await currentProductUserFromRequest(request);
  if (user) return null;
  return NextResponse.json({ ok: false, error: "Sign in is required." }, { status: 401 });
}
