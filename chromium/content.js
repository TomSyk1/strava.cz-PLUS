"use strict";

// core.js (načtený před tímto souborem) dává: DEFAULTS, mergeSettings, effectiveThreshold,
// parseStateLabel, parseMoney, fmtDay, fmtMoney, toISO, ...

const api = globalThis.browser ?? globalThis.chrome;

const CONFIG = {
  concurrency: 2,         // kolik dotazů na fotky najednou
  gapMs: 200,             // pauza mezi dotazy
  lookupTimeoutMs: 25000,
  rootMargin: "400px",    // fotky se hledají až když je jídlo blízko viewportu
  snapshotEveryMs: 10 * 60 * 1000,
};

let settings = mergeSettings(null);
let ratings = {}; // klíč jídla -> {v: 1|-1, n: název, t: čas}

/* ---------- čištění názvu jídla ---------- */

const norm = (s) =>
  String(s).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");

// "nevaří se", zavřeno, prázdniny, ... (porovnává se bez diakritiky)
const SKIP_RE =
  /\b(nevari se|nevari|zavreno|prazdniny|reditelske volno|volno|statni svatek|svatek|bez obedu|neprovoz\w*|dovolen\w*|nelze objednat|bude upresneno|pripravujeme)\b/;

// placeholdery, které Strava ukazuje u dnů bez jídelníčku ("Oběd 1 - Oběd 1")
const PLACEHOLDER_RE =
  /^(obed|polevka|polievka|svacina|vecere|snidane|presnidavka|menu|jidlo|lunch|soup|dinner)\s*\d*$/;

const ABBR = [
  [/\bdrůb\./gi, "drůbeží "],
  [/\brest\./gi, "restovaná "],
  [/\bm\.m\./gi, " "],
  [/\bzel\./gi, "zeleninový "],
];

// části, které nejsou "jídlo" (nápoj, poznámka)
const DROP_PART =
  /^(mléko|čaj|kompot|nápoj|pití|voda|šťáva|džus|pečivo|chléb|chleba|ovoce|zelenina|dezert|bezmasé|bezmasá|bezlepkové|vegetariánské)$/i;

function cleanDish(raw) {
  let s = String(raw).replace(/\([^)]*\)?/g, " "); // závorky (i neuzavřené)
  for (const [re, rep] of ABBR) s = s.replace(re, rep);
  s = s
    .replace(/\b\d+\s*(ks|g|dkg|kg|ml|dl|l)\b/gi, " ") // "2ks", "150g"
    .replace(/\b\d+(?:[.,]\d+)*\b/g, " ")              // alergeny "1,3,7"
    .replace(/[.;:!?*\/]+/g, " ");
  const parts = s
    .split(",")
    .map((p) => p.replace(/\s+/g, " ").trim())
    .filter((p) => p && !DROP_PART.test(p));
  return parts.slice(0, 3).join(" ").trim();
}

function kindOf(type) {
  const t = norm(type).trim();
  if (/^(obed|lunch|vecere|dinner)\b/.test(t)) return "lunch";
  if (/^(polevka|polievka|soup)\b/.test(t)) return "soup";
  return null;
}

// .InputLabel > span.mx-auto > [typ, " - ", název]
function parseLabel(label) {
  const inner = label.firstElementChild;
  const spans = inner ? [...inner.children].filter((n) => n.tagName === "SPAN") : [];
  if (spans.length >= 3) {
    return { type: spans[0].textContent.trim(), name: spans[spans.length - 1].textContent.trim() };
  }
  const m = label.textContent.match(/^\s*([^-–]+?)\s+[-–]\s+([\s\S]+)$/);
  return m ? { type: m[1].trim(), name: m[2].trim() } : null;
}

// Je to skutečné jídlo (ne "nevaří se", ne placeholder "Oběd 1")?
function isRealDish(name) {
  if (SKIP_RE.test(norm(name))) return false;
  const dish = cleanDish(name);
  if (dish.replace(/[^\p{L}]/gu, "").length < 4) return false;
  return !PLACEHOLDER_RE.test(norm(dish));
}

