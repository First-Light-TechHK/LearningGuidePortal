export const feedbackReasons = ["incorrect", "irrelevant", "unclear", "sources", "other"] as const;
export const maxFeedbackTurns = 10;

type Message = { id?: string; role: "user" | "assistant"; content: string };

/** Resolve by persisted order, never by a client-supplied range or message text. */
export function selectedFeedbackTurns<T extends Message>(messages: T[], answerIds: string[]) {
  const ids = new Set(answerIds);
  if (!ids.size || ids.size !== answerIds.length || ids.size > maxFeedbackTurns) return null;
  const turns: Array<{ question: T; answer: T }> = [];
  for (const [index, answer] of messages.entries()) {
    if (!answer.id || !ids.has(answer.id)) continue;
    const question = messages[index - 1];
    if (answer.role !== "assistant" || question?.role !== "user" ||
        !question.content.trim() || !answer.content.trim()) return null;
    turns.push({ question, answer });
  }
  return turns.length === ids.size && new Set(turns.map(turn => turn.answer.id)).size === ids.size ? turns : null;
}

export function selectFeedbackTurns<T extends Message>(messages: T[], startId: string, endId: string) {
  if (!startId || !endId) return null;
  const start = messages.findIndex((message) => message.role === "assistant" && message.id === startId);
  const end = messages.findIndex((message) => message.role === "assistant" && message.id === endId);
  if (start < 1 || end < start || (end - start) % 2 !== 0 || (end - start) / 2 >= maxFeedbackTurns) return null;
  const turns: Array<{ question: T; answer: T }> = [];
  for (let index = start; index <= end; index += 2) {
    const question = messages[index - 1];
    const answer = messages[index];
    if (question.role !== "user" || answer.role !== "assistant" || !answer.id || !question.content.trim() || !answer.content.trim()) return null;
    turns.push({ question, answer });
  }
  return turns;
}

export function feedbackCommand(input: string) {
  const text = input.trim();
  if (text === "[feedback:on]") return "on";
  if (text === "[feedback:off]") return "off";
  return null;
}
