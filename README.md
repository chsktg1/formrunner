# formrunner

A local browser-workflow engine for service intake. Playwright fills a request, extracts the review table and stops before the irreversible action. A person inspects the evidence and decides whether to continue. The worker never asks a model what to click next.

![Live operator console at the approval boundary](docs/approval.png)

The screenshot is from the browser integration suite. The two failed runs in its history deliberately exercise missing selectors. Inspect the [completed audit](docs/audit.json), [review evidence](docs/evidence/7-gate.png) and [confirmation](docs/evidence/9-1.png) without starting a server. Filenames in the sample audit resolve under `docs/evidence/`. Its ephemeral localhost URLs are historical, not live links.

## Run locally

Use Node 22.13 or newer with npm, from the extracted `formrunner/` directory. Node 22 may emit an experimental warning for its built-in SQLite module. Dependency and browser installation require downloads; the demo itself needs no network service, account, credentials or paid API.

```sh
npm ci
npx playwright install chromium --only-shell
npm run build
npm test
npm start
```

On Linux hosts missing browser system libraries, use `npx playwright install --with-deps chromium --only-shell` instead of the install line (requires system package permissions). Open http://127.0.0.1:4310 exactly, not a different hostname. The server checks Host and Origin. Set `PORT` before starting to change the port; keep it stable across restarts. After TypeScript edits, build again before testing or starting.

### Three-minute demo

1. Select **Priority intake**, note the generated key, and start. At 7/10, open the gate screenshot and check Casey Example and Priority against the extracted table in the timeline.
2. Optionally stop with Ctrl+C while waiting, run `npm start` again on the same port and refresh. Click **Approve & resume**. The worker restores review, claims the click, submits and checks the FR- reference. The original seven passes remain in the timeline.
3. Reuse the original key for the same workflow. The server returns the prior run, not a second receipt. Start with a different key and reject to see a terminal rejection.
4. Run **Missing requester**. This is a successful negative test: the local form displays the expected validation error, and no receipt is issued.
5. To see a real failure, choose Priority intake and **New workflow**. Change the fill selector to `#absent`, give the copy a distinct name, save and start. Inspect the failed event's PNG, HTML download and JSON context. The standalone intake link opens a separate synthetic case for manual exploration.

## Design

```text
Operator UI / JSON client
          |  start, inspect, decide
          v
Fastify API  ------>  SQLite: definitions, unique keys, run documents
          |                           ^
          v                           | checkpoint each event
Playwright runner --------------------+
          |                           +--> data/<run-id>/ evidence
          v
Loopback-only Fastify demo: intake -> review -> confirmation
          |                           |
          +---- immutable draft ------+--> unique receipt per run
```

- **Contract** (`src/model.ts`): strict Zod validation and inferred discriminated unions keep the JSON and executor in sync. Unknown actions, fields, arbitrary URLs and non-ID selectors are rejected before execution.
- **Control plane** (`src/server.ts`, `public/`): the API accepts immutable workflow definitions, returns asynchronous runs and accepts decisions only for the active zero-based step. The UI polls summaries and opens evidence without executing snapshot HTML.
- **Storage** (`src/store.ts`): SQLite WAL with synchronous FULL keeps setup to one process and one local directory. A unique key prevents duplicate starts. Each run's cursor, status, checkpoint and event list share one JSON row, so a single UPDATE persists the state and event together. This favors simple inspection over high write throughput. The two bundled workflow IDs are seeded once per database.
- **Worker** (`src/runner.ts`): one shared Chromium process, isolated context per execution segment. A gate records the URL, field values and screenshot, then releases the context. Approval restores the demo via a GET and field rehydration, not by replaying completed workflow actions. The demo persists the first review draft per run so the approval refers to stable data. This is not a generic browser-session serializer.
- **Local target** (`src/demo.ts`): POST/redirect/GET avoids resubmitting on checkpoint restore. The receipt table independently enforces one receipt per case. A failed validation redirects to intake with an error.

### Execution guarantees

```text
running -> waiting -> running -> completed
              |          |
              v          v
           rejected    failed
```

Any running segment can fail. Completed, rejected and failed runs are terminal. The API synchronously checks the waiting state and index and persists the decision before handing work to the async runner. This assumes one server process per database.

**At most once, not exactly once.** A submitOnce attempt writes a durable `claimed` event before dispatch. A claimed index is ineligible for another attempt, even if no success event follows. A crash between claim and click can leave zero submissions. A crash after dispatch can leave a receipt without a recorded success. On startup, interrupted running jobs fail closed; only waiting gates are resumable. Check the local `receipts` table by run ID before deciding whether a new business request is appropriate. Never blindly generate a fresh key to recover uncertain work. A new key intentionally denotes a new operation.

Each attempt logs its start or claim, then its outcome, duration in milliseconds, timestamp, step index, action, selector where applicable, URL and evidence. The duration measures the action, not operator wait time or automatic screenshot overhead. Explicit screenshot steps can crop to an element. Capture errors are recorded separately so they do not replay a successful click. Failed actions attempt a PNG, HTML snapshot and step/event JSON under `data/<run-id>/`. Disk failures or a broken page can prevent complete capture. SQLite and filesystem writes are not one atomic transaction.

## Workflow format

JSON only. See [happy.json](examples/happy.json) for all eight actions and [validation.json](examples/validation.json) for an expected business error. A complete minimal definition:

```json
{
  "name": "Check intake",
  "steps": [
    { "name": "Open", "action": "goto", "path": "/intake" },
    {
      "name": "Check review button",
      "action": "assertText",
      "selector": "#review",
      "text": "Review request",
      "timeoutMs": 1500,
      "retry": { "retryable": true, "maxAttempts": 2 },
      "approvalRequired": false
    }
  ]
}
```

