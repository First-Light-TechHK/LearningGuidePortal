import type { LessonNode } from "@/contracts/lesson-content";

/** Forward seeks skip past nodes; normal playback includes the configured boundary. */
export function dueVideoNodes(nodes: LessonNode[], previousTime: number, currentTime: number, seen: ReadonlySet<string>, interactive: boolean) {
  if (!Number.isFinite(currentTime) || currentTime < previousTime) return [];
  return nodes.filter(node => node.active !== false && (interactive || node.type !== "exercise") && Number.isFinite(node.triggerTime) && node.triggerTime >= 0 && node.triggerTime >= previousTime && node.triggerTime <= currentTime && !seen.has(node.id)).sort((a, b) => a.triggerTime - b.triggerTime);
}

/** One ordered timeline per clip. Playback, seeks and the final media event
 * consume the same cursor. Equal times retain the author's original order. */
export class VideoExhibitQueue {
  private schedule: LessonNode[] = [];
  private cursor = 0;
  private floor = 0;
  private lastConsumed = -1;
  private presentedAt = -1;
  private group: LessonNode[] = [];
  private grouped = false;

  configure(nodes: LessonNode[], interactive: boolean, trialLimit?: number) {
    this.schedule = dueVideoNodes(nodes, 0, Number.MAX_VALUE, new Set(), interactive)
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
    this.lastConsumed = this.presentedAt = -1;
    this.group = [];
    this.grouped = false;
    this.locate();
  }

  advance(now: number) {
    if (this.grouped || !Number.isFinite(now)) return false;
    const first = this.schedule[this.cursor];
    if (!first || first.triggerTime > now) return false;
    this.presentedAt = now;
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

  /** A final timeupdate is not guaranteed. Drain points crossed since the
   * previous sample, including a rounded authored end beyond the native one. */
  finish(duration: number, authoredEnd: number | null | undefined, prompt?: LessonNode | null) {
    while (this.cursor < this.schedule.length) {
      const node = this.schedule[this.cursor++];
      if (node.triggerTime <= duration || node.triggerTime === authoredEnd) this.group.push(node);
    }
    return this.grouped || this.group.length > 0 || Boolean(prompt && (
      this.presentedAt >= duration || prompt.triggerTime === duration || prompt.triggerTime === authoredEnd
    ));
  }
}
