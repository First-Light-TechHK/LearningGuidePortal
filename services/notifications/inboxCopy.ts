import { isDeepStrictEqual } from "node:util";
import { getMessages } from "@/lib/i18n/messages";
import { subscriptionCategoryLabel } from "@/lib/subscriptionCategoryLabel";
import type { ProductNotification } from "../productStore";
import { copyForLanguage, MissingNotificationDataError, renderTemplate, UnknownTemplateVariableError, type RenderedNotification } from "./render";
import { notificationTemplate } from "./templates";
import type { NotificationLanguage, NotificationTemplate } from "./types";

type Params = Record<string, unknown>;

function chineseScope(name: string) {
  return name === "Everything" ? getMessages("zh-CN").pricingDesign.everything : subscriptionCategoryLabel(name, "zh-CN");
}

export function renderInbox(template: NotificationTemplate, language: NotificationLanguage, params: Params) {
  if (language === "zh" && template.category === "subscription" && copyForLanguage(template, language, "in_app") === template.zh) {
    params = { ...params };
    for (const key of ["scope_name", "old_scope_name", "new_scope_name"]) {
      const value = params[key];
      if (typeof value === "string") params[key] = chineseScope(value);
    }
    const plan = params.plan_name;
    if (typeof plan === "string") {
      const match = /^(.+) · (6|12) months$/.exec(plan);
      params.plan_name = match
        ? `${chineseScope(match[1])} · ${getMessages("zh-CN").orderManagement.months.replace("{count}", match[2])}`
        : chineseScope(plan);
    }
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
  const match = item.language === "en"
    ? /^Your (.+) subscription is now active until (\d{1,2} [A-Z][a-z]{2} \d{4})\. ([\d,]+) AI points have been added to your account\.$/.exec(item.body)
    : /^你的(.+)订阅已生效，有效期至(\d{4}年\d{1,2}月\d{1,2}日)。账户已增加 ([\d,]+) 个 AI 点数。$/.exec(item.body);
  if (!match) return;
  const [, plan_name, date, ai_points] = match;
  const instant = item.language === "en" ? new Date(date + " 00:00 GMT")
    : new Date(date.replace(/(\d+)年(\d+)月(\d+)日/, (_, y, m, d) => `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}T00:00:00Z`));
  if (!Number.isFinite(instant.getTime())) return;
  const params = { plan_name, valid_to: instant.toISOString(), ai_points };
  const original = renderTemplate(template, { locale: item.language, channel: "in_app", params });
  if (original.body !== item.body) return;
  const result = renderInbox(template, language, params);
  // Keep the original destination. Older rows may contain an absolute link.
  return { title: result.title, body: result.body, buttonText: result.buttonText, language: result.language };
}
