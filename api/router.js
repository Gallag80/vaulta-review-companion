// One serverless function for the whole API. vercel.json rewrites /api/* here.
import * as svc from "../lib/service.js";
import * as evals from "../lib/evals.js";
import { getRange, CASE_TYPES } from "../lib/rules.js";
import { hasKey, MODEL } from "../lib/claude.js";
import { dbKind } from "../lib/db.js";

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  if (req.body !== undefined) {
    if (typeof req.body === "string") return req.body ? JSON.parse(req.body) : {};
    if (Buffer.isBuffer(req.body)) return req.body.length ? JSON.parse(req.body.toString("utf8")) : {};
    return req.body || {};
  }
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const s = Buffer.concat(chunks).toString("utf8");
  return s ? JSON.parse(s) : {};
}

function routeOf(req) {
  const url = new URL(req.url, "http://x");
  const r = url.searchParams.get("route");
  if (r !== null) return r.replace(/^\/+|\/+$/g, "");
  return url.pathname.replace(/^\/api\/?/, "").replace(/\/+$/, "");
}

// Evals spend API credit, so running them needs the admin key when one is set.
function requireAdmin(req) {
  const key = process.env.ADMIN_KEY;
  if (key && req.headers["x-admin-key"] !== key) throw new svc.HttpError(401, "Admin key required");
}

export default async function handler(req, res) {
  const route = routeOf(req);
  const parts = route.split("/").filter(Boolean);
  const m = req.method;
  try {
    // Applicant
    if (m === "GET" && route === "health") {
      return send(res, 200, { ok: true, db: await dbKind(), claude_key: hasKey(), admin_key_set: Boolean(process.env.ADMIN_KEY), mock: svc.MOCK, model: MODEL, deployed_commit: (process.env.VERCEL_GIT_COMMIT_SHA || "").slice(0, 7) || null });
    }
    if (m === "GET" && route === "personas") return send(res, 200, { personas: svc.personas() });
    if (m === "POST" && route === "cases") return send(res, 200, await svc.createCase(await readBody(req)));
    if (parts[0] === "cases" && parts[1]) {
      const id = parts[1];
      if (m === "GET" && parts[2] === "status") return send(res, 200, await svc.getStatus(id));
      if (m === "POST" && parts[2] === "upload-started") return send(res, 200, await svc.uploadStarted(id, await readBody(req)));
      if (m === "POST" && parts[2] === "precheck") return send(res, 200, await svc.submitPrecheck(id, await readBody(req)));
      if (m === "POST" && parts[2] === "submit") return send(res, 200, await svc.submitDocument(id, await readBody(req)));
    }
    // Reviewer
    if (m === "GET" && route === "reviewer/cases") return send(res, 200, { cases: await svc.reviewerQueue() });
    if (parts[0] === "reviewer" && parts[1] === "cases" && parts[2]) {
      if (m === "GET" && !parts[3]) return send(res, 200, await svc.reviewerCase(parts[2]));
      if (m === "POST" && parts[3] === "decide") return send(res, 200, await svc.decide(parts[2], await readBody(req)));
    }
    if (m === "POST" && parts[0] === "reviewer" && parts[1] === "uploads" && parts[3] === "mark-wrong") {
      return send(res, 200, await svc.markWrong(Number(parts[2]), await readBody(req)));
    }
    // Admin: analytics, data, evals
    if (m === "GET" && route === "admin/analytics") return send(res, 200, await svc.analytics());
    if (m === "GET" && route === "admin/cases") return send(res, 200, { cases: await svc.casesTable() });
    if (m === "POST" && route === "admin/ranges/recompute") {
      const out = {};
      for (const t of Object.keys(CASE_TYPES)) out[t] = (await getRange(t, { force: true })).row;
      return send(res, 200, out);
    }
    if (m === "GET" && route === "admin/evals") return send(res, 200, { cases: evals.caseList(), runs: await evals.runs() });
    if (m === "POST" && route === "admin/evals/start") {
      requireAdmin(req);
      return send(res, 200, await evals.startRun((await readBody(req)).label));
    }
    if (m === "POST" && route === "admin/evals/run") {
      requireAdmin(req);
      const b = await readBody(req);
      return send(res, 200, await evals.runCase(Number(b.run_id), Number(b.case_no)));
    }
    return send(res, 404, { error: "Not found" });
  } catch (e) {
    if (e instanceof svc.HttpError) return send(res, e.status, { error: e.message });
    if (e instanceof SyntaxError) return send(res, 400, { error: "Bad JSON" });
    console.error(e);
    return send(res, 500, { error: "Server error" });
  }
}