// vrátí {query, kind} nebo null (= nic neukazovat)
function analyze(label) {
  const p = parseLabel(label);
  if (!p) return null;
  const kind = kindOf(p.type);
  if (!kind) return null;
  if (!isRealDish(p.name)) return null;
  const dish = cleanDish(p.name);
  return { query: kind === "soup" ? "polévka " + dish : dish, dish, kind };
}

/* ---------- stav objednávek, kredit ---------- */

// entries: [{label, el?}] v pořadí na stránce. Tlačítko "den DD.MM.RRRR" otevírá nový den,
// následující tlačítka jsou jeho jídla.
function buildDays(entries) {
  const days = [];
  let cur = null;
  for (const e of entries) {
    const st = parseStateLabel(e.label);
    if (!st) continue;
    if (st.day) {
      cur = { date: st.day, ordered: st.ordered, orderable: !st.locked, hasMenu: false, rows: [], el: e.el };
      days.push(cur);
    } else if (cur) {
      cur.rows.push(st);
      if (st.ordered) cur.ordered = true;
      if (!st.locked && isRealDish(st.name)) cur.hasMenu = true; // odemčený řádek se skutečným jídlem
    }
  }
  return days;
}

function readBalance() {
  const header = document.querySelector("header");
  if (!header) return null;
  for (const s of header.querySelectorAll("span")) {
    if (s.children.length) continue;
    const t = s.textContent.replace(/\u00a0/g, " ").trim();
    if (/^-?\d[\d\s]*(?:[.,]\d{1,2})?\s*Kč$/i.test(t)) return parseMoney(t);
  }
  return null;
}

function readMealPrice() {
  let min = null;
  for (const label of document.querySelectorAll(".InputLabel")) {
    const p = parseLabel(label);
    if (!p || kindOf(p.type) !== "lunch") continue;
    const holder = label.closest(".InputHolder");
    const price = holder ? parseMoney(holder.textContent) : null;
    if (price > 0) min = min === null ? price : Math.min(min, price);
  }
  return min;
}

const latest = { balance: null, mealPrice: null, days: [] };
let lastSent = "";
let lastSentAt = 0;

function collectState() {
  const entries = [...document.querySelectorAll("button[aria-label]")].map((b) => ({
    label: b.getAttribute("aria-label") || "",
    el: b,
  }));
  const today = toISO(new Date());
  latest.days = buildDays(entries).filter((d) => d.date >= today);
  latest.balance = readBalance();
  latest.mealPrice = readMealPrice() ?? latest.mealPrice;
}

function pushSnapshot() {
  const payload = {
    balance: latest.balance,
    mealPrice: latest.mealPrice,
    days: latest.days.length
      ? latest.days.map((d) => ({ date: d.date, ordered: d.ordered, orderable: d.orderable, hasMenu: d.hasMenu }))
      : undefined,
  };
  if (payload.balance == null && !payload.days) return;
  const key = JSON.stringify(payload);
  if (key === lastSent && Date.now() - lastSentAt < CONFIG.snapshotEveryMs) return;
  lastSent = key;
  lastSentAt = Date.now();
  send({ action: "snapshot", snapshot: payload });
}

/* ---------- komunikace s background ---------- */

function send(msg) {
  let p;
  try {
    p = Promise.resolve(api.runtime.sendMessage(msg)).catch(() => null);
  } catch {
    p = Promise.resolve(null); // rozšíření bylo přenačteno
  }
  return Promise.race([p, new Promise((r) => setTimeout(() => r(null), CONFIG.lookupTimeoutMs))]);
}

/* ---------- fotky: stav ---------- */

const store = new Map(); // query -> {status:"done", items, pick, hidden}
const queue = [];
let active = 0;

