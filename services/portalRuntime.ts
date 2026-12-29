// Shared by the launcher preload, Next instrumentation and separately
// bundled route handlers in this JS runtime. No process-local job queue.
export type PortalRuntime = {
  ready?: boolean;
  draining: boolean;
  startJobs?: () => void;
  wakeGroup?: (kind: "moves" | "mail") => void;
  stop?: (deadline: number) => void;
  drain?: (deadline?: number) => Promise<void>;
  stops?: Set<() => void | Promise<void>>;
  closePools?: Set<() => Promise<void>>;
};

export function portalRuntime() {
  return (globalThis as typeof globalThis & { __lgAssessmentShutdown?: PortalRuntime }).__lgAssessmentShutdown;
}

export function onPortalStop(stop: () => void | Promise<void>) {
  const runtime = portalRuntime();
  if (!runtime) return;
  if (runtime.draining) void stop();
  else (runtime.stops ??= new Set()).add(stop);
}

export function wakeGroupOwner(kind: "moves" | "mail") {
  if (portalRuntime()?.draining) return;
  if (process.env.PORTAL_HTTP_PROCESSES === "2" && process.env.PORTAL_HTTP_SLOT === "1" && process.connected) {
    process.send?.(kind === "moves" ? "lg:moves" : "lg:mail", () => {});
  }
}

export function backgroundInterval(callback: () => void, interval: number) {
  const timer = setInterval(callback, interval);
  onPortalStop(() => clearInterval(timer));
  return timer;
}
