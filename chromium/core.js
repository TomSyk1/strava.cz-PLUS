"use strict";
// Sdílená logika (content script, background i nastavení). Nepoužívá žádné API prohlížeče.

const DEFAULTS = {
  photos: true,          // fotky jídel
  soups: false,          // fotky i u polévek
  hoverPreview: true,    // velký náhled při najetí myší
  ratings: true,         // palec nahoru/dolů
  statusBar: true,       // lišta se stavem ve Stravě
  credit: {
    enabled: true,       // hlídat kredit (lišta + upozornění)
    threshold: null,     // Kč; null = automaticky 5 jídel (týden)
  },
  reminder: {
    enabled: true,       // upozornit na neobjednané jídlo
    closeDaysBefore: 1,  // uzávěrka: kolik pracovních dnů před jídlem
    closeTime: "14:00",  // uzávěrka: v kolik hodin
    leadHours: 3,        // upozornit X hodin před uzávěrkou
    notBefore: "07:00",  // dřív ráno neupozorňovat
  },
  welcomeSeen: false,
};

const MAX_SNAPSHOT_AGE_MS = 4 * 24 * 3600 * 1000; // starším údajům ze Stravy už nevěříme

function deepMerge(base, extra) {
  for (const k of Object.keys(extra || {})) {
    const v = extra[k];
    if (v && typeof v === "object" && !Array.isArray(v) && base[k] && typeof base[k] === "object") {
      deepMerge(base[k], v);
    } else if (v !== undefined) {
      base[k] = v;
    }
  }
  return base;
}

function clamp(n, lo, hi, fallback) {
  n = Number(n);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : fallback;
}

function mergeSettings(stored) {
  const s = deepMerge(JSON.parse(JSON.stringify(DEFAULTS)), stored || {});
  s.reminder.closeDaysBefore = Math.round(clamp(s.reminder.closeDaysBefore, 0, 5, 1));
  s.reminder.leadHours = clamp(s.reminder.leadHours, 0.5, 48, 3);
  if (s.credit.threshold !== null) s.credit.threshold = clamp(s.credit.threshold, 1, 100000, null);
  return s;
}

// Hranice kreditu: vlastní hodnota, jinak 5 jídel; nikdy méně než cena jednoho jídla.
function effectiveThreshold(settings, mealPrice) {
  const t = settings.credit.threshold;
  if (typeof t === "number" && t > 0) return mealPrice ? Math.max(t, mealPrice) : t;
  return mealPrice ? mealPrice * 5 : null;
}

/* ---------- čas a uzávěrka ---------- */

const pad2 = (n) => String(n).padStart(2, "0");
const toISO = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;

function parseHM(s, fallback = [14, 0]) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(s || "");
  if (!m) return fallback;
  return [Math.min(23, +m[1]), Math.min(59, +m[2])];
}

function isoToDate(iso) {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(y, m - 1, d);
}

// Kdy se zavírají objednávky pro jídlo v daný den (pracovní dny, svátky neznáme).
function deadlineFor(iso, r) {
  const d = isoToDate(iso);
  for (let i = 0; i < r.closeDaysBefore; i++) {
    d.setDate(d.getDate() - 1);
    while (d.getDay() === 0 || d.getDay() === 6) d.setDate(d.getDate() - 1);
  }
  const [h, m] = parseHM(r.closeTime);
  d.setHours(h, m, 0, 0);
  return d;
}

// Kdy poslat upozornění: X hodin před uzávěrkou, ale ne dřív než "notBefore".
function reminderTime(iso, r) {
  const dl = deadlineFor(iso, r);
  let t = new Date(dl.getTime() - r.leadHours * 3600 * 1000);
  const [nh, nm] = parseHM(r.notBefore, [7, 0]);
  const nb = new Date(t);
  nb.setHours(nh, nm, 0, 0);
  if (t < nb && nb < dl) t = nb;
  return t;
}

// Dny, u kterých je teď čas připomenout objednání.
function dueReminders(snapshot, settings, now) {
  if (!settings.reminder.enabled || !snapshot || !Array.isArray(snapshot.days)) return [];
  if (now.getTime() - (snapshot.daysTs || 0) > MAX_SNAPSHOT_AGE_MS) return [];
  const out = [];
  for (const day of snapshot.days) {
    if (!day.orderable || day.ordered || !day.hasMenu) continue;
    const dl = deadlineFor(day.date, settings.reminder);
    const rt = reminderTime(day.date, settings.reminder);
    if (now >= rt && now < dl) out.push({ date: day.date, deadline: dl });
  }
  return out.sort((a, b) => a.deadline - b.deadline);
}

/* ---------- formátování ---------- */

const fmtDay = (iso) =>
  isoToDate(iso).toLocaleDateString("cs-CZ", { weekday: "short", day: "numeric", month: "numeric" });

const fmtTime = (d) => d.toLocaleTimeString("cs-CZ", { hour: "2-digit", minute: "2-digit" });

function fmtWhen(d, now = new Date()) {
  const dayDiff = Math.round((isoToDate(toISO(d)) - isoToDate(toISO(now))) / 86400000);
  if (dayDiff === 0) return `dnes v ${fmtTime(d)}`;
  if (dayDiff === 1) return `zítra v ${fmtTime(d)}`;
  return `${d.toLocaleDateString("cs-CZ", { weekday: "long" })} ${d.getDate()}. ${d.getMonth() + 1}. v ${fmtTime(d)}`;
}

const fmtMoney = (n) =>
  `${Number(n).toLocaleString("cs-CZ", { maximumFractionDigits: 2 })} Kč`;

// "352.00 Kč" / "1 352,50 Kč" -> číslo
function parseMoney(text) {
  const m = String(text).replace(/\u00a0/g, " ").match(/(-?\d[\d\s]*(?:[.,]\d{1,2})?)\s*(?:Kč|CZK)/i);
  if (!m) return null;
  const n = parseFloat(m[1].replace(/\s/g, "").replace(",", "."));
  return Number.isFinite(n) ? n : null;
}

// aria-label políčka ve Stravě je vždy česky:
//   "[Změna pole zakázána - ](Ne)objednáno - <jídlo | den DD.MM.RRRR>"
const STATE_RE = /^(Změna pole zakázána - )?(Ne)?objednáno\d*\s*-\s(.+)$/i;

function parseStateLabel(label) {
  const m = STATE_RE.exec(String(label).trim());
  if (!m) return null;
  const rest = m[3].trim();
  const dm = /^den (\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(rest);
  return {
    locked: !!m[1],
    ordered: !m[2],
    day: dm ? `${dm[3]}-${pad2(dm[2])}-${pad2(dm[1])}` : null,
    name: dm ? null : rest,
  };
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    DEFAULTS, mergeSettings, effectiveThreshold, deadlineFor, reminderTime, dueReminders,
    parseHM, toISO, isoToDate, parseMoney, parseStateLabel, fmtDay, fmtWhen, fmtMoney, MAX_SNAPSHOT_AGE_MS,
  };
}
