import type { ProductCourse } from "@/contracts/product";
import { localizedCourseTitle } from "@/lib/courseTitles";
import type { Locale } from "@/lib/i18n/config";
import { getTutorAvailability, tutorCourseRef } from "@/services/ksTutorClient";
import { publishedCourseware } from "@/services/courseware";
import { listPreviewCourseRecommendations } from "@/services/productStore";
import { signCourseMediaUrl } from "@/services/persistence/s3";

// Server-only. Start after the route has validated the lesson and access.
// Each promise travels separately through the React stream. Never await the
// set here: a tutor outage must not hold the lesson or its courseware.
export function lessonSupplements(course: ProductCourse, lessonId: string, entitled: boolean) {
  return {
    tutorOnline: getTutorAvailability(tutorCourseRef(course)).then(status => status.online, () => false),
    courseware: entitled ? publishedCourseware(course.slug, lessonId)
      .then(items => items.filter(item => item && typeof item.id === "string" && typeof item.releaseId === "string"
        && typeof item.manifest?.title === "string" && typeof item.manifest.entry === "string"
        && (item.guide == null || typeof item.guide === "string")))
      .catch(() => []) : undefined,
  };
}

// The catalogue may need to refresh before it can suggest a course. Bound the
// stream even then. Do not sign images once the caller has stopped waiting.
export async function previewRecommendations(course: ProductCourse, locale: Locale, fallbackImage: (slug: string) => string) {
  const deadline = AbortSignal.timeout(3000);
  const expired = new Promise<null>(resolve => deadline.addEventListener("abort", () => resolve(null), { once: true }));
  const cards = listPreviewCourseRecommendations(course).then(items => {
    if (deadline.aborted) return null;
    return Promise.all(items.map(async item => ({
      title: localizedCourseTitle(item, locale),
      href: `/${locale}/portal/courses/${encodeURIComponent(item.id)}`,
      image: await signCourseMediaUrl(item.cover || item.thumbnailPath || fallbackImage(item.slug || item.id)).catch(() => null),
    })));
  });
  return Promise.race([cards, expired]).catch(() => null);
}
