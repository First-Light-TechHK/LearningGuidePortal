"use client";

import { useMemo, type ComponentProps } from "react";
import { PreviewLessonView } from "./PreviewLessonView";
import { DemoVideoContext, DemoTextContext } from "./DemoVideoContext";
import styles from "./demo.module.css";

export function DemoLesson(props: ComponentProps<typeof PreviewLessonView>) {
  const exhibits = useMemo(() => (props.lesson.contents || []).filter(point => point.type === "video")
    .flatMap(point => point.nodes).filter(node => node.type === "image" && node.active !== false), [props.lesson.contents]);
  return <DemoVideoContext.Provider value={true}><DemoTextContext.Provider value={exhibits}>
    <div className={styles.reader}><PreviewLessonView {...props}/></div>
  </DemoTextContext.Provider></DemoVideoContext.Provider>;
}
