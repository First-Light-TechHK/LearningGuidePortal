import type { Locale } from "./i18n/config";

export const regions: Record<string, string> = { AU: "Australia", CA: "Canada", CN: "China", FR: "France", DE: "Germany", HK: "Hong Kong SAR", IE: "Ireland", SG: "Singapore", GB: "United Kingdom", US: "United States" };

const codes = new Map(Object.entries(regions).map(([code, value]) => [value, code]));

export function countryOptions(values: string[], locale: Locale) {
  const names = new Intl.DisplayNames(locale, { type: "region", fallback: "none" });
  return values.map(value => {
    const code = codes.get(value);
    const label = code && locale === "zh-CN" ? names.of(code) : undefined;
    return { value, label: label ?? value };
  });
}
