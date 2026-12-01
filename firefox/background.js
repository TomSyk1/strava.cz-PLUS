"use strict";

// Firefox: `browser` (promises), Chrome: `chrome` (v MV3 taky promises)
const api = globalThis.browser ?? globalThis.chrome;

const CONFIG = {
  querySuffix: " recept",
  querySuffixExclude: " -bistro -site:rohlik.cz -site:kosik.cz -site:itesco.cz -site:kaloricketabulky.cz",     // přidá se do dotazu -> fotky z receptů místo náhodných věcí
  strictRelevance: true,      // true = radši žádná fotka než špatná
  maxCandidates: 8,           // kolik alternativních fotek si pamatovat (šipky v lightboxu)
  cacheTtlMs: 30 * 24 * 3600 * 1000,
  negativeTtlMs: 24 * 3600 * 1000,
  fetchTimeoutMs: 8000,
  cacheVersion: 3,
  maxCacheEntries: 600,
  debug: false,
};

const log = (...a) => CONFIG.debug && console.log("[SFP]", ...a);

/* ---------- text helpers ---------- */

const norm = (s) =>
  String(s).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");

// "Vepřová pečeně, knedlíky" -> ["vepro","pecen","knedl"] (první 4-5 písmen = hrubý stem pro češtinu)
function tokens(query) {
  const words = norm(query).split(/[^a-z0-9]+/).filter((w) => w.length >= 4);
  return [...new Set(words.map((w) => w.slice(0, 5)))];
}

function decodeEntities(s) {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

// Balená/hotová jídla, e-shopy, rozvozy, kalorické databáze -> ne fotky pro náš účel
const BLOCK_TERMS =
  /\b(bistro|cook ?(&|a|and)? ?chill|hotov\w* jidl\w*|polotovar\w*|e-?shop|rohlik\w*|kosik\w*|tesco|albert|kaufland|lidl|billa|penny|globus|makro|foodora|damejidlo|wolt|bolt ?food|krabickov\w*|jidlonosic\w*|obedy domu|rozvoz\w*|nutricni hodnot\w*|kalorick\w*|fatsecret|myfitnesspal|mrazen\w*|zbozi|heureka|alza)\b/;
const BLOCK_DOMAINS = [
  "rohlik.cz", "kosik.cz", "mujkosik", "itesco.cz", "tesco.", "albert.cz", "kaufland.", "lidl.",
  "billa.cz", "penny.cz", "globus.cz", "makro.cz", "foodora.", "damejidlo.cz", "wolt.com",
  "boltfood", "fatsecret", "kaloricketabulky.cz", "myfitnesspal", "cibulebistro", "cibule-bistro",
].filter((d) => /^[a-z0-9.\-]+$/.test(d));
const RECIPE_HINT = /recept|vareni|kucha|labuznik|vareni\.cz|toprecepty/;

// URL vypadá jako produktová stránka obchodu
const PRODUCT_URL =
  /\/(produkt|produkty|product|products|zbozi|eshop|e-shop|shop|obchod|kosik|potraviny)\/|[?&](product|sku)=/;

function hostOf(u) {
  try {
    return new URL(u).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

const BANNED_KEY = "sfp:banned";

async function getBanned() {
  const o = await api.storage.local.get(BANNED_KEY);
  return o[BANNED_KEY] || { images: [], domains: [] };
}

function isBannedBy(c, b) {
  if (!b) return false;
  if (b.images.includes(c.full)) return true;
  const hosts = [hostOf(c.page), hostOf(c.full)].filter(Boolean);
  return b.domains.some((d) => hosts.some((h) => h === d || h.endsWith("." + d)));
}

function isBlocked(c, banned) {
  if (isBannedBy(c, banned)) return true;
  if (PRODUCT_URL.test((c.page || "").toLowerCase())) return true;
  const hay = norm(`${c.title} ${c.page} ${c.full}`);
  if (BLOCK_TERMS.test(norm(c.title))) return true;
  return BLOCK_DOMAINS.some((d) => hay.includes(d));
}

function score(c, toks) {
  const hay = norm(`${c.title} ${c.page}`);
  let n = 0;
  for (const t of toks) if (hay.includes(t)) n++;
  return n;
}

function rank(list, toks, banned) {
  const need = toks.length >= 3 ? 2 : 1;
  const scored = list
    .filter((c) => !isBlocked(c, banned))
    .map((c, i) => ({
      c,
      i,
      s: score(c, toks),
      b: RECIPE_HINT.test(norm(c.page)) ? 1 : 0,
    }));
  let keep = scored.filter((x) => x.s >= need);
  if (!keep.length && !CONFIG.strictRelevance) keep = scored.slice(0, 3);
  keep.sort((a, b) => b.s + b.b - (a.s + a.b) || a.i - b.i);
  return keep.map((x) => x.c);
}

function cleanList(list) {
  const seen = new Set();
  const out = [];
  for (const c of list) {
    if (!c || !c.thumb || !c.full) continue;
    if (!c.thumb.startsWith("https://") || !c.full.startsWith("https://")) continue;
    if (seen.has(c.full)) continue;
    seen.add(c.full);
    out.push({
      thumb: c.thumb,
      full: c.full,
      title: String(c.title || "").slice(0, 200),
      page: String(c.page || "").startsWith("https://") ? String(c.page).slice(0, 500) : "",
    });
  }
  return out;
}

/* ---------- network ---------- */

async function fetchWithTimeout(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), CONFIG.fetchTimeoutMs);
  try {
    const r = await fetch(url, { credentials: "omit", signal: ctrl.signal });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r;
  } finally {
    clearTimeout(timer);
  }
}

// Bing Images – nejlepší pro češtinu, thumbnaily jsou na bing CDN (spolehlivě se načtou)
function parseBing(html) {
  const out = [];
  const re = /\sm="(\{[^"]*\})"/g;
  let m;
  while ((m = re.exec(html))) {
    try {
      const j = JSON.parse(decodeEntities(m[1]));
      if (j.murl && j.turl) {
        out.push({
          thumb: j.turl,
          full: j.murl,
          title: String(j.t || "").replace(/[\ue000\ue001]/g, ""),
          page: j.purl || "",
        });
      }
    } catch {
      /* ignoruj rozbitý záznam */
    }
  }
  return out;
}

