import { LegalPage } from "@/components/portal/LegalPage";

export default function SubscriptionTermsPage({ params }: { params: Promise<{ locale: string }> }) {
  return LegalPage({ params, topic: "subscription" });
}
