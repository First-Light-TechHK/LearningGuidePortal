"use client";

import { useEffect, useRef, useState } from "react";
import { createClientEventId } from "@/lib/clientEventId";
import Image from "next/image";
import { useRouter } from "next/navigation";
import type { Locale } from "@/lib/i18n/config";
import { getMessages } from "@/lib/i18n/messages";
import { discoverEmptyCopy, groupAnswerStep, joinGate, latestOnly, mineEmptyCopy, paneStatusAfterGroup, sessionStateLabel, studyGroupErrorPlace, studyGroupHasError, studyGroupMutation, studyGroupPane, uniqueReminderBodies, waitingDialogStep, type StudyGroupDialogKind, type StudyGroupNotice, type WaitingDialogStep } from "@/modules/group-study/uiState";
import { PortalDialog } from "./PortalDialog";
import { CreateStudyGroupForm } from "./CreateStudyGroupForm";
import { useStudyGroupOptions } from "./useStudyGroupOptions";
import { AiTutorSwitchRow } from "./AiTutorSwitchRow";
import { ScheduleStudySessionForm } from "./ScheduleStudySessionForm";
import { useStudyGroupList } from "./useStudyGroupList";
import styles from "./study-groups.module.css";
import { studyGroupCourseHref, clampGroupAbout, durationOptions, fill, fillCount, GROUP_ABOUT_MAX, groupCourseLabel, hostMayOpenRoom, plannedMinutes, prepareStudyGroupPhoneReveal, revealOnPhone, roomSignInHref, scheduleSessionFields, SEAT_HEARTBEAT_MS, sessionFullForViewer, SESSION_FOCUS_MAX, SESSION_TITLE_MAX, sessionDateLabel, sessionNotStarted, sessionRefusal, sessionScheduleLabel, sessionTimeLabel, sessionTitleCount, studyGroupFormProblem, sessionToEnterFromQuery, studyGroupIdFromQuery, studyGroupPath, studyGroupRequest, studyGroupSignInHref, studyGroupsPageHref, studySessionHref, type SessionEntry, type StudyGroupDetail, type StudySession } from "./studyGroupClient";

type CourseOption = { id: string; title: string; slug: string; shortDescription?: string };
type Reminder = { body: string; createdAt: string; sessionId?: string; kind?: "rescheduled" };
const MINE_URL = "/api/study-groups?view=mine";
const COURSES_URL = "/api/study-groups?view=courses";

function discoverUrl({ courseFilter, query }: { courseFilter: string; query: string }) {
  return `/api/study-groups?view=discover&courseId=${encodeURIComponent(courseFilter)}&q=${encodeURIComponent(query)}`;
}

function todayDate() {
  const date = new Date();
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

// The Edit Session form still shows the Session's own Start Time.
function startUnchanged(session: StudySession, date: string, time: string) {
  const local = localDateTime(session.startsAt);
  return local.date === date && local.time === time;
}

function earliestTime(date: string) {
  if (date !== todayDate()) return "";
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(now.getHours())}:${pad(now.getMinutes())}`;
}

function FactIcon({ kind }: { kind: "date" | "time" | "duration" | "people" }) {
  const props = { viewBox: "0 0 16 16", width: 14, height: 14, "aria-hidden": true as const, fill: "none", stroke: "currentColor", strokeWidth: 1.4, strokeLinecap: "round" as const };
  if (kind === "date") return <svg {...props}><rect x="2" y="3" width="12" height="11" rx="1.5" /><path d="M2 6.5h12M5 1.5v2M11 1.5v2" /></svg>;
  if (kind === "time") return <svg {...props}><circle cx="8" cy="8" r="5.5" /><path d="M8 4.5V8l2.2 1.6" /></svg>;
  if (kind === "duration") return <svg {...props}><circle cx="8" cy="8" r="5.5" /><path d="M8 5v3.2" /></svg>;
  return <svg {...props}><circle cx="6" cy="5.5" r="2" /><path d="M2.5 13c.4-2 1.8-3 3.5-3s3.1 1 3.5 3" /></svg>;
}

function HourglassIcon() {
  return (
    <svg viewBox="0 0 28 28" width={28} height={28} aria-hidden="true" fill="currentColor">
      <path d="M15 20H13C12.4 20 12 20.4 12 21C12 21.6 12.4 22 13 22H15C15.6 22 16 21.6 16 21C16 20.4 15.6 20 15 20ZM23 24H22C22 19.8 19.6 17.4 18 15.6C17.4 15 16.6 14.4 16.6 14C16.6 13.8 17.2 13.4 17.6 13.2C19.2 12 22 9.8 22 4H23C23.6 4 24 3.6 24 3C24 2.4 23.6 2 23 2H5C4.4 2 4 2.4 4 3C4 3.6 4.4 4 5 4H6C6 9.8 8.8 12 10.4 13.2C10.8 13.4 11.4 13.8 11.4 14C11.4 14.4 10.6 15 10 15.8C8.4 17.4 6 19.8 6 24H5C4.4 24 4 24.4 4 25C4 25.6 4.4 26 5 26H23C23.6 26 24 25.6 24 25C24 24.4 23.6 24 23 24ZM8 24C8 20.6 10 18.6 11.4 17C12.4 16 13.4 15 13.4 14C13.4 12.8 12.6 12.2 11.6 11.6C10 10.4 8 8.8 8 4H20C20 8.8 18 10.4 16.4 11.6C15.4 12.2 14.6 12.8 14.6 14C14.6 15.2 15.6 16 16.6 17C18 18.6 20 20.6 20 24H8Z" />
    </svg>
  );
}

function localDateTime(startsAt: string) {
  const date = new Date(startsAt);
  const pad = (value: number) => String(value).padStart(2, "0");
  return {
    date: `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
    time: `${pad(date.getHours())}:${pad(date.getMinutes())}`
  };
}
type Card = { id: string; title: string; about: string; courseTitle: string; courseAvailable?: boolean; role: "host" | "member" | null; memberCount: number; live: boolean; courseId: string };
type MembershipSummary = Card & { courseSlug: string; role: "host" | "member" };

// Keeps the open group in the address (?group=id), so a reload, the language
// switch and the header's Sign In come back to it (QA M6).
function showGroupInAddress(groupId: string | null) {
  const url = new URL(window.location.href);
  if (groupId) url.searchParams.set("group", groupId);
  else url.searchParams.delete("group");
  // null state: Next.js then syncs useSearchParams (the header Sign In reads
  // it); passing its own state back makes the router ignore the change.
  window.history.replaceState(null, "", url.pathname + url.search + url.hash);
}

// `?enter=` is acted on once: a reload after closing the waiting dialog must
// not take the seat again.
function dropEnterFromAddress() {
  const url = new URL(window.location.href);
  url.searchParams.delete("enter");
  window.history.replaceState(null, "", url.pathname + url.search + url.hash);
}

// The search box asks the server once the typing stops (QA M3).
const SEARCH_DEBOUNCE_MS = 300;

