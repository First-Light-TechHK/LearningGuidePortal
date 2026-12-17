import Image from "next/image";
import type { ProductCourse } from "@/contracts/product";
import type { getMessages } from "@/lib/i18n/messages";
import styles from "./course-detail.module.css";

const icons = ["video", "exhibits", "assistant", "readings", "bilingual"];
const icon = (name: string) => <Image src={`/portal/course-detail/${name}.svg`} alt="" width={20} height={20} />;

export function CourseProvides({ course, locale, copy }: {
  course?: ProductCourse | null;
  locale: string;
  copy: ReturnType<typeof getMessages>["courseDetailDesign"];
}) {
  const selected = course?.detailByLanguage?.[locale];
  // A teaching credit or a translation for another locale is not a licence.
  const licensor = selected?.licensor?.trim();
  const fallback = course?.detailByLanguage?.[course.defaultContentLanguage ?? "en-GB"];
  const features = selected?.features ?? fallback?.features
    ?? (course?.features?.length ? course.features : copy.features)
      .filter(feature => !/^(?:AI-guided deep comprehension|AI\s*引导的深度理解)$/i.test(feature.trim()));
  return (
    <section className={`${styles.card} ${styles.provides}`}>
      <h2>{copy.provides}</h2>
      <ul>
        {licensor && (
          <li className={styles.licensor}>
            {icon("professor")}
            <div><span>{copy.licensedFrom}</span>{licensor}</div>
          </li>
        )}
        {features.map((feature, index) => (
          <li key={`${index}-${feature}`}>{icon(icons[index % icons.length])}{feature}</li>
        ))}
      </ul>
    </section>
  );
}
