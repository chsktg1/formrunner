import { chromium, type Browser, type Page } from "playwright";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  allowedAttempt,
  transition,
  type Evidence,
  type Run,
  type Step,
} from "./model.js";
import type { Store } from "./store.js";

function event(
  run: Run,
  step: Step,
  outcome: Evidence["outcome"],
  attempt = 0,
): Evidence {
  return {
    index: run.cursor,
    action: step.action,
    selector: "selector" in step ? step.selector : undefined,
    at: new Date().toISOString(),
    outcome,
    attempt,
    durationMs: 0,
  };
}
function message(err: unknown) {
  return err instanceof Error ? err.message : String(err);
}

async function perform(
  page: Page,
  base: string,
  step: Step,
  ev: Evidence,
  path: string,
) {
  const timeout = step.timeoutMs;
  switch (step.action) {
    case "goto":
      await page.goto(base + step.path, { timeout });
      break;
    case "fill":
      await page.locator(step.selector).fill(step.value, { timeout });
      break;
    case "select":
      await page.locator(step.selector).selectOption(step.value, { timeout });
      break;
    case "click":
      await page.locator(step.selector).click({ timeout });
      break;
    case "assertUrl":
      await page.waitForURL(base + step.path, { timeout });
      break;
    case "assertText":
      await page
        .locator(step.selector)
        .filter({ hasText: step.text })
        .waitFor({ state: "visible", timeout });
      break;
    case "extractTable":
      ev.rows = await page.locator(step.selector).evaluate(
        (el) => {
          if (!(el instanceof HTMLTableElement)) throw Error("Expected table");
          return Array.from(el.rows, (row) =>
            Array.from(row.cells, (c) => c.innerText),
          );
        },
        undefined,
        { timeout },
      );
      break;
    case "screenshot":
      if (step.selector)
        await page.locator(step.selector).screenshot({ path, timeout });
      else await page.screenshot({ path, timeout, fullPage: true });
  }
}

