import { redirect } from "next/navigation";
import type { ReactNode } from "react";
import { localeFrom } from "@/lib/i18n/config";
import { currentProductUser } from "@/services/productAuth";

// Keep the sign-in guard above the overview loading boundary so a signed-out
// visitor receives a real 307 redirect instead of a streamed 200 response.
export default async function MyLearningLayout({ children, params }: {
  children: ReactNode;
  params: Promise<{ locale: string }>;
}) {
  const locale = localeFrom((await params).locale);
  let user;
  try {
    user = await currentProductUser();
  } catch {
    // Let the page error boundary report a session-store failure.
    return <>{children}</>;
  }
  if (!user) redirect(`/${locale}/portal/sign-in?returnTo=/${locale}/account/my-learning`);
  return <>{children}</>;
}
