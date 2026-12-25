import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Run, Workflow } from "./model.js";

export class Store {
  readonly db: DatabaseSync;
  constructor(readonly dir: string) {
    mkdirSync(dir, { recursive: true });
    this.db = new DatabaseSync(join(dir, "runs.sqlite"));
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
 CREATE TABLE IF NOT EXISTS workflows(id TEXT PRIMARY KEY, body TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY, run_key TEXT UNIQUE, body TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS drafts(id TEXT PRIMARY KEY, person TEXT, plan TEXT);
 CREATE TABLE IF NOT EXISTS receipts(id TEXT PRIMARY KEY, ref TEXT UNIQUE);`);
  }
  add(w: Workflow, id: string = randomUUID()) {
    this.db
      .prepare("INSERT OR IGNORE INTO workflows VALUES (?,?)")
      .run(id, JSON.stringify(w));
    return id;
  }
  workflows() {
    return this.db
      .prepare("SELECT * FROM workflows")
      .all()
      .map((r) => ({
        id: String(r.id),
        ...(JSON.parse(String(r.body)) as Workflow),
      }));
  }
  workflow(id: string): Workflow | undefined {
    const row = this.db
      .prepare("SELECT body FROM workflows WHERE id=?")
      .get(id);
    return row && JSON.parse(String(row.body));
  }
  start(workflowId: string, key: string) {
    const run: Run = {
      id: randomUUID(),
      workflowId,
      key,
      status: "running",
      cursor: 0,
      createdAt: new Date().toISOString(),
      events: [],
    };
    const created = !!this.db
      .prepare("INSERT OR IGNORE INTO runs VALUES (?,?,?)")
      .run(run.id, key, JSON.stringify(run)).changes;
    const row = this.db
      .prepare("SELECT body FROM runs WHERE run_key=?")
      .get(key)!;
    return { created, run: JSON.parse(String(row.body)) as Run };
  }
  save(run: Run) {
    this.db
      .prepare("UPDATE runs SET body=? WHERE id=?")
      .run(JSON.stringify(run), run.id);
  }
  get(id: string): Run | undefined {
    const row = this.db.prepare("SELECT body FROM runs WHERE id=?").get(id);
    return row && JSON.parse(String(row.body));
  }
  all(): Run[] {
    return this.db
      .prepare("SELECT body FROM runs ORDER BY rowid DESC")
      .all()
      .map((r) => JSON.parse(String(r.body)));
  }
}
