import test from "node:test";
import assert from "node:assert/strict";
import {
  allowedAttempt,
  transition,
  workflowSchema,
  type Run,
} from "../src/model.js";

const open = { action: "goto", name: "Open", path: "/intake" };
const parse = (...steps: unknown[]) =>
  workflowSchema.safeParse({ name: "Test", steps });
test("restrict routes, selectors, fields and timeouts", () => {
  assert.ok(parse(open).success);
  for (const invalid of [
    { ...open, path: "https://example.invalid" },
    { ...open, script: "noop" },
    { ...open, timeoutMs: 0 },
  ]) {
    assert.equal(parse(invalid).success, false);
  }
  assert.equal(
    parse(open, { action: "click", name: "Bad", selector: "button" }).success,
    false,
  );
  assert.equal(parse().success, false);
});
test("submit requires a gate, claim and no retries", () => {
  const click = {
    name: "Send",
    action: "click",
    selector: "#submit",
    approvalRequired: true,
    submitOnce: true,
  };
  assert.ok(parse(open, click).success);
  for (const change of [
    { approvalRequired: false },
    { submitOnce: false },
    { retry: { retryable: true, maxAttempts: 2 } },
  ]) {
    assert.equal(parse(open, { ...click, ...change }).success, false);
  }
});
test("illegal transitions and terminal restarts are blocked", () => {
  assert.equal(transition("running", "waiting"), "waiting");
  assert.equal(transition("waiting", "running"), "running");
  assert.equal(transition("waiting", "rejected"), "rejected");
  assert.throws(() => transition("waiting", "completed"));
  for (const status of ["failed", "rejected", "completed"] as const)
    assert.throws(() => transition(status, "running"));
});
test("a persisted claim blocks even the first attempt after recovery", () => {
  const run: Run = {
    id: "test",
    key: "key",
    workflowId: "happy",
    status: "running",
    cursor: 1,
    createdAt: "now",
    events: [],
  };
  const step = workflowSchema.parse({
    name: "Test",
    steps: [
      open,
      {
        name: "Submit",
        action: "click",
        selector: "#submit",
        approvalRequired: true,
        submitOnce: true,
      },
    ],
  }).steps[1];
  assert.ok(allowedAttempt(run, step, 1));
  assert.ok(!allowedAttempt(run, step, 2));
  run.events.push({
    index: 1,
    action: "click",
    attempt: 1,
    outcome: "claimed",
    at: "now",
    durationMs: 0,
  });
  assert.ok(!allowedAttempt(JSON.parse(JSON.stringify(run)), step, 1));
});
