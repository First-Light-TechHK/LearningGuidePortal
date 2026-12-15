"use client";

import { useEffect, useState } from "react";

// The keyed LessonSession resets on a change of learner, access, course,
// lesson or locale. Within that session an RSC refresh must keep the mounted
// activity and chat available until their replacements actually resolve.
export function useLessonResource<T>(source: T | Promise<T>, unavailable?: T) {
  const [value, setValue] = useState<T | undefined>(() => isPromise(source) ? undefined : source);
  useEffect(() => {
    if (!isPromise(source)) {
      setValue(() => source);
      return;
    }
    let active = true;
    void source.then(result => {
      if (active) setValue(() => result);
    }, () => {
      if (active) setValue(() => unavailable);
    });
    return () => { active = false; };
  }, [source, unavailable]);
  return isPromise(source) ? value : source;
}

function isPromise<T>(value: T | Promise<T>): value is Promise<T> {
  return typeof (value as Promise<T> | null)?.then === "function";
}
