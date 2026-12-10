import { timingSafeEqual } from "node:crypto";
import type { LoginDevice, LoginDeviceType } from "@/contracts/login-devices";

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
  [/\b(?:Chrome|CriOS|Chromium)\//i, "Chrome"],
  [/\bSafari\//i, "Safari"],
];

const regions = new Intl.DisplayNames("en-GB", { type: "region", fallback: "none" });
const aggregateRegions = new Set(["EU", "EZ", "QO", "UN", "XA", "XB", "ZZ"]);

function loginCountry(headers: Headers): string | null {
  const expected = process.env.PORTAL_LOGIN_GEO_EDGE_TOKEN;
  const proof = headers.get("x-lg-login-geo-edge-token");
  if (!expected || !/^[A-Za-z0-9_-]{32,128}$/.test(expected) || !proof || proof.length !== expected.length) return null;
  const received = Buffer.from(proof);
  const secret = Buffer.from(expected);
  if (received.length !== secret.length || !timingSafeEqual(received, secret)) return null;

  const country = headers.get("cloudfront-viewer-country");
  if (!country || !/^[A-Z]{2}$/.test(country) || aggregateRegions.has(country) || !regions.of(country)) return null;
  return country;
}

export function loginDeviceFromRequest(request: Request): LoginDevice {
  const userAgent = (request.headers.get("user-agent") ?? "").slice(0, 1024);
  const system = systems.find(([pattern]) => pattern.test(userAgent));
  const browser = browsers.find(([pattern]) => pattern.test(userAgent));
  return {
    type: system?.[1] ?? null,
    system: system?.[2] || null,
    browser: browser?.[1] ?? null,
    countryCode: loginCountry(request.headers),
  };
}
