"use client";

import { useState } from "react";
import { latestOnly } from "@/modules/group-study/uiState";
import { studyGroupRequest, type StudyGroupResponse } from "./studyGroupClient";

type ListState<T> = { data: T[] | null; error: string | null; source: string | null };
type LoadOptions = { poll?: boolean; keepVisible?: boolean };

function listAccessDenied(code: string | null) {
  return code === "unauthenticated" || code === "forbidden";
}

export function studyGroupListResult<T>(current: ListState<T>, result: StudyGroupResponse<T[]>, source: string, quiet: boolean): ListState<T> {
  if (result.ok) return { data: result.data, error: null, source };
  if (current.error === "unauthenticated") return current;
  if (listAccessDenied(result.code)) {
    return { data: null, error: result.code, source };
  }
  if (listAccessDenied(current.error) || (quiet && current.data !== null && current.source === source)) return current;
  return { ...current, error: result.code };
}

export function createStudyGroupListRequest() {
  const requests = latestOnly();
  return async function load<T>(
    read: () => Promise<StudyGroupResponse<T[]>>,
    apply: (result: StudyGroupResponse<T[]>) => void,
    poll = false
  ) {
    if (poll && requests.busy) return;
    const ticket = requests.start();
    try {
      const result = await read();
      if (requests.isLatest(ticket)) apply(result);
    } catch {
      if (requests.isLatest(ticket)) apply({ ok: false, code: "error", message: "", data: [] });
    } finally {
      requests.settle(ticket);
    }
  };
}

export function useStudyGroupList<T>() {
  const [snapshot, setSnapshot] = useState<ListState<T>>({ data: null, error: null, source: null });
  const [request] = useState(createStudyGroupListRequest);

  function load(url: string, options: LoadOptions = {}) {
    return request(
      () => studyGroupRequest<T[]>(url),
      (result) => setSnapshot((current) => studyGroupListResult(current, result, url, Boolean(options.poll || options.keepVisible))),
      options.poll
    );
  }

  function update(updateList: (current: T[]) => T[]) {
    setSnapshot((current) => {
      if (listAccessDenied(current.error)) return current;
      const data = updateList(current.data ?? []);
      if (current.data === null && !data.length) return current;
      return { ...current, data };
    });
  }

  return { ...snapshot, load, update };
}