function imgsFor(query) {
  return [...document.querySelectorAll(".sfp-img")].filter((i) => i.dataset.sfpQ === query);
}

function ensureImg(host, query) {
  let img = host.querySelector(":scope > .sfp-img");
  if (!img) {
    img = document.createElement("img");
    img.className = "sfp-img sfp-loading";
    img.alt = "";
    img.decoding = "async";
    img.referrerPolicy = "no-referrer"; // neposílej strava.cz jako referrer
    img.dataset.sfpQ = query;
    host.prepend(img);
  }
  img.dataset.sfpQ = query;
  return img;
}

function dropImg(host) {
  host.querySelector(":scope > .sfp-img")?.remove();
}

// nastaví thumbnail; když se nenačte, zkusí další kandidáty
function paint(img, query, startIdx, attempts = 0) {
  const d = store.get(query);
  if (!d || d.hidden || !d.items.length || !img.isConnected) {
    if (img.parentElement) dropImg(img.parentElement);
    return;
  }
  if (attempts >= d.items.length) {
    dropImg(img.parentElement);
    return;
  }
  const n = d.items.length;
  const idx = ((startIdx % n) + n) % n;
  img.onload = () => {
    img.classList.remove("sfp-loading");
    img._idx = idx;
  };
  img.onerror = () => paint(img, query, idx + 1, attempts + 1);
  img.src = d.items[idx].thumb;
}

function paintAll(query) {
  const d = store.get(query);
  for (const img of imgsFor(query)) {
    if (!d || d.hidden || !d.items.length) img.parentElement && dropImg(img.parentElement);
    else paint(img, query, d.pick);
  }
}

/* ---------- fotky: fronta + lazy loading ---------- */

async function run({ host, query }) {
  if (!host.isConnected || host.dataset.sfpKey !== query) return;
  let d = store.get(query);
  if (!d) {
    ensureImg(host, query); // shimmer, ať stránka neskáče
    const r = await send({ action: "lookup", query });
    if (!r) {
      dropImg(host); // chyba spojení; příště se zkusí znovu
      return;
    }
    d = {
      status: "done",
      items: Array.isArray(r.items) ? r.items : [],
      pick: Number(r.pick) | 0,
      hidden: !!r.hidden,
    };
    store.set(query, d);
  }
  if (!d.items.length || d.hidden) {
    paintAll(query);
    dropImg(host);
    return;
  }
  const img = host.isConnected && host.dataset.sfpKey === query ? ensureImg(host, query) : null;
  if (img) paint(img, query, d.pick);
  paintAll(query);
}

function pump() {
  while (active < CONFIG.concurrency && queue.length) {
    const task = queue.shift();
    active++;
    run(task)
      .catch((e) => console.warn("[SFP]", e))
      .finally(() => {
        active--;
        setTimeout(pump, CONFIG.gapMs);
      });
  }
}

const io = new IntersectionObserver(
  (entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      const host = e.target;
      io.unobserve(host);
      const query = host.dataset.sfpKey;
      if (!query) continue;
      const d = store.get(query);
      if (d) {
        if (d.items.length && !d.hidden) paint(ensureImg(host, query), query, d.pick);
      } else {
        queue.push({ host, query });
      }
    }
    pump();
  },
  { rootMargin: CONFIG.rootMargin }
);

function releasePhoto(host) {
  io.unobserve(host);
  dropImg(host);
  delete host.dataset.sfpKey;
}

function release(host) {
  releasePhoto(host);
  host.querySelector(":scope > .sfp-rate")?.remove();
  host.classList.remove("sfp-host", "sfp-liked", "sfp-disliked");
}

/* ---------- hodnocení (palec nahoru/dolů) ---------- */

const rateKey = (q) => norm(q).replace(/\s+/g, " ").trim();

