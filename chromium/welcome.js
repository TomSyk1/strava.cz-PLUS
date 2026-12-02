"use strict";

const api = globalThis.browser ?? globalThis.chrome;

(async () => {
  // úvod se příště znovu sám neotevře
  const o = await api.storage.local.get("settings");
  const s = mergeSettings(o.settings);
  if (!s.welcomeSeen) {
    s.welcomeSeen = true;
    await api.storage.local.set({ settings: s });
  }
})();

document.getElementById("goStrava").addEventListener("click", () => {
  api.tabs.create({ url: "https://app.strava.cz/" });
});
document.getElementById("goSettings").addEventListener("click", () => {
  api.runtime.openOptionsPage();
});
