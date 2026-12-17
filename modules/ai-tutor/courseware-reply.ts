import { coursewareInputs, type CoursewareReference, type CoursewareSuggestion, type CoursewareValues } from "@/contracts/courseware";

const OPEN = "<courseware>";
const CLOSE = "</courseware>";

export async function* parseCoursewareReply(
  source: AsyncGenerator<string>,
  candidates: CoursewareReference[],
  active?: { instanceId: string; reference: CoursewareReference },
): AsyncGenerator<{ delta: string } | { reference: CoursewareReference; inputs: CoursewareValues } | { suggestion: CoursewareSuggestion }> {
  let pending = "";
  let control = false;
  let selected = false;
  for await (const delta of source) {
    pending += delta;
    while (pending) {
      if (!control) {
        const start = pending.indexOf(OPEN);
        if (start !== -1) {
          if (start) yield { delta: pending.slice(0, start) };
          pending = pending.slice(start + OPEN.length);
          control = true;
          continue;
        }
        let suffix = Math.min(pending.length, OPEN.length - 1);
        while (suffix && !OPEN.startsWith(pending.slice(-suffix))) suffix--;
        const end = pending.length - suffix;
        if (end) yield { delta: pending.slice(0, end) };
        pending = pending.slice(end);
        break;
      }
      const end = pending.indexOf(CLOSE);
      if (end === -1) {
        if (pending.length > 2500) pending = pending.slice(-CLOSE.length);
        break;
      }
      const raw = pending.slice(0, end);
      pending = pending.slice(end + CLOSE.length);
      control = false;
      if (selected || raw.length > 2500) continue;
      try {
        const value = JSON.parse(raw) as { referenceId?: unknown; targetInstanceId?: unknown; inputs?: unknown } | null;
        if (active && active.instanceId === value?.targetInstanceId) {
          const inputs = coursewareInputs(active.reference, value.inputs);
          if (inputs && Object.keys(inputs).length) {
            selected = true;
            yield { suggestion: { instanceId: active.instanceId, inputs } };
          }
          continue;
        }
        const reference = candidates.find((item) => item.id === value?.referenceId);
        const inputs = reference && coursewareInputs(reference, value?.inputs ?? {});
        if (reference && inputs) {
          selected = true;
          yield { reference, inputs };
        }
      } catch {
        // A malformed recommendation has no effect on the text answer.
      }
    }
  }
  if (!control && pending) yield { delta: pending };
}
