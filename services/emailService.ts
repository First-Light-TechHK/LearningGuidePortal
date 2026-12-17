import nodemailer from "nodemailer";
import { buildNotificationEmail } from "./notifications/emailLayout";
import { publicAppOrigin } from "./runtimeConfig";

function smtpConfigured() {
  return Boolean(process.env.SMTP_HOST?.trim() && process.env.SMTP_USER?.trim() && process.env.SMTP_PASS?.trim());
}

function fromAddress() {
  return process.env.SMTP_FROM?.trim() || process.env.SMTP_USER?.trim() || "";
}

export function emailDeliveryConfigured() {
  return smtpConfigured();
}

function logMail(event: string, detail: Record<string, unknown>) {
  console.info(JSON.stringify({ type: "mail", event, ...detail }));
}

type MailInput = {
  to: string;
  subject: string;
  text: string;
  html?: string;
  includeHtml?: boolean;
  notification?: boolean;
};

async function sendViaSmtp(input: MailInput) {
  const from = fromAddress();
  if (!from) throw new Error("SMTP_FROM or SMTP_USER is not configured.");
  const port = Number(process.env.SMTP_PORT || "465");
  const transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port,
    secure: process.env.SMTP_SECURE?.trim() !== "0" && port === 465,
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS
    },
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
    tls: { minVersion: "TLSv1.2" }
  });
  try {
    const info = await transporter.sendMail({
      from,
      to: input.to,
      subject: input.subject,
      text: input.text,
      // Account emails stay plain text only: a single-link HTML body from a
      // free mailbox is a classic spam signature and Outlook rejects it.
      // The Notification P0 emails opt in to their fixed HTML layout.
      ...(input.includeHtml ? { html: input.html } : {}),
      replyTo: from,
      headers: {
        "Auto-Submitted": "auto-generated",
        "X-Auto-Response-Suppress": "All"
      }
    }) || {};
    const accepted = Array.isArray(info.accepted) ? info.accepted.length : 0;
    const rejected = Array.isArray(info.rejected) ? info.rejected.length : 0;
    if (!input.notification) logMail("smtp_sent", {
      toDomain: input.to.split("@")[1] || "",
      accepted,
      rejected,
      messageId: info.messageId,
      response: typeof info.response === "string" ? info.response.slice(0, 160) : undefined
    });
    if (accepted === 0 && rejected > 0) throw new Error("SMTP rejected every recipient.");
    return { messageId: typeof info.messageId === "string" ? info.messageId : null };
  } catch (error) {
    if (!input.notification) logMail("smtp_failed", {
      toDomain: input.to.split("@")[1] || "",
      code: error instanceof Error ? (error as { code?: string }).code || error.name : "Error",
      message: error instanceof Error ? error.message.slice(0, 160) : "unknown"
    });
    // Nodemailer also uses CONN for a socket lost after DATA. The two
    // setup deadlines and an explicit connect refusal precede any message.
    const smtp = error as { command?: string; code?: string; timeoutType?: string; originalCode?: string; syscall?: string } | null;
    const beforeData = smtp?.command === "CONN" && (
      (smtp.code === "ETIMEDOUT" && (smtp.timeoutType === "CONNECT_TIMEOUT" || smtp.timeoutType === "GREETING_TIMEOUT"))
      || (smtp.originalCode === "ECONNREFUSED" && smtp.syscall === "connect")
    );
    throw new EmailDeliveryError(undefined, "provider", beforeData);
  }
}

export class EmailDeliveryError extends Error {
  constructor(
    message = "Verification email could not be sent. Use a mailbox that this environment is allowed to mail.",
    public readonly code: "not_configured" | "provider" = "provider",
    public readonly failedBeforeData = false,
  ) {
    super(message);
    this.name = "EmailDeliveryError";
  }
}

async function sendEmail(input: MailInput) {
  // 163 SMTP is the only delivery path. SES stays out of the app because the
  // account is still in the sandbox and cannot reach learner mailboxes.
  if (!smtpConfigured()) {
    if (!input.notification) logMail("smtp_not_configured", {
      smtpHostSet: Boolean(process.env.SMTP_HOST?.trim()),
      smtpUserSet: Boolean(process.env.SMTP_USER?.trim()),
      smtpPassSet: Boolean(process.env.SMTP_PASS?.trim())
    });
    throw new EmailDeliveryError("Email delivery is not configured.", "not_configured");
  }
  return sendViaSmtp(input);
}

/** The shared delivery entry point for the notification email channel. */
export function sendRenderedEmail(input: { to: string; subject: string; text: string; html: string }) {
  return sendEmail({ ...input, includeHtml: true, notification: true });
}

export function sendNotificationTestEmail(input: { to: string; subject: string; text: string }) {
  return sendEmail({ ...input, notification: true });
}

