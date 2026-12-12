import type { LoginDeviceLabels, LoginDeviceType } from "@/contracts/login-devices";

const systems: Array<[RegExp, LoginDeviceType, string]> = [
  [/\biPad\b|\bMacintosh\b.*\bMobile\//i, "mobile", "iPad"],
  [/\biPhone\b/i, "mobile", "iPhone"],
  [/\biPod\b/i, "mobile", "iPod"],
  [/\bAndroid\b/i, "mobile", "Android"],
  [/\bWindows Phone\b/i, "mobile", "Windows Phone"],
  [/\bMobile\b/i, "mobile", ""],
  [/\bWindows\b/i, "pc", "Windows"],
  [/\bMacintosh\b|\bMac OS X\b/i, "pc", "Mac"],
  [/\bCrOS\b/i, "pc", "ChromeOS"],
  [/\bLinux\b|\bX11\b/i, "pc", "Linux"],
];

const browsers: Array<[RegExp, string]> = [
  [/\bMicroMessenger\//i, "WeChat"],
  [/\bEdg(?:e|A|iOS)?\//i, "Edge"],
  [/\b(?:OPR|Opera|OPiOS)\//i, "Opera"],
  [/\bSamsungBrowser\//i, "Samsung Internet"],
  [/\b(?:Firefox|FxiOS)\//i, "Firefox"],
  // Chromium sends Safari as a compatibility token, including in headless mode.
  [/\b(?:Chrome|HeadlessChrome|CriOS|Chromium)\//i, "Chrome"],
  [/\bSafari\//i, "Safari"],
];

export function classifyLoginDevice(userAgent: string | null | undefined): LoginDeviceLabels {
  const agent = userAgent?.slice(0, 1024) ?? "";
  const system = systems.find(([pattern]) => pattern.test(agent));
  const browser = browsers.find(([pattern]) => pattern.test(agent));
  return {
    type: system?.[1] ?? null,
    system: system?.[2] || null,
    browser: browser?.[1] ?? null,
  };
}

export function hasMissingLoginDeviceLabels(device: LoginDeviceLabels | undefined) {
  return !device?.type || !device.system || !device.browser;
}

export function mergeLoginDeviceLabels(
  primary: LoginDeviceLabels | undefined,
  fallback: LoginDeviceLabels | undefined,
): LoginDeviceLabels {
  const type = primary?.type ?? null;
  const system = primary?.system ?? null;
  const browser = primary?.browser ?? null;
  if (!fallback || (type && fallback.type && type !== fallback.type)
    || (system && fallback.system && system !== fallback.system)
    || (browser && fallback.browser && browser !== fallback.browser)) return { type, system, browser };
  return {
    type: type ?? fallback.type,
    system: system ?? fallback.system,
    browser: browser ?? fallback.browser,
  };
}

export function sameLoginDeviceLabels(a: LoginDeviceLabels, b: LoginDeviceLabels) {
  return a.type === b.type && a.system === b.system && a.browser === b.browser;
}

export function readLoginDeviceLabels(value: unknown): LoginDeviceLabels | undefined {
  if (!value || typeof value !== "object") return;
  const { type, system, browser } = value as Partial<Record<keyof LoginDeviceLabels, unknown>>;
  if (type !== null && type !== "pc" && type !== "mobile") return;
  if (system !== null && !systems.some(([, labelType, label]) => labelType === type && label && label === system)) return;
  if (browser !== null && !browsers.some(([, label]) => label === browser)) return;
  if (!type && !system && !browser) return;
  return { type, system: system as string | null, browser: browser as string | null };
}