function buildRate() {
  const w = document.createElement("span");
  w.className = "sfp-rate";
  for (const [v, emoji, title, cls] of [
    [1, "👍", "Chutnalo / chci znovu", "sfp-up"],
    [-1, "👎", "Nechci / nechutnalo", "sfp-down"],
  ]) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = cls;
    b.dataset.v = String(v);
    b.title = title;
    b.setAttribute("aria-label", title);
    b.textContent = emoji;
    w.append(b);
  }
  return w;
}

// Vrací true, pokud je u řádku hodnocení zapnuté.
function syncRating(host, info) {
  let w = host.querySelector(":scope > .sfp-rate");
  if (!settings.ratings || info.kind !== "lunch") {
    w?.remove();
    host.classList.remove("sfp-liked", "sfp-disliked");
    return false;
  }
  if (!w) {
    w = buildRate();
    host.append(w);
  }
  const key = rateKey(info.dish);
  w.dataset.sfpK = key;
  w.dataset.sfpN = info.dish;
  const v = ratings[key]?.v || 0;
  w.querySelector(".sfp-up").classList.toggle("sfp-on", v === 1);
  w.querySelector(".sfp-down").classList.toggle("sfp-on", v === -1);
  host.classList.toggle("sfp-liked", v === 1);
  host.classList.toggle("sfp-disliked", v === -1);
  return true;
}

function rate(w, v) {
  const key = w.dataset.sfpK;
  if (!key) return;
  const cur = ratings[key]?.v || 0;
  if (cur === v) delete ratings[key];
  else ratings[key] = { v, n: w.dataset.sfpN || key, t: Date.now() };
  Promise.resolve(api.storage.local.set({ ratings })).catch(() => {});
  scan();
}

/* ---------- skenování stránky ---------- */

function scan() {
  for (const label of document.querySelectorAll(".InputLabel")) {
    const host = label.parentElement;
    if (!host) continue;
    const info = analyze(label);
    if (!info) {
      release(host);
      continue;
    }
    const hasRating = syncRating(host, info);
    const wantPhoto = settings.photos && (info.kind === "lunch" || settings.soups);
    host.classList.toggle("sfp-host", wantPhoto || hasRating);
    if (!wantPhoto) {
      releasePhoto(host);
      continue;
    }
    if (host.dataset.sfpKey !== info.query) {
      // nový/změněný řádek (např. přepnutí týdne)
      releasePhoto(host);
      host.dataset.sfpKey = info.query;
      io.observe(host);
    } else {
      // React mohl přepsat class/odstranit obrázek -> obnov
      const d = store.get(info.query);
      if (d && d.items.length && !d.hidden && !host.querySelector(":scope > .sfp-img")) {
        paint(ensureImg(host, info.query), info.query, d.pick);
      }
    }
  }
  collectState();
  pushSnapshot();
  renderBar();
}

let scanTimer;
const mo = new MutationObserver(() => {
  clearTimeout(scanTimer);
  scanTimer = setTimeout(scan, 150);
});

/* ---------- lišta se stavem ---------- */

let bar;
let barDismissed = false;
let barKey = "";

