"use client";

import { Form, Input, Select } from "antd";
import { useMemo, useRef, useState } from "react";
import type { Locale } from "@/lib/i18n/config";
import { getMessages } from "@/lib/i18n/messages";
import { clampGroupAbout, GROUP_ABOUT_MAX } from "./studyGroupClient";
import { PortalProvider } from "./ui/PortalProvider";
import { PortalButton } from "./ui/PortalButton";
import styles from "./create-study-group-form.module.css";

type GroupFields = { title: string; courseId: string; about?: string };

export function CreateStudyGroupForm({ locale, nickname, courses, creating, error, coursesError, onRetryCourses, className, onCancel, onInvalid, onCourseChange, onSubmit }: {
  locale: Locale; nickname?: string; courses: Array<{ id: string; title: string; shortDescription?: string }> | null;
  creating: boolean; error?: string; coursesError?: string; onRetryCourses?: () => void; className?: string;
  onCourseChange?: () => void; onCancel: () => void; onInvalid: () => void; onSubmit: (form: FormData) => Promise<void>;
}) {
  const copy = getMessages(locale).studyGroupsPage;
  const [courseOpen, setCourseOpen] = useState(false);
  const [form] = Form.useForm<GroupFields>();
  const hasCustomTitle = useRef(false);
  const noCourses = courses !== null && courses.length === 0;
  // The virtual list uses the raw option value for keyboard focus and aria-selected.
  const courseOptions = useMemo(() => courses?.map(({ id, title, shortDescription }) =>
    ({ value: id, label: title, shortDescription })) ?? [], [courses]);
  return <PortalProvider locale={locale}>
    <div className={`${className || ""} ${styles.panel}`} style={{ padding: "var(--create-group-padding, 30px)" }}>
    <Form<GroupFields> form={form} className={styles.form} layout="vertical" requiredMark disabled={creating}
      onFinish={values => {
        if (creating || noCourses || courses === null) return;
        const data = new FormData();
        data.set("title", values.title); data.set("courseId", values.courseId); data.set("about", values.about ?? "");
        void onSubmit(data);
      }} onFinishFailed={onInvalid}>
      <h2 id="study-group-dialog-title">{copy.create}</h2>
      <p className={styles.lead}>{copy.createLead}</p>
      <Form.Item name="courseId" label={copy.relatedCourse} rules={[{ required: true, message: copy.errors.validation }]}>
        <Select placeholder={copy.selectCourse} loading={courses === null && !coursesError} disabled={creating || noCourses || courses === null}
          open={courseOpen} onOpenChange={setCourseOpen} onInputKeyDown={event => {
            if (event.key === "Escape" && courseOpen) {
              event.preventDefault(); event.stopPropagation(); setCourseOpen(false);
            }
          }}
          options={courseOptions} onSelect={() => setCourseOpen(false)}
          onChange={(_id, course) => {
            onCourseChange?.();
            if (!course || Array.isArray(course)) return;
            if (nickname?.trim() && !hasCustomTitle.current) {
              // Reserve space for the separator, parentheses and at least one course character.
              const name = nickname.trim().slice(0, 45).replace(/[\uD800-\uDBFF]$/, "").trimEnd();
              const courseName = course.label.trim().slice(0, 47 - name.length).replace(/[\uD800-\uDBFF]$/, "").trimEnd();
              form.setFieldValue("title", `${courseName} (${name})`);
            }
            form.setFieldValue("about", clampGroupAbout(course.shortDescription ?? ""));
          }}
          getPopupContainer={trigger => trigger.closest("dialog") || trigger.parentElement!}/>
      </Form.Item>
      {coursesError && <div className={styles.error} role="alert">
        <p>{coursesError}</p>
        {onRetryCourses ? <PortalButton onClick={onRetryCourses} disabled={creating}>{copy.retry}</PortalButton> : null}
      </div>}
      {noCourses && !coursesError && <p className={styles.noCourses}>{copy.noCourseAccess} <a href={`/${locale}/portal/courses`}>{copy.viewCourses}</a></p>}
      <Form.Item name="title" label={copy.groupTitle} normalize={(value: string) => value.slice(0, 50)} rules={[{ required: true, whitespace: true, message: copy.errors.validation }]}>
        <Input name="title" maxLength={50} showCount placeholder={copy.enterTitle} autoComplete="off"
          onChange={event => { hasCustomTitle.current = Boolean(event.target.value.trim()); }}/>
      </Form.Item>
      <Form.Item name="about" label={copy.about} normalize={clampGroupAbout}>
        <Input.TextArea name="about" maxLength={GROUP_ABOUT_MAX} showCount placeholder={copy.enterDescription} autoSize={{ minRows: 4, maxRows: 7 }}/>
      </Form.Item>
      {error && <p className={styles.error} role="alert">{error}</p>}
      <div className={styles.actions}>
        <PortalButton onClick={onCancel} disabled={creating}>{copy.cancel}</PortalButton>
        <PortalButton type="primary" htmlType="submit" loading={creating} disabled={creating || noCourses || courses === null}>{copy.create}</PortalButton>
      </div>
    </Form>
    </div>
  </PortalProvider>;
}
