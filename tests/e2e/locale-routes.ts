import { readdirSync } from "node:fs";
import { locales, type Locale } from "../../lib/i18n/config";
import enGB from "../../messages/en-GB.json";
import zhCN from "../../messages/zh-CN.json";

export const getMessages = (locale: Locale) => ({ "en-GB": enGB, "zh-CN": zhCN })[locale];

export const routes = readdirSync("app/[locale]", { recursive: true }).map(name => String(name).replaceAll("\\", "/"))
  .filter(name => /(^|\/)page\.tsx$/.test(name))
  .map(name => "/" + name.replace(/\/?page\.tsx$/, "").split("/").filter(segment => !/^\(.+\)$/.test(segment)).join("/")).sort();

export function other(locale: Locale) {
  return locales[(locales.indexOf(locale) + 1) % locales.length];
}

export const redirects: Record<string, string> = {
  "/account/my-learning/help": "/help",
  "/account/my-learning/subscription/orders": "/account/my-learning/subscription",
  "/portal/payment/orders": "/account/my-learning/subscription",
  "/courses": "/portal/courses",
  "/courses/[slug]": "/portal/courses/[slug]",
  "/courses/[slug]/public-lesson": "/portal/courses/[slug]/public-lesson",
  "/learn/[courseId]": "/account/learn/[courseId]",
  "/my-learning": "/account/my-learning",
  "/my-learning/help": "/help",
  "/my-learning/notifications": "/account/my-learning/notifications",
  "/my-learning/settings": "/account/my-learning/settings",
  "/my-learning/subscription": "/account/my-learning/subscription",
  "/portal/bind-email": "/account/my-learning", // Registered learner already verified.
  "/portal/subscription/confirmation": "/subscription", // No quote requested.
  "/reset-password": "/portal/reset-password",
  "/sign-in": "/portal/sign-in",
  "/sign-up": "/portal/sign-up",
  "/verify-email": "/portal/verify-email",
};

export const unavailable: Record<string, string> = {
  ...Object.fromEntries(["", "/courses", "/orders", "/payment", "/portal", "/sign-in"].map(path =>
    ["/backoffice" + path, "Portal host rejects backoffice routes with 404. Requires a separate admin host."])),
};

export const switches = ["/portal", "/portal/courses", "/portal/courses/[slug]",
  "/portal/study-groups", "/account/my-learning", "/account/my-learning/settings"];

// Learning pages replace the site header and language switch with the lesson
// header (immersive LearningHeader when entitled, compact reading navigation otherwise).
export const immersive = ["/account/learn/[courseId]",
  "/portal/courses/[slug]/public-lesson", "/portal/courses/[slug]/understanding"];

export function landmarks(locale: Locale): Record<string, string[]> {
  const m = getMessages(locale);
  const reading = [m.previewVideoDesign.textMode, m.previewVideoDesign.outline, m.readingNavigation.backToCourse, m.readingNavigation.myLearning];
  return {
    "/account/learn/[courseId]": reading,
    "/account/my-learning": [m.overviewDesign.welcome.replace("{name}", "12345"), m.overviewV1.learning],
    "/account/my-learning/notifications": [m.notificationsPage.title, m.notificationsPage.intro],
    "/account/my-learning/settings": [m.settingsPage.title, m.settingsDesign.profile],
    "/account/my-learning/subscription": [m.account.subscription, m.subscriptionDesign.intro],
    "/account/my-learning/support": [m.helpdesk.pageTitle, m.helpdesk.enquiryType],
    "/account/my-learning/support/enquiries": [m.helpdesk.myEnquiries, m.helpdesk.list.intro],
    "/account/my-learning/support/[id]": [m.helpdesk.errors.notFound, m.helpdesk.myEnquiries],
    "/contact": [m.contactPage.title, m.contactPage.information],
    "/cookie-policy": [m.legal.cookiesTitle, m.legal.cookiesIntro],
    "/help": [m.helpCentre.title, m.helpCentre.popularTitle],
    "/portal": [m.homeDesign.popular, m.homeDesign.whyTitle],
    "/portal/bind-email/verify": [m.auth.bindingVerify, m.auth.bindingInvalid],
    "/portal/check-email": [m.auth.checkEmailTitle, m.auth.checkEmailDescription],
    "/portal/courses": [m.portal.coursesHeroTitle, m.portal.exploreAllCourses, m.portal.category],
    "/portal/courses/[slug]": [m.courseDetailDesign.overview, m.courseDetailDesign.curriculum],
    "/portal/courses/[slug]/public-lesson": reading,
    "/portal/courses/[slug]/understanding": [m.understandingOverview.title, m.understandingOverview.description, m.readingNavigation.backToCourse, m.readingNavigation.myLearning],
    "/portal/faq": [m.helpPage.title, m.helpPage.categories[0].title],
    "/portal/forgot-password": [m.auth.forgotPassword, m.auth.resetSend],
    "/portal/password-reset-sent": [m.auth.resetCheckTitle, m.auth.resetCheckDescription],
    "/portal/payment/checkout": [m.learning.checkoutTitle, m.learning.localPayment, m.learning.trialNoCharge, m.learning.paymentReady],
    "/portal/payment/success": [m.learning.purchaseComplete, m.learning.paymentReady],
    "/portal/reset-password": [m.auth.resetInvalid, m.auth.resetInvalidDescription],
    "/portal/sign-in": [m.auth.emailEntryTitle, m.auth.emailEntryDescription],
    "/portal/sign-up": [m.auth.signUpTitle, m.auth.passwordHint],
    "/portal/study-groups": [m.studyGroupsPage.myGroups, m.studyGroupsPage.discover, m.studyGroupsPage.keyword],
    "/portal/study-groups/sessions/[sessionId]": [m.studyGroupsPage.deepLink.liveSession, m.studyGroupsPage.openStudyGroup],
    "/portal/verify-email": [m.auth.verifyEmail, m.auth.verifyInvalid],
    "/privacy-policy": [m.legal.privacyTitle],
    "/subscription": [m.pricingDesign.heading, m.pricingDesign.sixMonths],
    "/subscription-terms": [m.legal.subscriptionTitle, m.legal.subscriptionBody[0].text],
    "/terms-of-service": [m.legal.termsTitle, m.legal.termsBody[0].text],
  };
}
