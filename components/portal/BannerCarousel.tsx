import type { Locale } from "@/lib/i18n/config";
import { defaultBanners } from "@/lib/portalContent";
import { getPortalContent } from "@/services/productStore";
import { BannerSlides } from "./BannerSlides";

export async function BannerCarousel({ locale, home = false }: { locale: Locale; home?: boolean }) {
  const content = await getPortalContent();
  const banners = content.banners[locale];
  const items = home ? banners.map((banner, index) => ({
    ...banner,
    eyebrow: banner.eyebrow === defaultBanners[locale][index]?.eyebrow ? "" : banner.eyebrow,
  })) : banners;
  return <BannerSlides locale={locale} items={items} home={home} />;
}
