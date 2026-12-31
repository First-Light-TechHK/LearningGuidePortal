import { LegalPage } from "@/components/portal/LegalPage";

export default function TermsOfServicePage({ params }: { params: Promise<{ locale: string }> }) {
  return LegalPage({ params, topic: "terms" });
}
