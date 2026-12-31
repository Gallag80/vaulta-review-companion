// Database access. On Vercel we use Postgres (DATABASE_URL / POSTGRES_URL from the Neon integration).
// Locally, with no URL set, we use PGlite (Postgres in WebAssembly) so the app runs with no setup.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
// Neon's Vercel integration may add a prefix to its variable names (e.g. STORAGE_DATABASE_URL), so accept those too.
function findDbUrl() {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  if (process.env.POSTGRES_URL) return process.env.POSTGRES_URL;
  const key = Object.keys(process.env).find((k) => /(^|_)(DATABASE_URL|POSTGRES_URL)$/.test(k) && process.env[k]);
  return key ? process.env[key] : "";
}
const DB_URL = findDbUrl();

let backendPromise = null;
let readyPromise = null;

async function backend() {
  if (backendPromise) return backendPromise;
  backendPromise = (async () => {
    if (DB_URL) {
      const pg = (await import("pg")).default;
      const pool = new pg.Pool({
        connectionString: DB_URL,
        ssl: DB_URL.includes("localhost") ? false : { rejectUnauthorized: false },
        max: 3,
      });
      return { query: (sql, params) => pool.query(sql, params), kind: "postgres" };
    }
    const { PGlite } = await import("@electric-sql/pglite");
    const dir = process.env.PGLITE_DIR || (process.env.VERCEL ? "/tmp/pglite" : path.join(ROOT, ".localdb"));
    const db = new PGlite(dir === ":memory:" ? undefined : dir);
    return { query: (sql, params) => db.query(sql, params), exec: (sql) => db.exec(sql), kind: "pglite" };
  })();
  return backendPromise;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS historical_reviews (
  case_id TEXT PRIMARY KEY, user_id TEXT, opened_at TIMESTAMPTZ, closed_at TIMESTAMPTZ,
  review_hours REAL, flag_reason TEXT, outcome TEXT
);
CREATE TABLE IF NOT EXISTS wait_ranges (
  case_type TEXT PRIMARY KEY, range_text TEXT, low_days INT, high_days INT, median_hours REAL,
  p25_hours REAL, p75_hours REAL, n INT, window_days INT, data_as_of TIMESTAMPTZ, computed_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS cases (
  id TEXT PRIMARY KEY, persona_id TEXT, tester TEXT, source_case_id TEXT, legal_name TEXT, address TEXT,
  case_type TEXT, status TEXT, opened_at TIMESTAMPTZ, created_at TIMESTAMPTZ DEFAULT now(),
  attempts INT DEFAULT 0, decided_at TIMESTAMPTZ, decision TEXT, last_card JSONB, last_card_key TEXT
);
CREATE TABLE IF NOT EXISTS uploads (
  id SERIAL PRIMARY KEY, case_id TEXT, attempt INT, sample_id TEXT, image_data TEXT, result TEXT,
  message TEXT, reviewer_note TEXT, latency_ms INT, fallback BOOLEAN DEFAULT false, submitted BOOLEAN DEFAULT false,
  send_anyway BOOLEAN DEFAULT false, marked_wrong BOOLEAN DEFAULT false, created_at TIMESTAMPTZ DEFAULT now()
);
CREATE TABLE IF NOT EXISTS events (
  id SERIAL PRIMARY KEY, ts TIMESTAMPTZ DEFAULT now(), name TEXT, case_id TEXT, props JSONB
);
CREATE TABLE IF NOT EXISTS eval_runs (
  id SERIAL PRIMARY KEY, label TEXT, started_at TIMESTAMPTZ DEFAULT now(), model TEXT
);
CREATE TABLE IF NOT EXISTS eval_results (
  id SERIAL PRIMARY KEY, run_id INT, case_no INT, passed BOOLEAN, checks JSONB, judge JSONB, output JSONB,
  guard JSONB, latency_ms INT, created_at TIMESTAMPTZ DEFAULT now()
);
ALTER TABLE eval_results ADD COLUMN IF NOT EXISTS usage JSONB;
`;

async function seedHistorical(q) {
  const { rows } = await q("SELECT count(*)::int AS n FROM historical_reviews");
  if (rows[0].n > 0) return;
  const data = JSON.parse(fs.readFileSync(path.join(ROOT, "data", "historical_reviews.json"), "utf8"));
  const batch = 250;
  for (let i = 0; i < data.rows.length; i += batch) {
    const chunk = data.rows.slice(i, i + batch);
    const params = [];
    const values = chunk.map((r, j) => {
      params.push(...r);
      const b = j * 7;
      return `($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5},$${b + 6},$${b + 7})`;
    });
    await q(
      `INSERT INTO historical_reviews (case_id,user_id,opened_at,closed_at,review_hours,flag_reason,outcome)
       VALUES ${values.join(",")} ON CONFLICT (case_id) DO NOTHING`,
      params
    );
  }
}

export async function ready() {
  if (readyPromise) return readyPromise;
  readyPromise = (async () => {
    const b = await backend();
    for (const stmt of SCHEMA.split(";").map((s) => s.trim()).filter(Boolean)) await b.query(stmt);
    await seedHistorical(b.query);
    // Privacy cleanup: keep only "Tester N" labels, drop any names typed before.
    await b.query(`UPDATE cases SET tester = 'Tester ' || substring(tester from '(\\d+)') WHERE tester IS NOT NULL AND tester !~ '^Tester \\d+$' AND tester ~ '^Sim \\d+'`);
    await b.query(`UPDATE cases SET tester = NULL WHERE tester IS NOT NULL AND tester !~ '^Tester \\d+$'`);
    await b.query(`UPDATE events SET props = props - 'tester' WHERE props ? 'tester' AND (props->>'tester') IS NOT NULL AND (props->>'tester') !~ '^Tester \\d+$'`);
    return b;
  })().catch((e) => {
    readyPromise = null;
    throw e;
  });
  return readyPromise;
}

export async function query(sql, params = []) {
  const b = await ready();
  const res = await b.query(sql, params);
  return res.rows;
}

export async function one(sql, params = []) {
  const rows = await query(sql, params);
  return rows[0] || null;
}

export async function dbKind() {
  return (await backend()).kind;
}
