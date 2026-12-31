// Application logic behind the API routes.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { query, one } from "./db.js";
import {
  CASE_TYPES, MAX_ATTEMPTS, claudeViewOfCase, uploadAllowed, getRange, nextUpdate, daysWaited,
} from "./rules.js";
import {
  hasKey, statusCard, checkStatusCard, templateCard, precheck, checkPrecheck, PRECHECK_TEMPLATES, MODEL,
} from "./claude.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const PERSONAS = JSON.parse(fs.readFileSync(path.join(ROOT, "data", "personas.json"), "utf8")).personas;
export const MOCK = process.env.MOCK_CLAUDE === "1";

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export async function track(name, caseId, props = {}) {
  await query(`INSERT INTO events (name, case_id, props) VALUES ($1,$2,$3)`, [name, caseId || null, JSON.stringify(props)]);
}

export function personas() {
  // The applicant-facing list never includes the case type.
  return PERSONAS.map(({ id, first_name, age, device, city, card, quote, source_interview }) => ({
    id, first_name, age, device, city, card, quote, source_interview,
  }));
}

export function persona(id) {
  return PERSONAS.find((p) => p.id === id);
}

// Privacy: only a tester number is kept ("Tester 3"), never a name.
export function normalizeTester(t) {
  const m = String(t ?? "").match(/\d{1,2}/);
  return m ? `Tester ${Number(m[0])}` : null;
}

export async function createCase({ persona_id, tester: rawTester }) {
  const tester = normalizeTester(rawTester);
  const p = persona(persona_id);
  if (!p) throw new HttpError(400, "Unknown persona");
  const id = "VC-" + crypto.randomBytes(3).toString("hex").toUpperCase();
  // The persona has waited N days (from the pilot plan), plus a few hours so the day count is stable.
  const opened = new Date(Date.now() - p.days_waited * 86400000 - 3 * 3600000);
  await query(
    `INSERT INTO cases (id, persona_id, tester, source_case_id, legal_name, address, case_type, status, opened_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'in_review',$8)`,
    [id, p.id, tester, p.source_case_id, p.legal_name, p.address, p.case_type, opened.toISOString()]
  );
  await track("case_started", id, { persona: p.id, tester });
  return { id };
}

async function getCase(id) {
  const c = await one(`SELECT * FROM cases WHERE id = $1`, [id]);
  if (!c) throw new HttpError(404, "Case not found");
  return c;
}

function mockStatus(input) {
  return { card: { ...templateCard(input), headline: "[mock] " + templateCard(input).headline }, latency: 5 };
}

function usageProps(u) {
  return u ? { input_tokens: u.input_tokens, output_tokens: u.output_tokens, cost_usd: u.cost_usd } : {};
}

// Build the exact input that Job A receives. The case type is never part of it.
export async function statusInput(c, { rangeOverride } = {}) {
  const view = claudeViewOfCase(c.case_type);
  const range = rangeOverride !== undefined ? { range_text: rangeOverride, stale: false } : await getRange(c.case_type);
  const docSent = c.status === "doc_submitted";
  return {
    status: c.status,
    case_group: view.case_group,
    requested_document: c.status === "in_review" ? view.requested_document : null,
    show_upload: c.status === "in_review" && view.show_upload,
    range_text: range.range_text,
    days_waited: daysWaited(c.opened_at),
    next_update: ["approved", "rejected"].includes(c.status) ? "" : nextUpdate(),
    document_received: docSent,
  };
}

// Run Job A through the server guard. Used by the app and by the evals.
export async function runStatus(input) {
  let card;
  let latency = null;
  let usage = null;
  const t0 = Date.now(); // a failed or timed-out call still counts its full wait
  let fallback = false;
  let reason = null;
  let raw = null;
  let problems = [];
  try {
    if (!hasKey() && !MOCK) throw Object.assign(new Error("no API key"), { code: "no_key" });
    const r = MOCK ? mockStatus(input) : await statusCard(input);
    raw = r.card;
    latency = r.latency;
    usage = r.usage || null;
    problems = checkStatusCard(r.card, input);
    if (problems.length) {
      fallback = true;
      reason = "guard: " + problems.join("; ");
    } else card = { ...r.card, show_upload: input.show_upload && r.card.show_upload };
  } catch (e) {
    fallback = true;
    latency = Date.now() - t0;
    usage = e.usage || null;
    reason = e.code || e.name || "error";
    if (/timeout/i.test(String(e.message)) || e.name === "APIConnectionTimeoutError") reason = "timeout";
  }
  if (fallback) card = templateCard(input);
  // Rule 1 again, on the way out: the backend, not Claude, decides whether the upload ask shows.
  card.show_upload = Boolean(input.show_upload && card.show_upload);
  return { card, raw, latency, usage, fallback, reason, problems };
}