export function StudyGroupsApp({ locale, signedIn, nickname }: { locale: Locale; signedIn: boolean; nickname?: string }) {
  const copy = getMessages(locale).studyGroupsPage;
  const router = useRouter();
  const [duplicateCourseId, setDuplicateCourseId] = useState("");
  const mineList = useStudyGroupList<Card>();
  const discoverList = useStudyGroupList<Card>();
  const courseList = useStudyGroupList<CourseOption>();
  const reminderList = useStudyGroupList<Reminder>();
  const remindersUrl = `/api/study-groups?view=reminders&locale=${locale}`;
  const listAccessLost = [discoverList.error, ...(signedIn ? [mineList.error, courseList.error, reminderList.error] : [])].includes("unauthenticated");
  const showPrivateLists = signedIn && !listAccessLost;
  const mine = showPrivateLists ? mineList.data ?? [] : [];
  const setMine = mineList.update;
  const setDiscover = discoverList.update;
  // null means the server has yet to confirm available Courses. Only an
  // actual empty response means the learner cannot create a Study Group.
  const courses = showPrivateLists ? courseList.data : null;
  const reminders = showPrivateLists ? uniqueReminderBodies(reminderList.data ?? []) : [];
  const [discoveredCourses, setDiscoveredCourses] = useState<Array<{ id: string; title: string }>>([]);
  const [mineFilter, setMineFilter] = useState<"all" | "host">("all");
  const [courseFilter, setCourseFilter] = useState("");
  const [queryInput, setQueryInput] = useState("");
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selected, setSelected] = useState<StudyGroupDetail | null>(null);
  const [detailStatus, setStatus] = useState<"loading" | "error" | "ready">("loading");
  const [errorCode, setErrorCode] = useState("idle");
  // What happened to the group or session that just closed under the viewer
  // (QA M9); cleared by the viewer's next choice.
  const [notice, setNotice] = useState<StudyGroupNotice | null>(null);
  const [dialog, setDialog] = useState<StudyGroupDialogKind>(null);
  // The one in-flight write of the shared dialogs, Join and the confirms: its
  // buttons are disabled and the dialog is busy until it settles (QA N8).
  const [submitting, setSubmitting] = useState(false);
  const [confirmSession, setConfirmSession] = useState<StudySession | null>(null);
  // Opening one group failed: the pane shows the error with a Retry that opens
  // that same group again (QA N10), while the lists stay as they are.
  const [groupError, setGroupError] = useState<string | null>(null);
  const mineSettled = mineList.data !== null || mineList.error !== null;
  const discoverSettled = discoverList.data !== null || discoverList.error !== null;
  const listsLoaded = (!signedIn || mineSettled) && discoverSettled;
  const hasGroupListResult = (signedIn && mineSettled) || discoverSettled;
  const status = listAccessLost ? "error" : hasGroupListResult ? "ready" : detailStatus;
  const mainRef = useRef<HTMLElement>(null);
  const sidebarRef = useRef<HTMLElement>(null);
  const [createdGroup, setCreatedGroup] = useState<{ id: string; title: string; courseTitle: string } | null>(null);
  const [creating, setCreating] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [mutating, setMutating] = useState<string | null>(null);
  const [editingSession, setEditingSession] = useState<StudySession | null>(null);
  const [waitingSession, setWaitingSession] = useState<StudySession | null>(null);
  // The Live Session a reminder's Enter now is on its way to.
  const [following, setFollowing] = useState<string | null>(null);
  // An Enter now (or an ?enter= arrival) whose entry check failed before any
  // group opened: it has its own place with a retry, since no group sheet or
  // dialog is there to show it (group.reminders.enter-now-does-nothing).
  const [entryError, setEntryError] = useState<{ sessionId: string; code: string } | null>(null);
  const [attendees, setAttendees] = useState<StudySession["attendees"]>([]);
  const [attendeeSessionId, setAttendeeSessionId] = useState<string | null>(null);
  const [sessionTitle, setSessionTitle] = useState("");
  const [sessionFocus, setSessionFocus] = useState("");
  const [sessionDate, setSessionDate] = useState("");
  const [sessionTime, setSessionTime] = useState("");
  const [sessionDuration, setSessionDuration] = useState("");
  const [sessionMax, setSessionMax] = useState("");
  const scheduleAttempt = useRef<{ fingerprint: string; id: string } | null>(null);
  const [sessionTutor, setSessionTutor] = useState(true);
  const [sessionLesson, setSessionLesson] = useState("");
  const [editTitle, setEditTitle] = useState("");
  const [editAbout, setEditAbout] = useState("");
  const [groupRequests] = useState(latestOnly);
  const openGroupId = useRef<string | null>(null);
  const initialGroupToReveal = useRef<{
    id: string;
    position: NonNullable<ReturnType<typeof prepareStudyGroupPhoneReveal>>;
  } | null>(null);
  // The open group has been on screen: a not_found for it now means it was
  // cancelled, not that the link was wrong (QA3 groups #9).
  const shownGroupId = useRef<string | null>(null);
  const waitingHoldRef = useRef<string | null>(null);
  const waitingHandedOffRef = useRef(false);
  // The Discover filters the lists were last asked for (the first load asks with none).
  const appliedFilters = useRef({ courseFilter: "", query: "" });

  // Runs one write at a time for the shared dialogs, Join and the confirms.
  async function guarded(run: () => Promise<void>) {
    if (submitting) return;
    setSubmitting(true);
    try {
      await run();
    } finally {
      setSubmitting(false);
    }
  }

  function loadLists(options: { poll?: boolean; discoverOnly?: boolean; keepVisible?: boolean } = {}) {
    const discoverLoad = discoverList.load(discoverUrl(appliedFilters.current), options);
    if (!signedIn || options.discoverOnly) return discoverLoad;
    void courseList.load(COURSES_URL, options);
    void reminderList.load(remindersUrl, options);
    // Explicit membership work may need Mine, independently of Discover and
    // the supplementary requests. Search and Discover retries only touch Discover.
    return mineList.load(MINE_URL, options);
  }

  async function openGroup(id: string, options: { reveal?: boolean } = {}) {
    const switching = openGroupId.current !== id;
    openGroupId.current = id;
    setSelectedId(id);
    showGroupInAddress(id);
    setCreatedGroup(null);
    setGroupError(null);
    setNotice(null);
    setEntryError(null);
    // A mutation error belongs to the group it came from: opening another
    // group starts clean (QA N10).
    if (switching) setErrorCode("idle");
    if (switching) {
      setSelected(null);
      shownGroupId.current = null;
    }
    // Single-column (phone) layout: the detail renders under the whole list,
    // so a tap looked like it did nothing (QA N12). Bring it into view before
    // the request, so its loading or error panel is what the viewer sees (N12-a).
    if (options.reveal) revealOnPhone(mainRef.current, window.matchMedia);
    await readOpenGroup(id, false);
  }

  // The open group is gone from the pane (cancelled, left): forget it, so a
  // refresh still in flight cannot bring it back.
  function forgetOpenGroup() {
    openGroupId.current = null;
    shownGroupId.current = null;
    setSelected(null);
    setSelectedId(null);
    showGroupInAddress(null);
  }

  // One read of the open group, from opening it (after a change too) or from
  // the 3 s refresh; an answer older than the newest read is dropped (QA3 #5).
  async function readOpenGroup(id: string, poll: boolean) {
    // A slow detail must be allowed to finish even when it takes more than one
    // poll interval. Opening a group or refreshing after a write still supersedes it.
    if (openGroupId.current !== id || (poll && groupRequests.busy)) return;
    const ticket = groupRequests.start();
    const result = await studyGroupRequest<StudyGroupDetail>(`${studyGroupPath(id)}?view=content`);
    groupRequests.settle(ticket);
    if (openGroupId.current !== id || !groupRequests.isLatest(ticket)) return;
    const step = groupAnswerStep({ ok: result.ok, code: result.code, shown: shownGroupId.current === id, poll });
    if (step === "error") setGroupError(result.code);
    if (step === "cancelled") {
      // The group was cancelled while open: say so instead of going blank (QA M9).
      forgetOpenGroup();
      setNotice("groupCancelled");
      setDialog(null);
      setWaitingSession(null);
      setEditingSession(null);
      void loadLists();
    }
    if (step !== "show") return;
    shownGroupId.current = id;
    setSelected(result.data);
    // A group that failed to open and then loaded drops its error panel (QA N10-a).
    setGroupError(null);
    setMine((current) => current.map((group) => group.id === result.data.id ? { ...group, live: result.data.live, memberCount: result.data.memberCount } : group));
    // Never over a list failure already on the error pane (QA3 groups #4).
    setStatus(paneStatusAfterGroup);
  }

  useEffect(() => {
    if (!selectedId || !signedIn) return;
    const timer = window.setInterval(() => { void readOpenGroup(selectedId, true); }, 3000);
    return () => window.clearInterval(timer);
  }, [selectedId, signedIn]);

  // A dialog whose session is no longer in the group (cancelled) closes and
  // says so (QA M9).
  useEffect(() => {
    if (dialog !== "attendees" || !attendeeSessionId || !selected?.sessions) return;
    const current = selected.sessions.find((item) => item.id === attendeeSessionId);
    if (current) setAttendees(current.attendees);
    else {
      setDialog(null);
      setAttendeeSessionId(null);
      setNotice("sessionCancelled");
    }
  }, [dialog, attendeeSessionId, selected]);

  useEffect(() => {
    if (dialog !== "edit-session" || !editingSession || !selected?.sessions) return;
    if (!selected.sessions.some((item) => item.id === editingSession.id)) {
      setDialog(null);
      setEditingSession(null);
      setNotice("sessionCancelled");
    }
  }, [dialog, editingSession, selected]);

  useEffect(() => {
    if (dialog !== "waiting" || !waitingSession || !selected?.sessions) return;
    if (!selected.sessions.some((item) => item.id === waitingSession.id)) {
      setDialog(null);
      setWaitingSession(null);
      setNotice("sessionCancelled");
    }
  }, [dialog, waitingSession, selected]);

  // Acts on one reading of the server for the waiting dialog (heartbeat,
  // re-enter or poll; modules/group-study/uiState.ts waitingDialogStep).
  // Closing the dialog releases the seat (the hold effect below calls leave).
  function settleWaiting(step: WaitingDialogStep, sessionId: string) {
    if (waitingHoldRef.current !== sessionId) return;
    if (step.kind === "open-room") {
      waitingHandedOffRef.current = true;
      waitingHoldRef.current = null;
      router.push(`/${locale}/portal/study-groups/sessions/${sessionId}`);
      return;
    }
    if (step.kind !== "close") return;
    setDialog(null);
    setWaitingSession(null);
    setNotice(step.notice);
    setErrorCode(step.errorCode ?? "idle");
    const groupId = openGroupId.current;
    if (groupId) void readOpenGroup(groupId, true);
    void loadLists();
  }

  // While the waiting dialog holds a seat, its heartbeat keeps it. Closing the
  // page simply stops the heartbeat and the server releases the seat one
  // lease later (modules/group-study/presence.ts); only the explicit Close
  // below releases it at once.
  useEffect(() => {
    if (dialog !== "waiting" || !waitingSession) return;
    const sessionId = waitingSession.id;
    let stopped = false;
    const beat = async () => {
      const result = await studyGroupRequest<{ seated: boolean; state?: string }>(`/api/study-groups/sessions/${sessionId}/heartbeat`, { method: "POST", body: "{}" });
      if (stopped) return;
      const step = waitingDialogStep(result);
      if (step.kind !== "reenter") {
        settleWaiting(step, sessionId);
        return;
      }
      if (waitingHoldRef.current !== sessionId) return;
      // The seat lapsed: enter again. A refusal that cannot change (full,
      // ended, cancelled) closes the dialog with it instead of "waiting" on
      // (QA r2-B4 / r1-F-4).
      const entered = await studyGroupRequest<{ occupancy: number }>(`/api/study-groups/sessions/${sessionId}/enter`, { method: "POST", body: "{}" });
      if (!stopped) settleWaiting(waitingDialogStep(entered), sessionId);
    };
    const timer = window.setInterval(() => { void beat(); }, SEAT_HEARTBEAT_MS);
    // A background tab's timers run as rarely as once a minute, longer than
    // the 30 s lease: renew the moment the page is visible or online again.
    const wake = () => { if (document.visibilityState === "visible") void beat(); };
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("online", wake);
    return () => {
      stopped = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("online", wake);
    };
  }, [dialog, waitingSession?.id]);

  useEffect(() => {
    const sessionId = dialog === "waiting" ? waitingSession?.id ?? null : null;
    if (sessionId) {
      waitingHoldRef.current = sessionId;
      return;
    }
    if (waitingHandedOffRef.current) return;
    const held = waitingHoldRef.current;
    if (!held) return;
    waitingHoldRef.current = null;
    void fetch(`/api/study-groups/sessions/${held}/leave`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}", keepalive: true }).catch(() => undefined);
  }, [dialog, waitingSession?.id]);

  useEffect(() => {
    void loadLists();
  }, [signedIn]);

  useEffect(() => {
    if (discoverList.data === null) return;
    setDiscoveredCourses((current) => {
      const next = new Map(current.map(({ id, title }) => [id, title]));
      for (const group of discoverList.data ?? []) {
        if (group.courseId && group.courseTitle) next.set(group.courseId, group.courseTitle);
      }
      return Array.from(next, ([id, title]) => ({ id, title }));
    });
  }, [discoverList.data]);

  // QA M3: the search box waits for the typing to stop; a new search or
  // Course filter asks for Discover only.
  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(queryInput), SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [queryInput]);

  useEffect(() => {
    const applied = appliedFilters.current;
    if (applied.courseFilter === courseFilter && applied.query === query) return;
    appliedFilters.current = { courseFilter, query };
    void loadLists({ discoverOnly: true });
  }, [courseFilter, query]);

  useEffect(() => {
    const entering = signedIn ? sessionToEnterFromQuery(window.location.search) : null;
    if (entering) {
      dropEnterFromAddress();
      void followEntry(entering);
      return;
    }
    const id = studyGroupIdFromQuery(window.location.search);
    if (!id) return;
    const main = mainRef.current;
    const sidebar = sidebarRef.current;
    const position = main && sidebar ? prepareStudyGroupPhoneReveal(main, sidebar, () => openGroupId.current === id) : null;
    if (position) initialGroupToReveal.current = { id, position };
    void openGroup(id);
    return () => position?.stop();
  }, []);

  const aboveDetailSettled = listsLoaded && (!signedIn || reminderList.data !== null || reminderList.error !== null);
  const loadedGroupId = selected?.id;
  const loadedGroupRole = selected?.role;
  useEffect(() => {
    const initial = initialGroupToReveal.current;
    if (!initial) return;
    if (openGroupId.current !== initial.id || listAccessLost || loadedGroupRole) {
      initial.position.stop();
      initialGroupToReveal.current = null;
      return;
    }
    if (loadedGroupId !== initial.id) return;
    initial.position.reveal();
    if (aboveDetailSettled) {
      initial.position.finish();
      initialGroupToReveal.current = null;
    }
  }, [selectedId, loadedGroupId, loadedGroupRole, aboveDetailSettled, listAccessLost]);

  // A notice says what happened to the group or session that just closed; on a
  // phone it sits above the details, under the whole sidebar (QA3 groups #6).
  useEffect(() => {
    if (notice) revealOnPhone(mainRef.current, window.matchMedia);
  }, [notice]);

  useEffect(() => {
    if (!signedIn) return;
    const timer = window.setInterval(() => { void loadLists({ poll: true }); }, 3_000);
    return () => window.clearInterval(timer);
  }, [signedIn, courseFilter, query]);

  useEffect(() => {
    if (!waitingSession || waitingSession.state === "live") return;
    const sessionId = waitingSession.id;
    const timer = window.setInterval(async () => {
      const result = await studyGroupRequest<StudySession>(`/api/study-groups/sessions/${sessionId}?view=content`);
      const step = waitingDialogStep(result);
      if (step.kind === "keep" && result.ok) setWaitingSession(result.data);
      else settleWaiting(step, sessionId);
    }, 3000);
    return () => window.clearInterval(timer);
  }, [waitingSession, locale, router]);

  const pane = studyGroupPane({ status, selected: selected ? { role: selected.role, sessions: selected.sessions ?? null } : null });
  const visibleMine = mine.filter((group) => mineFilter === "all" || group.role === "host");
  // Independent Mine and Discover reads can straddle a membership change.
  const mineIds = new Set(mine.map((group) => group.id));
  const discoverError = !listAccessLost ? discoverList.error : null;
  const currentDiscover = discoverList.source === discoverUrl({ courseFilter, query });
  const visibleDiscover = discoverError && !currentDiscover ? [] : (discoverList.data ?? []).filter((group) => !mineIds.has(group.id));
  const canShowDiscoveredCourses = !listAccessLost && discoverList.error !== "forbidden";
  const listedCourses = new Map((canShowDiscoveredCourses ? discoveredCourses : []).map(({ id, title }) => [id, title]));
  for (const group of mine) if (group.courseId && group.courseTitle) listedCourses.set(group.courseId, group.courseTitle);
  for (const course of courses ?? []) listedCourses.set(course.id, course.title);
  const courseOptions = Array.from(listedCourses, ([id, title]) => ({ id, title }));
  const errorText = copy.errors[errorCode as keyof typeof copy.errors] || copy.errors.error;
  const timeOnly = dialog === "edit-session";
  // Edit Session keeps the shown Start Time valid after it passes (the server
  // accepts an unchanged time), so a late Host can still turn the AI Tutor off.
  const keptStart = timeOnly && editingSession !== null && startUnchanged(editingSession, sessionDate, sessionTime);
  const { tutor, lessons } = useStudyGroupOptions(listAccessLost ? null : selected, dialog);
  const signInHref = studyGroupSignInHref(locale, studyGroupsPageHref(locale, selectedId));
  const mineEmpty = mineEmptyCopy({ signedIn: showPrivateLists, listsLoaded: mineList.data !== null && !mineList.error, filter: mineFilter, count: visibleMine.length });
  const discoverEmpty = discoverEmptyCopy({ listsLoaded: currentDiscover && discoverList.data !== null, count: visibleDiscover.length, filtered: Boolean(query || courseFilter) });
  // QA M4: no Course to create a group for; the Create dialog says why.
  const gate = selected ? joinGate({ signedIn, canJoin: selected.canJoin, courseAvailable: selected.courseAvailable }) : null;
  const errorPlace = studyGroupErrorPlace({ status, dialog, hasSelected: Boolean(selected), hasError: studyGroupHasError(errorCode) });

  function showMembership(group: MembershipSummary) {
    setMine((current) => [group, ...current.filter((item) => item.id !== group.id)]);
    setDiscover((current) => current.filter((item) => item.id !== group.id));
  }

  async function submitCreate(form: FormData) {
    if (creating) return;
    setCreating(true);
    try {
      const result = await studyGroupRequest<MembershipSummary>("/api/study-groups", {
        method: "POST",
        body: JSON.stringify({ title: form.get("title"), courseId: form.get("courseId"), about: form.get("about") })
      });
      if (!result.ok) {
        if (result.code === "group_already_exists") {
          const courseId = String(form.get("courseId"));
          setDuplicateCourseId(courseId);
          // Another tab may have created the group since the last list refresh.
          if (!hostedGroup(courseId)) await loadLists();
          setErrorCode("idle");
          setDialog("duplicate-group");
        } else setErrorCode(result.code);
        return;
      }
      setCreatedGroup({ id: result.data.id, title: result.data.title, courseTitle: result.data.courseTitle });
      showMembership(result.data);
      setDialog(null);
      setErrorCode("idle");
      void loadLists({ keepVisible: true });
    } finally {
      setCreating(false);
    }
  }

  function hostedGroup(courseId: string) {
    return mine.find(group => group.role === "host" && group.courseId === courseId);
  }

  function confirmDuplicateGroup() {
    const existing = hostedGroup(duplicateCourseId);
    if (!existing) return returnToGroupList();
    closeDialog();
    void openGroup(existing.id, { reveal: true });
    requestAnimationFrame(() => {
      if (window.matchMedia("(min-width: 801px)").matches) {
        sidebarRef.current?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: "nearest" });
      }
    });
  }

  function returnToGroupList() {
    closeDialog();
    forgetOpenGroup();
    setGroupError(null);
    setMineFilter("all");
    sidebarRef.current?.scrollIntoView({ block: "nearest" });
    sidebarRef.current?.scrollTo(0, 0);
    void loadLists();
  }

  async function submitCancelGroup() {
    if (!selected || cancelling) return;
    setCancelling(true);
    try {
      const result = await studyGroupRequest(`/api/study-groups/${selected.id}/cancel`, { method: "POST", body: "{}" });
      setDialog(null);
      if (!result.ok) {
        setErrorCode(result.code);
        return;
      }
      setErrorCode("idle");
      // Forget the open group too, so a group refresh still in flight cannot
      // bring the cancelled group back (QA BUG-0099 follow-up).
      forgetOpenGroup();
      await loadLists();
    } finally {
      setCancelling(false);
    }
  }

  async function runSessionMutation(action: "plan" | "cancel-attendance" | "cancel-session", session: StudySession) {
    if (!selected || mutating) return;
    const groupId = selected.id;
    setMutating(`${action}:${session.id}`);
    try {
      // Cancelling a Session is POST …/cancel; the action name is the UI's.
      const route = action === "cancel-session" ? "cancel" : action;
      const result = await studyGroupRequest(`/api/study-groups/sessions/${session.id}/${route}`, { method: "POST", body: "{}" });
      // Attendance may finish after the learner has opened another group.
      // Neither its confirmation nor an error belongs on the new screen.
      if (openGroupId.current !== groupId) return;
      const outcome = studyGroupMutation({ action, result });
      if (!outcome.ok) {
        setErrorCode(outcome.errorCode);
        return;
      }
      setErrorCode("idle");
      setDialog((current) => current === "cancel-session" ? null : current);
      await openGroup(groupId);
    } finally {
      setMutating(null);
    }
  }

  async function runLeaveGroup() {
    if (!selected || mutating) return;
    setMutating("leave");
    try {
      const result = await studyGroupRequest(`/api/study-groups/${selected.id}/leave`, { method: "POST", body: "{}" });
      const outcome = studyGroupMutation({ action: "leave", result });
      if (!outcome.ok) {
        setErrorCode(outcome.errorCode);
        return;
      }
      setErrorCode("idle");
      setDialog(null);
      if (outcome.clearSelection) forgetOpenGroup();
      await loadLists();
    } finally {
      setMutating(null);
    }
  }

  function closeDialog() {
    setErrorCode("idle");
    setDialog(null);
  }

  function closeWaiting() {
    setErrorCode("idle");
    setDialog(null);
    setWaitingSession(null);
  }

  function openEditGroup() {
    setErrorCode("idle");
    setEditTitle((selected?.title || "").slice(0, 50));
    setEditAbout(clampGroupAbout(selected?.about || ""));
    setDialog("edit");
  }

  function openSchedule() {
    scheduleAttempt.current = null;
    setErrorCode("idle");
    setSessionTitle("");
    setSessionFocus("");
    setSessionDate("");
    setSessionTime("");
    setSessionDuration("");
    setSessionMax("");
    setSessionLesson("");
    setDialog("schedule");
  }

  function openEditSession(session: StudySession) {
    setErrorCode("idle");
    const local = localDateTime(session.startsAt);
    setEditingSession(session);
    setSessionTitle(session.title.slice(0, SESSION_TITLE_MAX));
    setSessionFocus(session.focus || "");
    setSessionDate(local.date);
    setSessionTime(local.time);
    setSessionDuration(String(plannedMinutes(session)));
    setSessionMax(String(session.maxParticipants));
    setSessionTutor(session.aiTutorEnabled);
    setSessionLesson(session.relatedLessonId || "");
    setDialog("edit-session");
  }

  async function submitEdit(form: FormData) {
    if (!selected) return;
    await guarded(async () => {
      const result = await studyGroupRequest<StudyGroupDetail>(`/api/study-groups/${selected.id}`, {
        method: "PATCH",
        body: JSON.stringify({ title: form.get("title"), about: form.get("about") })
      });
      if (!result.ok) {
        setErrorCode(result.code);
        return;
      }
      setErrorCode("idle");
      setDialog(null);
      await openGroup(selected.id);
      await loadLists();
    });
  }

  async function submitSchedule(form: FormData) {
    if (!selected) return;
    await guarded(async () => {
      const startsAt = new Date(`${form.get("date")}T${form.get("time")}`).toISOString();
      const fields = scheduleSessionFields({
        title: form.get("title"),
        startsAt,
        durationMinutes: Number(form.get("durationMinutes")),
        maxParticipants: Number(form.get("maxParticipants")),
        focus: form.get("focus"),
        aiTutorEnabled: form.get("aiTutor") === "on",
        relatedLessonId: form.get("lesson")
      });
      // One form, one submission ID across lost acknowledgements. Editing
      // the submitted values or opening a new form starts a different action.
      const fingerprint = JSON.stringify([selected.id, fields]);
      if (scheduleAttempt.current?.fingerprint !== fingerprint) {
        scheduleAttempt.current = { fingerprint, id: createClientEventId() };
      }
      const result = await studyGroupRequest<StudySession>(`/api/study-groups/${selected.id}/sessions`, {
        method: "POST",
        body: JSON.stringify({ ...fields, clientEventId: scheduleAttempt.current.id })
      });
      if (openGroupId.current !== selected.id) return;
      if (!result.ok) {
        setErrorCode(result.code);
        return;
      }
      setErrorCode("idle");
      setDialog(null);
      await openGroup(selected.id);
    });
  }

  async function submitEditSession(form: FormData) {
    if (!selected || !editingSession) return;
    await guarded(async () => {
      const startsAt = new Date(`${form.get("date")}T${form.get("time")}`).toISOString();
      const kept = startUnchanged(editingSession, String(form.get("date")), String(form.get("time")));
      const result = await studyGroupRequest<StudySession>(`/api/study-groups/sessions/${editingSession.id}`, {
        method: "PATCH",
        // Start Time and the room AI Tutor switch can change before the Session starts;
        // an unchanged Start Time is not sent.
        body: JSON.stringify({
          groupId: selected.id,
          ...(kept ? {} : { startsAt }),
          // An unavailable check must not turn a saved preference off. Only
          // submit a change, so moving a session alone needs no Tutor preflight.
          ...(sessionTutor !== editingSession.aiTutorEnabled && (!sessionTutor || tutor.status === "online")
            ? { aiTutorEnabled: sessionTutor } : {})
        })
      });
      if (!result.ok) {
        setErrorCode(result.code);
        return;
      }
      setErrorCode("idle");
      setDialog(null);
      setEditingSession(null);
      await openGroup(selected.id);
    });
  }

  async function startSession(session: StudySession) {
    await guarded(async () => {
      const started = await studyGroupRequest(`/api/study-groups/sessions/${session.id}/start?view=content`, { method: "POST", body: "{}" });
      if (!started.ok) {
        setErrorCode(started.code);
        return;
      }
      // Start holds the Host's seat in the same write (service startSession),
      // and the room takes and renews that seat itself, with its own retry
      // (StudySessionRoom). A started session therefore always opens the
      // room: a separate entry from here could fail after the session went
      // Live and leave the Host on the list with an error
      // (group.start.started-but-not-in-room).
      if (!hostMayOpenRoom(started.ok)) return;
      waitingHandedOffRef.current = true;
      waitingHoldRef.current = null;
      router.push(`/${locale}/portal/study-groups/sessions/${session.id}`);
    });
  }

  async function joinGroup(group: StudyGroupDetail) {
    await guarded(async () => {
      const result = await studyGroupRequest<MembershipSummary>(`${studyGroupPath(group.id)}/join`, { method: "POST", body: "{}" });
      if (!result.ok) {
        if (openGroupId.current === group.id) setErrorCode(result.code);
        return;
      }
      showMembership(result.data);
      if (openGroupId.current === group.id) {
        // The write confirms membership immediately. Sessions still need the
        // full detail, and a request started before Join cannot restore its gate.
        setErrorCode("idle");
        setGroupError(null);
        setSelected((current) => {
          const previous = current?.id === group.id ? current : group;
          return previous.role ? previous : { ...result.data, members: previous.members, sessions: null };
        });
        void readOpenGroup(group.id, false);
      }
      void loadLists({ keepVisible: true });
    });
  }

  // Runs the shared validation before a dialog form submits (BUG-0125): the
  // form is noValidate, so a problem becomes the page's own message.
  function submitDialogForm(formElement: HTMLFormElement, submit: (form: FormData) => Promise<void>) {
    const problem = studyGroupFormProblem(formElement);
    if (problem) {
      setErrorCode(problem);
      return;
    }
    void submit(new FormData(formElement));
  }

  // A Live Session link followed here (an in-site reminder) or arriving from
  // the session page (`?enter=`): the server says where it goes (deep links,
  // 2026-10-30). A member waits in this list's waiting dialog, the Host gets
  // the group with its Start; anything else is the session page's to explain.
  // The session page explains anything this list cannot do (full, gone...);
  // a failed request stays here with its error (sessionRefusal).
  async function followEntry(sessionId: string) {
    if (following) return;
    setFollowing(sessionId);
    setEntryError(null);
    try {
      const entry = await studyGroupRequest<SessionEntry>(`/api/study-groups/sessions/${encodeURIComponent(sessionId)}/entry`);
      if (!entry.ok) {
        setEntryError({ sessionId, code: entry.code });
        revealOnPhone(mainRef.current, window.matchMedia);
        return;
      }
      const group = entry.data.group;
      if (!group || (entry.data.next !== "wait" && entry.data.next !== "host_start")) {
        router.push(studySessionHref(locale, sessionId));
        return;
      }
      // On a phone the group opens below the lists: bring it into view.
      await openGroup(group.id, { reveal: true });
      if (entry.data.next !== "wait") return;
      const current = await studyGroupRequest<StudySession>(`/api/study-groups/sessions/${encodeURIComponent(sessionId)}?view=content`);
      const refused = current.ok ? await enter(current.data) : current.code;
      if (!refused) return;
      if (!sessionRefusal(refused)) {
        setErrorCode(refused);
        return;
      }
      setErrorCode("idle");
      router.push(studySessionHref(locale, sessionId));
    } finally {
      setFollowing(null);
    }
  }

  // The refusal's code, or null once entered.
  async function enter(session: StudySession): Promise<string | null> {
    const result = await studyGroupRequest<{ occupancy: number }>(`/api/study-groups/sessions/${session.id}/enter`, { method: "POST", body: "{}" });
    if (!result.ok) {
      setErrorCode(result.code);
      return result.code;
    }
    if (session.state === "live") router.push(`/${locale}/portal/study-groups/sessions/${session.id}`);
    else {
      waitingHandedOffRef.current = false;
      waitingHoldRef.current = session.id;
      setWaitingSession({ ...session, occupancy: result.data.occupancy });
      setDialog("waiting");
    }
    return null;
  }

  return (
    <div className={styles.layout}>
      <aside className={styles.sidebar} aria-label={copy.title} ref={sidebarRef}>
        <h1 className={styles.title}>{copy.title}</h1>
        {reminders.length ? <ul className={styles.reminders}>{reminders.map((item, index) => <li role="status" key={item.sessionId ?? `${item.createdAt}-${item.body}`}><span id={`study-group-reminder-${index}`}>{item.body}</span>{item.sessionId ? <button className={styles.reminderLink} type="button" aria-describedby={`study-group-reminder-${index}`} disabled={following !== null} aria-busy={following === item.sessionId} onClick={() => void followEntry(item.sessionId!)}>{item.kind === "rescheduled" ? copy.deepLink.viewSession : copy.deepLink.enterNow}</button> : null}</li>)}</ul> : null}
        {showPrivateLists && reminderList.error ? <div className={styles.discoverError} role="alert"><p className={styles.alert}>{copy.loadRemindersError}</p><button className={styles.ghost} type="button" onClick={() => void reminderList.load(remindersUrl)}>{copy.retry}</button></div> : null}
        {/* BUG-0130: a signed-out visitor has no "My" Study Groups — the heading, Create
            button and All / Hosted by Me tabs render only for signed-in users. */}
        {showPrivateLists ? <div className={styles.sectionHead}>
          <h2>{copy.myGroups}</h2>
          <button className={styles.create} type="button" onClick={() => { setCreatedGroup(null); setErrorCode("idle"); setDialog("create"); }}>+ {copy.create}</button>
        </div> : null}
        {showPrivateLists ? <div className={styles.tabs} role="group" aria-label={copy.myGroups}>
          <button type="button" aria-pressed={mineFilter === "all"} onClick={() => setMineFilter("all")}>{copy.all}</button>
          <button type="button" aria-pressed={mineFilter === "host"} onClick={() => setMineFilter("host")}>{copy.hostedByMe}</button>
        </div> : null}
        {showPrivateLists && mineList.error ? <div className={styles.discoverError} role="alert"><p className={styles.alert}>{copy.loadMineError}</p><button className={styles.ghost} type="button" onClick={() => void mineList.load(MINE_URL)}>{copy.retry}</button></div> : null}
        {mineEmpty ? <p className={styles.noMine}>{copy[mineEmpty]}</p> : null}
        {visibleMine.map((group) => (
          <button className={styles.card} type="button" key={group.id} aria-current={selectedId === group.id} onClick={() => void openGroup(group.id, { reveal: true })}>
            <h3>{group.title}</h3>
            {group.live ? <span className={styles.live}>{copy.live}</span> : null}
            {group.about && <p className={styles.cardAbout}>{group.about}</p>}
            {group.courseAvailable === false ? <p className={styles.courseUnavailable}>{groupCourseLabel(group, copy.courseUnavailable)}</p> : null}
            {group.role ? <span className={`${styles.role} ${group.role === "host" ? styles.hosted : styles.joined}`}>{group.role === "host" ? copy.hosted : copy.joined}</span> : null}
            <p className={styles.count}>{fillCount(locale, copy.learners, group.memberCount)}</p>
          </button>
        ))}
        <hr className={styles.rule} />
        <h2 className={styles.sectionHead}>{copy.discover}</h2>
        <div className={styles.filters}>
          <label>
            <select value={courseFilter} onChange={(event) => setCourseFilter(event.target.value)} aria-label={copy.allCourses}>
              <option value="">{copy.allCourses}</option>
              {courseOptions.map((course) => <option key={course.id} value={course.id}>{course.title}</option>)}
            </select>
          </label>
          <label>
            <input value={queryInput} onChange={(event) => setQueryInput(event.target.value)} aria-label={copy.keyword} placeholder={copy.keyword} />
          </label>
        </div>
        {/* QA3 groups N-a: always rendered, so a search's outcome is announced. */}
        <div role="status">{discoverEmpty && !discoverError ? <p className={styles.noMine}>{copy[discoverEmpty]}</p> : null}</div>
        {discoverError ? <div className={styles.discoverError} role="alert"><p className={styles.alert}>{copy.loadDiscoverError}</p><button className={styles.ghost} type="button" onClick={() => void loadLists({ discoverOnly: true })}>{copy.retry}</button></div> : null}
        {visibleDiscover.map((group) => (
          <button className={styles.card} type="button" key={group.id} aria-current={selectedId === group.id} onClick={() => void openGroup(group.id, { reveal: true })}>
            <h3>{group.title}</h3>
            {group.live ? <span className={styles.live}>{copy.live}</span> : null}
            {group.about && <p className={styles.cardAbout}>{group.about}</p>}
            {group.courseAvailable === false ? <p className={styles.courseUnavailable}>{groupCourseLabel(group, copy.courseUnavailable)}</p> : null}
            <p className={styles.openLabel}>{copy.openStudyGroup}</p>
            <p className={styles.count}>{fillCount(locale, copy.learners, group.memberCount)}</p>
          </button>
        ))}
      </aside>
      <section className={styles.main} aria-live="polite" ref={mainRef}>
        {entryError ? <div className={styles.panel} role="alert"><p className={styles.alert}>{copy.errors[entryError.code as keyof typeof copy.errors] || copy.errors.error}</p>{entryError.code === "unauthenticated" ? <a className={styles.primary} href={roomSignInHref(locale, entryError.sessionId)}>{copy.signIn}</a> : <button className={styles.primary} type="button" disabled={following !== null} aria-busy={following === entryError.sessionId} onClick={() => void followEntry(entryError.sessionId)}>{copy.retry}</button>}</div> : null}
        {notice ? <p className={styles.notice} role="status"><span>{copy.notices[notice]}</span><button type="button" onClick={() => setNotice(null)}>{copy.dismiss}</button></p> : null}
        {pane.kind === "loading" ? <p className={styles.panel} role="status">{copy.loading}</p> : null}
        {pane.kind === "error" ? <div className={styles.panel} role="alert"><p className={styles.alert}>{listAccessLost ? copy.errors.unauthenticated : errorText}</p>{listAccessLost || errorCode === "unauthenticated" ? <a className={styles.primary} href={signInHref}>{copy.signIn}</a> : <button className={styles.primary} type="button" onClick={() => { setErrorCode("idle"); void loadLists(); }}>{copy.retry}</button>}</div> : null}
        {pane.kind !== "error" && pane.kind !== "loading" && groupError && selectedId ? <div className={styles.panel} role="alert"><p className={styles.alert}>{copy.errors[groupError as keyof typeof copy.errors] || copy.errors.error}</p>{groupError === "unauthenticated" ? <a className={styles.primary} href={signInHref}>{copy.signIn}</a> : <button className={styles.primary} type="button" onClick={() => void openGroup(selectedId)}>{copy.retry}</button>}</div> : null}
        {pane.kind === "empty" && selectedId && !groupError && !createdGroup && dialog !== "create" ? <p className={styles.panel} role="status">{copy.loading}</p> : null}
        {pane.kind === "empty" && !selectedId && dialog !== "create" && !createdGroup ? <div className={styles.empty}><p>{copy.emptyTitle}</p><Image src="/portal/study-groups/empty-illustration.png" width={250} height={150} alt="" /><h2>{copy.emptyLead}</h2><p className={styles.body}>{copy.emptyBody}</p>{signedIn ? null : <p><a href={signInHref}>{copy.signIn}</a> {copy.signInRequired}</p>}</div> : null}
        {createdGroup && !listAccessLost ? <div className={`${styles.panel} ${styles.createdPanel}`} role="status"><span className={styles.createdIcon} aria-hidden="true"><Image src="/portal/study-groups/success.svg" width={32} height={32} alt="" /><i>✓</i></span><div><strong>{copy.createdTitle}</strong><span className={styles.createdName}>{createdGroup.title}</span><span className={styles.createdBody}>{createdGroup.courseTitle}</span></div><button className={styles.primary} type="button" onClick={() => { const id = createdGroup.id; setCreatedGroup(null); setErrorCode("idle"); void openGroup(id); }}>{copy.openGroup}</button></div> : null}
        {dialog === "create" && showPrivateLists ? (
          <PortalDialog className={styles.modal} labelledBy="study-group-dialog-title" onClose={closeDialog} busy={creating}>
            <CreateStudyGroupForm locale={locale} nickname={nickname} courses={courses} creating={creating} className={styles.createForm}
              coursesError={courseList.error ? copy.loadCoursesError : undefined} onRetryCourses={() => void courseList.load(COURSES_URL)}
              error={errorPlace === "create" ? errorText : undefined} onCancel={closeDialog}
              onCourseChange={() => { if (errorCode === "group_already_exists") setErrorCode("idle"); }}
              onInvalid={() => setErrorCode("validation")} onSubmit={submitCreate}/>
          </PortalDialog>
        ) : null}
        {dialog === "duplicate-group" && !listAccessLost ? (
          <PortalDialog className={styles.modal} labelledBy="study-group-duplicate-title" onClose={returnToGroupList}>
            <form className={styles.duplicateGroup} method="dialog" onSubmit={(event) => { event.preventDefault(); confirmDuplicateGroup(); }}>
              <h2 id="study-group-duplicate-title">{copy.errors.group_already_exists}</h2>
              <button className={styles.primary} type="submit">{copy.confirmDuplicateGroup}</button>
            </form>
          </PortalDialog>
        ) : null}
        {selected && pane.kind !== "loading" && pane.kind !== "error" && dialog !== "create" && !createdGroup ? (
          <div className={styles.sheet}>
            <article>
              <h2 className={styles.groupTitle}>{selected.title}</h2>
              {selected.role === "host" ? <span className={styles.hostChip}>{copy.hosting}</span> : null}
              {selected.role === "member" ? <span className={`${styles.hostChip} ${styles.joinedChip}`}>{copy.joined}</span> : null}
              <div className={styles.facts}>
                <div><h3>{copy.relatedCourse}</h3><p>{groupCourseLabel(selected, copy.courseUnavailable)}</p></div>
                {selected.about && <div><h3 className={styles.aboutLabel}>{copy.about}</h3><p className={styles.aboutBody}>{selected.about}</p></div>}
              </div>
              {/* QA M5: behind the join gate there is no count to show. */}
              <div className={styles.tabRow}><span className={styles.tab}>{copy.liveSessions}</span>{pane.kind === "sessions" ? <span className={styles.countBadge}>{(selected.sessions || []).length}</span> : null}</div>
              <h3 className={styles.sectionLabel}>{copy.liveSessions}</h3>
              {errorPlace === "sheet" ? <p className={styles.alert} role="alert">{errorText}</p> : null}
              {pane.kind === "join-gate" ? (
                <>
                  <p className={styles.joinBanner}>{copy.joinBanner}</p>
                  <p className={styles.joinNote}>{gate?.note === "courseAccessRequired" ? fill(copy.courseAccessRequired, { course: selected.courseTitle }) : gate ? copy[gate.note] : null}</p>
                  {gate?.action ? <div className={styles.joinAction}>{gate.action === "join" ? <button className={styles.primary} type="button" disabled={submitting} onClick={() => void joinGroup(selected)}>{copy.joinGroup}</button> : <a className={styles.primary} href={gate.action === "get-course" ? studyGroupCourseHref(locale, selected) : signInHref}>{gate.action === "get-course" ? copy.getCourseAccess : copy.signIn}</a>}</div> : null}
                </>
              ) : null}
              {pane.kind === "sessions-loading" && !groupError ? <p role="status">{copy.loading}</p> : null}
              {pane.kind === "sessions" && (selected.sessions || []).length === 0 ? <div className={styles.emptySessions}><p>{copy.noSessions}</p><Image src="/portal/study-groups/empty-sessions.png" width={150} height={113} alt="" /></div> : null}
              {pane.kind === "sessions" ? (selected.sessions || []).map((session) => (
                <article className={styles.session} key={session.id}>
                  <div className={styles.sessionBody}>
                  <p className={styles.sessionState} data-state={sessionNotStarted(session) ? "missed" : session.state}>{sessionNotStarted(session) ? copy.notStarted : copy[session.state === "live" ? "liveNow" : sessionStateLabel(session.state)]}</p>
                  <h3>{session.title}</h3>
                  {session.focus ? <p>{session.focus}</p> : null}
                  {session.relatedLessonId ? <p>{lessons.items.find((lesson) => lesson.id === session.relatedLessonId)?.title}</p> : null}
                  <ul className={styles.factList}>
                    <li><FactIcon kind="date" />{sessionDateLabel(locale, session.startsAt)}<span className={styles.divider} aria-hidden="true" />{sessionTimeLabel(locale, session)}</li>
                    <li><FactIcon kind="duration" />{fill(copy.plannedDuration, { count: plannedMinutes(session) })}</li>
                    <li data-live={!sessionNotStarted(session) && (session.state === "live" || session.state === "starting_soon") ? "true" : undefined}><FactIcon kind="people" />{sessionNotStarted(session) ? copy.notStartedBody : session.state === "completed" ? <>{fillCount(locale, copy.attended, session.attendees.length)}<span className={styles.divider} aria-hidden="true" />{fill(copy.maximumLine, { count: session.maxParticipants })}</> : session.state === "scheduled" ? <>{fill(copy.plannedCount, { count: session.plannedCount })}<span className={styles.divider} aria-hidden="true" />{fill(copy.maximumLine, { count: session.maxParticipants })}</> : fill(copy.currentlyInSession, { count: session.occupancy, max: session.maxParticipants })}</li>
                  </ul>
                  {session.state === "scheduled" && (selected.role === "host" || session.viewerPlanned) ? <p className={styles.reminderHint}>{copy.reminderHint}</p> : null}
                  {session.attendees.length ? <p className={styles.avatarRow}>{session.attendees.slice(0, 4).map((person) => <span key={person.userId}>{(person.displayName || copy.room.participant).slice(0, 1).toUpperCase()}</span>)}{session.attendees.length > 4 ? <span className={styles.avatarMore}>+{session.attendees.length - 4}</span> : null}</p> : null}
                  {(session.state === "scheduled" || (session.state === "starting_soon" && !sessionNotStarted(session))) && session.viewerPlanned ? <p className={styles.planningTag}>{copy.planning}</p> : null}
                  </div>
                  <div className={styles.row}>
                    {selected.role === "host" && session.state === "starting_soon" && !sessionNotStarted(session) ? <button className={styles.primary} type="button" disabled={submitting} onClick={() => void startSession(session)}>{copy.start}</button> : null}
                    {!sessionNotStarted(session) && (session.state === "live" || (session.state === "starting_soon" && selected.role !== "host")) ? <button className={styles.primary} type="button" disabled={sessionFullForViewer(session)} onClick={() => void enter(session)}>{sessionFullForViewer(session) ? copy.sessionFull : copy.joinNow}</button> : null}
                    {(session.state === "scheduled" || (session.state === "starting_soon" && !sessionNotStarted(session))) && selected.role === "member" && !session.viewerPlanned ? <><button className={styles.primary} type="button" disabled={mutating !== null} onClick={() => void runSessionMutation("plan", session)}>{copy.plan}</button><p className={styles.planNote}>{copy.planNote}</p></> : null}
                    {(session.state === "scheduled" || (session.state === "starting_soon" && !sessionNotStarted(session))) && session.viewerPlanned ? <button className={styles.danger} type="button" disabled={mutating !== null} onClick={() => void runSessionMutation("cancel-attendance", session)}>{copy.cancelAttendance}</button> : null}
                    {selected.role === "host" && (session.state === "scheduled" || session.state === "starting_soon") ? <button className={styles.ghost} type="button" onClick={() => openEditSession(session)}>{copy.editSession}</button> : null}
                    {selected.role === "host" && (session.state === "scheduled" || session.state === "starting_soon") ? <button className={styles.danger} type="button" disabled={mutating !== null} onClick={() => { setErrorCode("idle"); setConfirmSession(session); setDialog("cancel-session"); }}>{copy.cancelSession}</button> : null}
                    <button className={styles.textButton} type="button" onClick={() => { setAttendeeSessionId(session.id); setAttendees(session.attendees); setDialog("attendees"); }}>{copy.viewAttendees}<span aria-hidden="true"> ›</span></button>
                  </div>
                </article>
              )) : null}
            </article>
            <aside className={styles.memberCol} aria-label={copy.members}>
              <h3>{copy.members} <span className={styles.countBadge}>{selected.memberCount}</span></h3>
              <ul className={styles.memberList}>
                {(selected.members || []).map((member) => <li key={member.userId}><span className={styles.memberAvatar}>{(member.displayName || copy.room.participant).slice(0, 1)}</span><span>{member.displayName || copy.room.participant}</span>{member.role === "host" ? <span className={styles.hostTag}>{copy.room.host}</span> : null}</li>)}
              </ul>
              {selected.role === "host" ? <div className={styles.hostFoot}><p>{copy.hostingNote}</p><button className={styles.primary} type="button" onClick={openSchedule}>{copy.schedule}</button><button className={styles.ghost} type="button" onClick={openEditGroup}>{copy.editGroup}</button><button className={styles.danger} type="button" onClick={() => setDialog("cancel-group")}>{copy.cancelGroup}</button></div> : null}
              {selected.role === "member" ? <div className={styles.hostFoot}><button className={styles.ghost} type="button" disabled={mutating !== null} onClick={() => { setErrorCode("idle"); setDialog("leave-group"); }}>{copy.leaveGroup}</button></div> : null}
            </aside>
          </div>
        ) : null}
      </section>
      {dialog === "schedule" && selected && !listAccessLost ? (
        <PortalDialog className={styles.modal} labelledBy="study-group-dialog-title" onClose={closeDialog} busy={submitting}>
          <ScheduleStudySessionForm locale={locale} group={selected} tutor={tutor} lessons={lessons} busy={submitting}
            error={errorPlace === "dialog" ? errorText : undefined} onCancel={closeDialog}
            onInvalid={setErrorCode} onSubmit={submitSchedule}/>
        </PortalDialog>
      ) : null}
      {!listAccessLost && (dialog === "edit" || dialog === "edit-session" || dialog === "waiting" || dialog === "attendees") ? (
        <PortalDialog className={styles.modal} labelledBy="study-group-dialog-title" onClose={dialog === "waiting" ? closeWaiting : closeDialog} busy={submitting}>
          <form method="dialog" noValidate onSubmit={(event) => { event.preventDefault(); if (dialog === "edit") submitDialogForm(event.currentTarget, submitEdit); if (dialog === "edit-session") submitDialogForm(event.currentTarget, submitEditSession); }}>
            {dialog !== "waiting" ? <h2 id="study-group-dialog-title">{dialog === "attendees" ? copy.viewAttendees : dialog === "edit-session" ? copy.editSession : dialog === "edit" ? copy.editGroup : copy.create}</h2> : null}
            {dialog === "waiting" && waitingSession ? (
              <div role="status">
                <h2 id="study-group-dialog-title" className={styles.waitingBanner}><HourglassIcon /><span>{copy.waiting}</span></h2>
                <p className={styles.waitingTitle}>{waitingSession.title}</p>
                <ul className={styles.waitingFacts}>
                  <li><FactIcon kind="date" />{sessionDateLabel(locale, waitingSession.startsAt)}<span className={styles.divider} aria-hidden="true" />{sessionTimeLabel(locale, waitingSession)}<FactIcon kind="duration" />{fill(copy.plannedDuration, { count: plannedMinutes(waitingSession) })}</li>
                  <li><FactIcon kind="people" />{fill(copy.upToParticipants, { count: waitingSession.maxParticipants })}</li>
                </ul>
                {waitingSession.focus ? <><h3 className={styles.waitingFocus}>{copy.focus}</h3><p>{waitingSession.focus}</p></> : null}
              </div>
            ) : null}
            {dialog === "attendees" ? attendees.length ? <ul className={styles.attendeeList}>{attendees.map((person) => <li key={person.userId}>{person.displayName || copy.room.participant}</li>)}</ul> : <p className={styles.attendeeEmpty}>{copy.nobodyYet}</p> : null}
            {dialog === "edit" ? (
              <>
                <label className={styles.field}><span>{copy.groupTitle} <span className={styles.req}>*</span></span><span className={styles.fieldBox}><input name="title" required maxLength={50} placeholder={copy.enterTitle} value={editTitle} onChange={(event) => setEditTitle(event.target.value.slice(0, 50))} /><span className={styles.counter}>{editTitle.length}/50</span></span></label>
                <div className={styles.field}><span>{copy.relatedCourse}</span><span className={styles.readonlyValue}>{selected ? groupCourseLabel(selected, copy.courseUnavailable) : null}</span></div>
                <label className={styles.field}><span>{copy.about}</span><span className={styles.fieldBox}><textarea name="about" maxLength={GROUP_ABOUT_MAX} placeholder={copy.enterDescription} value={editAbout} onChange={(event) => setEditAbout(clampGroupAbout(event.target.value))} /><span className={styles.counter}>{editAbout.length}/{GROUP_ABOUT_MAX}</span></span></label>
              </>
            ) : null}
            {dialog === "edit-session" ? (
              <>
                <p className={styles.lead}>{copy.editSessionLead}</p>
                <div className={styles.contextCard}><strong>{selected?.title}</strong><span>{selected?.about}</span></div>
                <label className={styles.field}><span>{copy.sessionTitle} <span className={styles.req}>*</span></span><span className={styles.fieldBox}><input name="title" required disabled={timeOnly} maxLength={SESSION_TITLE_MAX} value={sessionTitle} onChange={(event) => setSessionTitle(event.target.value.slice(0, SESSION_TITLE_MAX))} /><span className={styles.counter}>{sessionTitleCount(sessionTitle)}</span></span></label>
                <label className={styles.field}><span>{copy.relatedLesson}</span><select name="lesson" disabled={timeOnly} value={sessionLesson} onChange={(event) => setSessionLesson(event.target.value)}><option value="">{copy.selectLesson}</option>{lessons.items.map((lesson) => <option key={lesson.id} value={lesson.id}>{lesson.title}</option>)}</select></label>
                <div className={styles.pair}>
                  <label className={styles.field}><span>{copy.date} <span className={styles.req}>*</span></span><input name="date" type="date" required min={keptStart ? undefined : todayDate()} value={sessionDate} onChange={(event) => setSessionDate(event.target.value)} /></label>
                  <label className={styles.field}><span>{copy.startTime} <span className={styles.req}>*</span></span><input name="time" type="time" required min={keptStart ? undefined : earliestTime(sessionDate) || undefined} value={sessionTime} onChange={(event) => setSessionTime(event.target.value)} /></label>
                  <label className={styles.field}><span>{copy.duration} <span className={styles.req}>*</span></span><select name="durationMinutes" required disabled={timeOnly} value={sessionDuration} onChange={(event) => setSessionDuration(event.target.value)}><option value="">{copy.selectDuration}</option>{durationOptions(sessionDuration).map((minutes) => <option key={minutes} value={minutes}>{fill(copy.plannedDuration, { count: minutes })}</option>)}</select></label>
                  <label className={styles.field}><span>{copy.maxParticipants} <span className={styles.req}>*</span> <span className={styles.hint}>{copy.maximumSix}</span></span><select name="maxParticipants" required disabled={timeOnly} value={sessionMax} onChange={(event) => setSessionMax(event.target.value)}><option value="">{copy.selectMaximum}</option>{[2, 3, 4, 5, 6].map((count) => <option key={count} value={count}>{count}</option>)}</select></label>
                </div>
                <label className={styles.field}>{copy.focus}<span className={`${styles.fieldBox} ${styles.focusBox}`}><textarea name="focus" disabled={timeOnly} maxLength={SESSION_FOCUS_MAX} placeholder={copy.enterFocus} value={sessionFocus} onChange={(event) => setSessionFocus(event.target.value.slice(0, SESSION_FOCUS_MAX))} /><span className={styles.counter}>{sessionFocus.length}/{SESSION_FOCUS_MAX}</span></span></label>
                <AiTutorSwitchRow tutor={tutor} locale={locale} canDisable={sessionTutor}>
                  <input name="aiTutor" type="checkbox" disabled={submitting || (!sessionTutor && tutor.status !== "online")} checked={sessionTutor} onChange={(event) => setSessionTutor(event.target.checked)} />
                </AiTutorSwitchRow>
              </>
            ) : null}
            {errorPlace === "dialog" ? <p className={styles.alert} role="alert">{errorText}</p> : null}
            {dialog !== "waiting" ? (
              <div className={styles.dialogActions}>
                <button className={styles.ghost} type="button" onClick={closeDialog} disabled={submitting}>{dialog === "attendees" ? copy.close : copy.cancel}</button>
                {dialog === "edit" || dialog === "edit-session" ? <button className={styles.primary} type="submit" disabled={submitting}>{copy.save}</button> : null}
              </div>
            ) : (
              <div className={styles.dialogActions}>
                <button className={styles.ghost} type="button" onClick={closeWaiting}>{copy.close}</button>
              </div>
            )}
          </form>
        </PortalDialog>
      ) : null}
      {dialog === "cancel-group" && !listAccessLost ? (
        <PortalDialog className={styles.modal} labelledBy="study-group-dialog-title" onClose={closeDialog} busy={cancelling}>
          <form method="dialog" onSubmit={(event) => { event.preventDefault(); void submitCancelGroup(); }}>
            <h2 id="study-group-dialog-title">{copy.cancelGroupConfirmTitle}</h2>
            <p className={styles.confirmBody}>{copy.confirmCancelGroup}</p>
            <div className={styles.dialogActions}>
              <button className={styles.ghost} type="button" onClick={closeDialog} disabled={cancelling}>{copy.confirmBack}</button><button className={styles.danger} type="submit" disabled={cancelling}>{copy.confirmCancelGroupAction}</button>
            </div>
          </form>
        </PortalDialog>
      ) : null}
      {!listAccessLost && (dialog === "cancel-session" || dialog === "leave-group") ? (
        <PortalDialog className={styles.modal} labelledBy="study-group-dialog-title" onClose={closeDialog} busy={mutating !== null}>
          <form method="dialog" onSubmit={(event) => { event.preventDefault(); if (dialog === "leave-group") void runLeaveGroup(); else if (confirmSession) void runSessionMutation("cancel-session", confirmSession); }}>
            <h2 id="study-group-dialog-title">{dialog === "leave-group" ? copy.leaveGroupConfirmTitle : copy.cancelSessionConfirmTitle}</h2>
            <p className={styles.confirmBody}>{dialog === "leave-group" ? copy.confirmLeaveGroup : copy.confirmCancelSession}</p>
            {errorPlace === "dialog" ? <p className={styles.alert} role="alert">{errorText}</p> : null}
            <div className={styles.dialogActions}>
              <button className={styles.ghost} type="button" onClick={closeDialog} disabled={mutating !== null}>{copy.confirmBack}</button><button className={styles.danger} type="submit" disabled={mutating !== null}>{dialog === "leave-group" ? copy.confirmLeaveGroupAction : copy.confirmCancelSessionAction}</button>
            </div>
          </form>
        </PortalDialog>
      ) : null}
    </div>
  );
}
