export const tutorStreamType = "application/x-ndjson";

export async function readTutorResponse<T>(response: Response, onDelta: (delta: string) => void): Promise<T> {
  if (!response.headers.get("Content-Type")?.startsWith(tutorStreamType)) return (await response.json()).data;
  if (!response.body) throw new Error("MISSING_TUTOR_STREAM");
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let pending = "";
  let length = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error("INCOMPLETE_TUTOR_STREAM");
      pending += decoder.decode(chunk.value, { stream: true });
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        const event = JSON.parse(line);
        if (event.done === true && event.data) return event.data;
        if (typeof event.delta !== "string" || (length += event.delta.length) > 16000)
          throw new Error("INVALID_TUTOR_STREAM");
        onDelta(event.delta);
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}