Every step needs a name and action. Defaults: 3000 ms (range 100–15000), no gate, one attempt. Up to 40 steps, starting with goto. Attempts include the first try; up to three are allowed only with explicit retry permission. Playwright's built-in waiting within one action is distinct from runner retries. Avoid retries for side effects.

| Action | Additional fields and semantics |
| --- | --- |
| goto | path: /intake, resolved under the run-specific demo base |
| fill / select | selector and value; select uses an option value |
| click | selector, optional submitOnce; #submit requires both submitOnce and approvalRequired, with retries disabled |
| assertText | selector and text; Playwright visible substring match |
| assertUrl | exact path: /intake, /review or /confirmation; query strings matter |
| screenshot | optional selector; otherwise full page |
| extractTable | selector for a table; emits rows as a string matrix |

Selectors are simple IDs such as `#person`, not arbitrary expressions. URL actions use paths rather than meaningless selectors. Each definition is validated structurally; a nonexistent ID or an impossible action order can still fail at runtime.

## HTTP contract

Run these from the project root while the server is running. Substitute the returned run ID for RUN_ID and wait for `waiting` before posting the decision. Use the returned cursor, not the one-based display number.

```sh
base=http://127.0.0.1:4310/api
curl -s "$base/workflows"
curl -s -H 'Content-Type: application/json' --data-binary @examples/validation.json "$base/workflows"
curl -s -H 'Content-Type: application/json' -d '{"workflowId":"happy","key":"case-101"}' "$base/runs"
curl -s "$base/runs"
curl -s "$base/runs/RUN_ID"
curl -s -H 'Content-Type: application/json' -d '{"decision":"approve","index":7}' "$base/runs/RUN_ID/decision"
```

- **POST /workflows** returns 201 with the new ID. **GET /workflows** returns normalized definitions. Built-in IDs: happy, validation.
- **POST /runs** returns 202 for a new run or 200 for a duplicate. Keys are global, 1–100 letters, digits, dots, underscores or hyphens. Reusing a key across workflows returns 409.
- **GET /runs** lists summaries newest first. **GET /runs/:id** returns the cursor, events, checkpoint when present, and reference when captured.
- **POST /runs/:id/decision** accepts approve or reject plus index. Stale, racing or repeated decisions return 409. Invalid definitions and malformed decision payloads return 400; missing runs return 404.
- **GET /runs/:id/artifacts/:file** serves event filenames. PNGs display inline; HTML and JSON download as plain attachments. All endpoints above are relative to `/api`.

## Verification

The sandbox had Node 20.20.2. To use native `node:sqlite` without a database daemon or compiled addon, the verification shell used:

```sh
npm install --prefix /tmp/runtime node@22
export PATH=/tmp/runtime/node_modules/.bin:$PATH
node -v
cd formrunner
npx playwright install chromium --only-shell
```

Node reported v22.24.0. The lockfile resolves Playwright 1.66.1. Its matching Chromium headless shell revision 1260 was installed instead of relying on the pre-existing 1255 cache. No fake browser or driver was used.

| Final pass | Exact command from project root | Result |
| --- | --- | --- |
| 1 | `npm run format && npm ci && npm run build && CAPTURE_SAMPLE=1 npm test` | Build passed, 10/10 passed, 0 skipped, 6.644 s test time |
| 2 | `npm run build && npm test` | Build passed, 10/10 passed, 0 skipped, 6.738 s test time |

Four unit tests cover schema restrictions, one-shot policies, transitions and persisted claims. Six integration tests cover approval across server restart with conflicting decisions, rejection, expected form validation, selector failure with one and two attempts, end-to-end operator UI approval, and simulated interrupted-claim recovery. The last seeds a persisted crash state rather than killing a browser mid-click. `CAPTURE_SAMPLE=1` refreshes the documentation evidence from the UI test. Normal tests isolate state in a temporary directory and clean it up.

## Trust boundary and limits

Synthetic data only. This project is confined to its own login-free test pages. Use automation only with ownership or explicit authorization. There is no third-party target configuration, arbitrary script step, CAPTCHA handling, bot-detection evasion or credential collection. The worker routes browser requests only to the current run's local demo and stylesheet, blocks service workers and permits a confirmation POST only during the corresponding claimed click.

This is a trusted local demonstration, not an access-control system. The local manual demo is intentionally callable without approval. The gate governs worker behavior, not all possible HTTP clients. Anyone with local access can inspect data or make a decision. Do not expose the port, use real personal data or treat the audit as tamper-proof. Evidence and SQLite are unencrypted and retained until manually removed. Stop the process before archiving or removing `data/`. The samples in docs are independent.

There is no distributed lock, queue backpressure, pagination, authenticated approver identity or automatic reconciliation. A production rollout would require operator roles, approval bound to an immutable payload and identity, data minimization, retention controls, a bounded worker queue, durable leases, immutable event storage and a target-supported idempotency contract. Prefer a supported transactional API to browser automation when available.

## Interview walkthrough

- **Why deterministic?** A fixed contract makes permitted actions, preconditions and expected results reviewable before execution. A free-form agent choosing a replacement button after a UI change might complete the wrong operation. Here a missing selector stops with reproducible evidence. Human judgment is reserved for the commitment boundary.
- **What is the hardest failure?** Show the difference between claiming a click and knowing its outcome. Explain why a duplicate run key, a step claim and target-side uniqueness solve three different problems.
- **How would you deploy this for a customer?** Start with a synthetic replay and a read-only pilot, agree on who approves and how to reconcile uncertain outcomes, then measure completion rate, duplicate receipts, time waiting for approval and diagnosis time separately. Do not conflate operator latency with browser latency.
