import type { Locale } from "@/lib/i18n/config";
import { getMessages } from "@/lib/i18n/messages";

export type Banner = { image: string; eyebrow: string; title: string; text: string; cta: string; href: string };
export type BannerCopy = Pick<Banner, "eyebrow" | "title" | "text" | "cta">;
export type PortalCategory = { id: "Chinese Humanities" | "European Humanities" | "Science"; labels: Record<Locale, string> };
export type PortalTranslation = { source: Locale; hash: string };
export type PortalContent = {
  banners: Record<Locale, Banner[]>;
  categories: PortalCategory[];
  countries: string[];
  supportUrl: string;
  bannerDefaultsVersion?: 1;
  translation?: PortalTranslation;
};

export type PortalContentValidationCode =
  | "invalidContent"
  | "invalidBannerCount"
  | "invalidBannerUrl"
  | "invalidBannerText"
  | "invalidCategories"
  | "invalidCountries"
  | "invalidSupportUrl"
  | "invalidBannerBaseline";

export class PortalContentValidationError extends Error {
  constructor(readonly code: PortalContentValidationCode, message: string) {
    super(message);
  }
}

const previousBanners: Record<Locale, Banner[]> = {
  "en-GB": [
    { image: "/portal/auth-library.jpg", eyebrow: "LEARNING GUIDE", title: "Learn with curiosity.\nGrow with confidence.", text: "Learning Guide turns world-class cultural knowledge into a personal learning journey, in video or text, at your own pace.", cta: "Explore more", href: "/en-GB/portal/courses" },
    { image: "/portal/course-book.jpg", eyebrow: "WHY US", title: "Knowledge is the start.\nThinking is the destination.", text: "We're not chasing completion rates — we're building minds that question, connect, and see wider. Join a lifelong home for thinking.", cta: "Our Philosophy", href: "/en-GB/portal#why-us" },
    { image: "/portal/course-study.jpg", eyebrow: "STUDY GROUPS", title: "Learn with an AI that gets you.\nGrow with people who push you.", text: "Your own AI Tutor for deep understanding — and a study community where real discussion happens. Thinking isn't meant to happen alone.", cta: "Join a Study Group", href: "/en-GB/portal/study-groups" }
  ],
  "zh-CN": [
    { image: "/portal/auth-library.jpg", eyebrow: "LEARNING GUIDE", title: "怀着好奇学习，\n带着自信成长。", text: "Learning Guide 将世界级的文化知识转化为个性化的学习旅程，通过视频或文本，按照自己的节奏学习。", cta: "查看更多", href: "/zh-CN/portal/courses" },
    { image: "/portal/course-book.jpg", eyebrow: "为什么选择我们", title: "知识是起点。\n思考是终点。", text: "我们不追逐完成率——我们要培养会提问、会关联、看得更远的心智。欢迎加入这座终身思考之家。", cta: "我们的理念", href: "/zh-CN/portal#why-us" },
    { image: "/portal/course-study.jpg", eyebrow: "学习小组", title: "与懂你的 AI 一起学。\n与推动你的人一起成长。", text: "专属 AI Tutor 助你深入理解，还有真实讨论发生的学习社区。思考本就不该独自进行。", cta: "加入学习小组", href: "/zh-CN/portal/study-groups" }
  ]
};

const oldCopy: Record<Locale, Array<Pick<Banner, "eyebrow" | "title" | "text" | "cta" | "href">>> = {
  "en-GB": [
    { eyebrow: "LEARNING GUIDE", title: "Courses that give thinking room", text: "Study humanities and science through clear material, conversation and practice.", cta: "Explore courses", href: "/en-GB/portal/courses" },
    { eyebrow: "START WITH A LESSON", title: "Begin with the public lesson", text: "See how each course is organised before you decide what to study next.", cta: "View courses", href: "/en-GB/portal/courses" },
    { eyebrow: "MY LEARNING", title: "Keep your learning together", text: "Return to your lessons and continue with the course-aligned AI Tutor.", cta: "Go to My Learning", href: "/en-GB/account/my-learning" },
  ],
  "zh-CN": [
    { eyebrow: "LEARNING GUIDE", title: "给思考留下空间的课程", text: "通过清晰的材料、对话和练习学习人文与科学。", cta: "浏览课程", href: "/zh-CN/portal/courses" },
    { eyebrow: "从一节课开始", title: "先阅读公开首课", text: "在决定下一步学习什么之前，先了解课程如何组织。", cta: "查看课程", href: "/zh-CN/portal/courses" },
    { eyebrow: "MY LEARNING", title: "把学习记录放在一起", text: "回到课程内容，继续使用与课程一致的 AI Tutor。", cta: "进入 My Learning", href: "/zh-CN/account/my-learning" },
  ],
};

const bannerFields = ["image", "eyebrow", "title", "text", "cta", "href"] as const;

function currentBanners(locale: Locale): Banner[] {
  const copy = getMessages(locale).homeDesign;
  const variants = [
    { title: copy.heroTitle, text: copy.heroDescription, cta: copy.explore, href: `/${locale}/portal/courses` },
    { title: copy.banner2Title, text: copy.banner2Description, cta: copy.banner2Cta, href: `/${locale}/portal#why-us` },
    { title: copy.banner3Title, text: copy.banner3Description, cta: copy.banner3Cta, href: `/${locale}/portal/study-groups` },
  ];
  return variants.map((banner, index) => ({ ...banner, image: `/portal/banner${index + 1}.png`, eyebrow: previousBanners[locale][index].eyebrow }));
}