export class Runner {
  private jobs = new Set<Promise<void>>();
  private browser?: Promise<Browser>;
  constructor(
    private store: Store,
    private origin: string,
  ) {}
  private record(run: Run, ev: Evidence) {
    run.events.push(ev);
    this.store.save(run);
  }
  // No implicit replay after a crash. Waiting checkpoints are safe to reopen.
  recover() {
    for (const run of this.store.all()) {
      if (run.status !== "running") continue;
      this.fail(
        run,
        "Worker interrupted; check receipts before starting a new run.",
      );
    }
  }
  private fail(run: Run, error: string) {
    const step = this.store.workflow(run.workflowId)!.steps[run.cursor];
    run.status = transition(run.status, "failed");
    this.record(run, { ...event(run, step, "failed"), error });
  }
  launch(run: Run) {
    const job = this.execute(run)
      .catch((err) => {
        if (run.status === "running") this.fail(run, message(err));
      })
      .finally(() => this.jobs.delete(job));
    this.jobs.add(job);
  }
  async close() {
    await Promise.allSettled(this.jobs);
    await (await this.browser)?.close();
  }
  decide(run: Run, approve: boolean) {
    const step = this.store.workflow(run.workflowId)!.steps[run.cursor];
    run.status = transition(run.status, approve ? "running" : "rejected");
    this.record(run, event(run, step, approve ? "approved" : "rejected"));
    if (approve) this.launch(run);
  }
  private async execute(run: Run) {
    const steps = this.store.workflow(run.workflowId)!.steps;
    const base = this.origin + "/demo/" + run.id;
    const dir = join(this.store.dir, run.id);
    await mkdir(dir, { recursive: true });
    this.browser ??= chromium.launch();
    const context = await (
      await this.browser
    ).newContext({
      serviceWorkers: "block",
      viewport: { width: 1000, height: 720 },
    });
    try {
      let permitPost = false;
      await context.route("**/*", (route) => {
        const request = route.request(),
          url = new URL(request.url());
        const allowed =
          url.origin === this.origin &&
          (url.pathname === "/style.css" || url.href.startsWith(base + "/"));
        if (!allowed) return route.abort();
        if (
          request.method() === "POST" &&
          url.pathname.endsWith("/confirmation")
        ) {
          if (!permitPost) return route.abort();
          permitPost = false;
        }
        return route.continue();
      });
      const page = await context.newPage();
      page.setDefaultTimeout(4000);
      if (run.checkpoint && run.checkpoint.url !== "about:blank") {
        const response = await page.goto(run.checkpoint.url);
        if (!response?.ok() || page.url() !== run.checkpoint.url)
          throw Error("Checkpoint no longer available");
        for (const [id, value] of Object.entries(run.checkpoint.fields)) {
          if (id === "plan") await page.locator("#plan").selectOption(value);
          else await page.locator("#person").fill(value);
        }
      }
      while (run.cursor < steps.length) {
        const step = steps[run.cursor];
        if (
          step.approvalRequired &&
          !run.events.some(
            (e) => e.index === run.cursor && e.outcome === "approved",
          )
        ) {
          const screenshot = run.cursor + "-gate.png";
          await page.screenshot({
            path: join(dir, screenshot),
            fullPage: true,
          });
          const fields = await page
            .locator("input,select")
            .evaluateAll((nodes) =>
              Object.fromEntries(
                nodes.map((el) => [el.id, (el as HTMLInputElement).value]),
              ),
            );
          run.checkpoint = { url: page.url(), fields };
          run.status = transition(run.status, "waiting");
          this.record(run, {
            ...event(run, step, "waiting"),
            url: page.url(),
            screenshot,
          });
          return;
        }
        const once = step.action === "click" && step.submitOnce;
        for (let attempt = 1; ; attempt++) {
          if (!allowedAttempt(run, step, attempt))
            throw Error("Attempt blocked by durable claim or retry policy");
          const start = performance.now();
          const ev = event(run, step, once ? "claimed" : "started", attempt);
          this.record(run, { ...ev });
          const stem = run.cursor + "-" + attempt;
          const png = stem + ".png",
            path = join(dir, png);
          permitPost = once && step.selector === "#submit";
          try {
            await perform(page, base, step, ev, path);
          } catch (err) {
            const retry = allowedAttempt(run, step, attempt + 1);
            ev.outcome = retry ? "retry" : "failed";
            ev.url = page.url();
            ev.durationMs = Math.round(performance.now() - start);
            const missing =
              ev.selector &&
              !(await page
                .locator(ev.selector)
                .count()
                .catch(() => 1));
            ev.error =
              (missing ? "Selector not found: " + ev.selector + " · " : "") +
              message(err);
            try {
              await page.screenshot({ path, fullPage: true });
              ev.screenshot = png;
              await writeFile(join(dir, stem + ".html"), await page.content());
              ev.html = stem + ".html";
              ev.context = stem + ".json";
              await writeFile(
                join(dir, ev.context),
                JSON.stringify({ runId: run.id, step, event: ev }, null, 2),
              );
            } catch (capture) {
              ev.captureError = message(capture);
            }
            if (!retry) run.status = transition(run.status, "failed");
            this.record(run, ev);
            if (!retry) return;
            continue;
          } finally {
            permitPost = false;
          }
          ev.durationMs = Math.round(performance.now() - start);
          ev.outcome = "passed";
          ev.url = page.url();
          // Evidence collection never retries an already successful action.
          try {
            if (step.action !== "screenshot")
              await page.screenshot({ path, fullPage: true });
            ev.screenshot = png;
            if (page.url() === base + "/confirmation")
              run.reference = await page.locator("#reference").innerText();
          } catch (err) {
            ev.captureError = message(err);
          }
          run.cursor++;
          delete run.checkpoint;
          if (run.cursor === steps.length)
            run.status = transition(run.status, "completed");
          this.record(run, ev);
          break;
        }
      }
    } finally {
      await context.close();
    }
  }
}
