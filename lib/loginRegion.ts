const regions = new Intl.DisplayNames("en-GB", { type: "region", fallback: "none" });
const aggregateRegions = new Set(["EU", "EZ", "QO", "UN", "XA", "XB", "ZZ"]);

export function isKnownRegion(country: unknown): country is string {
  return typeof country === "string" && /^[A-Z]{2}$/.test(country) && !aggregateRegions.has(country) && !!regions.of(country);
}
