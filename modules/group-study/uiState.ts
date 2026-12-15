export type PaneStatus = "loading" | "error" | "ready";

export function studyGroupPane(input: { status: PaneStatus; selected: { role: "host" | "member" | null; sessions: unknown[] | null } | null }) {
  if (input.status === "loading") return { kind: "loading" as const };
  if (input.status === "error") return { kind: "error" as const };
  if (!input.selected) return { kind: "empty" as const };
  if (input.selected.sessions === null) {
    return input.selected.role ? { kind: "sessions-loading" as const } : { kind: "join-gate" as const };
  }
  return { kind: "sessions" as const };
}

export function raisedHands(current: string[], identity: string, raised: boolean) {
  if (!identity) return current;
  if (raised) return current.includes(identity) ? current : [...current, identity];
  return current.filter((item) => item !== identity);
}

export function participantStatus(input: { mic: boolean; speaking: boolean }) {
  if (!input.mic) return "muted" as const;
  if (input.speaking) return "speaking" as const;
  return "mic-on" as const;
}

export function sessionStateLabel(state: "scheduled" | "starting_soon" | "live" | "completed") {
  if (state === "scheduled") return "upcoming" as const;
  if (state === "starting_soon") return "startingSoon" as const;
  if (state === "live") return "live" as const;
  return "completed" as const;
}

export function sessionControls(input: { role: "host" | "member" | null; state: "scheduled" | "starting_soon" | "live" | "completed"; occupancy: number; maxParticipants: number }) {
  if (input.state === "live") return ["mic", "camera", "share", "participants", "raise-hand", "leave"];
  const actions: string[] = [];
  if (input.state === "starting_soon" && input.role === "host") actions.push("start");
  if (input.state === "starting_soon" && input.occupancy < input.maxParticipants) actions.push("join");
  if (input.state === "scheduled") actions.push("plan");
  return actions;
}

export type StudyGroupDialogKind = "create" | "duplicate-group" | "edit" | "edit-session" | "schedule" | "waiting" | "attendees" | "cancel-group" | "cancel-session" | "leave-group" | null;

/**
 * BUG-0100: exactly one error surface may render a given errorCode at a time.
 * The failing list pane owns the screen; otherwise the open dialog that the
 * mutation came from (create form or the edit/schedule modal) shows it; the
 * group sheet is the fallback so the sheet alert never doubles a dialog alert.
 */
export function studyGroupErrorPlace(input: { status: PaneStatus; dialog: StudyGroupDialogKind; hasSelected: boolean; hasError: boolean }): "pane" | "create" | "dialog" | "sheet" | "none" {
  if (!input.hasError) return "none";
  if (input.status === "error") return "pane";
  if (input.dialog === "create") return "create";
  if (input.dialog === "edit" || input.dialog === "edit-session" || input.dialog === "schedule" || input.dialog === "cancel-session" || input.dialog === "leave-group") return "dialog";
  if (input.hasSelected) return "sheet";
  return "none";
}

/**
 * F-2 (dev audit 2026-10-14): "error" was doing double duty as both the server's
 * generic 500 code (http.ts) and the client's "no error" sentinel, so a real 500
 * landed in the errorCode slot but rendered nowhere - the click appeared to do
 * nothing. The slot now idles under its own sentinel; every other code, "error"
 * included, is a real failure the one error slot must show.
 */
export function studyGroupHasError(errorCode: string) {
  return errorCode !== "idle";
}

export type StudyGroupMutationAction = "plan" | "cancel-attendance" | "cancel-session" | "leave";

/**
 * M3: Plan / Cancel Attendance / Cancel Session / Leave Group advance the UI only
 * after the server confirms the mutation. A failure reports its code through the
 * single errorCode slot and the sheet stays as it was; only a successful Leave
 * Group clears the selected panel, so a failed cancel can never look like a fake
 * success that the 3s poll then undoes.
 */