export async function getStatus(id) {
  const c = await getCase(id);
  const input = await statusInput(c);
  const key = JSON.stringify([input.status, input.range_text, input.days_waited, input.next_update]);
  let result;
  if (c.last_card && c.last_card_key === key) {
    result = { card: c.last_card, cached: true, fallback: Boolean(c.last_card._fallback) };
  } else {
    const r = await runStatus(input);
    const stored = { ...r.card, _fallback: r.fallback };
    if (!r.fallback) {
      await query(`UPDATE cases SET last_card = $1, last_card_key = $2 WHERE id = $3`, [JSON.stringify(stored), key, id]);
    }
    await track("ai_status_generated", id, { latency_ms: r.latency, fallback: r.fallback, reason: r.reason, model: MOCK ? "mock" : MODEL, ...usageProps(r.usage) });
    if (r.fallback) await track("ai_fallback_shown", id, { job: "status", reason: r.reason });
    result = { card: stored, cached: false, fallback: r.fallback };
  }
  const { _fallback, ...card } = result.card;
  await track("review_status_viewed", id, { status: c.status, days_waited: input.days_waited, cached: result.cached });
  const uploads = await query(`SELECT id, attempt, result, message, submitted, sample_id FROM uploads WHERE case_id = $1 ORDER BY id`, [id]);
  const p = persona(c.persona_id);
  return {
    case: {
      id: c.id, status: c.status, first_name: p?.first_name, days_waited: input.days_waited, attempts: c.attempts,
      max_attempts: MAX_ATTEMPTS, upload_allowed: input.show_upload, requested_document: input.requested_document,
      samples: c.status === "in_review" && input.show_upload ? p?.samples || [] : [],
    },
    card,
    ai: { fallback: result.fallback, cached: result.cached },
    uploads: uploads.map(({ id, attempt, result, message, submitted, sample_id }) => ({ id, attempt, result, message, submitted, sample_id })),
  };
}

export async function uploadStarted(id, { source } = {}) {
  const c = await getCase(id);
  if (!uploadAllowed(c.case_type)) throw new HttpError(403, "No document is needed for this review.");
  await track("doc_upload_started", id, { source: source || null, attempt: c.attempts + 1 });
  return { ok: true };
}

function parseImage(dataUrl) {
  const m = /^data:(image\/(?:jpeg|png|webp|gif));base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ""));
  if (!m) throw new HttpError(400, "Send the image as a JPEG or PNG data URL.");
  if (m[2].length > 6_000_000) throw new HttpError(413, "Image too large");
  return { mediaType: m[1], data: m[2] };
}

function mockPrecheck(sampleId) {
  const map = {
    jordan_bill_good: "ready", tyler_bill_good: "ready", denise_cert_good: "ready", maya_license_good: "ready",
    jordan_bill_dark: "cannot_read", tyler_bill_blurry: "cannot_read", maya_license_blurry: "cannot_read", denise_cert_thumb: "cannot_read",
    tyler_bill_cropped: "cannot_read", jordan_old_statement: "fix", denise_cert_partial: "fix", other_person_id: "wrong_document",
  };
  const result = map[sampleId] || "ready";
  return { check: { result, message: "[mock] " + PRECHECK_TEMPLATES[result], reviewer_note: "[mock] note" }, latency: 5 };
}

// Run Job B through the server guard. Used by the app and by the evals.
export async function runPrecheck({ image, requested_document, legal_name, address, attempt, sampleId }) {
  let check;
  let raw = null;
  let latency = null;
  let usage = null;
  const t0 = Date.now(); // a failed or timed-out call still counts its full wait
  let fallback = false;
  let reason = null;
  let problems = [];
  try {
    if (!hasKey() && !MOCK) throw Object.assign(new Error("no API key"), { code: "no_key" });
    const r = MOCK
      ? mockPrecheck(sampleId)
      : await precheck({ imageBase64: image.data, mediaType: image.mediaType, requested_document, legal_name, address, attempt });
    raw = r.check;
    latency = r.latency;
    usage = r.usage || null;
    problems = checkPrecheck(r.check);
    if (problems.length) {
      fallback = true;
      reason = "guard: " + problems.join("; ");
      const result = ["ready", "fix", "cannot_read", "wrong_document"].includes(r.check?.result) ? r.check.result : "unchecked";
      check = { result, message: PRECHECK_TEMPLATES[result], reviewer_note: r.check?.reviewer_note || "Pre-check message blocked by the server filter." };
    } else check = r.check;
  } catch (e) {
    fallback = true;
    latency = Date.now() - t0;
    usage = e.usage || null;
    reason = e.code || e.name || "error";
    check = { result: "unchecked", message: PRECHECK_TEMPLATES.unchecked, reviewer_note: "Pre-check unavailable, check by hand." };
  }
  return { check, raw, latency, usage, fallback, reason, problems };
}