function renderBar() {
  const unordered = latest.days.filter((d) => d.orderable && !d.ordered && d.hasMenu);
  const th = effectiveThreshold(settings, latest.mealPrice);
  const low = settings.credit.enabled && th != null && latest.balance != null && latest.balance < th;
  const show =
    settings.statusBar && !barDismissed && (latest.balance != null || unordered.length > 0);
  if (!show) {
    if (bar) bar.style.display = "none";
    return;
  }
  const key = JSON.stringify([latest.balance, latest.mealPrice, low, unordered.map((d) => d.date)]);
  if (bar && key === barKey) {
    bar.style.display = "";
    return;
  }
  barKey = key;
  if (!bar) {
    bar = document.createElement("div");
    bar.id = "sfp-bar";
    document.documentElement.append(bar);
  }
  bar.style.display = "";
  bar.replaceChildren();

  if (latest.balance != null) {
    const c = document.createElement("span");
    c.className = "sfp-credit" + (low ? " sfp-low" : "");
    const meals = latest.mealPrice ? Math.floor(latest.balance / latest.mealPrice) : null;
    c.textContent =
      `💳 ${fmtMoney(latest.balance)}` +
      (meals != null ? ` · ≈ ${meals} ${meals === 1 ? "oběd" : meals >= 2 && meals <= 4 ? "obědy" : "obědů"}` : "") +
      (low ? " – nízký kredit!" : "");
    bar.append(c);
  }

  if (unordered.length) {
    const w = document.createElement("span");
    w.className = "sfp-warn";
    w.append("⚠ Neobjednáno: ");
    for (const d of unordered.slice(0, 4)) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "sfp-chip";
      b.dataset.sfpDay = d.date;
      b.textContent = fmtDay(d.date);
      w.append(b);
    }
    if (unordered.length > 4) w.append(`+${unordered.length - 4}`);
    bar.append(w);
  }

  const gear = document.createElement("button");
  gear.type = "button";
  gear.className = "sfp-gear";
  gear.title = "Nastavení rozšíření";
  gear.textContent = "⚙";
  const x = document.createElement("button");
  x.type = "button";
  x.className = "sfp-x";
  x.title = "Skrýt lištu (do obnovení stránky)";
  x.textContent = "×";
  bar.append(gear, x);
}

function scrollToDay(iso) {
  const [y, m, d] = iso.split("-");
  const wanted = `${d}.${m}.${y}`;
  const btn = [...document.querySelectorAll("button[aria-label]")].find((b) => {
    const l = b.getAttribute("aria-label") || "";
    return l.endsWith("den " + wanted) || l.endsWith("den " + String(+d) + "." + m + "." + y);
  });
  btn?.scrollIntoView({ behavior: "smooth", block: "center" });
}

/* ---------- zvětšování: hover náhled + lightbox ---------- */

let pop, popImg;
let loadToken = 0;

function showBest(el, item) {
  const token = ++loadToken;
  el.src = item.thumb; // hned něco ukaž
  if (item.full && item.full !== item.thumb) {
    const pre = new Image();
    pre.referrerPolicy = "no-referrer";
    pre.onload = () => {
      if (token === loadToken) el.src = item.full; // pak vyměň za originál
    };
    pre.src = item.full; // když selže, zůstane thumbnail
  }
}

function ensurePop() {
  if (pop) return;
  pop = document.createElement("div");
  pop.id = "sfp-pop";
  popImg = document.createElement("img");
  popImg.alt = "";
  popImg.referrerPolicy = "no-referrer";
  pop.append(popImg);
  document.documentElement.append(pop);
}

function showPop(img) {
  const d = store.get(img.dataset.sfpQ);
  const item = d && d.items[img._idx ?? d.pick];
  if (!item) return;
  ensurePop();
  const w = Math.min(440, Math.round(window.innerWidth * 0.6));
  const h = Math.round(w * 0.75);
  const r = img.getBoundingClientRect();
  let left = r.right + 12;
  if (left + w > window.innerWidth - 8) left = r.left - 12 - w;
  if (left < 8) left = Math.max(8, Math.round((window.innerWidth - w) / 2));
  const top = Math.min(Math.max(8, r.top + r.height / 2 - h / 2), window.innerHeight - h - 8);
  Object.assign(pop.style, { width: w + "px", height: h + "px", left: left + "px", top: top + "px", display: "block" });
  showBest(popImg, item);
}

function hidePop() {
  if (pop) pop.style.display = "none";
  loadToken++;
}

const canHover = window.matchMedia && matchMedia("(hover: hover)").matches;

document.addEventListener(
  "mouseover",
  (e) => {
    if (!settings.hoverPreview || !canHover) return;
    const img = e.target.closest?.(".sfp-img");
    if (img && img.src && !img.classList.contains("sfp-loading")) showPop(img);
  },
  true
);
document.addEventListener(
  "mouseout",
  (e) => {
    if (e.target.closest?.(".sfp-img")) hidePop();
  },
  true
);
window.addEventListener("scroll", hidePop, true);

