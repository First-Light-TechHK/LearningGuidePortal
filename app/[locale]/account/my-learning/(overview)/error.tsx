"use client";

import { useParams } from "next/navigation";
import { localeFrom } from "@/lib/i18n/config";
import { getMessages } from "@/lib/i18n/messages";
import styles from "@/components/portal/overview-design.module.css";

export default function MyLearningError({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  const locale = localeFrom(String(useParams().locale));
  const messages = getMessages(locale);
  return <main className={`portal-page portal-account-page ${styles.page}`} data-my-learning-error>
    <section className={`account-dashboard ${styles.dashboard}`}>
      <div className={styles.empty} role="alert">
        <p>{messages.overviewDesign.progressUnavailable}</p>
        <button type="button" className="portal-button portal-button-primary" onClick={reset}>{messages.overviewV1.retry}</button>
      </div>
    </section>
  </main>;
}
