import type { ReactNode } from "react";
import type { Locale } from "@/lib/i18n/config";
import { getMessages } from "@/lib/i18n/messages";
import type { TutorOption } from "./useStudyGroupOptions";
import styles from "./study-groups.module.css";

// Keep the explanation visible on touch devices and the words clickable
// when the switch is enabled (BUG-0299). Retry is separate from the label.
export function AiTutorSwitchRow({ tutor, locale, canDisable = false, children }: {
  tutor: TutorOption; locale: Locale; canDisable?: boolean; children: ReactNode;
}) {
  const copy = getMessages(locale).studyGroupsPage;
  const hint = {
    online: copy.enableAiTutor,
    offline: copy.aiTutorOfflineHint,
    checking: copy.aiTutorChecking,
    error: copy.aiTutorCheckFailed,
  }[tutor.status];
  return (
    <>
      <label className={`${styles.switch} ${!canDisable && tutor.status !== "online" ? styles.switchDisabled : ""}`}>
        <span className={styles.switchLabel}>{copy.aiTutorLabel}</span>
        <span className={styles.switchText} aria-live="polite">{hint}{canDisable && tutor.status !== "online" ? ` ${copy.aiTutorCanDisable}` : null}</span>
        {children}
      </label>
      {tutor.status === "error" ? <button type="button" className={styles.ghost} onClick={tutor.retry}>{copy.retry}</button> : null}
    </>
  );
}