/* lightbox */

let lb, lbImg, lbTitle, lbMeta, lbPrev, lbNext;
const lbState = { query: null, idx: 0 };

function buildLightbox() {
  if (lb) return;
  lb = document.createElement("div");
  lb.id = "sfp-lb";

  const stage = document.createElement("div");
  stage.className = "sfp-stage";
  lbPrev = document.createElement("button");
  lbPrev.className = "sfp-nav";
  lbPrev.textContent = "‹";
  lbPrev.title = "Předchozí fotka (←)";
  lbNext = document.createElement("button");
  lbNext.className = "sfp-nav";
  lbNext.textContent = "›";
  lbNext.title = "Další fotka (→)";
  lbImg = document.createElement("img");
  lbImg.className = "sfp-lb-img";
  lbImg.alt = "";
  lbImg.referrerPolicy = "no-referrer";
  stage.append(lbPrev, lbImg, lbNext);

  const cap = document.createElement("div");
  cap.className = "sfp-cap";
  lbTitle = document.createElement("strong");
  lbMeta = document.createElement("span");
  lbMeta.className = "sfp-meta";
  cap.append(lbTitle, lbMeta);

  const actions = document.createElement("div");
  actions.className = "sfp-actions";
  const banImg = document.createElement("button");
  banImg.textContent = "Zakázat tuhle fotku";
  const banSrc = document.createElement("button");
  banSrc.textContent = "Zakázat celý zdroj";
  banSrc.title = "Už nikdy neukazovat fotky z této webové stránky/obchodu";
  const hide = document.createElement("button");
  hide.textContent = "Skrýt u tohoto jídla";
  const close = document.createElement("button");
  close.textContent = "Zavřít (Esc)";
  actions.append(banImg, banSrc, hide, close);
  banImg.addEventListener("click", () => banCurrent("image"));
  banSrc.addEventListener("click", () => banCurrent("domain"));

  lb.append(stage, cap, actions);
  document.documentElement.append(lb);

  lbPrev.addEventListener("click", (e) => { e.stopPropagation(); stepLightbox(-1); });
  lbNext.addEventListener("click", (e) => { e.stopPropagation(); stepLightbox(1); });
  close.addEventListener("click", closeLightbox);
  hide.addEventListener("click", () => {
    const q = lbState.query;
    const d = store.get(q);
    if (d) d.hidden = true;
    send({ action: "hide", query: q, hidden: true });
    paintAll(q);
    closeLightbox();
  });
  lb.addEventListener("click", (e) => {
    if (e.target === lb || e.target.classList.contains("sfp-stage")) closeLightbox();
  });
}

const hostOf = (u) => {
  try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return ""; }
};

// zakázat fotku / zdroj napříč všemi jídly (i v paměti stránky)
async function banCurrent(scope) {
  const q = lbState.query;
  const d = store.get(q);
  const item = d && d.items[lbState.idx];
  if (!item) return;
  send({ action: "ban", query: q, scope, full: item.full, page: item.page });
  const dom = hostOf(item.page) || hostOf(item.full);
  const bad = (c) =>
    scope === "domain"
      ? [hostOf(c.page), hostOf(c.full)].some((h) => h && dom && (h === dom || h.endsWith("." + dom)))
      : c.full === item.full;
  for (const [query, e] of store) {
    const before = e.items.length;
    e.items = e.items.filter((c) => !bad(c));
    if (e.items.length !== before) {
      e.pick = 0;
      paintAll(query);
    }
  }
  const cur = store.get(q);
  if (!cur || !cur.items.length) return closeLightbox();
  lbState.idx = 0;
  renderLightbox();
}

