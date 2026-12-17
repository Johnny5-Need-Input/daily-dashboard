# Daily Driver

A personal morning dashboard: weather and severe-weather alerts, San Antonio gas prices with a "fill up now or wait" helper, warehouse transfer days, reminders, bills and paydays, the Bruins, Spurs, Cowboys and Notre Dame, golf, personalized news, NECA and collectibles news with a watchlist, markets, H-E-B deals, commute links, quick-launch buttons, an old-English summary of the day, and self-composing classical background music.

## How it works

- **The website** (`index.html`, `styles.css`, `app.js`, `music.js`) is hosted free on GitHub Pages.
- **Weather and alerts** load live in your browser from Open-Meteo and the National Weather Service.
- **Everything else** (gas, scores, news, markets) is fetched every 30 minutes by a GitHub Action (`.github/workflows/update-data.yml` runs `scripts/update.py`) and saved to `data/feed.json`.
- **Your personal stuff** (name, home and work addresses, reminders, bills, watchlist, quick links) is saved only in your browser, never in this public repository. Use ⚙ Settings to enter it.

## One-time setup on GitHub

1. Put these files in a repository (for example `daily-dashboard`).
2. **Settings → Pages →** Source: *Deploy from a branch*, Branch: `main`, folder `/ (root)` → Save.
   About a minute later, your site is live at `https://YOUR-USERNAME.github.io/daily-dashboard/`.
3. **Actions tab →** if asked, click *I understand my workflows, go ahead and enable them*. Then open **Update dashboard data → Run workflow** once to fetch fresh data right away.
4. Optional: get a free EIA key at https://www.eia.gov/opendata/register.php and add it under **Settings → Secrets and variables → Actions → New repository secret**, named `EIA_API_KEY`. This adds the weekly Texas and U.S. gas averages as a backup to AAA.

## Cheapest gas stations (optional, free)

The Gas panel can list the cheapest individual stations near you. The prices come from Google Maps, so it needs a Google Maps key:

1. Go to https://console.cloud.google.com/ and create a project (Google asks for a card to turn on billing, but this use stays inside the free monthly allowance).
2. Open **APIs & Services → Library**, search **Places API (New)**, and click **Enable**.
3. Open **APIs & Services → Credentials → Create credentials → API key**. Copy the key. Under **API restrictions**, limit it to Places API (New).
4. In this GitHub repository: **Settings → Secrets and variables → Actions → New repository secret**, name `GOOGLE_MAPS_API_KEY`, paste the key.
5. In `config.json` → `gas_stations`, set `latitude`/`longitude` to a general spot near you (not your exact address; this file is public).

Stations refresh every 2 hours (about 360 lookups a month; Google's free allowance for this is 1,000 a month).

## Changing what you see (`config.json`)

- `teams`: add or remove teams (ESPN sport, league and team id).
- `news_topics`, `collectibles_topics`, `heb_topics`: any search phrase works. `days` sets how far back to look.
- `hide_headlines_with`: words that hide a headline (betting and odds spam by default).
- `markets`: Yahoo Finance symbols (e.g. `AAPL`, `^GSPC`, `CL=F`, `BTC-USD`).
- `countdowns`, `work_schedule.transfer_days` (0 = Sunday … 6 = Saturday).
- `backgrounds`: optional per-theme background images, e.g. `"collector": "assets/bg-collector.jpg"`.

## Music

Click **♫ Music** (⏭ skips). It shuffles real public-domain recordings: Chopin nocturnes from Musopen (CC0), Bach's Goldberg Variations by Kimiko Ishizaka (CC0), plus Beethoven's "Moonlight" and Satie's Gymnopédie No. 1 streamed from Wikimedia Commons. Add your own by dropping MP3s in `assets/music/` and listing them in `music.js`.
