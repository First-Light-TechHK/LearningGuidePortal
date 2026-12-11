import { timingSafeEqual } from "node:crypto";
import type { LoginDevice } from "@/contracts/login-devices";
import { classifyLoginDevice } from "@/lib/loginDeviceLabels";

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
  return {
    ...classifyLoginDevice(request.headers.get("user-agent")),
    countryCode: loginCountry(request.headers),
  };
}
