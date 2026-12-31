const HKT = "Asia/Hong_Kong";
const MONTHS_EN = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTHS_EN_LONG = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

export type HktParts = { year: number; month: number; day: number; hour: number; minute: number };

const formatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: HKT,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

export function hktParts(value: string | number | Date): HktParts | null {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const parts = Object.fromEntries(formatter.formatToParts(date).filter((part) => part.type !== "literal").map((part) => [part.type, part.value]));
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
  };
}

function dateLabel(parts: HktParts, language: "en" | "zh", monthStyle: "short" | "long" = "short"): string {
  if (language === "zh") return `${parts.year}年${parts.month}月${parts.day}日`;
  const months = monthStyle === "long" ? MONTHS_EN_LONG : MONTHS_EN;
  return `${parts.day} ${months[parts.month - 1]} ${parts.year}`;
}

export function formatHktDate(value: string | number | Date, language: "en" | "zh", monthStyle: "short" | "long" = "short"): string {
  const parts = hktParts(value);
  return parts ? dateLabel(parts, language, monthStyle) : String(value);
}

// Accept legacy calendar dates, but never interpret a timestamp in the device's zone.
function orderParts(value: string | number | Date | null | undefined) {
  if (value == null) return null;
  if (typeof value === "string") {
    const match = /^(\d{4}-\d{2}-\d{2})(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))?$/i.exec(value);
    if (!match) return null;
    const day = new Date(match[1]);
    if (!Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== match[1]) return null;
  }
  return hktParts(value);
}

const pad = (n: number) => String(n).padStart(2, "0");
type OrderLocale = "en-GB" | "zh-CN";

export function hktDayKey(value: string | number | Date): string {
  const parts = orderParts(value);
  return parts ? `${String(parts.year).padStart(4, "0")}-${pad(parts.month)}-${pad(parts.day)}` : "";
}

/** Render the supplied instant only. Billing boundaries come from the server. */
export function formatSubscriptionDate(locale: OrderLocale, value: string | null | undefined, missing = "Invalid Date"): string {
  const parts = orderParts(value);
  return parts ? dateLabel(parts, locale === "zh-CN" ? "zh" : "en") : missing;
}

export function formatOrderDateTime(locale: OrderLocale, value: string | null | undefined): string | null {
  const parts = orderParts(value);
  if (!parts) return null;
  const date = dateLabel(parts, locale === "zh-CN" ? "zh" : "en");
  if (value?.length === 10) return date;
  const time = `${pad(parts.hour)}:${pad(parts.minute)}`;
  return date + (locale === "zh-CN" ? " " : ", ") + time;
}