export const defaultBanners: Record<Locale, Banner[]> = {
  "en-GB": currentBanners("en-GB"),
  "zh-CN": currentBanners("zh-CN"),
};

export const defaultPortalContent: PortalContent = {
  banners: defaultBanners,
  bannerDefaultsVersion: 1,
  categories: [
    { id: "Chinese Humanities", labels: { "en-GB": "Chinese Humanities", "zh-CN": "中国人文" } },
    { id: "European Humanities", labels: { "en-GB": "European Humanities", "zh-CN": "欧洲人文" } },
    { id: "Science", labels: { "en-GB": "Science", "zh-CN": "科学" } }
  ],
  countries: ["Australia", "Canada", "China", "France", "Germany", "Hong Kong SAR", "Ireland", "Singapore", "United Kingdom", "United States"],
  supportUrl: ""
};
defaultPortalContent.translation = { source: "en-GB", hash: sourceCopyFingerprint(defaultPortalContent, "en-GB") };

export function otherLocale(locale: Locale): Locale {
  return locale === "en-GB" ? "zh-CN" : "en-GB";
}

export function bundledPortalImages() {
  return [...new Set(previousBanners["en-GB"].map((banner) => banner.image))];
}

export function localiseHref(href: string, locale: Locale) {
  return href.replace(/^\/(en-GB|zh-CN)(?=\/|$)/, `/${locale}`);
}

export function sourceCopyFingerprint(content: PortalContent, source: Locale) {
  return JSON.stringify({
    banners: content.banners[source].map(({ eyebrow, title, text, cta }) => ({ eyebrow, title, text, cta })),
    categories: content.categories.map((item) => item.labels[source])
  });
}

export function translationIsCurrent(content: PortalContent, source: Locale) {
  return content.translation?.source === source && content.translation.hash === sourceCopyFingerprint(content, source);
}

export function withCurrentBannerDefaults(content: PortalContent): PortalContent {
  if (content.bannerDefaultsVersion === 1) return content;
  function upgrade(locale: Locale) {
    return defaultBanners[locale].map((defaults, index) => {
      const saved = content.banners?.[locale]?.[index];
      if (!saved) return defaults;
      const banner = { ...defaults };
      const previous = previousBanners[locale][index];
      const oldest: Partial<Banner> = oldCopy[locale][index];
      for (const field of bannerFields) {
        const value = saved[field];
        if (value && value !== previous[field] && value !== oldest[field]) banner[field] = value;
      }
      return banner;
    });
  }
  const zh = upgrade("zh-CN");
  const en = upgrade("en-GB").map((banner, index) => banner.image === defaultBanners["en-GB"][index].image
    ? { ...banner, image: zh[index].image }
    : banner);
  return { ...content, bannerDefaultsVersion: 1, banners: { "en-GB": en, "zh-CN": zh } };
}

export function mergePortalBannerEdits(
  current: PortalContent["banners"],
  draft: PortalContent["banners"],
  base: PortalContent["banners"],
): PortalContent["banners"] {
  function merge(locale: Locale) {
    return draft[locale].map((edited, index) => {
      const banner = { ...current[locale][index] };
      for (const field of bannerFields) {
        if (edited[field] !== base[locale][index][field]) banner[field] = edited[field];
      }
      return banner;
    });
  }
  return { "en-GB": merge("en-GB"), "zh-CN": merge("zh-CN") };
}

export function withSharedBannerImages(content: PortalContent): PortalContent {
  const en = content.banners["en-GB"];
  const zh = content.banners["zh-CN"];
  return {
    ...content,
    banners: {
      "en-GB": en.map((banner, index) => ({ ...banner, image: banner.image || zh[index]?.image || "" })),
      "zh-CN": zh.map((banner, index) => ({ ...banner, image: en[index]?.image || banner.image || "" }))
    }
  };
}

export function applyTranslatedBanners(source: Banner[], copies: BannerCopy[], target: Locale): Banner[] {
  if (copies.length !== source.length) throw new Error("Translation must cover every banner.");
  return source.map((banner, index) => {
    const copy = copies[index];
    for (const key of ["eyebrow", "title", "text", "cta"] as const) {
      if (typeof copy?.[key] !== "string" || !copy[key].trim() || copy[key].length > 500) {
        throw new Error("Translation returned incomplete banner copy.");
      }
    }
    return {
      image: banner.image,
      href: localiseHref(banner.href, target),
      eyebrow: copy.eyebrow.trim(),
      title: copy.title.trim(),
      text: copy.text.trim(),
      cta: copy.cta.trim()
    };
  });
}

export function applyTranslatedCategories(categories: PortalCategory[], labels: string[], target: Locale): PortalCategory[] {
  if (labels.length !== categories.length) throw new Error("Translation must cover every category.");
  return categories.map((category, index) => {
    const label = labels[index]?.trim();
    if (!label || label.length > 80) throw new Error("Translation returned an invalid category label.");
    return { ...category, labels: { ...category.labels, [target]: label } };
  });
}
