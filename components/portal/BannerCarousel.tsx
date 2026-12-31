import type { Locale } from "@/lib/i18n/config";
import { defaultBanners, type Banner } from "@/lib/portalContent";
import { BannerSlides } from "./BannerSlides";

export function BannerCarousel({ locale, banners, home = false }: { locale: Locale; banners: Banner[]; home?: boolean }) {
  const items = home ? banners.map((banner, index) => ({
    ...banner,
    eyebrow: banner.eyebrow === defaultBanners[locale][index]?.eyebrow ? "" : banner.eyebrow,
  })) : banners;
  return <BannerSlides locale={locale} items={items} home={home} />;
}