async function searchBing(dish, q) {
  const url =
    "https://www.bing.com/images/search?q=" + encodeURIComponent(q) +
    "&form=HDRSC2&first=1&adlt=strict&setlang=cs&cc=CZ";
  const html = await (await fetchWithTimeout(url)).text();
  return parseBing(html);
}

async function searchDDG(dish, q) {
  const base = "https://duckduckgo.com/";
  const enc = encodeURIComponent(q);
  const html = await (await fetchWithTimeout(`${base}?q=${enc}&iax=images&ia=images&kl=cz-cs`)).text();
  const vqd = html.match(/vqd=["']?([\d-]+)/)?.[1];
  if (!vqd) return [];
  const json = await (
    await fetchWithTimeout(`${base}i.js?l=cz-cs&o=json&q=${enc}&vqd=${vqd}&f=,,,,,&p=1`)
  ).json();
  return (json.results || []).map((r) => ({
    thumb: r.thumbnail || r.image,
    full: r.image,
    title: r.title || "",
    page: r.url || "",
  }));
}

// Wikimedia Commons – oficiální API, poslední záchrana
async function searchCommons(dish) {
  const url =
    "https://commons.wikimedia.org/w/api.php?action=query&format=json&origin=*" +
    "&generator=search&gsrnamespace=6&gsrlimit=10&prop=imageinfo&iiprop=url&iiurlwidth=640" +
    "&gsrsearch=" + encodeURIComponent("filetype:bitmap " + dish);
  const j = await (await fetchWithTimeout(url)).json();
  return Object.values(j.query?.pages || {}).map((p) => ({
    thumb: p.imageinfo?.[0]?.thumburl,
    full: p.imageinfo?.[0]?.url,
    title: String(p.title || "").replace(/^File:/, ""),
    page: "",
  }));
}

const ENGINES = [
  ["bing", searchBing],
  ["duckduckgo", searchDDG],
  ["commons", searchCommons],
];

async function findImages(dish) {
  const toks = tokens(dish);
  const banned = await getBanned();
  const q = dish + CONFIG.querySuffix + CONFIG.querySuffixExclude;
  for (const [name, fn] of ENGINES) {
    try {
      const raw = cleanList(await fn(dish, q));
      const ranked = rank(raw, toks, banned);
      log(name, `"${q}"`, raw.length, "->", ranked.length);
      if (ranked.length) return ranked.slice(0, CONFIG.maxCandidates);
    } catch (e) {
      console.warn("[SFP]", name, "selhal:", e && e.message ? e.message : e);
    }
  }
  return [];
}

/* ---------- cache (storage.local, přežije restart event page) ---------- */

const keyOf = (q) => "v2:" + norm(q).replace(/\s+/g, " ").trim();

async function getEntry(q) {
  const k = keyOf(q);
  const o = await api.storage.local.get(k);
  return o[k];
}

async function putEntry(q, entry) {
  await api.storage.local.set({ [keyOf(q)]: entry });
  if (Math.random() < 0.05) prune().catch(() => {});
}

async function prune() {
  const all = await api.storage.local.get(null);
  const keys = Object.keys(all).filter((k) => k.startsWith("v2:"));
  if (keys.length <= CONFIG.maxCacheEntries) return;
  keys.sort((a, b) => (all[a].ts || 0) - (all[b].ts || 0));
  await api.storage.local.remove(keys.slice(0, keys.length - CONFIG.maxCacheEntries));
}

const inflight = new Map();

async function lookup(query) {
  const k = keyOf(query);
  const old = await getEntry(query);
  const now = Date.now();
  if (old && old.v === CONFIG.cacheVersion) {
    const ttl = old.items.length ? CONFIG.cacheTtlMs : CONFIG.negativeTtlMs;
    if (now - old.ts < ttl) return old;
  }
  if (inflight.has(k)) return inflight.get(k);
  const p = (async () => {
    const items = await findImages(query);
    const entry = { v: CONFIG.cacheVersion, ts: now, items, pick: 0, hidden: !!old?.hidden };
    await putEntry(query, entry);
    return entry;
  })().finally(() => inflight.delete(k));
  inflight.set(k, p);
  return p;
}

async function handle(msg) {
  switch (msg.action) {
    case "lookup": {
      const e = await lookup(msg.query);
      return { items: e.items, pick: e.pick || 0, hidden: !!e.hidden };
    }
    case "setPick": {
      const e = await getEntry(msg.query);
      if (e) await putEntry(msg.query, { ...e, pick: Number(msg.pick) | 0 });
      return { ok: true };
    }
    case "hide": {
      const e = (await getEntry(msg.query)) || { v: CONFIG.cacheVersion, ts: Date.now(), items: [], pick: 0 };
      await putEntry(msg.query, { ...e, hidden: !!msg.hidden });
      return { ok: true };
    }
    case "ban": {
      const b = await getBanned();
      if (msg.scope === "domain") {
        const h = hostOf(msg.page) || hostOf(msg.full);
        if (h && !b.domains.includes(h)) b.domains.push(h);
      } else if (msg.full && !b.images.includes(msg.full)) {
        b.images.push(msg.full);
      }
      b.images = b.images.slice(-1000);
      b.domains = b.domains.slice(-300);
      await api.storage.local.set({ [BANNED_KEY]: b });
      // vyčisti už uložené výsledky u všech jídel
      const all = await api.storage.local.get(null);
      const upd = {};
      for (const [k, e] of Object.entries(all)) {
        if (!k.startsWith("v2:") || !e || !Array.isArray(e.items)) continue;
        const items = e.items.filter((c) => !isBannedBy(c, b));
        if (items.length !== e.items.length) upd[k] = { ...e, items, pick: 0 };
      }
      if (Object.keys(upd).length) await api.storage.local.set(upd);
      return { ok: true };
    }
    default:
      return { error: "unknown action" };
  }
}

/* ---------- stav ze Stravy, kredit a upozornění ---------- */

const isNum = (x) => typeof x === "number" && Number.isFinite(x);

function sanitizeDays(days) {
  return days
    .filter((d) => d && /^\d{4}-\d{2}-\d{2}$/.test(d.date))
    .slice(0, 60)
    .map((d) => ({
      date: d.date,
      ordered: !!d.ordered,
      orderable: !!d.orderable,
      hasMenu: !!d.hasMenu,
    }));
}

async function saveSnapshot(s) {
  const old = (await api.storage.local.get("snapshot")).snapshot || {};
  const now = Date.now();
  const next = { ...old };
  if (isNum(s.balance)) {
    next.balance = s.balance;
    next.balanceTs = now;
  }
  if (isNum(s.mealPrice) && s.mealPrice > 0) next.mealPrice = s.mealPrice;
  if (Array.isArray(s.days)) {
    next.days = sanitizeDays(s.days);
    next.daysTs = now;
  }
  next.ts = now;
  await api.storage.local.set({ snapshot: next });
  await check();
}

async function loadAll() {
  const o = await api.storage.local.get(["settings", "snapshot", "notified"]);
  return {
    settings: mergeSettings(o.settings),
    snapshot: o.snapshot || null,
    notified: o.notified || { rem: {}, credit: "" },
  };
}

async function notify(id, title, message) {
  try {
    await api.notifications.create(id, {
      type: "basic",
      iconUrl: api.runtime.getURL("icon-96.png"),
      title,
      message,
    });
  } catch (e) {
    console.warn("[SFP] notifikace selhala:", e && e.message ? e.message : e);
  }
}

async function check() {
  const { settings, snapshot, notified } = await loadAll();
  if (!snapshot) return;
  const now = new Date();
  const todayISO = toISO(now);
  let changed = false;

  // 1) neobjednaná jídla před uzávěrkou
  const due = dueReminders(snapshot, settings, now).filter((d) => !notified.rem[d.date]);
  if (due.length) {
    const first = due[0].deadline;
    const days = due.map((d) => fmtDay(d.date)).join(", ");
    const msg =
      due.length === 1
        ? `${fmtDay(due[0].date)} nemáš objednáno. Objednávky se zavírají ${fmtWhen(first, now)}.`
        : `Neobjednáno: ${days}. Nejdřív se zavírá ${fmtWhen(first, now)}.`;
    await notify("sfp-reminder", "Neobjednaný oběd 🍽️", msg);
    for (const d of due) notified.rem[d.date] = now.getTime();
    changed = true;
  }
  for (const k of Object.keys(notified.rem)) {
    if (k < toISO(new Date(now.getTime() - 45 * 86400000))) {
      delete notified.rem[k];
      changed = true;
    }
  }

  // 2) nízký kredit (max 1× denně, ne před "notBefore")
  const [nh, nm] = parseHM(settings.reminder.notBefore, [7, 0]);
  const quiet = now < new Date(new Date(now).setHours(nh, nm, 0, 0));
  const fresh = now.getTime() - (snapshot.balanceTs || snapshot.ts || 0) <= MAX_SNAPSHOT_AGE_MS;
  if (settings.credit.enabled && fresh && isNum(snapshot.balance)) {
    const th = effectiveThreshold(settings, snapshot.mealPrice);
    if (th != null && snapshot.balance < th) {
      if (notified.credit !== todayISO && !quiet) {
        const meals = snapshot.mealPrice ? Math.floor(snapshot.balance / snapshot.mealPrice) : null;
        await notify(
          "sfp-credit",
          "Nízký kredit 💳",
          `Na účtu máš ${fmtMoney(snapshot.balance)}` +
            (meals != null ? ` (≈ ${meals} ${meals === 1 ? "oběd" : meals >= 2 && meals <= 4 ? "obědy" : "obědů"})` : "") +
            `, limit je ${fmtMoney(th)}. Dobij si kredit.`
        );
        notified.credit = todayISO;
        changed = true;
      }
    } else if (notified.credit) {
      notified.credit = "";
      changed = true;
    }
  }

  if (changed) await api.storage.local.set({ notified });
}

/* ---------- zprávy z content scriptu a nastavení ---------- */

const IMAGE_ACTIONS = ["lookup", "setPick", "hide", "ban"];

if (api && api.runtime) {
  api.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || typeof msg.action !== "string") return;
    let job;
    if (IMAGE_ACTIONS.includes(msg.action)) {
      if (typeof msg.query !== "string" || msg.query.length > 200) return;
      job = handle(msg);
    } else if (msg.action === "snapshot" && msg.snapshot && typeof msg.snapshot === "object") {
      job = saveSnapshot(msg.snapshot).then(() => ({ ok: true }));
    } else if (msg.action === "openSettings") {
      job = Promise.resolve(api.runtime.openOptionsPage()).then(() => ({ ok: true }));
    } else if (msg.action === "testNotification") {
      job = notify(
        "sfp-test",
        "Upozornění fungují ✅",
        "Takhle budou vypadat upozornění ze Strava Food Previews."
      ).then(() => ({ ok: true }));
    } else {
      return;
    }
    job.then(sendResponse).catch((e) => sendResponse({ items: [], error: String(e) }));
    return true; // odpověď přijde asynchronně
  });

  api.notifications.onClicked.addListener((id) => {
    api.tabs.create({ url: "https://app.strava.cz/" });
    api.notifications.clear(id);
  });

  api.alarms.onAlarm.addListener((a) => {
    if (a.name === "sfp-check") check().catch((e) => console.warn("[SFP]", e));
  });

  api.alarms.get("sfp-check").then((a) => {
    if (!a) api.alarms.create("sfp-check", { periodInMinutes: 15, delayInMinutes: 1 });
  });

  api.runtime.onInstalled.addListener(async (details) => {
    api.alarms.create("sfp-check", { periodInMinutes: 15, delayInMinutes: 1 });
    if (details.reason === "install") {
      const { settings } = await loadAll();
      if (!settings.welcomeSeen) api.tabs.create({ url: api.runtime.getURL("welcome.html") });
    }
  });
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { isBlocked, isBannedBy, hostOf, tokens, rank, parseBing, cleanList, norm, score, sanitizeDays };
}
