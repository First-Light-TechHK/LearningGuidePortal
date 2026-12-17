import type { LessonNode } from "@/contracts/lesson-content";

/** Resolve the active window using clip-local media time. Existing records have a 15-second window. */
export function videoExhibitAt(nodes: LessonNode[], time: number, interactive: boolean, duration?: number): LessonNode | null {
  if (!Number.isFinite(time) || time < 0) return null;
  return nodes.find(node => {
    const end = node.triggerEndTime ?? node.triggerTime + 15;
    return node.active !== false && (interactive || node.type !== "exercise") &&
      Number.isFinite(node.triggerTime) && node.triggerTime >= 0 &&
      time >= node.triggerTime && time < Math.min(end, duration !== undefined && Number.isFinite(duration) ? duration : Infinity);
  }) ?? null;
}

/** Forward seeks skip past nodes; normal playback includes the configured boundary. */
export function dueVideoNodes(nodes: LessonNode[], previousTime: number, currentTime: number, seen: ReadonlySet<string>, interactive: boolean) {
  if (!Number.isFinite(currentTime) || currentTime < previousTime) return [];
  return nodes.filter(node => node.active !== false && (interactive || node.type !== "exercise") && Number.isFinite(node.triggerTime) && node.triggerTime >= 0 && node.triggerTime >= previousTime && node.triggerTime <= currentTime && !seen.has(node.id)).sort((a, b) => a.triggerTime - b.triggerTime);
}

/** One ordered timeline per clip. Playback, seeks and the final media event
 * consume the same cursor. Equal times retain the author's original order. */
export class VideoExerciseQueue {
  private schedule: LessonNode[] = [];
  private cursor = 0;
  private floor = 0;
  private lastConsumed = -1;
  private group: LessonNode[] = [];
  private grouped = false;

  configure(nodes: LessonNode[], interactive: boolean, trialLimit?: number) {
    this.schedule = dueVideoNodes(nodes.filter(node => node.type === "exercise"), 0, Number.MAX_VALUE, new Set(), interactive)
      .filter(node => trialLimit === undefined || node.triggerTime < trialLimit);
    this.locate();
  }

  private locate() {
    this.cursor = 0;
    while (this.cursor < this.schedule.length) {
      const time = this.schedule[this.cursor].triggerTime;
      if (time >= this.floor && time > this.lastConsumed) break;
      this.cursor++;
    }
  }

  seek(position: number, tolerance = 0) {
    this.floor = Math.max(0, position - tolerance);
    this.lastConsumed = -1;
    this.group = [];
    this.grouped = false;
    this.locate();
  }

  advance(now: number) {
    if (this.grouped || !Number.isFinite(now)) return false;
    const first = this.schedule[this.cursor];
    if (!first || first.triggerTime > now) return false;
    this.lastConsumed = first.triggerTime;
    do {
      this.group.push(this.schedule[this.cursor++]);
    } while (this.schedule[this.cursor]?.triggerTime === this.lastConsumed);
    this.grouped = this.group.length > 1;
    return true;
  }

  next() {
    const next = this.group.shift();
    if (!next) this.grouped = false;
    return next;
  }

  /** Drain exercises crossed since the last timeupdate at the end of the clip. */
  finish(duration: number, authoredEnd: number | null | undefined) {
    while (this.cursor < this.schedule.length) {
      const node = this.schedule[this.cursor++];
      if (node.triggerTime <= duration || node.triggerTime === authoredEnd) this.group.push(node);
    }
    return this.group.length > 0;
  }
}
