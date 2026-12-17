import { isDeepStrictEqual } from "node:util";
import { getMessages } from "@/lib/i18n/messages";
import { subscriptionCategoryLabel } from "@/lib/subscriptionCategoryLabel";
import type { ProductNotification } from "../productStore";
import { copyForLanguage, MissingNotificationDataError, renderTemplate, UnknownTemplateVariableError, type RenderedNotification } from "./render";
import { notificationTemplate } from "./templates";
import type { NotificationLanguage, NotificationTemplate } from "./types";

type Params = Record<string, unknown>;

/** Apply the current plan label when displaying delivered subscription messages. */
export function subscriptionInboxBody(item: ProductNotification, body: string, language: NotificationLanguage) {
  const label = getMessages(language === "zh" ? "zh-CN" : "en-GB").pricingDesign.everything;
  if (item.templateId === "SUB_UPGRADE_SUCCESS") {
    return body.replace(/(\bfrom |\bto |从|升级为)Everything(?= to |升级为|[.。])/g, `$1${label}`);
  }
  if (item.templateId?.startsWith("SUB_") || (!item.templateId && item.title === "Trial activated")) {
    return body.replace(/\bEverything(?=\s*·\s*(?:(?:PC|Mobile)\s*·\s*)?(?:6|12) months\b| subscription\b|订阅)/g, label);
  }
  return body;
}

function chineseScope(name: string) {
  return name === "Everything" ? getMessages("zh-CN").pricingDesign.everything : subscriptionCategoryLabel(name, "zh-CN");
}

const currentHyphenatedPlan = /^(Science|Chinese Humanities) - (6|12) months$/;

function chinesePlanName(plan: string) {
  const current = currentHyphenatedPlan.exec(plan);
  const historic = /^(.+) · (6|12) months$/.exec(plan);
  const match = current ?? historic;
  if (!match) return chineseScope(plan) || plan;

  const [, scope, months] = match;
  const label = chineseScope(scope);
  if (!label || (label === scope && scope !== "Epicureanism")) return plan;
  return `${label} · ${getMessages("zh-CN").orderManagement.months.replace("{count}", months)}`;
}

export function renderInbox(template: NotificationTemplate, language: NotificationLanguage, params: Params) {
  if (language === "zh" && template.category === "subscription" && copyForLanguage(template, language, "in_app") === template.zh) {
    params = { ...params };
    for (const key of ["scope_name", "old_scope_name", "new_scope_name"]) {
      const value = params[key];
      if (typeof value === "string") params[key] = chineseScope(value);
    }
    if (typeof params.plan_name === "string") params.plan_name = chinesePlanName(params.plan_name);
  }
  return renderTemplate(template, { locale: language, channel: "in_app", params });
}

function inboxFields(rendered: RenderedNotification, isTest: boolean) {
  return {
    title: isTest ? `[TEST] ${rendered.title}` : rendered.title,
    body: rendered.body,
    buttonText: rendered.buttonText,
    buttonLink: rendered.link,
    language: rendered.language,
  };
}

export function inboxCopies(template: NotificationTemplate, primaryLanguage: NotificationLanguage, primary: RenderedNotification, params: Params, isTest: boolean) {
  const copies: NonNullable<ProductNotification["copies"]> = {
    [primaryLanguage === "en" ? "en-GB" : "zh-CN"]: inboxFields(primary, isTest),
  };
  const other = primaryLanguage === "en" ? "zh" : "en";
  try {
    const alternate = renderInbox(template, other, params);
    copies[other === "en" ? "en-GB" : "zh-CN"] = inboxFields(alternate, isTest);
  } catch (error) {
    // An incomplete alternate cannot prevent delivery in the recipient's language.
    if (!(error instanceof MissingNotificationDataError || error instanceof UnknownTemplateVariableError)) throw error;
  }
  return copies;
}

function subscriptionSuccessParams(body: string, language: NotificationLanguage) {
  const match = language === "en"
    ? /^Your (.+) subscription is now active until (\d{1,2} [A-Z][a-z]{2} \d{4})\. ([\d,]+) AI points have been added to your account\.$/.exec(body)
    : /^你的(.+)订阅已生效，有效期至(\d{4}年\d{1,2}月\d{1,2}日)。账户已增加 ([\d,]+) 个 AI 点数。$/.exec(body);
  if (!match) return;
  const [, plan_name, date, ai_points] = match;
  const instant = language === "en" ? new Date(date + " 00:00 GMT")
    : new Date(date.replace(/(\d+)年(\d+)月(\d+)日/, (_, y, m, d) => `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}T00:00:00Z`));
  if (!Number.isFinite(instant.getTime())) return;
  return { plan_name, valid_to: instant.toISOString(), ai_points };
}

/** Correct the label at read time only when both frozen copies match the shipped template. */
export function localizedSubscriptionSnapshotBody(item: ProductNotification, language: NotificationLanguage) {
  if (item.templateId !== "SUB_SUCCESS" || language !== "zh" || item.isTest) return;
  const english = item.copies?.["en-GB"];
  const chinese = item.copies?.["zh-CN"];
  if (!english || !chinese || english.language === "zh" || chinese.language === "en") return;
  const params = subscriptionSuccessParams(chinese.body, "zh");
  if (!params || !currentHyphenatedPlan.test(params.plan_name)) return;

  const template = notificationTemplate("SUB_SUCCESS");
  for (const [locale, snapshot] of [["en", english], ["zh", chinese]] as const) {
    const original = renderTemplate(template, { locale, channel: "in_app", params });
    if (snapshot.title !== original.title || snapshot.body !== original.body || snapshot.buttonText !== original.buttonText) return;
  }
  return renderInbox(template, "zh", params).body;
}

/** SUB_SUCCESS used to persist only rendered strings. Verify the entire original before using its values. */
export function historicalSubscriptionCopy(item: ProductNotification, language: NotificationLanguage, savedTemplate?: NotificationTemplate) {
  if (item.templateId !== "SUB_SUCCESS" || item.isTest || !item.language || item.copies) return;
  if (item.language === "en" && language === "en") return;
  const template = notificationTemplate("SUB_SUCCESS");
  if (savedTemplate) {
    // An edit must not retroactively change a delivered message. Only recover
    // the shipped copy when the template or its audit confirms both languages.
    const laterEdit = savedTemplate.updatedAt && Date.parse(savedTemplate.updatedAt) > Date.parse(item.createdAt);
    const version = laterEdit
      ? savedTemplate.audit?.find(entry => entry.action === "template_saved" && Date.parse(entry.at) > Date.parse(item.createdAt))?.before
      : savedTemplate;
    if (!version || !isDeepStrictEqual(version.en, template.en) || !isDeepStrictEqual(version.zh, template.zh)) return;
  }
  if (item.title !== template[item.language].title || item.buttonText !== template[item.language].buttonText) return;
  const params = subscriptionSuccessParams(item.body, item.language);
  if (!params) return;
  const original = renderTemplate(template, { locale: item.language, channel: "in_app", params });
  if (original.body !== item.body) return;
  const result = renderInbox(template, language, params);
  // Keep the original destination. Older rows may contain an absolute link.
  return { title: result.title, body: result.body, buttonText: result.buttonText, language: result.language };
}