export function studyGroupMutation(input: { action: StudyGroupMutationAction; result: { ok: boolean; code: string } }): { ok: true; clearSelection: boolean } | { ok: false; errorCode: string } {
  if (!input.result.ok) return { ok: false, errorCode: input.result.code };
  return { ok: true, clearSelection: input.action === "leave" };
}

/**
 * BUG-0100: the reminder strip rendered the same notification body twice when the
 * server list carried two identical entries. Collapse repeated bodies to one row
 * (keeping the first/newest); distinct bodies are untouched.
 */
export function uniqueReminderBodies<T extends { body: string; sessionId?: string }>(reminders: T[]): T[] {
  // Two sessions with the same title, group and time are two reminders, each
  // with its own Enter now (deep links 2026-10-30). A row written before
  // reminders named their session repeats a linked one: the linked one shows.
  const linked = new Set(reminders.filter((item) => item.sessionId).map((item) => item.body));
  const seen = new Set<string>();
  return reminders.filter((item) => {
    if (!item.sessionId && linked.has(item.body)) return false;
    const key = item.sessionId ? `session:${item.sessionId}` : `body:${item.body}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * QA N10: where a failed list load shows. Before the first load every failure
 * is the page's error pane. After it, a failed 3 s poll keeps what is on
 * screen and the next poll heals it; a lost sign-in is the exception, since no
 * poll heals it and the error pane carries the sign-in link (N10-b). A load
 * the viewer asked for always shows its failure (N10-c): a search or Course
 * filter under the search box, since only Discover failed and the open group
 * stays (QA3 groups N-b); anything else on the error pane.
 */
export function studyGroupListFailurePlace(input: { poll: boolean; loadedOnce: boolean; discoverOnly: boolean; code: string }): "pane" | "discover" | "none" {
  if (!input.loadedOnce || input.code === "unauthenticated") return "pane";
  if (input.poll) return "none";
  return input.discoverOnly ? "discover" : "pane";
}

/**
 * The newest request of a kind is the only one whose answer counts (QA M3,
 * QA3 groups #5): an older answer arriving late is dropped, so it cannot put
 * back what a newer read (after a change) already showed. `busy` is true
 * until the newest request settles; a poll does not start while it is, and a
 * request the viewer asked for still supersedes it.
 */
export function latestOnly() {
  let latest = 0;
  let settled = 0;
  return {
    start: () => ++latest,
    isLatest: (ticket: number) => ticket === latest,
    settle: (ticket: number) => { if (ticket === latest) settled = ticket; },
    get busy() { return settled !== latest; }
  };
}

/**
 * What one answer for the open group does (QA M9, N10, QA3 groups #9):
 * - loaded: show it;
 * - gone (not_found) after it was on screen: it was cancelled; say so;
 * - any failure for a group never shown (an old link, a typo): its error panel
 *   with Try again, whichever request it came from;
 * - a failed 3 s refresh of a group on screen keeps it; the next one heals;
 * - a failed open the viewer asked for shows its error.
 */
export function groupAnswerStep(input: { ok: boolean; code: string; shown: boolean; poll: boolean }): "show" | "cancelled" | "error" | "ignore" {
  if (input.ok) return "show";
  if (input.shown && input.code === "not_found") return "cancelled";
  if (input.shown && input.poll) return "ignore";
  return "error";
}

// The pane leaves "loading" once something has loaded, but never covers a
// list failure already on the error pane (QA3 groups #4).
export function paneStatusAfterGroup(current: PaneStatus): PaneStatus {
  return current === "loading" ? "ready" : current;
}

/**
 * The join gate's note and its one way forward (QA M6, M7, QA3 groups #3). A
 * group whose Course is no longer available cannot be joined, so it only says
 * so; otherwise the server's canJoin offers Join Now, a signed-out visitor is
 * asked to sign in, and a learner without access is sent to the Course.
 */
export function joinGate(input: { signedIn: boolean; canJoin?: boolean; courseAvailable?: boolean }) {
  if (input.courseAvailable === false) return { note: "courseUnavailable" as const, action: null };
  if (input.canJoin) return { note: "joinAccess" as const, action: "join" as const };
  if (!input.signedIn) return { note: "signInToJoin" as const, action: "sign-in" as const };
  return { note: "courseAccessRequired" as const, action: "get-course" as const };
}

/**
 * QA M2 / M3: the sidebar's empty lines, only once the lists have loaded (no
 * flash of "no groups" during the first load). Hosted by Me has its own line,
 * and a Discover search that finds nothing says so.
 */
export function mineEmptyCopy(input: { signedIn: boolean; listsLoaded: boolean; filter: "all" | "host"; count: number }) {
  if (!input.signedIn || !input.listsLoaded || input.count > 0) return null;
  return input.filter === "host" ? "noHosted" as const : "noMine" as const;
}

export function discoverEmptyCopy(input: { listsLoaded: boolean; count: number; filtered: boolean }) {
  if (!input.listsLoaded || input.count > 0) return null;
  return input.filtered ? "noDiscoverMatch" as const : "noDiscover" as const;
}

export type StudyGroupNotice = "groupCancelled" | "sessionCancelled" | "sessionRescheduled";

// The waiting dialog's seat can no longer come back after these: the dialog
// closes and says why instead of waiting on (QA r2-B4 / r1-F-4).
const WAITING_TERMINAL_CODES = new Set(["session_full", "not_found", "session_unavailable", "session_not_open", "forbidden", "unauthenticated", "course_access_required"]);

export type WaitingDialogStep =
  | { kind: "keep" }
  | { kind: "reenter" }
  | { kind: "open-room" }
  | { kind: "close"; errorCode: string | null; notice: StudyGroupNotice | null };

/**
 * One reading of the server for the waiting dialog, from its heartbeat, its
 * re-enter or its session poll (the server's state decides, QA M9):
 * - gone (not_found): the session was cancelled; close with a notice;
 * - another terminal error: close and show it;
 * - back to scheduled: moved to a later time; close (which releases the seat)
 *   with a notice;
 * - completed: it ended without the viewer; close with that error;
 * - the seat lapsed: enter again;
 * - live: open the room;
 * - a transient failure (network, a 500) or anything else: keep waiting.
 */
export function waitingDialogStep(result: { ok: boolean; code: string; data?: { seated?: boolean; state?: string; occupancy?: number } | null }): WaitingDialogStep {
  if (!result.ok) {
    if (result.code === "not_found") return { kind: "close", errorCode: null, notice: "sessionCancelled" };
    if (WAITING_TERMINAL_CODES.has(result.code)) return { kind: "close", errorCode: result.code, notice: null };
    return { kind: "keep" };
  }
  const state = result.data?.state;
  if (state === "scheduled") return { kind: "close", errorCode: null, notice: "sessionRescheduled" };
  if (state === "completed") return { kind: "close", errorCode: "session_unavailable", notice: null };
  if (result.data?.seated === false) return { kind: "reenter" };
  if (state === "live") return { kind: "open-room" };
  return { kind: "keep" };
}

/**
 * QA3 room review F1: a room page coming back from the back/forward cache.
 * Leaving the page (pagehide) dropped its call and stopped its seat intents,
 * so a restored page that was in (or waiting for) the session is a dead call
 * that still looks connected: it reloads, which reads the server again and
 * enters by the normal rules. A page that had left holds no seat and already
 * says so ("You left", with Rejoin): it stays as it is. A page shown normally
 * (not from the cache) has nothing to undo.
 */
export function roomPageRestoreAction(input: { persisted: boolean; left: boolean }): "reload" | "keep" {
  return input.persisted && !input.left ? "reload" : "keep";
}

/**
 * QA3 room review F7: what a page without a seat offers when its entry was
 * refused. A full session can free a seat at any moment, so the page offers
 * to try again; missing Course access points to getting it; anything else no
 * offer here (the room's own gate handles it).
 */
export function seatRefusalOffer(code: string): "retry" | "course-access" | null {
  if (code === "session_full") return "retry";
  if (code === "course_access_required") return "course-access";
  return null;
}
