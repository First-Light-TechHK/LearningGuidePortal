"use client";

import { useEffect, useState } from "react";

// The keyed LessonSession resets on a change of learner, access, course,
// lesson or locale. Within that session an RSC refresh must keep the mounted
// activity and chat available until their replacements actually resolve.
export function useLessonResource<T>(source: T | Promise<T>, unavailable?: T, retainPrevious = true) {
  const [state, setState] = useState<{ source: T | Promise<T>; value: T | undefined }>(() => ({
    source, value: isPromise(source) ? undefined : source,
  }));
  useEffect(() => {
    if (!isPromise(source)) {
      setState(previous => previous.source === source ? previous : { source, value: source });
      return;
    }
    let active = true;
    void source.then(result => {
      if (active) setState({ source, value: result });
    }, () => {
      if (active) setState({ source, value: unavailable });
    });
    return () => { active = false; };
  }, [source, unavailable]);
  return isPromise(source) ? (retainPrevious || state.source === source ? state.value : undefined) : source;
}

function isPromise<T>(value: T | Promise<T>): value is Promise<T> {
  return typeof (value as Promise<T> | null)?.then === "function";
}
