import Fastify from "fastify";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { Store } from "./store.js";
import { workflowSchema } from "./model.js";
import { Runner } from "./runner.js";
import { demo } from "./demo.js";

export async function serve(dir: string, port = 0) {
  const app = Fastify({ bodyLimit: 65536 });
  const store = new Store(dir);
  for (const id of ["happy", "validation"]) {
    store.add(
      workflowSchema.parse(
        JSON.parse(readFileSync("examples/" + id + ".json", "utf8")),
      ),
      id,
    );
  }
  let runner: Runner;
  let origin: string;
  app.addHook("onRequest", async (req, reply) => {
    reply
      .header("X-Content-Type-Options", "nosniff")
      .header("Cache-Control", "no-store");
    reply.header(
      "Content-Security-Policy",
      "default-src 'self'; frame-ancestors 'none'; form-action 'self'; object-src 'none'; base-uri 'none'",
    );
    if (
      "http://" + req.headers.host !== origin ||
      (req.headers.origin && req.headers.origin !== origin)
    )
      return reply.code(403).send({ error: "Local requests only" });
  });
  demo(app, store);
  for (const [file, type] of [
    ["index.html", "text/html"],
    ["style.css", "text/css"],
    ["app.js", "text/javascript"],
  ]) {
    const data = readFileSync("public/" + file);
    app.get(file === "index.html" ? "/" : "/" + file, (_, reply) =>
      reply.type(type).send(data),
    );
  }
  app.get("/api/workflows", async () => store.workflows());
  app.post("/api/workflows", async (req, reply) => {
    const parsed = workflowSchema.safeParse(req.body);
    if (!parsed.success)
      return reply.code(400).send({ error: z.prettifyError(parsed.error) });
    return reply.code(201).send({ id: store.add(parsed.data) });
  });
  app.get("/api/runs", async () =>
    store.all().map(({ id, key, workflowId, status, cursor, createdAt }) => ({
      id,
      key,
      workflowId,
      status,
      cursor,
      createdAt,
    })),
  );
  app.post("/api/runs", async (req, reply) => {
    const parsed = z
      .strictObject({
        workflowId: z.string(),
        key: z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/),
      })
      .safeParse(req.body);
    if (!parsed.success)
      return reply
        .code(400)
        .send({ error: "Provide workflowId and a valid run key" });
    const { workflowId, key } = parsed.data;
    if (!store.workflow(workflowId))
      return reply.code(404).send({ error: "Unknown workflow" });
    const { run, created } = store.start(workflowId, key);
    if (run.workflowId !== workflowId)
      return reply.code(409).send({ error: "Key belongs to another workflow" });
    if (created) runner.launch(run);
    return reply.code(created ? 202 : 200).send(run);
  });
  app.get<{ Params: { id: string } }>(
    "/api/runs/:id",
    async (req, reply) =>
      store.get(req.params.id) ??
      reply.code(404).send({ error: "Unknown run" }),
  );
  app.post<{ Params: { id: string } }>(
    "/api/runs/:id/decision",
    async (req, reply) => {
      const parsed = z
        .strictObject({
          index: z.number().int(),
          decision: z.enum(["approve", "reject"]),
        })
        .safeParse(req.body);
      if (!parsed.success)
        return reply
          .code(400)
          .send({ error: "Provide gate index and decision" });
      const run = store.get(req.params.id);
      if (!run) return reply.code(404).send({ error: "Unknown run" });
      // Read, check and persist synchronously before another request can intervene.
      if (run.status !== "waiting" || run.cursor !== parsed.data.index)
        return reply.code(409).send({ error: "Gate is not active" });
      runner.decide(run, parsed.data.decision === "approve");
      return run;
    },
  );
  app.get<{ Params: { id: string; file: string } }>(
    "/api/runs/:id/artifacts/:file",
    async (req, reply) => {
      const { id, file } = req.params;
      if (!store.get(id) || !/^\d+-(gate|\d+)\.(png|html|json)$/.test(file))
        return reply.code(404).send();
      try {
        const bytes = readFileSync(join(dir, id, file));
        if (!file.endsWith(".png"))
          reply.header(
            "Content-Disposition",
            'attachment; filename="' + file + '"',
          );
        return reply
          .type(file.endsWith(".png") ? "image/png" : "text/plain")
          .send(bytes);
      } catch {
        return reply.code(404).send();
      }
    },
  );
  app.addHook("onClose", async () => {
    await runner.close();
    store.db.close();
  });
  origin = await app.listen({ host: "127.0.0.1", port });
  runner = new Runner(store, origin);
  runner.recover();
  return { app, origin, store };
}
