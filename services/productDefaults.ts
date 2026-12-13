import type { ProductCourse, ProductPaymentSettings, ProductData } from "@/contracts/product";
import { subscriptionPrices } from "@/contracts/payment";
import { now } from "@/services/fileStore";

function defaultCourse(): ProductCourse {
  const time = now();
  return {
    id: "epicureanism",
    slug: "epicureanism",
    title: "Epicureanism",
    description: "A guided introduction to pleasure, desire, friendship and the Epicurean argument about death.",
    category: "European Humanities",
    thumbnailPath: null,
    status: "published",
    createdAt: time,
    updatedAt: time,
    sections: [
      {
        id: "foundations",
        title: "Foundations",
        lessons: [
          {
            id: "pleasure-and-the-good-life",
            title: "Pleasure and the Good Life",
            durationMinutes: 25,
            isPublic: true,
            body: `Epicurus does not use pleasure to mean luxury or constant stimulation. In the Letter to Menoeceus, pleasure is the starting point and the end of a happy life, but the practical question is which pleasures are worth choosing. A pleasure may be refused when it brings greater trouble later.

For Epicurus, the stable condition matters: freedom from bodily pain (aponia) and mental disturbance (ataraxia). Simple food, friendship, safety and clear judgement can therefore be more valuable than an expensive or intense experience.

The useful question is not “How much pleasure can I obtain?” but “What will this choice do to my future freedom from pain and fear?” This is a course explanation, not a claim that every later interpretation agrees with Epicurus.

Try the distinction: an intense experience can feel pleasant now while creating anxiety later; a modest choice can be less exciting but contribute to a stable life.`,
          },
          {
            id: "death-is-nothing-to-us",
            title: "Why Death Is Nothing to Us",
            durationMinutes: 20,
            isPublic: false,
            body: `Epicurus argues that death is nothing to us because good and bad depend on experience, while death is the absence of experience. The argument is more than the short statement that a dead person cannot feel pain: it also asks what it would mean for a harm to belong to someone who no longer exists as a perceiving subject.

Keep this claim separate from the later deprivation objection. The course can present Epicurus' own position first and then compare it with the view that death is bad because it removes future goods.`,
          },
        ],
      },
    ],
  };
}

export function defaultData(): ProductData {
  return {
    version: 1,
    catalogueMigrations: [],
    dataMigrations: [],
    users: [],
    sessions: [],
    courses: [defaultCourse()],
    plans: [
      { id: "epicureanism-pc-6", courseId: "epicureanism", name: "Epicureanism · PC · 6 months", termMonths: 6, device: "pc", amountMinor: 4900, currency: "usd", scope: "course", scopeId: "epicureanism", category: "European Humanities", aiPoints: 1000, trialEligible: true },
      { id: "epicureanism-pc-12", courseId: "epicureanism", name: "Epicureanism · PC · 12 months", termMonths: 12, device: "pc", amountMinor: 7900, currency: "usd", scope: "course", scopeId: "epicureanism", category: "European Humanities", aiPoints: 2200, trialEligible: true },
      { id: "european-humanities-pc-6", courseId: "*", name: "European Humanities · PC · 6 months", termMonths: 6, device: "pc", amountMinor: 6900, currency: "usd", scope: "category", scopeId: "European Humanities", category: "European Humanities", aiPoints: 3000, trialEligible: true },
      { id: "european-humanities-pc-12", courseId: "*", name: "European Humanities · PC · 12 months", termMonths: 12, device: "pc", amountMinor: 10900, currency: "usd", scope: "category", scopeId: "European Humanities", category: "European Humanities", aiPoints: 6500, trialEligible: true },
      { id: "everything-pc-6", courseId: "*", name: "Everything · PC · 6 months", termMonths: 6, device: "pc", amountMinor: 9900, currency: "usd", scope: "everything", scopeId: "*", category: null, aiPoints: 10000, trialEligible: true },
      { id: "everything-pc-12", courseId: "*", name: "Everything · PC · 12 months", termMonths: 12, device: "pc", amountMinor: 15900, currency: "usd", scope: "everything", scopeId: "*", category: null, aiPoints: 10000, trialEligible: true },
      ...subscriptionPrices.filter(item => ["Chinese Humanities", "Science"].includes(item.scopeId)).map(item => ({ id: item.id, courseId: "*", name: item.scopeId + " - " + item.termMonths + " months", termMonths: item.termMonths, device: "pc" as const, amountMinor: item.termMonths === 6 ? 3900 : 7800, currency: "usd" as const, scope: item.scope, scopeId: item.scopeId, category: item.scopeId, aiPoints: item.termMonths === 6 ? 3000 : 6500, trialEligible: true })),
      { id: "everything-mobile-6", courseId: "*", name: "Everything · Mobile · 6 months", termMonths: 6, device: "mobile", amountMinor: 3900, currency: "usd", scope: "everything", scopeId: "*", category: null, aiPoints: 0, trialEligible: false },
      { id: "everything-mobile-12", courseId: "*", name: "Everything · Mobile · 12 months", termMonths: 12, device: "mobile", amountMinor: 5900, currency: "usd", scope: "everything", scopeId: "*", category: null, aiPoints: 0, trialEligible: false },
    ],
    quotes: [],
    orders: [],
    subscriptions: [],
    entitlements: [],
    studyRecords: [],
    studyEvents: [],
    conversations: [],
    notifications: [],
    notificationTemplates: [],
    notificationBroadcasts: [],
    notificationLog: [],
    stripeEvents: [],
    verificationTokens: [],
    emailBindingTokens: [],
    passwordResetTokens: [],
    paymentSettings: defaultPaymentSettings(),
    orderActivities: [],
    accounts: [],
  };
}

export function defaultPaymentSettings(): ProductPaymentSettings {
  return {
    provider: "stripe",
    name: "Stripe",
    publishableKey: "",
    returnUrl: "",
    defaultCurrency: "usd",
    paymentNotifications: true,
    updatedAt: null,
  };
}
