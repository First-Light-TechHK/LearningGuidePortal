import { LegalPage } from "@/components/portal/LegalPage";

export default function PrivacyPolicyPage({ params }: { params: Promise<{ locale: string }> }) {
  return LegalPage({ params, topic: "privacy" });
}
