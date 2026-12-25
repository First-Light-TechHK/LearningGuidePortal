import type { Locale } from "@/lib/i18n/config";
import type { Banner } from "@/lib/portalContent";
import * as adminCatalogue from "@/services/adminCatalogue";
import type { AdminHomeBanners } from "@/services/adminCatalogue";

/**
 * Homepage Banner selection.
 *
 * Admin owns the published carousel copy while Portal owns the three fixed
 * background images. `admin` mode never falls back to Portal's local PortalContent
 * banners: unpublished, hidden, invalid or unavailable configurations all resolve
 * to `null` and the home page renders no carousel.
 */

const HOME_BANNER_LOCALES = ["en-GB", "zh-CN"] as const;
const HOME_BANNER_FIELDS = ["title", "text", "cta", "href"] as const;
const HOME_BANNER_IMAGE_COUNT = 3;

function text(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function isHref(value: string) {
  return value.startsWith("/") || value.startsWith("https://");
}

function selectSlides(config: AdminHomeBanners, locale: Locale): Banner[] | null {
  if (!HOME_BANNER_LOCALES.includes(locale as (typeof HOME_BANNER_LOCALES)[number])) return null;
  const slides = config.slides as Partial<Record<string, unknown>> | null | undefined;
  const source = slides?.[locale];
  if (!Array.isArray(source) || source.length !== HOME_BANNER_IMAGE_COUNT) return null;
  const items: Banner[] = [];
  for (const [index, slide] of source.entries()) {
    if (!slide || typeof slide !== "object" || Array.isArray(slide)) return null;
    const record = slide as Record<string, unknown>;
    const copy: Partial<Record<(typeof HOME_BANNER_FIELDS)[number], string>> = {};
    for (const field of HOME_BANNER_FIELDS) {
      const value = text(record[field]);
      if (!value || (field === "href" && !isHref(value))) return null;
      copy[field] = value;
    }
    items.push({
      image: "/portal/banner" + (index + 1) + ".png",
      eyebrow: "",
      title: copy.title!,
      text: copy.text!,
      cta: copy.cta!,
      href: copy.href!,
    });
  }
  return items;
}

/**
 * Pure selection over one Admin Homepage Banner projection.
 * Store mode (`adminEnabled` false) and any unpublished or malformed config hide
 * the carousel instead of returning local defaults.
 */
export function selectHomeBanners(
  config: AdminHomeBanners | null | undefined,
  locale: Locale,
  adminEnabled: boolean,
): Banner[] | null {
  if (!adminEnabled || config?.published !== true || !config.slides) return null;
  if (typeof config.slides !== "object" || Array.isArray(config.slides)) return null;
  return selectSlides(config, locale);
}

/**
 * Resolve the home page's carousel. Store mode never calls Admin. Any Admin
 * failure (404, 401, timeout, malformed projection) hides the carousel instead
 * of failing the page.
 */
export async function resolveHomeBanners(locale: Locale, signal?: AbortSignal): Promise<Banner[] | null> {
  if (!adminCatalogue.adminCatalogueEnabled()) return null;
  try {
    return selectHomeBanners(await adminCatalogue.getHomeBanners(signal), locale, true);
  } catch {
    return null;
  }
}
