import { z } from "zod";

const short = z.string().trim().min(1).max(100);
const common = {
  name: short,
  timeoutMs: z.number().int().min(100).max(15000).default(3000),
  retry: z
    .strictObject({
      retryable: z.boolean(),
      maxAttempts: z.number().int().min(1).max(3),
    })
    .default({ retryable: false, maxAttempts: 1 }),
  approvalRequired: z.boolean().default(false),
};
const selector = z.string().regex(/^#[a-zA-Z][a-zA-Z0-9_-]{0,63}$/);
const element = { ...common, selector };
const value = z.string().max(200);
export const workflowSchema = z
  .strictObject({
    name: short,
    steps: z
      .array(
        z.discriminatedUnion("action", [
          z.strictObject({
            ...common,
            action: z.literal("goto"),
            path: z.literal("/intake"),
          }),
          z.strictObject({ ...element, action: z.literal("fill"), value }),
          z.strictObject({ ...element, action: z.literal("select"), value }),
          z.strictObject({
            ...element,
            action: z.literal("click"),
            submitOnce: z.boolean().default(false),
          }),
          z.strictObject({
            ...element,
            action: z.literal("assertText"),
            text: short,
          }),
          z.strictObject({
            ...common,
            action: z.literal("assertUrl"),
            path: z.enum(["/intake", "/review", "/confirmation"]),
          }),
          z.strictObject({
            ...common,
            action: z.literal("screenshot"),
            selector: selector.optional(),
          }),
          z.strictObject({ ...element, action: z.literal("extractTable") }),
        ]),
      )
      .min(1)
      .max(40),
  })
  .superRefine(({ steps }, ctx) => {
    steps.forEach((s, i) => {
      const fail = (message: string) =>
        ctx.addIssue({ code: "custom", path: ["steps", i], message });
      if (!i && s.action !== "goto") fail("Begin with goto");
      if (!s.retry.retryable && s.retry.maxAttempts !== 1)
        fail("Retries require retryable: true");
      if (s.action === "click") {
        if (s.selector === "#submit" && (!s.submitOnce || !s.approvalRequired))
          fail("Final submission requires approval and submitOnce");
        if (s.submitOnce && (s.retry.retryable || s.retry.maxAttempts !== 1))
          fail("A one-shot click cannot retry");
      }
    });
  });
export type Workflow = z.infer<typeof workflowSchema>;
export type Step = Workflow["steps"][number];
export type Status =
  "running" | "waiting" | "rejected" | "failed" | "completed";
const transitions: Record<Status, Status[]> = {
  running: ["waiting", "failed", "completed"],
  waiting: ["running", "rejected"],
  failed: [],
  rejected: [],
  completed: [],
};
export function transition(from: Status, to: Status): Status {
  if (!transitions[from].includes(to))
    throw new Error("Illegal transition: " + from + " -> " + to);
  return to;
}
export type Evidence = {
  index: number;
  attempt: number;
  action: Step["action"];
  selector?: string;
  at: string;
  outcome:
    | "started"
    | "claimed"
    | "passed"
    | "retry"
    | "failed"
    | "waiting"
    | "approved"
    | "rejected";
  durationMs: number;
  screenshot?: string;
  html?: string;
  context?: string;
  error?: string;
  rows?: string[][];
  url?: string;
  captureError?: string;
};
export type Run = {
  id: string;
  workflowId: string;
  key: string;
  createdAt: string;
  status: Status;
  cursor: number;
  events: Evidence[];
  checkpoint?: { url: string; fields: Record<string, string> };
  reference?: string;
};
export function allowedAttempt(run: Run, step: Step, attempt: number) {
  if (run.events.some((e) => e.index === run.cursor && e.outcome === "claimed"))
    return false;
  return (
    attempt === 1 || (step.retry.retryable && attempt <= step.retry.maxAttempts)
  );
}
