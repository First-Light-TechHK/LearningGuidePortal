"use client";

import { useParams } from "next/navigation";
import { localeFrom } from "@/lib/i18n/config";
import { getMessages } from "@/lib/i18n/messages";
import styles from "@/components/portal/course-detail.module.css";

export default function CourseDetailLoading() {
  const locale = localeFrom(String(useParams().locale));
  const copy = getMessages(locale).overviewV1;
  return <main className={`portal-page ${styles.page}`} aria-busy="true" data-course-loading>
    <section className={styles.body} role="status" aria-label={copy.loading}>
      <div className={styles.mainColumn} aria-hidden="true">
        <div className={`${styles.card} ${styles.overview}`}><span className={styles.skeletonTitle}/><span className={styles.skeletonLine}/><span className={styles.skeletonLine}/><span className={`${styles.skeletonTitle} ${styles.skeletonOutcomeTitle}`}/><div className={styles.skeletonOutcomes}><span/><span/></div></div>
        <div className={`${styles.card} ${styles.curriculum}`}><span className={styles.skeletonTitle}/><span className={styles.skeletonRow}/><span className={styles.skeletonRow}/></div>
      </div>
      <aside className={styles.aside} aria-hidden="true"><div className={`${styles.card} ${styles.provides}`}><span className={styles.skeletonTitle}/><span className={styles.skeletonLine}/><span className={styles.skeletonLine}/></div></aside>
    </section>
  </main>;
}
