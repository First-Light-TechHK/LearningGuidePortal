export function localStripeMetadata(origin, metadata = {}, env = process.env) {
  if (env.STRIPE_SANDBOX !== "1" || !env.STRIPE_SECRET_KEY?.startsWith("sk_test_")
    || env.APP_ENV !== "DEV" || env.STORAGE_BACKEND !== "local" || env.PAYMENT_MODE !== "stripe"
    || !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin) || env.NEXT_PUBLIC_APP_URL !== origin) return metadata;
  return { ...metadata, environment: "LOCAL" };
}
