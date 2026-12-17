import type { AssessmentStatus, SavedAssessment } from "@/contracts/lesson-assessment";

const FAST_MS = 2_000, NORMAL_MS = 3_000, SLOW_MS = 5_000;
const FAST_PERIOD = 10_000, SLOW_AFTER = 30_000;

export function assessmentDelay(idleMs: number, jitter = Math.random()) {
  if (idleMs < FAST_PERIOD) return FAST_MS;
  const base = idleMs < SLOW_AFTER ? NORMAL_MS : SLOW_MS;
  return Math.min(SLOW_MS, Math.round(base * (0.9 + jitter * 0.2)));
}

export function mergeProgress(record: SavedAssessment, status: AssessmentStatus) {
  const evaluation = record.evaluation;
  if (!evaluation?.progress || evaluation.id !== status.evaluationId || evaluation.status !== "pending" ||
      status.status !== "pending" || status.version < record.version) return;
  const previous = evaluation.progress;
  const snapshot = status.progress ?? previous;
  if (previous.rows.some(row => !snapshot.rows.some(next => next.key === row.key))) return;
  const changed = JSON.stringify(previous.rows) !== JSON.stringify(snapshot.rows);
  const progress = { ...snapshot, stage: status.stage ?? snapshot.stage };
  return { changed, record: { ...record, version: status.version, evaluation: { ...evaluation, progress } } };
}

export function pollAssessment(options: {
  current: () => SavedAssessment | null;
  read: (params: URLSearchParams | undefined, signal: AbortSignal) => Promise<Response>;
  accept: (record: SavedAssessment | null) => boolean;
  failed: () => void;
}) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const controller = new AbortController();
  const { signal } = controller;
  let busy = false, finished = false, fullOnly = false;
  let lastProgress = Date.now(), retryAt = 0;
  let token: string | undefined;

  const schedule = () => {
    clearTimeout(timer);
    if (!signal.aborted && !finished && !document.hidden) {
      timer = setTimeout(check, Math.max(assessmentDelay(Date.now() - lastProgress), retryAt - Date.now()));
    }
  };
  async function check() {
    clearTimeout(timer);
    if (signal.aborted || finished || busy || document.hidden) return;
    if (Date.now() < retryAt) {
      timer = setTimeout(check, retryAt - Date.now());
      return;
    }
    busy = true;
    async function parse(response: Response) {
      if (!response.ok) {
        const seconds = Number(response.headers.get("Retry-After"));
        if (seconds > 0 && Number.isFinite(seconds)) retryAt = Date.now() + seconds * 1000;
        if ([401, 403, 404].includes(response.status)) finished = true;
      }
      return response.json();
    }
    const record = options.current();
    const evaluation = record?.evaluation;
    try {
      const light = !fullOnly && record && evaluation?.status === "pending" && evaluation.progress;
      const params = light ? new URLSearchParams({ view: "status", evaluationId: evaluation.id,
        knownVersion: String(record.version), ...(token && { progressToken: token }) }) : undefined;
      let response = await options.read(params, signal);
      if (signal.aborted) return;
      let body = await parse(response);
      if (signal.aborted || record !== options.current()) return;
      if (params && response.ok && body.ok && body.status?.status === "pending") {
        const merged = mergeProgress(record!, body.status);
        if (merged && options.accept(merged.record)) {
          token = body.status.progressToken;
          if (merged.changed) lastProgress = Date.now();
        }
        return;
      }
      if (params && (response.status === 409 || (response.ok && body.ok && body.status))) {
        // Keep partial rows visible until the matching authoritative record arrives.
        fullOnly = response.status !== 409;
        response = await options.read(undefined, signal);
        body = await parse(response);
      }
      if (signal.aborted || record !== options.current()) return;
      if (!response.ok || !body.ok) {
        const wait = Number(body.retryAfterMs);
        if (wait > 0 && Number.isFinite(wait)) retryAt = Date.now() + wait;
        throw new Error("ASSESSMENT_STATUS_FAILED");
      }
      // A legacy Portal may return the full GET even for view=status.
      const data: SavedAssessment | null = body.data ?? null;
      if (fullOnly && data && record && data.version > record.version && data.evaluation?.id !== evaluation?.id) {
        fullOnly = false;
        token = undefined;
      }
      if (fullOnly && (!data?.evaluation || data.evaluation.id !== evaluation?.id ||
          data.evaluation.status === "pending" || (data.evaluation.status === "done" && !data.evaluation.result))) {
        throw new Error("ASSESSMENT_RESULT_PENDING");
      }
      if (options.accept(data)) finished = data?.evaluation?.status !== "pending";
    } catch {
      if (!signal.aborted) {
        retryAt = Math.max(retryAt, Date.now() + SLOW_MS);
        options.failed();
      }
    } finally {
      busy = false;
      schedule();
    }
  }
  function visibility() {
    if (document.hidden) clearTimeout(timer);
    else void check();
  }
  document.addEventListener("visibilitychange", visibility);
  schedule();
  return {
    check,
    stop() {
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", visibility);
    },
  };
}