function renderLightbox() {
  const d = store.get(lbState.query);
  if (!d || !d.items.length) return closeLightbox();
  const item = d.items[lbState.idx];
  showBest(lbImg, item);
  lbTitle.textContent = lbState.query;
  lbMeta.textContent = `${lbState.idx + 1} / ${d.items.length}` + (item.title ? " · " + item.title : "");
  if (item.page) {
    lbMeta.append(" · ");
    const a = document.createElement("a");
    a.href = item.page;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    a.textContent = "zdroj";
    lbMeta.append(a);
  }
  const multi = d.items.length > 1;
  lbPrev.style.display = lbNext.style.display = multi ? "" : "none";
}

function openLightbox(img) {
  const d = store.get(img.dataset.sfpQ);
  if (!d || !d.items.length) return;
  buildLightbox();
  hidePop();
  lbState.query = img.dataset.sfpQ;
  lbState.idx = img._idx ?? d.pick;
  lb.classList.add("sfp-open");
  renderLightbox();
}

function closeLightbox() {
  if (lb) lb.classList.remove("sfp-open");
}

function stepLightbox(delta) {
  const d = store.get(lbState.query);
  if (!d) return;
  const n = d.items.length;
  lbState.idx = (lbState.idx + delta + n) % n;
  d.pick = lbState.idx; // zapamatuj si vybranou fotku
  send({ action: "setPick", query: lbState.query, pick: lbState.idx });
  renderLightbox();
  paintAll(lbState.query);
}

/* ---------- kliknutí: nic z toho NESMÍ přepnout objednávku (jsme uvnitř <label for=...>) ---------- */

document.addEventListener(
  "click",
  (e) => {
    const t = e.target;
    if (!t.closest) return;

    const rb = t.closest(".sfp-rate button");
    if (rb) {
      e.preventDefault();
      e.stopPropagation();
      rate(rb.closest(".sfp-rate"), Number(rb.dataset.v));
      return;
    }
    const img = t.closest(".sfp-img");
    if (img) {
      e.preventDefault();
      e.stopPropagation();
      openLightbox(img);
      return;
    }
    const chip = t.closest("#sfp-bar .sfp-chip");
    if (chip) {
      scrollToDay(chip.dataset.sfpDay);
      return;
    }
    if (t.closest("#sfp-bar .sfp-gear")) {
      send({ action: "openSettings" });
      return;
    }
    if (t.closest("#sfp-bar .sfp-x")) {
      barDismissed = true;
      renderBar();
    }
  },
  true
);

document.addEventListener(
  "keydown",
  (e) => {
    if (!lb || !lb.classList.contains("sfp-open")) return;
    if (e.key === "Escape") closeLightbox();
    else if (e.key === "ArrowLeft") stepLightbox(-1);
    else if (e.key === "ArrowRight") stepLightbox(1);
    else return;
    e.preventDefault();
    e.stopPropagation();
  },
  true
);

/* ---------- nastavení (živě z popupu) + start ---------- */

function applySettings() {
  for (const host of document.querySelectorAll(".sfp-host")) release(host);
  barKey = "";
  hidePop();
  scan();
}

if (api && api.storage && api.storage.onChanged) {
  api.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (changes.settings) {
      settings = mergeSettings(changes.settings.newValue);
      applySettings();
    }
    if (changes.ratings) {
      ratings = changes.ratings.newValue || {};
      scan();
    }
  });
}

function start() {
  mo.observe(document.body, { childList: true, subtree: true, characterData: true });
  scan();
}

if (typeof document !== "undefined" && document.body && api && api.storage) {
  Promise.resolve(api.storage.local.get(["settings", "ratings"]))
    .then((o) => {
      settings = mergeSettings(o && o.settings);
      ratings = (o && o.ratings) || {};
    })
    .catch(() => {})
    .finally(start);
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { cleanDish, analyze, parseLabel, kindOf, isRealDish, buildDays, SKIP_RE, PLACEHOLDER_RE, norm };
}
