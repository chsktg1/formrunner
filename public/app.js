const $ = (s) => document.querySelector(s);
const el = (tag, text, cls) => {
  const n = document.createElement(tag);
  if (text != null) n.textContent = text;
  if (cls) n.className = cls;
  return n;
};
async function api(path, body) {
  const res = await fetch(
    "/api/" + path,
    body
      ? {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }
      : {},
  );
  const data = await res.json();
  if (!res.ok) throw Error(data.error);
  return data;
}
let flows = [],
  chosen = "",
  last = "",
  generation = 0;
const key = () => ($("#key").value = "case-" + crypto.randomUUID().slice(0, 8));
const report = (e) => ($("#notice").textContent = e.message);
const flow = (id) => flows.find((w) => w.id === id);
async function load() {
  const previous = $("#flow").value;
  flows = await api("workflows");
  $("#flow").replaceChildren(...flows.map((w) => new Option(w.name, w.id)));
  if (previous) $("#flow").value = previous;
}
function preview(url) {
  const a = el("a"),
    img = el("img");
  a.href = img.src = url;
  a.target = "_blank";
  a.rel = "noopener";
  img.alt = "Open screenshot";
  a.append(img);
  return a;
}
function detail(run) {
  const root = $("#detail"),
    w = flow(run.workflowId),
    path = "runs/" + run.id;
  const prefix = "/api/" + path + "/artifacts/";
  const title = el("div", null, "line");
  title.append(el("h2", w.name), el("span", run.status, "tag " + run.status));
  root.replaceChildren(
    title,
    el(
      "code",
      run.key + " / " + run.cursor + " of " + w.steps.length + " steps",
    ),
  );
  if (run.reference) root.append(el("h2", run.reference));
  if (run.status === "waiting") {
    const gate = el("div");
    gate.id = "gate";
    const definition = el("details");
    definition.append(
      el("summary", "Inspect proposed action"),
      el("pre", JSON.stringify(w.steps[run.cursor], null, 2)),
    );
    gate.append(
      el("b", "Approval required: " + w.steps[run.cursor].name),
      definition,
      preview(prefix + run.events.at(-1).screenshot),
    );
    for (const decision of ["approve", "reject"]) {
      const b = el(
        "button",
        decision === "approve" ? "Approve & resume" : "Reject",
        decision === "reject" ? "alt" : "",
      );
      b.onclick = async () => {
        try {
          await api(path + "/decision", { decision, index: run.cursor });
          await refresh();
        } catch (e) {
          report(e);
        }
      };
      gate.append(b);
    }
    root.append(gate);
  }
  for (const e of run.events) {
    const card = el("article"),
      line = el("div", null, "line");
    line.append(
      el("b", e.index + 1 + ". " + w.steps[e.index].name),
      el("span", e.outcome, "tag " + e.outcome),
    );
    card.append(
      line,
      el(
        "code",
        [
          e.action,
          e.selector,
          e.attempt ? "attempt " + e.attempt : null,
          e.durationMs + " ms",
          new Date(e.at).toLocaleTimeString(),
        ]
          .filter(Boolean)
          .join(" · "),
      ),
    );
    if (e.rows)
      card.append(el("pre", e.rows.map((r) => r.join(": ")).join("\n")));
    if (e.error || e.captureError)
      card.append(
        el("pre", [e.error, e.captureError].filter(Boolean).join("\n")),
      );
    if (e.screenshot) card.append(preview(prefix + e.screenshot));
    for (const file of [e.html, e.context].filter(Boolean)) {
      const a = el("a", file);
      a.href = prefix + file;
      card.append(a);
    }
    const raw = el("details");
    raw.append(
      el("summary", "Event data"),
      el("pre", JSON.stringify(e, null, 2)),
    );
    card.append(raw);
    root.append(card);
  }
}
async function refresh() {
  const token = ++generation;
  const runs = await api("runs");
  if (runs.some((r) => !flow(r.workflowId))) await load();
  if (token !== generation) return;
  chosen ||= runs[0]?.id;
  const signature = chosen + JSON.stringify(runs);
  if (signature === last) return;
  const run = chosen ? await api("runs/" + chosen) : null;
  if (token !== generation) return;
  last = signature;
  $("#history").replaceChildren(
    ...runs.map((r) => {
      const b = el(
        "button",
        flow(r.workflowId).name,
        r.id === chosen ? "active" : "",
      );
      const row = el("div", null, "line");
      row.append(el("code", r.key), el("span", r.status, "tag " + r.status));
      b.append(row);
      b.onclick = () => {
        chosen = r.id;
        refresh().catch(report);
      };
      return b;
    }),
  );
  if (run) detail(run);
  else
    $("#detail").replaceChildren(
      el("h2", "No runs yet"),
      el(
        "p",
        "Start Priority intake to review a synthetic request before submission.",
      ),
    );
}
$("#launch").onsubmit = async (e) => {
  e.preventDefault();
  $("#notice").textContent = "";
  try {
    const run = await api("runs", {
      workflowId: $("#flow").value,
      key: $("#key").value,
    });
    chosen = run.id;
    key();
    await refresh();
  } catch (e) {
    report(e);
  }
};
$("#create").onclick = () => {
  const { name, steps } = flow($("#flow").value);
  $("#json").value = JSON.stringify({ name: name + " copy", steps }, null, 2);
  $("#problem").textContent = "";
  $("dialog").showModal();
};
$("#cancel").onclick = () => $("dialog").close();
$("#editor").onsubmit = async (e) => {
  e.preventDefault();
  try {
    const { id } = await api("workflows", JSON.parse($("#json").value));
    await load();
    $("#flow").value = id;
    $("dialog").close();
  } catch (e) {
    $("#problem").textContent = e.message;
  }
};
key();
load()
  .then(refresh)
  .then(() => setInterval(() => refresh().catch(report), 1000))
  .catch(report);
