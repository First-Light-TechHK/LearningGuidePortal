import type { ApplicationAssessmentResult } from "@/contracts/application-assessment";
import type { AssessmentProgress } from "@/contracts/lesson-assessment";
import type { Locale } from "@/lib/i18n/config";
import { getMessages } from "@/lib/i18n/messages";
import { AssessmentText } from "./AssessmentAnswerInput";
import styles from "./application-test-dialog.module.css";

export function ApplicationReport({ evaluation, progress, answer, locale, notice }: {
  notice?: string;
  evaluation?: ApplicationAssessmentResult; progress?: AssessmentProgress & {evaluationId:string}; answer?:string; locale: Locale;
}) {
  const feedback=evaluation?.feedback;
  const yourAnswer=evaluation?.yourAnswer ?? answer ?? "";
  const { report: labels, needsReview } = getMessages(locale).applicationAssessment;
  const rows = feedback?.dimensions ?? progress?.rows ?? [];
  const dimensions=progress?.dimensions ?? rows;
  const pending=progress?.stage==="unavailable"?labels.incomplete:labels.waiting;
  const original = yourAnswer.trim();
  // Early v3 graders treated an unsupported percentage as evidence of errors in every step.
  const bare = feedback?.schemaVersion === "application_feedback.v3" &&
    /[%％]/.test(original) && original.length <= 100 && !/[=+*×]|因为|所以|because|probability|胜率/i.test(original) &&
    rows.every(row => row.evidence.trim() === original);
  const describe = (row: typeof rows[number], i: number) => {
    const process = bare ? "unknown" : row.process;
    const result = bare && i < rows.length - 1 ? "unknown" : row.result;
    if (result === "correct" && process === "correct") return labels.correct;
    if (result === "unknown" && process === "unknown") return labels.missing;
    if (result === "incorrect" || process === "incorrect") return labels.needsPractice;
    return labels.partial;
  };
  const repeats = (value: string) => !!original && (value.trim() === original || (original.length > 4 && value.includes(original)));
  const diagnosis = feedback?.diagnosis && !repeats(feedback.diagnosis) ? feedback.diagnosis :
    feedback?.overallBand === "strong" && !feedback.needsReview ? labels.mastered : labels.gap;
  return <section className={styles.report} aria-label={labels.title}>
    <h3>{labels.title}</h3>
    {progress && <p role="status">{notice ?? (progress.stage==="unavailable"?labels.delayed:labels[progress.stage])}</p>}
    {progress?.stage==="unavailable" && <p className={styles.requestReference}>{labels.evaluationId} <code>{progress.evaluationId}</code></p>}
    {dimensions.length>0 && <table aria-label={labels.title}>
      <thead><tr><th scope="col">{labels.dimension}</th><th scope="col">{labels.outcome}</th><th scope="col">{labels.basis}</th></tr></thead>
      <tbody>{dimensions.map((dimension, i) => {
        const row=progress?rows.find(r=>r.key===dimension.key):rows[i];
        return <tr key={dimension.key ?? i}>
          <th scope="row">{dimension.name}</th>
          <td>{row?describe(row,i):pending}</td>
          <td>{row?<AssessmentText locale={locale} text={repeats(row.reason) ? labels.insufficient : row.reason}/>: "—"}</td>
        </tr>;
      })}</tbody>
    </table>}
    {feedback && <div className={styles.diagnosis}>
      <h4>{labels.diagnosis}</h4>
      <AssessmentText locale={locale} text={diagnosis}/>
    </div>}
    {feedback?.needsReview && <p role="status">{feedback.reviewReason || needsReview}</p>}
    <details><summary>{labels.original}</summary><AssessmentText locale={locale} text={yourAnswer}/></details>
  </section>;
}
