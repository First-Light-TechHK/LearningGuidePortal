"use client";

import { useParams } from "next/navigation";
import { localeFrom } from "@/lib/i18n/config";
import { getMessages } from "@/lib/i18n/messages";
import styles from "@/components/portal/overview-design.module.css";

export default function MyLearningLoading() {
  const locale = localeFrom(String(useParams().locale));
  const copy = getMessages(locale).overviewV1;
  return <main className={`portal-page portal-account-page ${styles.page}`} data-my-learning-loading>
    <section className={`account-dashboard ${styles.dashboard}`} role="status" aria-busy="true" aria-label={copy.loading}>
      <div className={styles.skeletonTitle} aria-hidden="true"/>
      <div className={styles.list} aria-hidden="true">
        {[0, 1, 2].map(index => <div key={index} className={styles.card}>
          <div className={`${styles.cover} ${styles.skeletonBlock}`}/>
          <div className={styles.content}><span className={styles.skeletonCategory}/><span className={styles.skeletonTitle}/><span className={styles.skeletonLine}/><span className={styles.skeletonLine}/></div>
          <span className={styles.skeletonAction}/>
        </div>)}
      </div>
    </section>
  </main>;
}
