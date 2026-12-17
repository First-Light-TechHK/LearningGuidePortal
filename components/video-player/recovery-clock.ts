// All times on the media timeline are in seconds. The adapter owns wall-clock
// timers and executes effects only after confirming the current playback facts.
const delaysMs = [500, 1_000, 2_000, 4_000, 8_000, 16_000, 30_000] as const;
const stallWindowMs = 20_000;
const stableSeconds = 2;

export type RecoveryClock = Readonly<{
  position: number;
  advanced: number;
  played: boolean;
  failures: number;
  stalls: number;
}>;

type ClockEvent =
  | { kind: "sample"; position: number; advancing: boolean }
  | { kind: "rebase"; position: number }
  | { kind: "retry-error" | "retry-stall" | "reset" };

export function initialClock(position: number): RecoveryClock {
  return { position, advanced: 0, played: false, failures: 0, stalls: 0 };
}

export function errorDelay(clock: RecoveryClock): number | undefined {
  return delaysMs[clock.failures];
}

export function stallDelay(clock: RecoveryClock): number {
  return stallWindowMs + delaysMs[clock.stalls];
}

export function stablePlayback(clock: RecoveryClock): boolean {
  return clock.advanced >= stableSeconds;
}

export function updateClock(clock: RecoveryClock, event: ClockEvent): RecoveryClock {
  switch (event.kind) {
    case "reset":
      return { ...clock, failures: 0, stalls: 0 };
    case "retry-error":
      return { ...clock, failures: Math.min(clock.failures + 1, delaysMs.length) };
    case "retry-stall":
      return { ...clock, stalls: Math.min(clock.stalls + 1, delaysMs.length - 1) };
    case "rebase":
      return { ...clock, position: event.position, advanced: 0 };
    case "sample": {
      const delta = event.position - clock.position;
      const advanced = event.advancing && Number.isFinite(delta) && delta >= 0 ? clock.advanced + delta : 0;
      const next = { ...clock, position: event.position, advanced };
      if (!stablePlayback(next) || delta <= 0) return next;
      return { ...next, played: true, failures: 0, stalls: 0 };
    }
  }
}
