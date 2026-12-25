import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import type { Store } from "./store.js";

const escape = (v: unknown) =>
  String(v)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
const page = (
  content: string,
) => `<!doctype html><html lang="en"><meta charset="utf-8"><title>Northline · Intake</title>
<link rel="stylesheet" href="/style.css"><main class="paper"><small>NORTHLINE / SANDBOX</small>${content}</main></html>`;
export function demo(app: FastifyInstance, { db }: Store) {
  app.addContentTypeParser(
    "application/x-www-form-urlencoded",
    { parseAs: "string" },
    (_, raw, done) =>
      done(null, Object.fromEntries(new URLSearchParams(String(raw)))),
  );
  app.get("/demo", (_, reply) =>
    reply.redirect("/demo/" + randomUUID() + "/intake"),
  );
  app.get("/demo/:id/intake", (req, reply) => {
    const { id } = req.params as { id: string };
    const error = (req.query as { invalid?: string }).invalid;
    return reply.type("text/html").send(
      page(`<h1>Service intake</h1>
 ${error ? '<p id="error" role="alert">Enter a requester name</p>' : ""}
 <form method="post" action="/demo/${encodeURIComponent(id)}/review">
 <label>Requester<input name="person" id="person" maxlength="80" placeholder="Synthetic name"></label>
 <label>Service<select name="plan" id="plan"><option>Standard</option><option>Priority</option></select></label>
 <button id="review">Review request</button></form>`),
    );
  });
  app.post("/demo/:id/review", (req, reply) => {
    const { id } = req.params as { id: string };
    const { person, plan } = req.body as Record<string, string>;
    if (
      !person?.trim() ||
      person.length > 80 ||
      !["Priority", "Standard"].includes(plan)
    )
      return reply.code(303).redirect("intake?invalid=1");
    db.prepare("INSERT OR IGNORE INTO drafts VALUES (?,?,?)").run(
      id,
      person,
      plan,
    );
    return reply.code(303).redirect("review");
  });
  app.get("/demo/:id/review", (req, reply) => {
    const { id } = req.params as { id: string };
    const draft = db.prepare("SELECT * FROM drafts WHERE id=?").get(id);
    if (!draft) return reply.code(404).send("No draft");
    return reply.type("text/html").send(
      page(`<h1 id="heading">Review request</h1>
 <table id="summary"><tr><th>Requester</th><td>${escape(draft.person)}</td></tr><tr><th>Service</th><td>${escape(draft.plan)}</td></tr></table>
 <form method="post" action="confirmation"><button id="submit">Submit request</button></form>`),
    );
  });
  app.post("/demo/:id/confirmation", (req, reply) => {
    const { id } = req.params as { id: string };
    if (!db.prepare("SELECT id FROM drafts WHERE id=?").get(id))
      return reply.code(409).send("Missing review");
    db.prepare("INSERT OR IGNORE INTO receipts VALUES (?,?)").run(
      id,
      "FR-" + randomUUID().slice(0, 8).toUpperCase(),
    );
    return reply.code(303).redirect("confirmation");
  });
  app.get("/demo/:id/confirmation", (req, reply) => {
    const { id } = req.params as { id: string };
    const row = db.prepare("SELECT ref FROM receipts WHERE id=?").get(id);
    if (!row) return reply.code(404).send("No receipt");
    return reply
      .type("text/html")
      .send(
        page(
          `<h1>Request received</h1><p>Reference</p><h2 id="reference">${row.ref}</h2>`,
        ),
      );
  });
}
