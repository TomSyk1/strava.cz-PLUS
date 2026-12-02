"use strict";

const api = globalThis.browser ?? globalThis.chrome;
const $ = (s) => document.querySelector(s);

let settings = mergeSettings(null);
let snapshot = null;

const getPath = (o, p) => p.split(".").reduce((a, k) => (a == null ? a : a[k]), o);
function setPath(o, p, v) {
  const ks = p.split(".");
  const last = ks.pop();
  ks.reduce((a, k) => (a[k] ??= {}), o)[last] = v;
}

let saveTimer;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    await api.storage.local.set({ settings });
    const el = $("#saved");
    el.classList.add("show");
    setTimeout(() => el.classList.remove("show"), 1200);
  }, 150);
}

/* ---------- ovládací prvky s data-key ---------- */

function bindInputs() {
  for (const el of document.querySelectorAll("[data-key]")) {
    const v = getPath(settings, el.dataset.key);
    if (el.type === "checkbox") el.checked = !!v;
    else el.value = v ?? "";
    el.addEventListener("input", () => {
      let val = el.type === "checkbox" ? el.checked : el.value;
      if (el.dataset.type === "number") val = Number(val);
      setPath(settings, el.dataset.key, val);
      settings = mergeSettings(settings); // ořízne neplatné hodnoty
      refresh();
      save();
    });
  }
}

/* ---------- práh kreditu ---------- */

function thresholdUI() {
  const price = snapshot && snapshot.mealPrice;
  const slider = $("#threshold");
  const min = price ? Math.ceil(price) : 10;
  slider.min = String(min);
  slider.max = String(Math.max(1000, price ? Math.ceil(price * 40) : 1000));
  const eff = effectiveThreshold(settings, price);
  slider.value = String(eff ?? 100);
  const meals = price && eff ? Math.floor(eff / price) : null;
  const auto = settings.credit.threshold == null;
  $("#thresholdText").textContent =
    fmtMoney(eff ?? 100) + (meals != null ? ` (≈ ${meals} jídel)` : "") + (auto && price ? " · výchozí" : "");
  $("#mealPriceInfo").textContent = price
    ? `Cena jednoho oběda: ${fmtMoney(price)} (zjištěno ze Strava.cz). Níž než jedno jídlo jít nejde.`
    : "Cenu oběda zjistím, jakmile otevřeš Strava.cz.";
}

$("#threshold").addEventListener("input", (e) => {
  settings.credit.threshold = Number(e.target.value);
  thresholdUI();
  save();
});

for (const b of document.querySelectorAll("[data-chip]")) {
  b.addEventListener("click", () => {
    const price = snapshot && snapshot.mealPrice;
    if (b.dataset.chip === "auto") settings.credit.threshold = null;
    else if (price) settings.credit.threshold = Math.ceil(price * Number(b.dataset.chip));
    else return;
    thresholdUI();
    save();
  });
}

/* ---------- příklad upozornění ---------- */

function reminderExample() {
  const r = settings.reminder;
  const now = new Date();
  // nejbližší následující středa
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  do d.setDate(d.getDate() + 1);
  while (d.getDay() !== 3);
  const iso = toISO(d);
  const dl = deadlineFor(iso, r);
  const rt = reminderTime(iso, r);
  $("#reminderExample").textContent =
    `Příklad: oběd ve středu ${d.getDate()}. ${d.getMonth() + 1}. → uzávěrka ${fmtWhen(dl, new Date(0))}, upozornění ${fmtWhen(rt, new Date(0))}.`;
}

/* ---------- stav ---------- */