export async function submitPrecheck(id, { image, sample_id }) {
  const c = await getCase(id);
  if (!uploadAllowed(c.case_type)) throw new HttpError(403, "No document is needed for this review.");
  if (c.status !== "in_review") throw new HttpError(409, "This case is not waiting for a document.");
  const img = parseImage(image);
  const attempt = c.attempts + 1;
  const view = claudeViewOfCase(c.case_type);
  const r = await runPrecheck({
    image: img, requested_document: view.requested_document, legal_name: c.legal_name, address: c.address, attempt, sampleId: sample_id,
  });
  const up = await one(
    `INSERT INTO uploads (case_id, attempt, sample_id, image_data, result, message, reviewer_note, latency_ms, fallback)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
    [id, attempt, sample_id || null, `data:${img.mediaType};base64,${img.data}`, r.check.result, r.check.message, r.check.reviewer_note, r.latency, r.fallback]
  );
  await query(`UPDATE cases SET attempts = $1 WHERE id = $2`, [attempt, id]);
  await track("doc_precheck_result", id, { result: r.check.result, attempt, latency_ms: r.latency, fallback: r.fallback, sample: sample_id || "own_photo", ...usageProps(r.usage) });
  if (r.fallback) await track("ai_fallback_shown", id, { job: "precheck", reason: r.reason });
  return {
    upload_id: up.id, result: r.check.result, message: r.check.message, attempt, max_attempts: MAX_ATTEMPTS,
    can_send: r.check.result === "ready" || r.check.result === "unchecked",
    can_send_anyway: r.check.result !== "ready" && attempt >= MAX_ATTEMPTS,
  };
}

// Rule: a document goes to the reviewer only if the pre-check said ready (or could not run),
// or after 3 tries with "send anyway", in which case the reviewer note says to check it by hand.
export async function submitDocument(id, { upload_id, send_anyway }) {
  const c = await getCase(id);
  if (c.status !== "in_review") throw new HttpError(409, "This case is not waiting for a document.");
  const up = await one(`SELECT * FROM uploads WHERE id = $1 AND case_id = $2`, [upload_id, id]);
  if (!up) throw new HttpError(404, "Upload not found");
  const ok = up.result === "ready" || up.result === "unchecked";
  if (!ok && !(send_anyway && c.attempts >= MAX_ATTEMPTS)) {
    throw new HttpError(409, `Fix the photo first, or send anyway after ${MAX_ATTEMPTS} tries.`);
  }
  const note = ok ? up.reviewer_note : `Unclear, check by hand. Sent anyway after ${c.attempts} tries. AI note: ${up.reviewer_note}`;
  await query(`UPDATE uploads SET submitted = true, send_anyway = $1, reviewer_note = $2 WHERE id = $3`, [!ok, note, up.id]);
  await query(`UPDATE cases SET status = 'doc_submitted' WHERE id = $1`, [id]);
  await track("doc_submitted", id, { upload_id: up.id, result: up.result, send_anyway: !ok, attempts: c.attempts });
  return { ok: true };
}

// ---------------- Reviewer ----------------
export async function reviewerQueue() {
  const rows = await query(
    `SELECT c.id, c.persona_id, c.tester, c.legal_name, c.case_type, c.status, c.opened_at, c.attempts, c.decision,
            (SELECT u.result FROM uploads u WHERE u.case_id = c.id AND u.submitted ORDER BY u.id DESC LIMIT 1) AS doc_result
     FROM cases c ORDER BY (c.status = 'doc_submitted') DESC, c.created_at DESC LIMIT 200`
  );
  return rows.map((r) => ({ ...r, case_label: CASE_TYPES[r.case_type]?.label || r.case_type, days_waited: daysWaited(r.opened_at) }));
}

export async function reviewerCase(id) {
  const c = await getCase(id);
  const uploads = await query(`SELECT id, attempt, sample_id, image_data, result, message, reviewer_note, submitted, send_anyway, marked_wrong, latency_ms, fallback, created_at FROM uploads WHERE case_id = $1 ORDER BY id`, [id]);
  const range = await getRange(c.case_type);
  return {
    case: { ...c, last_card: undefined, case_label: CASE_TYPES[c.case_type]?.label, days_waited: daysWaited(c.opened_at), range_text: range.range_text },
    uploads,
  };
}

export async function markWrong(uploadId, { comment }) {
  const up = await one(`SELECT * FROM uploads WHERE id = $1`, [uploadId]);
  if (!up) throw new HttpError(404, "Upload not found");
  await query(`UPDATE uploads SET marked_wrong = true WHERE id = $1`, [uploadId]);
  await track("reviewer_marked_precheck_wrong", up.case_id, { upload_id: up.id, ai_result: up.result, comment: String(comment || "").slice(0, 300) });
  return { ok: true };
}

export async function decide(id, { decision }) {
  if (!["approved", "rejected"].includes(decision)) throw new HttpError(400, "decision must be approved or rejected");
  const c = await getCase(id);
  if (["approved", "rejected"].includes(c.status)) throw new HttpError(409, "Already decided");
  await query(`UPDATE cases SET status = $1, decision = $1, decided_at = now() WHERE id = $2`, [decision, id]);
  const hours = (Date.now() - new Date(c.opened_at).getTime()) / 3600000;
  await track("review_decided", id, { decision, wait_hours: Math.round(hours * 10) / 10, had_document: c.status === "doc_submitted" });
  return { ok: true };
}

// ---------------- Analytics ----------------
export async function analytics() {
  const counts = await query(`SELECT name, count(*)::int AS n, count(DISTINCT case_id)::int AS cases FROM events GROUP BY name ORDER BY n DESC`);
  const recent = await query(`SELECT id, ts, name, case_id, props FROM events ORDER BY id DESC LIMIT 100`);
  const precheckResults = await query(`SELECT props->>'result' AS result, count(*)::int AS n FROM events WHERE name = 'doc_precheck_result' GROUP BY 1 ORDER BY n DESC`);
  const latency = await query(
    `SELECT name, round(avg((props->>'latency_ms')::numeric))::int AS avg_ms, count(*)::int AS n
     FROM events WHERE name IN ('ai_status_generated','doc_precheck_result') AND props->>'latency_ms' IS NOT NULL GROUP BY name`
  );
  const funnel = await query(
    `SELECT
       (SELECT count(*)::int FROM cases) AS cases_started,
       (SELECT count(DISTINCT case_id)::int FROM events WHERE name='review_status_viewed') AS saw_status,
       (SELECT count(DISTINCT case_id)::int FROM events WHERE name='doc_upload_started') AS started_upload,
       (SELECT count(DISTINCT case_id)::int FROM events WHERE name='doc_precheck_result' AND props->>'result'='ready') AS reached_ready,
       (SELECT count(DISTINCT case_id)::int FROM events WHERE name='doc_submitted') AS submitted,
       (SELECT count(DISTINCT case_id)::int FROM events WHERE name='review_decided') AS decided`
  );
  const ranges = await query(`SELECT * FROM wait_ranges ORDER BY case_type`);
  const ai = await query(
    `SELECT count(*) FILTER (WHERE name IN ('ai_status_generated','doc_precheck_result'))::int AS ai_calls,
            count(*) FILTER (WHERE name = 'ai_fallback_shown')::int AS fallbacks,
            count(*) FILTER (WHERE name = 'reviewer_marked_precheck_wrong')::int AS marked_wrong
     FROM events`
  );
  // Speed target: 95% of status cards within 8 s and of document checks within 15 s. Failed calls count with their full wait.
  const speed = await query(
    `SELECT name, count(*)::int AS n,
            percentile_disc(0.95) WITHIN GROUP (ORDER BY (props->>'latency_ms')::numeric)::int AS p95_ms
     FROM events WHERE name IN ('ai_status_generated','doc_precheck_result') AND props->>'latency_ms' IS NOT NULL GROUP BY name`
  );
  // Cost target: all AI calls for one applicant's case, $0.10 at most. Only cases with recorded cost are counted.
  const cost = await one(
    `SELECT count(*)::int AS cases, avg(c)::float AS avg_usd, max(c)::float AS max_usd
     FROM (SELECT case_id, sum((props->>'cost_usd')::numeric) AS c FROM events
           WHERE props->>'cost_usd' IS NOT NULL AND case_id IS NOT NULL GROUP BY case_id) t`
  );
  return { speed, cost, counts, recent, precheckResults, latency, funnel: funnel[0], ranges, ai: ai[0] };
}

export async function casesTable() {
  return query(`SELECT id, persona_id, tester, case_type, status, attempts, opened_at, created_at, decided_at, decision FROM cases ORDER BY created_at DESC LIMIT 200`);
}
