import countryRegions from "@/config/country-regions.json";
import type { Locale } from "./i18n/config";

export type CountryOption = { value: string; label: string; searchTerms: string[] };

const regionsByCode = new Map(countryRegions.map(region => [region.code, region]));
const aliases: Partial<Record<string, string[]>> = {
  GB: ["UK"],
  HK: ["Hong Kong SAR", "Hong Kong", "中国香港", "香港"],
  US: ["USA"],
};

const searchKey = (value: string) => value.trim().normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase();

export function isCountryRegionCode(value: string): boolean {
  return regionsByCode.has(value);
}

export function countryRegionLabel(value: string, locale: Locale): string {
  return regionsByCode.get(value)?.[locale] ?? value;
}

const countries = countryRegions.map(region => ({
  ...region,
  searchTerms: [region.code, region["en-GB"], region["zh-CN"], ...(aliases[region.code] ?? [])].map(searchKey),
}));
const codeByName = new Map(countries.flatMap(({ code, searchTerms }) => searchTerms.map(term => [term, code] as const)));

export function normaliseCountryRegion(input?: string | null): string {
  const value = input?.trim() ?? "";
  return codeByName.get(searchKey(value)) ?? value;
}

function makeOptions(locale: Locale): CountryOption[] {
  const collator = new Intl.Collator(locale);
  return countries.map(({ code, searchTerms, [locale]: label }) => ({ value: code, label, searchTerms }))
    .sort((left, right) => collator.compare(left.label, right.label));
}

const optionsByLocale = { "en-GB": makeOptions("en-GB"), "zh-CN": makeOptions("zh-CN") };

export function countryOptions(locale: Locale, savedCountry?: string | null): CountryOption[] {
  const value = normaliseCountryRegion(savedCountry);
  const options = optionsByLocale[locale];
  return value && !isCountryRegionCode(value) ? [{ value, label: value, searchTerms: [searchKey(value)] }, ...options] : options;
}

export function matchesCountryOption(input: string, option?: CountryOption): boolean {
  const query = searchKey(input);
  return option?.searchTerms.some(term => term.includes(query)) ?? false;
}
