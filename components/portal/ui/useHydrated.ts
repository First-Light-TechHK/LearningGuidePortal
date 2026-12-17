"use client";

import { useSyncExternalStore } from "react";

const subscribe = () => () => {};
const onClient = () => true;
const onServer = () => false;

// Controlled fields must not accept input before React can observe changes.
// Client-only navigation is already interactive on the first render.
export function useHydrated() {
  return useSyncExternalStore(subscribe, onClient, onServer);
}
