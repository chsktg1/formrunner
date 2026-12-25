import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile, cp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";
import { serve } from "../src/server.js";
import type { Run } from "../src/model.js";

let server: Awaited<ReturnType<typeof serve>>;
const dir = await mkdtemp(join(tmpdir(), "formrunner-"));
before(async () => {
  server = await serve(dir);
});
after(async () => {
  await server.app.close();
  await rm(dir, { recursive: true, force: true });
});
function request(path: string, body?: unknown) {
  return fetch(
    server.origin + "/api/" + path,
    body
      ? {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }
      : {},
  );
}
async function start(workflowId: string, key: string): Promise<Run> {
  const res = await request("runs", { workflowId, key });
  assert.equal(res.status, 202);
  return (await res.json()) as Run;
}
async function settle(id: string, status: Run["status"]) {
  for (let i = 0; i < 300; i++) {
    const run = (await (await request("runs/" + id)).json()) as Run;
    if (run.status !== "running") {
      assert.equal(run.status, status, JSON.stringify(run.events.at(-1)));
      return run;
    }
    await delay(50);
  }
  throw Error("Run did not settle");
}
const decide = (r: Run, decision = "approve") =>
  request("runs/" + r.id + "/decision", { index: r.cursor, decision });
test("approve across restart; duplicate starts and decisions cannot replay completed steps or submit twice", async () => {
  const run = await start("happy", "alpha");
  const paused = await settle(run.id, "waiting");
  assert.equal(paused.cursor, 7);
  assert.deepEqual(paused.events.find((e) => e.rows)?.rows, [
    ["Requester", "Casey Example"],
    ["Service", "Priority"],
  ]);
  assert.equal(
    server.store.db.prepare("SELECT * FROM receipts").get(),
    undefined,
  );
  assert.equal(
    (await request("runs", { workflowId: "validation", key: "alpha" })).status,
    409,
  );
  const port = Number(new URL(server.origin).port);
  await server.app.close();
  server = await serve(dir, port);
  assert.deepEqual(await settle(run.id, "waiting"), paused);
  const decisions = await Promise.all([decide(paused), decide(paused)]);
  assert.deepEqual(decisions.map((r) => r.status).sort(), [200, 409]);
  const done = await settle(run.id, "completed");
  assert.match(done.reference!, /^FR-[A-F0-9]{8}$/);
  assert.deepEqual(done.events.slice(0, paused.events.length), paused.events);
  assert.equal(done.events.filter((e) => e.outcome === "claimed").length, 1);
  assert.deepEqual(
    done.events.filter((e) => e.outcome === "passed").map((e) => e.index),
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  );
  assert.equal((await decide(paused)).status, 409);
  const duplicate = await request("runs", {
    workflowId: "happy",
    key: "alpha",
  });
  assert.equal(duplicate.status, 200);
  assert.deepEqual(await duplicate.json(), done);
  assert.equal(
    server.store.db.prepare("SELECT count(*) AS n FROM receipts").get()?.n,
    1,
  );
  for (const e of done.events.filter((e) =>
    ["passed", "waiting"].includes(e.outcome),
  )) {
    const png = await request("runs/" + run.id + "/artifacts/" + e.screenshot);
    assert.equal(png.headers.get("content-type"), "image/png");
    assert.ok((await png.arrayBuffer()).byteLength > 1000);
  }
});
test("rejection is terminal and does not submit", async () => {
  const paused = await settle((await start("happy", "beta")).id, "waiting");
  assert.equal((await decide(paused, "reject")).status, 200);
  await settle(paused.id, "rejected");
  assert.equal((await decide(paused)).status, 409);
  assert.equal(
    server.store.db.prepare("SELECT * FROM receipts WHERE id=?").get(paused.id),
    undefined,
  );
});
test("expected validation error passes without a receipt", async () => {
  const r = await settle((await start("validation", "empty")).id, "completed");
  assert.equal(r.reference, undefined);
  assert.equal(r.cursor, 4);
});
test("missing selector produces retrievable PNG, HTML and JSON per permitted attempt", async () => {
  for (const maxAttempts of [1, 2]) {
    const response = await request("workflows", {
      name: "Missing field",
      steps: [
        { name: "Open", action: "goto", path: "/intake" },
        {
          name: "Find missing",
          action: "fill",
          selector: "#absent",
          value: "Example",
          timeoutMs: 250,
          retry: { retryable: maxAttempts > 1, maxAttempts },
        },
      ],
    });
    assert.equal(response.status, 201);
    const { id } = (await response.json()) as { id: string };
    const r = await settle(
      (await start(id, "missing" + maxAttempts)).id,
      "failed",
    );
    const attempts = r.events.filter((e) => e.error);
    assert.equal(attempts.length, maxAttempts);
    for (const ev of attempts) {
      assert.match(ev.error!, /Selector not found: #absent/);
      const prefix = "runs/" + r.id + "/artifacts/";
      assert.match(
        await (await request(prefix + ev.html)).text(),
        /Service intake/,
      );
      assert.match(
        await (await request(prefix + ev.context)).text(),
        /#absent/,
      );
      assert.equal(
        Buffer.from(await (await request(prefix + ev.screenshot)).arrayBuffer())
          .subarray(1, 4)
          .toString(),
        "PNG",
      );
    }
  }
});
test("operator console starts a run, displays evidence and approves it", async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(15000);
    await page.goto(server.origin);
    await page.locator("#key").fill("console-test");
    await page.getByRole("button", { name: "Start run" }).click();
    await page.locator("#gate img").waitFor();
    if (process.env.CAPTURE_SAMPLE === "1") {
      await mkdir("docs", { recursive: true });
      await page.setViewportSize({ width: 1360, height: 960 });
      await page
        .locator("#gate img")
        .evaluate((img) => (img as HTMLImageElement).decode());
      await page.screenshot({ path: "docs/approval.png" });
    }
    await page.getByRole("button", { name: "Approve & resume" }).click();
    await page.locator("#detail .completed").waitFor();
    assert.match(await page.locator("#detail").innerText(), /FR-[A-F0-9]{8}/);
    if (process.env.CAPTURE_SAMPLE === "1") {
      const done = server.store.all().find((r) => r.key === "console-test")!;
      await writeFile("docs/audit.json", JSON.stringify(done, null, 2));
      await cp(join(dir, done.id), "docs/evidence", { recursive: true });
    }
  } finally {
    await browser.close();
  }
});
test("startup fails closed after a simulated crash between claim and result", async () => {
  const { run } = server.store.start("happy", "interrupted");
  run.cursor = 7;
  run.events.push({
    index: 7,
    action: "click",
    selector: "#submit",
    attempt: 1,
    at: new Date().toISOString(),
    durationMs: 0,
    outcome: "claimed",
  });
  server.store.save(run);
  await server.app.close();
  server = await serve(dir);
  const recovered = await settle(run.id, "failed");
  assert.match(recovered.events.at(-1)!.error!, /interrupted/);
  assert.equal((await decide(run)).status, 409);
  assert.deepEqual(
    await (
      await request("runs", { workflowId: "happy", key: "interrupted" })
    ).json(),
    recovered,
  );
  assert.equal(
    server.store.db.prepare("SELECT * FROM receipts WHERE id=?").get(run.id),
    undefined,
  );
});
