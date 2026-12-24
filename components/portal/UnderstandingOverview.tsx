"use client";

import Link from "next/link";
import Image from "next/image";
import { ArrowLeft } from "lucide-react";
import { useEffect, useState } from "react";
import type { UnderstandingOverviewDisplay } from "@/contracts/understanding-overview";
import type { AssessmentKind } from "@/contracts/lesson-assessment";
import type { Locale } from "@/lib/i18n/config";
import { getMessages } from "@/lib/i18n/messages";
import { PersistedAssessmentDialog } from "./PersistedAssessmentDialog";
import styles from "./understanding-overview.module.css";

type OpenAssessment = { kind: AssessmentKind; lessonId: string };

export function UnderstandingOverview({ locale, courseId, courseTitle, category, categoryLabel, backHref, data }: {
  locale:Locale; courseId:string; courseTitle:string; category:string; categoryLabel?:string; backHref:string; data:UnderstandingOverviewDisplay;
}) {
  const messages=getMessages(locale), copy=messages.understandingOverview, tests=messages.lessonCompleted, records=messages.assessmentRecords;
  const [view,setView]=useState(data), [error,setError]=useState("");
  const [expanded,setExpanded]=useState(data.lessons.filter(lesson=>lesson.state!=="locked").map(lesson=>lesson.id));
  const [modal,setModal]=useState<OpenAssessment|null>(null);
  useEffect(()=>setView(data),[data]);
  useEffect(() => {
    const restoreAssessment = () => {
      const params = new URLSearchParams(window.location.search);
      const kind = params.get("assessment"), lessonId = params.get("assessmentLessonId");
      setModal(lessonId && (kind === "application" || kind === "knowledge") ? { kind, lessonId } : null);
    };
    restoreAssessment();
    window.addEventListener("popstate", restoreAssessment);
    return () => window.removeEventListener("popstate", restoreAssessment);
  }, []);

  const showAssessment = (assessment: OpenAssessment | null) => {
    const url = new URL(window.location.href);
    if (assessment) {
      url.searchParams.set("assessment", assessment.kind);
      url.searchParams.set("assessmentLessonId", assessment.lessonId);
    } else {
      url.searchParams.delete("assessment");
      url.searchParams.delete("assessmentLessonId");
    }
    window.history.replaceState(null, "", url.pathname + url.search + url.hash);
    setModal(assessment);
  };
  const refresh=async()=>{
    try {
      const response=await fetch(`/api/courses/${encodeURIComponent(courseId)}/understanding?locale=${encodeURIComponent(locale)}`,{cache:"no-store"});
      const body=await response.json();if(!response.ok||!body.ok)throw new Error();
      const newlyUnlocked=(body.data as UnderstandingOverviewDisplay).lessons.filter(lesson=>lesson.state!=="locked"&&view.lessons.find(previous=>previous.id===lesson.id)?.state==="locked").map(lesson=>lesson.id);
      setExpanded(current=>[...new Set([...current,...newlyUnlocked])]);setView(body.data);setError("");
    }catch{setError(records.refreshError);}
  };
  const close=()=>{showAssessment(null);void refresh();};
  const selected=modal ? view.lessons.find(lesson=>lesson.id===modal.lessonId&&lesson.state!=="locked"&&lesson[modal.kind].total>0) : undefined;
  const nextLesson=selected ? view.lessons[view.lessons.indexOf(selected)+1] : undefined;
  const courseHref=`/${locale}/portal/courses/${encodeURIComponent(courseId)}`;
  return <div className={styles.page} data-course-id={courseId}>
    <nav className={styles.breadcrumb} aria-label={messages.courseDetailDesign.breadcrumb}><Link href={`/${locale}/portal/courses`}>{messages.portal.navigation.courses}</Link><span>/</span>{category && <><Link href={`/${locale}/portal/courses?category=${encodeURIComponent(category)}`}>{categoryLabel || category}</Link><span>/</span></>}<Link href={courseHref}>{courseTitle}</Link><span>/</span><span aria-current="page">{copy.title}</span></nav>
    <div className={styles.content}>
      <article className={styles.panel}><header className={styles.header}><Link className={styles.back} href={backHref} aria-label={copy.back}><ArrowLeft size={18} aria-hidden="true"/></Link><div className={styles.headingCopy}><h1>{copy.title}</h1><p>{copy.description}</p></div></header>
        {error&&<p role="alert">{error} <button onClick={()=>void refresh()}>{records.retry}</button></p>}
        <section className={styles.lessonAssessments} aria-label={copy.lessonAssessments}>
          {/* <h2>{copy.lessonAssessments}</h2> */}
          <div className={`${styles.columns} ${styles.tableHeader}`} aria-hidden="true"><span>{copy.lessonAssessment}</span><span>{copy.status}</span><span>{copy.latestResult}</span><span>{copy.action}</span></div>
          {!view.lessons.length&&<p role="status">{records.empty}</p>}
          <div className={styles.lessons}>{view.lessons.map(lesson=>{
            const open=expanded.includes(lesson.id), locked=lesson.state==="locked", completed=lesson.state==="completed";
            return <section className={`${styles.lesson} ${completed?styles.completedLesson:""}`} key={lesson.id} data-lesson-id={lesson.id}>
              <button className={styles.lessonHeader} type="button" aria-expanded={open} aria-controls={`assessment-${lesson.number}`} onClick={()=>setExpanded(current=>open?current.filter(id=>id!==lesson.id):[...current,lesson.id])}><span className={styles.number}>{lesson.number}</span><h3>{lesson.title}</h3>{!locked&&<span aria-hidden="true" className={styles.chevron}><Image src="/portal/understanding/lesson-chevron-up.png" alt="" width={11} height={7}/></span>}</button>
              {open && <div id={`assessment-${lesson.number}`}>{(["knowledge","application"] as const).map(kind=>{
                const summary=lesson[kind], finished=summary.status==="completed"||summary.status==="submitted";
                const unavailable = summary.total === 0;
                const status=locked||unavailable?"—":summary.status==="not_started"?records.notStarted:summary.status==="in_progress"?copy.inProgress:summary.status==="submitted"?records.submitted:copy.completed;
                return <div className={`${styles.columns} ${styles.row}`} key={kind} data-assessment-kind={kind}>
                  <strong>{tests[kind]}</strong><span className={`${styles.status} ${finished?styles.green:summary.status==="not_started"||locked?styles.available:""} ${!locked&&summary.status!=="not_started"?styles.statusDot:""}`}>{status}</span>
                  <b data-latest-result>{locked||summary.latestResult==null?"—":typeof summary.latestResult==="number"?`${summary.latestResult}%`:getMessages(locale).applicationAssessment[summary.latestResult]}</b>
                  {locked||unavailable?<span className={styles.dash}>—</span>:<button type="button" onClick={()=>showAssessment({kind,lessonId:lesson.id})}>{finished?copy.viewResult:summary.status==="in_progress"?copy.continue:copy.start}</button>}
                </div>;
              })}</div>}
            </section>;
          })}</div>
        </section>
      </article>
    </div>
    {modal&&selected&&<PersistedAssessmentDialog key={`${modal.kind}:${selected.id}`} kind={modal.kind} locale={locale} courseId={courseId} lessonId={selected.id} lessonNumber={selected.number} lessonTitle={selected.title} knowledgeCompleted={selected.knowledge.status==="completed"} onExit={close}
      onNextLesson={nextLesson ? ()=>{const destination=new URL(backHref,window.location.origin);destination.searchParams.set("lessonId",nextLesson.id);window.location.assign(destination.pathname+destination.search);} : undefined}
      onApplicationTest={()=>{void refresh();showAssessment({kind:"application",lessonId:selected.id});}} onKnowledgeTest={()=>{void refresh();showAssessment({kind:"knowledge",lessonId:selected.id});}}/>}
  </div>;
}
