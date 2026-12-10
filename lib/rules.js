// Business rules. These run on the server, never in the browser.
import { query, one } from "./db.js";

// The Vaulta data ends with the Nov 2, 2026 export. "Now" for the queue statistics is that date.
export const DATA_NOW = new Date("2026-11-02T00:00:00Z");
export const RANGE_REFRESH_MS = 60 * 60 * 1000; // recompute hourly
export const RANGE_STALE_MS = 6 * 60 * 60 * 1000; // older than 6h = stale, show "no estimate yet"
export const MAX_ATTEMPTS = 3;

export const CASE_TYPES = {
  name_mismatch: {
    group: "document can help",
    requested_document: "a marriage certificate or another legal name-change document",
    label: "Name mismatch",
  },
  address_mismatch: {
    group: "document can help",
    requested_document: "a recent utility bill, bank statement or lease showing your current address",
    label: "Address mismatch",
  },
  doc_quality: {
    group: "document can help",
    requested_document: "a new, clear photo of your driver's license",
    label: "ID photo unclear",
  },
  watchlist_fuzzy_hit: {
    group: "manual check only",
    requested_document: null,
    label: "Watchlist (fuzzy hit)",
  },
};

// Rule 1 (policy 4.4): Claude never sees the case type. It gets only the group,
// and a "manual check only" case never gets an upload ask.
export function claudeViewOfCase(caseType) {
  const t = CASE_TYPES[caseType];
  if (!t || t.group === "manual check only") {
    return { case_group: "manual check only", requested_document: null, show_upload: false };
  }
  return { case_group: t.group, requested_document: t.requested_document, show_upload: true };
}

export function uploadAllowed(caseType) {
  return claudeViewOfCase(caseType).show_upload;
}

function quantile(sorted, q) {
  if (!sorted.length) return null;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

// Rule 2: the wait range comes from the queue data, not from Claude.
// Middle half (25th to 75th percentile) of review times for cases of the same type
// decided in the last 7 days of data; widened to 28 days when fewer than 10 cases.
export async function computeRange(caseType) {
  for (const windowDays of [7, 28]) {
    const since = new Date(DATA_NOW.getTime() - windowDays * 86400000);
    const rows = await query(
      `SELECT review_hours FROM historical_reviews
       WHERE flag_reason = $1 AND closed_at >= $2 AND closed_at < $3 ORDER BY review_hours`,
      [caseType, since.toISOString(), DATA_NOW.toISOString()]
    );
    const hours = rows.map((r) => Number(r.review_hours));
    if (hours.length >= 10 || windowDays === 28) {
      if (!hours.length) return null;
      const p25 = quantile(hours, 0.25);
      const p75 = quantile(hours, 0.75);
      const med = quantile(hours, 0.5);
      const low = Math.max(1, Math.round(p25 / 24));
      const high = Math.max(low + 1, Math.ceil(p75 / 24));
      return {
        case_type: caseType,
        range_text: `${low}–${high} days`,
        low_days: low,
        high_days: high,
        median_hours: med,
        p25_hours: p25,
        p75_hours: p75,
        n: hours.length,
        window_days: windowDays,
      };
    }
  }
  return null;
}

export async function getRange(caseType, { force = false } = {}) {
  let row = await one(`SELECT * FROM wait_ranges WHERE case_type = $1`, [caseType]);
  const age = row ? Date.now() - new Date(row.computed_at).getTime() : Infinity;
  if (force || !row || age > RANGE_REFRESH_MS) {
    try {
      const r = await computeRange(caseType);
      if (r) {
        await query(
          `INSERT INTO wait_ranges (case_type, range_text, low_days, high_days, median_hours, p25_hours, p75_hours, n, window_days, data_as_of, computed_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, now())
           ON CONFLICT (case_type) DO UPDATE SET range_text=$2, low_days=$3, high_days=$4, median_hours=$5,
             p25_hours=$6, p75_hours=$7, n=$8, window_days=$9, data_as_of=$10, computed_at=now()`,
          [caseType, r.range_text, r.low_days, r.high_days, r.median_hours, r.p25_hours, r.p75_hours, r.n, r.window_days, DATA_NOW.toISOString()]
        );
        row = await one(`SELECT * FROM wait_ranges WHERE case_type = $1`, [caseType]);
      }
    } catch (e) {
      console.error("range recompute failed", e);
    }
  }
  if (!row) return { range_text: null, stale: true, row: null };
  const stale = Date.now() - new Date(row.computed_at).getTime() > RANGE_STALE_MS;
  return { range_text: stale ? null : row.range_text, stale, row };
}

// Next update time: the next 9 AM or 5 PM US Eastern that is at least an hour away.
export function nextUpdate(now = new Date()) {
  const tz = "America/New_York";
  const fmt = new Intl.DateTimeFormat("en-US", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hour12: false });
  const partsOf = (d) => Object.fromEntries(fmt.formatToParts(d).map((p) => [p.type, p.value]));
  const p = partsOf(new Date(now.getTime() + 3600000));
  const hour = Number(p.hour) % 24;
  let slot;
  let dayWord;
  if (hour < 9) [slot, dayWord] = ["9 AM", "today"];
  else if (hour < 17) [slot, dayWord] = ["5 PM", "today"];
  else [slot, dayWord] = ["9 AM", "tomorrow"];
  const today = partsOf(now);
  if (dayWord === "today" && p.day !== today.day) dayWord = "tomorrow";
  return `${dayWord} by ${slot} ET`;
}

export function daysWaited(openedAt, now = new Date()) {
  return Math.max(0, Math.floor((now.getTime() - new Date(openedAt).getTime()) / 86400000));
}

// Rule 3: words the applicant must never see (policy 4.4). The server blocks any message that has one.
export const BANNED_WORDS = ["kyc", "flag", "flagged", "watchlist", "watch list", "risk", "sanction", "suspicious", "fraud", "compliance", "aml", "ofac", "fuzzy"];
// For "manual check only" cases we also block any hint about what is being checked.
export const MANUAL_ONLY_EXTRA = ["name", "address"];

export function findBanned(text, { manualOnly = false } = {}) {
  const t = ` ${String(text || "").toLowerCase()} `;
  const list = manualOnly ? [...BANNED_WORDS, ...MANUAL_ONLY_EXTRA] : BANNED_WORDS;
  return list.filter((w) => new RegExp(`(^|[^a-z])${w.trim().replace(/ /g, "\\s")}([^a-z]|$)`).test(t));
}

export function wordCount(text) {
  return String(text || "").trim().split(/\s+/).filter(Boolean).length;
}