function statusUI() {
  const c = $("#statusCredit");
  const dEl = $("#statusDays");
  const seen = $("#statusSeen");
  c.className = "status-line";
  dEl.className = "status-line";
  if (!snapshot || snapshot.balance == null) {
    c.innerHTML = "💳 Kredit: <b>zatím neznámý</b>";
  } else {
    const price = snapshot.mealPrice;
    const meals = price ? Math.floor(snapshot.balance / price) : null;
    const th = effectiveThreshold(settings, price);
    const low = settings.credit.enabled && th != null && snapshot.balance < th;
    c.textContent = "";
    c.append("💳 Kredit: ");
    const b = document.createElement("b");
    b.textContent = fmtMoney(snapshot.balance) + (meals != null ? ` (≈ ${meals} jídel)` : "");
    c.append(b);
    if (low) {
      c.classList.add("low");
      c.append(" – nízký!");
    }
  }
  const today = toISO(new Date());
  const un = ((snapshot && snapshot.days) || []).filter((d) => d.date >= today && d.orderable && !d.ordered && d.hasMenu);
  if (un.length) {
    dEl.classList.add("warn");
    dEl.textContent = "⚠ Neobjednáno: " + un.slice(0, 5).map((d) => fmtDay(d.date)).join(", ") + (un.length > 5 ? ` +${un.length - 5}` : "");
  } else if (snapshot && snapshot.days && snapshot.days.length) {
    dEl.textContent = "✅ Vše dostupné máš objednané.";
  } else {
    dEl.textContent = "";
  }
  if (snapshot && snapshot.ts) {
    seen.textContent = "Naposledy načteno ze Stravy: " + new Date(snapshot.ts).toLocaleString("cs-CZ");
  }
}

function refresh() {
  $("#creditBox").classList.toggle("disabled", !settings.credit.enabled);
  $("#reminderBox").classList.toggle("disabled", !settings.reminder.enabled);
  thresholdUI();
  reminderExample();
  statusUI();
}

/* ---------- hodnocení: export / import / smazání ---------- */

async function ratingsInfo() {
  const r = (await api.storage.local.get("ratings")).ratings || {};
  const vals = Object.values(r);
  const up = vals.filter((x) => x.v === 1).length;
  $("#ratingsInfo").textContent = vals.length ? `Uloženo ${vals.length} hodnocení (👍 ${up}, 👎 ${vals.length - up}).` : "Zatím žádná hodnocení.";
}

$("#exportRatings").addEventListener("click", async () => {
  const r = (await api.storage.local.get("ratings")).ratings || {};
  const url = URL.createObjectURL(new Blob([JSON.stringify(r, null, 2)], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = "strava-hodnoceni.json";
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
});

$("#importRatings").addEventListener("click", () => $("#importFile").click());
$("#importFile").addEventListener("change", async (e) => {
  const f = e.target.files[0];
  if (!f) return;
  try {
    const incoming = JSON.parse(await f.text());
    const clean = {};
    for (const [k, v] of Object.entries(incoming)) {
      if (v && (v.v === 1 || v.v === -1)) clean[String(k).slice(0, 200)] = { v: v.v, n: String(v.n || k).slice(0, 200), t: Number(v.t) || Date.now() };
    }
    const cur = (await api.storage.local.get("ratings")).ratings || {};
    await api.storage.local.set({ ratings: { ...cur, ...clean } });
    ratingsInfo();
  } catch {
    alert("Soubor se nepodařilo přečíst.");
  }
  e.target.value = "";
});

$("#clearRatings").addEventListener("click", async () => {
  if (!confirm("Opravdu smazat všechna hodnocení jídel?")) return;
  await api.storage.local.set({ ratings: {} });
  ratingsInfo();
});

/* ---------- ostatní tlačítka ---------- */

const openTab = (url) => {
  api.tabs.create({ url });
  if (innerWidth < 500) window.close(); // zavři popup
};
$("#openStrava").addEventListener("click", () => openTab("https://app.strava.cz/"));
$("#showWelcome").addEventListener("click", () => openTab(api.runtime.getURL("welcome.html")));
$("#welcomeBanner").addEventListener("click", (e) => {
  e.preventDefault();
  openTab(api.runtime.getURL("welcome.html"));
});
$("#testNotify").addEventListener("click", () => api.runtime.sendMessage({ action: "testNotification" }));

/* ---------- start ---------- */

(async () => {
  const o = await api.storage.local.get(["settings", "snapshot"]);
  settings = mergeSettings(o.settings);
  snapshot = o.snapshot || null;
  $("#welcomeBanner").hidden = settings.welcomeSeen;
  bindInputs();
  refresh();
  ratingsInfo();
})();

api.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes.snapshot) {
    snapshot = changes.snapshot.newValue || null;
    refresh();
  }
  if (changes.ratings) ratingsInfo();
});
