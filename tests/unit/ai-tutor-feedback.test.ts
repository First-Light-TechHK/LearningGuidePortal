import assert from "node:assert/strict";
import { test } from "node:test";
import { feedbackCommand, selectedFeedbackTurns, selectFeedbackTurns } from "../../modules/tutor-feedback/feedback";

const messages = Array.from({ length: 11 }, (_, i) => [
  { role: "user" as const, id: `q-${i}`, content: "Same question" },
  { role: "assistant" as const, id: `a-${i}`, content: "Same answer" },
]).flat();

test("range uses stable answer IDs and can end before the latest reply", () => {
  assert.deepEqual(selectFeedbackTurns(messages, "a-1", "a-3")?.map(({ answer }) => answer.id), ["a-1", "a-2", "a-3"]);
  assert.equal(selectFeedbackTurns(messages, "a-3", "a-3")?.length, 1);
  assert.equal(selectFeedbackTurns(messages, "a-0", "a-10"), null);
  assert.equal(selectFeedbackTurns(messages, "a-1", "a-10")?.length, 10);
  assert.equal(selectFeedbackTurns(messages, "a-3", "a-2"), null);
  assert.equal(selectFeedbackTurns(messages, "q-2", "a-3"), null);
  assert.equal(selectFeedbackTurns(messages.filter(({ id }) => id !== "q-2"), "a-1", "a-3"), null);
  assert.equal(selectFeedbackTurns(messages, "a-1", "different-retry-id"), null);
});

test("selection orders whole pairs by stored IDs without collecting intervening answers", () => {
  assert.deepEqual(selectedFeedbackTurns(messages, ["a-10", "a-0"])?.map(({question,answer})=>[question.id,answer.id]),
    [["q-0","a-0"],["q-10","a-10"]]);
  for (const invalid of [[], ["a-1","a-1"],["q-1"],["a-1","stale"],Array.from({length:11},(_,i)=>`a-${i}`)]) {
    assert.equal(selectedFeedbackTurns(messages, invalid), null);
  }
  assert.equal(selectedFeedbackTurns(messages.slice(1), ["a-0"]), null);
});

test("composer matches only standalone feedback commands", () => {
  assert.equal(feedbackCommand(" [feedback:on] "), "on");
  assert.equal(feedbackCommand("[feedback:off]"), "off");
  assert.equal(feedbackCommand("Explain [feedback:on]"), null);
  assert.equal(feedbackCommand("[feedback:on]\n[feedback:off]"), null);
});