export function sendVerificationEmail(input: { to: string; url: string; locale?: "en-GB" | "zh-CN" }) {
  const chinese = input.locale === "zh-CN";
  return sendEmail({
    to: input.to,
    subject: chinese ? "Learning Guide 账号确认" : "Learning Guide account confirmation",
    text: chinese
      ? `您好：\n\n有人使用这个邮箱注册了 Learning Guide 账号。请打开下面的链接完成确认：\n\n${input.url}\n\n链接 24 小时内有效。如果这不是您本人的操作，可以忽略此邮件，账号不会被激活。\n\nLearning Guide`
      : `Hello,\n\nSomeone used this address to create a Learning Guide account. Open the link below to confirm it:\n\n${input.url}\n\nThe link expires in 24 hours. If this was not you, ignore this message and the account will stay inactive.\n\nLearning Guide`,
    html: chinese ? `<p>请点击下面的链接激活您的 Learning Guide 账号：</p><p><a href="${input.url}">激活账号</a></p><p>此链接将在 24 小时后失效。</p>` : `<p>Verify your Learning Guide account by opening this link:</p><p><a href="${input.url}">Verify email address</a></p><p>This link expires in 24 hours.</p>`
  });
}

export function sendEmailBindingEmail(input: { to: string; url: string; locale: "en-GB" | "zh-CN" }) {
  const chinese = input.locale === "zh-CN";
  const title = chinese ? "验证并绑定您的邮箱" : "Verify and bind your email";
  const description = chinese ? "请打开链接并确认绑定。如果此邮箱已有 Learning Guide 账号，确认后会将申请本次绑定的微信关联到已有账号，保留原有订阅和学习记录。仅在您本人刚刚使用微信申请绑定时确认；否则请忽略此邮件。链接 24 小时内有效。" : "Open the link and confirm binding. If this email already has a Learning Guide account, confirmation connects the requesting WeChat identity to that account and keeps its subscriptions and learning records. Confirm only if you just requested this through WeChat; otherwise ignore this email. This link expires in 24 hours.";
  const url = input.url.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
  return sendEmail({ to: input.to, subject: title, text: `${description}\n\n${input.url}`, html: `<p>${description}</p><p><a href="${url}">${title}</a></p>` });
}

function notificationAppOrigin() {
  try {
    return publicAppOrigin();
  } catch {
    return (process.env.NEXT_PUBLIC_APP_URL || "").trim().replace(/\/+$/, "");
  }
}

function absoluteEmailLink(link: string | null | undefined) {
  const value = (link || "").trim();
  if (!value) return null;
  if (/^https?:\/\//i.test(value)) return value;
  const origin = notificationAppOrigin();
  if (!origin) return value;
  return `${origin.replace(/\/+$/, "")}${value.startsWith("/") ? "" : "/"}${value}`;
}

/** Live Session reminders use the same notification transport as subscription emails. */
export async function sendStudyGroupReminderEmail(input: { to: string; subject: string; text: string; link?: string | null; locale?: "en-GB" | "zh-CN" }) {
  const chinese = input.locale === "zh-CN";
  const label = chinese ? "进入直播课" : "Enter Live Session";
  const link = absoluteEmailLink(input.link);
  const text = link ? `${input.text}\n\n${label}: ${link}` : input.text;
  const built = buildNotificationEmail({
    language: chinese ? "zh" : "en",
    subject: input.subject,
    body: input.text,
    buttonText: link ? label : null,
    buttonUrl: link,
    footerReason: chinese
      ? "你收到此邮件是因为你预约了 Learning Guide 直播课。"
      : "You're receiving this email because you booked a Learning Guide Live Session.",
    appUrl: notificationAppOrigin(),
  });
  return sendRenderedEmail({ to: input.to, subject: input.subject, text, html: built.html });
}

/** Helpdesk updates to the ticket's contact email (agent reply, "is it solved?"). Plain text; the HTML part is escaped text. */
export function sendHelpdeskUpdateEmail(input: { to: string; subject: string; text: string }) {
  const safe = input.text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/\n/g, "<br>");
  return sendEmail({ to: input.to, subject: input.subject, text: input.text, html: `<p>${safe}</p>` });
}

export function sendPasswordResetEmail(input: { to: string; url: string; locale?: "en-GB" | "zh-CN" }) {
  const chinese = input.locale === "zh-CN";
  const htmlUrl = input.url.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
  return sendEmail({
    to: input.to,
    subject: chinese ? "Learning Guide 密码重置" : "Learning Guide password reset",
    text: chinese
      ? `您好：\n\n有人请求重置这个 Learning Guide 账号的密码。请打开下面的链接设置新密码：\n\n${input.url}\n\n链接一小时内有效，只能使用一次。如果这不是您本人的操作，可以忽略此邮件，原密码保持不变。\n\nLearning Guide`
      : `Hello,\n\nSomeone asked to reset the password for this Learning Guide account. Open the link below to choose a new password:\n\n${input.url}\n\nThe link expires in one hour and can be used once. If this was not you, ignore this message and the current password stays unchanged.\n\nLearning Guide`,
    html: chinese ? `<p>请点击链接重置密码：</p><p><a href="${htmlUrl}">重置密码</a></p><p>链接将在一小时后失效，只能使用一次。</p>` : `<p><a href="${htmlUrl}">Reset password</a></p><p>This link expires in one hour and can only be used once.</p>`
  });
}
