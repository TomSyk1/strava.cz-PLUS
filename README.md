# Strava.cz PLUS

Unofficial Firefox & Chromium extension for [Strava.cz](https://app.strava.cz/) lunch ordering.

- 📸 Food photos next to every lunch (click to enlarge, ban bad photos or sources)
- 💳 Low-credit alerts with a slider in CZK
- ⏰ Reminders for unordered lunches shortly before the deadline
- 👍👎 Dish ratings

## Install

- **Firefox:** [addons.mozilla.org](https://addons.mozilla.org/) or load the zip from [Releases](../../releases) via `about:debugging`
- **Chrome / Edge / Brave:** unzip the `chrome` zip from [Releases](../../releases), open `chrome://extensions`, enable Developer mode → Load unpacked

## Develop

Node.js ≥ 18, no dependencies.

```bash
npm test
npm run build   # dist/*.zip for Firefox and Chromium
```

## Notes

- Strava doesn't show the ordering deadline, so you set it in the extension.
- Reminders use the last time you opened Strava.cz.
- Dish names are sent to Bing (fallbacks: DuckDuckGo, Wikimedia Commons) to find photos. Nothing else leaves your browser. See [PRIVACY.md](PRIVACY.md).

[MIT](LICENSE) · Not affiliated with Strava.cz.
