import type { Locale } from "@/lib/i18n/config";
import { getMessages } from "@/lib/i18n/messages";

const allCoursesName = /^(Local simulation · )?(?:Everything|All Courses|全部课程)(?=\s*·|$)/i;

export function isAllCoursesPlanName(name: string) {
  return allCoursesName.test(name);
}

export function subscriptionPlanLabel(name: string, locale: Locale) {
  return name.replace(allCoursesName, (_match, prefix = "") => prefix + getMessages(locale).pricingDesign.everything);
}
