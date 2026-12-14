import { timingSafeEqual } from "node:crypto";
import type { LoginDevice } from "@/contracts/login-devices";
import { classifyLoginDevice } from "@/lib/loginDeviceLabels";

const regions = new Intl.DisplayNames("en-GB", { type: "region", fallback: "none" });
const aggregateRegions = new Set(["EU", "EZ", "QO", "UN", "XA", "XB", "ZZ"]);

type RequestHeaders = Pick<Headers, "get">;

function isKnownRegion(country: string | null): country is string {
  return !!country && /^[A-Z]{2}$/.test(country) && !aggregateRegions.has(country) && !!regions.of(country);
}

function verifiedRequestCountry(headers: RequestHeaders): string | null {
  const expected = process.env.PORTAL_LOGIN_GEO_EDGE_TOKEN;
  const proof = headers.get("x-lg-login-geo-edge-token");
  if (!expected || !/^[A-Za-z0-9_-]{32,128}$/.test(expected) || !proof || proof.length !== expected.length) return null;
  const received = Buffer.from(proof);
  const secret = Buffer.from(expected);
  if (received.length !== secret.length || !timingSafeEqual(received, secret)) return null;

  const country = headers.get("cloudfront-viewer-country");
  return isKnownRegion(country) ? country : null;
}

export function loginDeviceFromRequest(request: Request): LoginDevice {
  return {
    ...classifyLoginDevice(request.headers.get("user-agent")),
    countryCode: verifiedRequestCountry(request.headers),
  };
}

// A settings request can describe the current device now, never where an earlier login occurred.
export function devicesForDisplay(devices: LoginDevice[], currentIndex: number, headers: RequestHeaders) {
  const current = devices[currentIndex];
  if (!current || isKnownRegion(current.countryCode)) return devices;
  const countryCode = verifiedRequestCountry(headers);
  if (!countryCode) return devices;
  return devices.map((device, index) => index === currentIndex ? { ...device, countryCode } : device);
}
