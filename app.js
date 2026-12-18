/* Daily Driver dashboard. Plain JavaScript, no build step. */
(() => {
  "use strict";

  // ---------------------------------------------------------------- helpers
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const store = {
    get(k, d) { try { const v = localStorage.getItem("dd." + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem("dd." + k, JSON.stringify(v)); } catch { /* storage unavailable */ } },
  };
  const fetchJSON = async (url, opts) => {
    const r = await fetch(url, opts);
    if (!r.ok) throw new Error(r.status + " " + url);
    return r.json();
  };

  let CFG = null, FEED = null, WX = null, AQI = null, ALERTS = [];
  let TZ = "America/Chicago";

  const fmt = {
    time: (d) => new Date(d).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: TZ }),
    hour: (d) => new Date(d).toLocaleTimeString("en-US", { hour: "numeric", timeZone: TZ }),
    day: (d) => new Date(d).toLocaleDateString("en-US", { weekday: "short", timeZone: TZ }),
    date: (d) => new Date(d).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: TZ }),
    money: (n, dp = 2) => n == null ? "—" : "$" + Number(n).toFixed(dp),
    ago: (iso) => {
      if (!iso) return "";
      const m = Math.round((Date.now() - new Date(iso)) / 60000);
      if (m < 1) return "just now";
      if (m < 60) return m + " min ago";
      const h = Math.round(m / 60);
      return h < 24 ? h + " hr ago" : Math.round(h / 24) + " d ago";
    },
  };
  // Calendar date (YYYY-MM-DD) in the dashboard's time zone
  const ymd = (d) => new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(d));
  const todayYmd = () => ymd(Date.now());
  const daysBetween = (a, b) => Math.round((Date.parse(b + "T12:00:00Z") - Date.parse(a + "T12:00:00Z")) / 86400000);
  const addDays = (ymdStr, n) => { const d = new Date(ymdStr + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
  const weekdayOf = (ymdStr) => new Date(ymdStr + "T12:00:00Z").getUTCDay();
  const prettyYmd = (s) => new Date(s + "T12:00:00Z").toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });

  // ---------------------------------------------------------------- settings
  const DEFAULT_LINKS = [
    "Gmail | https://mail.google.com",
    "Calendar | https://calendar.google.com",
    "ESPN | https://www.espn.com",
    "YouTube | https://www.youtube.com",
    "eBay | https://www.ebay.com",
    "H-E-B | https://www.heb.com",
    "NECA | https://necaonline.com",
    "Radar | https://radar.weather.gov/station/kewx/standard",
  ].join("\n");

  const settings = () => ({
    name: store.get("name", ""),
    tank: store.get("tank", 15),
    leave: store.get("leave", "05:30"),
    tomtom: store.get("tomtom", ""),
    homeTime: store.get("homeTime", "17:00"),
    home: store.get("home", ""),
    work: store.get("work", ""),
    bills: store.get("bills", null) ?? ((CFG && CFG.default_bills) || []).join("\n"),
    countdowns: store.get("countdowns", null),
    links: store.get("links", DEFAULT_LINKS),
    bg: store.get("bg", ""),
  });

  const parseLines = (txt) => (txt || "").split("\n").map((l) => l.split("|").map((p) => p.trim())).filter((p) => p[0]);

  // ---------------------------------------------------------------- theme
  const TEAM_THEME = { Bruins: "bruins", Spurs: "spurs", Cowboys: "cowboys", "Notre Dame": "irish" };
  function teamsPlayingToday() {
    if (!FEED?.teams) return [];
    const t = todayYmd();
    return FEED.teams.filter((tm) => tm.live || (tm.next && ymd(tm.next.date) === t) || (tm.last && ymd(tm.last.date) === t));
  }
  function applyTheme() {
    const choice = store.get("theme", "auto");
    $("theme-select").value = choice;
    let theme = choice;
    if (choice === "auto") {
      const playing = teamsPlayingToday();
      theme = playing.length ? (TEAM_THEME[playing[0].short] || "dark") : "dark";
    }
    document.body.dataset.theme = theme;
    const s = settings();
    const bg = s.bg || (CFG?.backgrounds || {})[theme] || "";
    document.documentElement.style.setProperty("--bg-image", bg ? `url("${bg.replace(/"/g, "")}")` : "none");
    document.body.classList.toggle("has-bg", !!bg);
  }
  $("theme-select").addEventListener("change", (e) => { store.set("theme", e.target.value); applyTheme(); });

  // ---------------------------------------------------------------- clock
  function tickClock() {
    const now = new Date();
    $("clock").textContent = now.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: TZ });
    $("today-date").textContent = now.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric", timeZone: TZ });
    const h = +now.toLocaleString("en-US", { hour: "numeric", hour12: false, timeZone: TZ });
    const name = settings().name;
    const part = h < 12 ? "Good morning" : h < 17 ? "Good afternoon" : "Good evening";
    $("greeting").textContent = name ? `${part}, ${name}` : part;
  }

  // ---------------------------------------------------------------- weather
  const WMO = {
    0: ["Clear", "☀️", "🌙"], 1: ["Mostly clear", "🌤️", "🌙"], 2: ["Partly cloudy", "⛅", "☁️"], 3: ["Overcast", "☁️", "☁️"],
    45: ["Fog", "🌫️"], 48: ["Freezing fog", "🌫️"], 51: ["Light drizzle", "🌦️"], 53: ["Drizzle", "🌦️"], 55: ["Heavy drizzle", "🌧️"],
    56: ["Freezing drizzle", "🌧️"], 57: ["Freezing drizzle", "🌧️"], 61: ["Light rain", "🌦️"], 63: ["Rain", "🌧️"], 65: ["Heavy rain", "🌧️"],
    66: ["Freezing rain", "🌧️"], 67: ["Freezing rain", "🌧️"], 71: ["Light snow", "🌨️"], 73: ["Snow", "🌨️"], 75: ["Heavy snow", "❄️"],
    77: ["Snow grains", "🌨️"], 80: ["Showers", "🌦️"], 81: ["Showers", "🌧️"], 82: ["Heavy showers", "⛈️"], 85: ["Snow showers", "🌨️"],
    86: ["Snow showers", "❄️"], 95: ["Thunderstorms", "⛈️"], 96: ["Storms & hail", "⛈️"], 99: ["Storms & hail", "⛈️"],
  };
  const wmo = (c, isDay = 1) => { const w = WMO[c] || ["—", "🌡️"]; return { text: w[0], icon: (!isDay && w[2]) ? w[2] : w[1] }; };
  const aqiLabel = (v) => v <= 50 ? ["Good", "good"] : v <= 100 ? ["Moderate", "warn"] : v <= 150 ? ["Unhealthy for sensitive", "bad"] : ["Unhealthy", "bad"];

  async function loadWeather() {
    const L = CFG.location;
    const base = `latitude=${L.latitude}&longitude=${L.longitude}&timezone=${encodeURIComponent(TZ)}`;
    const url = `https://api.open-meteo.com/v1/forecast?${base}` +
      "&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m,wind_gusts_10m,is_day" +
      "&hourly=temperature_2m,precipitation_probability,weather_code,is_day,wind_speed_10m,wind_gusts_10m" +
      "&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,sunrise,sunset,uv_index_max" +
      "&temperature_unit=fahrenheit&wind_speed_unit=mph&forecast_days=7";
    const [wx, aq, al] = await Promise.allSettled([
      fetchJSON(url),
      fetchJSON(`https://air-quality-api.open-meteo.com/v1/air-quality?${base}&current=us_aqi`),
      fetchJSON(`https://api.weather.gov/alerts/active?point=${L.latitude},${L.longitude}`, { headers: { Accept: "application/geo+json" } }),
    ]);
    if (wx.status === "fulfilled" && wx.value?.current) WX = wx.value;
    else { try { WX = await nwsWeather(L); } catch (e) { console.warn("weather", e); } }
    if (aq.status === "fulfilled") AQI = aq.value?.current?.us_aqi ?? null;
    if (al.status === "fulfilled") ALERTS = (al.value.features || []).map((f) => f.properties);
    renderWeather(); renderCommute(); renderAlerts(); renderOneLiner();
  }

  // Backup source: National Weather Service, reshaped to look like Open-Meteo's data
  function nwsCode(txt, isDay) {
    const t = (txt || "").toLowerCase();
    if (/thunder|t-storm/.test(t)) return 95;
    if (/snow/.test(t)) return 73;
    if (/sleet|freezing|ice/.test(t)) return 66;
    if (/shower/.test(t)) return 80;
    if (/drizzle/.test(t)) return 53;
    if (/rain/.test(t)) return /light|slight/.test(t) ? 61 : 63;
    if (/fog|haze|smoke/.test(t)) return 45;
    if (/mostly cloudy|overcast/.test(t) || t === "cloudy") return 3;
    if (/partly/.test(t)) return 2;
    if (/mostly (sunny|clear)/.test(t)) return 1;
    return 0;
  }
  async function nwsWeather(L) {
    const H = { headers: { Accept: "application/geo+json" } };
    const pt = (await fetchJSON(`https://api.weather.gov/points/${L.latitude},${L.longitude}`, H)).properties;
    const [hr, fc] = await Promise.all([fetchJSON(pt.forecastHourly, H), fetchJSON(pt.forecast, H)]);
    const hp = hr.properties.periods.slice(0, 48), fp = fc.properties.periods;
    const pop = (p) => p.probabilityOfPrecipitation?.value ?? 0;
    const h0 = hp[0];
    const days = [];
    fp.forEach((p, i) => {
      const day = ymd(p.startTime);
      let d = days.find((x) => x.time === day);
      if (!d) { d = { time: day, max: null, min: null, code: nwsCode(p.shortForecast, p.isDaytime), pop: 0 }; days.push(d); }
      if (p.isDaytime) { d.max = p.temperature; d.code = nwsCode(p.shortForecast, true); } else d.min = p.temperature;
      d.pop = Math.max(d.pop, pop(p));
    });
    days.forEach((d, i) => { if (d.max == null) d.max = hp.filter((h) => ymd(h.startTime) === d.time).reduce((m, h) => Math.max(m, h.temperature), -99); if (d.min == null) d.min = days[i + 1]?.min ?? d.max - 15; });
    const D = days.slice(0, 7);
    return {
      source: "nws",
      current: { temperature_2m: h0.temperature, apparent_temperature: h0.temperature, relative_humidity_2m: h0.relativeHumidity?.value ?? "--",
        weather_code: nwsCode(h0.shortForecast), wind_speed_10m: parseInt(h0.windSpeed) || 0, wind_gusts_10m: 0, is_day: h0.isDaytime ? 1 : 0 },
      hourly: { time: hp.map((h) => h.startTime), temperature_2m: hp.map((h) => h.temperature), precipitation_probability: hp.map(pop),
        weather_code: hp.map((h) => nwsCode(h.shortForecast)), is_day: hp.map((h) => (h.isDaytime ? 1 : 0)),
        wind_speed_10m: hp.map((h) => parseInt(h.windSpeed) || 0) },
      daily: { time: D.map((d) => d.time), weather_code: D.map((d) => d.code), temperature_2m_max: D.map((d) => d.max), temperature_2m_min: D.map((d) => d.min),
        precipitation_probability_max: D.map((d) => d.pop), sunrise: [], sunset: [], uv_index_max: [] },
    };
  }

  function renderWeather() {
    $("wx-place").textContent = CFG.location.name;
    if (!WX) { $("wx-cond").textContent = "Weather unavailable right now"; return; }
    const c = WX.current, d = WX.daily, h = WX.hourly;
    const w = wmo(c.weather_code, c.is_day);
    $("wx-icon").textContent = w.icon;
    $("wx-temp").textContent = Math.round(c.temperature_2m) + "°";
    $("wx-cond").textContent = w.text;
    $("wx-feels").textContent = `Feels like ${Math.round(c.apparent_temperature)}° · High ${Math.round(d.temperature_2m_max[0])}° / Low ${Math.round(d.temperature_2m_min[0])}°`;
    const chips = [
      `<span class="chip">💨 ${Math.round(c.wind_speed_10m)} mph${c.wind_gusts_10m > c.wind_speed_10m + 8 ? `, gusts ${Math.round(c.wind_gusts_10m)}` : ""}</span>`,
      `<span class="chip">💧 ${c.relative_humidity_2m}%</span>`,
    ];
    if (d.uv_index_max[0] != null) chips.push(`<span class="chip ${d.uv_index_max[0] >= 8 ? "bad" : d.uv_index_max[0] >= 6 ? "warn" : ""}">UV ${Math.round(d.uv_index_max[0])}</span>`);
    if (AQI != null) { const [lbl, cls] = aqiLabel(AQI); chips.push(`<span class="chip ${cls}">Air ${Math.round(AQI)} · ${lbl}</span>`); }
    $("wx-chips").innerHTML = chips.join("");
    $("sun-times").textContent = d.sunrise[0] ? `☀ ${fmt.time(d.sunrise[0])} · 🌙 ${fmt.time(d.sunset[0])}` : "";

    // next 12 hours
    const nowMs = Date.now();
    let start = h.time.findIndex((t) => new Date(t).getTime() + 3600000 > nowMs);
    if (start < 0) start = 0;
    const hrs = [];
    for (let i = start; i < Math.min(start + 12, h.time.length); i++) {
      const p = h.precipitation_probability[i] ?? 0;
      hrs.push(`<div class="hr"><div class="t">${i === start ? "Now" : fmt.hour(h.time[i]).replace(" ", "")}</div>
        <div>${wmo(h.weather_code[i], h.is_day[i]).icon}</div><div class="v">${Math.round(h.temperature_2m[i])}°</div>
        <div class="rain" style="width:${Math.max(4, p * 0.4)}px;opacity:${p ? 1 : 0.15}"></div><div class="p">${p}%</div></div>`);
    }
    $("wx-hourly").innerHTML = hrs.join("");
    $("wx-daily").innerHTML = d.time.map((t, i) => `<div class="day"><div class="d">${i === 0 ? "Today" : prettyYmd(t).slice(0, 3)}</div>
      <div class="i">${wmo(d.weather_code[i]).icon}</div><div><span class="hi">${Math.round(d.temperature_2m_max[i])}°</span>
      <span class="lo">${Math.round(d.temperature_2m_min[i])}°</span></div><div class="p">${d.precipitation_probability_max[i] ?? 0}%</div></div>`).join("");
  }

  // ---------------------------------------------------------------- commute: predicted drive times
  // Uses TomTom routing (free key, saved only in this browser) with historic + live traffic
  // for your next drive to work and drive home. Addresses and key never leave this browser
  // except in the request to TomTom itself.
  let DRIVE = store.get("driveCache", null);
  const hhmmTo12 = (hhmm) => { const [H, M] = hhmm.split(":").map(Number); return `${H % 12 || 12}:${String(M || 0).padStart(2, "0")} ${H < 12 ? "AM" : "PM"}`; };
  // A clock time in the dashboard's time zone -> real instant (handles daylight saving)
  function zonedInstant(ymdStr, hh, mm) {
    const [y, m, d] = ymdStr.split("-").map(Number);
    let t = Date.UTC(y, m - 1, d, hh + 6, mm);
    for (let k = 0; k < 2; k++) {
      const parts = new Intl.DateTimeFormat("en-US", { timeZone: TZ, hour: "numeric", minute: "numeric", hour12: false, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(t));
      const g = Object.fromEntries(parts.map((p) => [p.type, p.value]));
      const got = Date.UTC(+g.year, +g.month - 1, +g.day, +g.hour % 24, +g.minute);
      t += Date.UTC(y, m - 1, d, hh, mm) - got;
    }
    return new Date(t);
  }
  // Next upcoming drive at hh:mm (today, or tomorrow once it's 20+ minutes past)
  function nextDrive(hhmm) {
    const [hh, mm] = hhmm.split(":").map(Number);
    let day = todayYmd(), at = zonedInstant(day, hh, mm);
    if (Date.now() - at.getTime() > 20 * 60000) { day = addDays(day, 1); at = zonedInstant(day, hh, mm); }
    return { at, day, label: day === todayYmd() ? "Today" : "Tomorrow" };
  }
  async function geocode(addr, key) {
    const cache = store.get("geo", {});
    if (cache[addr]) return cache[addr];
    const L = CFG.location;
    const r = await fetchJSON(`https://api.tomtom.com/search/2/geocode/${encodeURIComponent(addr)}.json?key=${encodeURIComponent(key)}&countrySet=US&limit=1&lat=${L.latitude}&lon=${L.longitude}`);
    const pos = r.results?.[0]?.position;
    if (!pos) throw new Error("Address not found: " + addr);
    cache[addr] = [pos.lat, pos.lon]; store.set("geo", cache);
    return cache[addr];
  }
  async function route(from, to, at, key) {
    const live = Math.abs(at.getTime() - Date.now()) < 10 * 60000;
    const url = `https://api.tomtom.com/routing/1/calculateRoute/${from.join(",")}:${to.join(",")}/json?key=${encodeURIComponent(key)}` +
      `&traffic=true&travelMode=car&routeType=fastest&computeTravelTimeFor=all&departAt=${live ? "now" : at.toISOString().replace(/\.\d+Z$/, "Z")}`;
    const sum = (await fetchJSON(url)).routes[0].summary;
    return { min: Math.round(sum.travelTimeInSeconds / 60), free: Math.round((sum.noTrafficTravelTimeInSeconds ?? sum.travelTimeInSeconds) / 60),
      typical: sum.historicTrafficTravelTimeInSeconds ? Math.round(sum.historicTrafficTravelTimeInSeconds / 60) : null,
      miles: sum.lengthInMeters / 1609.34, arrive: sum.arrivalTime, live };
  }
  async function loadDrives(force) {
    const s = settings();
    if (!s.tomtom || !s.home || !s.work) { DRIVE = null; renderCommute(); return; }
    const sig = [s.home, s.work, s.leave, s.homeTime].join("|");
    if (!force && DRIVE && DRIVE.sig === sig && Date.now() - DRIVE.fetched < 10 * 60000) { renderCommute(); return; }
    try {
      const [h, w] = await Promise.all([geocode(s.home, s.tomtom), geocode(s.work, s.tomtom)]);
      const tw = nextDrive(s.leave), th = nextDrive(s.homeTime);
      const [rw, rh] = await Promise.all([route(h, w, tw.at, s.tomtom), route(w, h, th.at, s.tomtom)]);
      DRIVE = { sig, fetched: Date.now(), work: { ...rw, ...tw, at: tw.at.toISOString() }, home: { ...rh, ...th, at: th.at.toISOString() } };
      store.set("driveCache", DRIVE);
    } catch (e) {
      console.warn("drive times", e);
      DRIVE = { sig, fetched: Date.now(), error: String(e.message || e) };
    }
    renderCommute(); renderOneLiner();
  }

  // weather at the hour of a drive
  function wxAt(iso) {
    if (!WX?.hourly) return null;
    const h = WX.hourly, t = new Date(iso).getTime();
    const i = h.time.findIndex((x) => Math.abs(new Date(x).getTime() - t) < 31 * 60000);
    if (i < 0) return null;
    return { i, temp: h.temperature_2m[i], p: h.precipitation_probability[i] ?? 0, w: wmo(h.weather_code[i], h.is_day[i]),
      wind: h.wind_speed_10m?.[i], gust: h.wind_gusts_10m?.[i] };
  }

  function renderCommute() {
    const s = settings(), box = $("commute-tiles");
    const dir = (from, to) => `https://www.google.com/maps/dir/?api=1&origin=${encodeURIComponent(from)}&destination=${encodeURIComponent(to)}&travelmode=driving`;
    const haveAddr = s.home && s.work;
    const tile = (which, label, hhmm, from, to) => {
      const d = DRIVE && !DRIVE.error ? DRIVE[which] : null;
      const nd = nextDrive(hhmm);
      const when = `${nd.label} ${hhmmTo12(hhmm)}`;
      const wx = wxAt(nd.at.toISOString());
      let main = `<div class="dt-min muted">—</div>`, sub = "";
      if (d) {
        const extra = d.min - d.free;
        const cls = extra >= 10 ? "bad" : extra >= 5 ? "warn" : "good";
        const arrive = new Date(d.arrive).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: TZ });
        main = `<div class="dt-min"><b>${d.min}</b> min</div>`;
        sub = `<div class="dt-sub"><span class="${cls}">${extra <= 1 ? "Light traffic" : `+${extra} min traffic`}</span> · arrive ${arrive}${d.live ? " · live" : ""}</div>`;
      }
      const tip = wx ? (wx.temp <= 34 ? "Icy? Leave a few minutes early." : wx.p >= 50 ? "Rain likely. Allow extra time." : (wx.gust ?? 0) >= 30 ? "Gusty winds." : "") : "";
      const wxLine = wx ? `<div class="dt-wx">${wx.w.icon} ${Math.round(wx.temp)}° · <span class="${wx.p >= 50 ? "bad" : wx.p >= 25 ? "warn" : ""}">💧${wx.p}%</span>${wx.wind != null ? ` · 💨${Math.round(wx.wind)} mph` : ""}${tip ? ` · ${tip}` : ""}</div>` : "";
      const link = haveAddr ? `<a class="dt-link" href="${dir(from, to)}" target="_blank" rel="noopener">Map ↗</a>` : "";
      return `<div class="dt"><div class="dt-h"><span>${label}</span><span class="muted">${when}</span>${link}</div>${main}${sub}${wxLine}</div>`;
    };
    box.innerHTML = tile("work", "🚗 To work", s.leave, s.home, s.work) + tile("home", "🏠 Home", s.homeTime, s.work, s.home);
    let note = "";
    if (!haveAddr || !s.tomtom) note = `To show drive times, add ${[!haveAddr ? "your home & work addresses" : "", !s.tomtom ? "a free TomTom key" : ""].filter(Boolean).join(" and ")} in <a href="#" data-open-settings="settings-commute">⚙ Settings</a>. They stay in this browser only.`;
    else if (DRIVE?.error) note = `Couldn't get drive times: ${esc(DRIVE.error)}. Check the addresses and key in ⚙ Settings.`;
    else if (DRIVE) note = `Predicted from TomTom traffic patterns · updated ${fmt.ago(new Date(DRIVE.fetched).toISOString())}`;
    $("commute-note").innerHTML = note;
    const sum = $("card-commute-sum");
    if (sum) sum.textContent = DRIVE?.work ? `To work ${DRIVE.work.min} min · Home ${DRIVE.home.min} min` : "Drive times";
  }
  document.addEventListener("click", (e) => {
    const a = e.target.closest("[data-open-settings]"); if (!a) return;
    e.preventDefault(); openSettings(a.dataset.openSettings);
  });

  // Live weather map (Windy.com embed). Loads on demand to keep phones fast.
  function windyUrl(ov) {
    const L = CFG.location;
    const q = new URLSearchParams({ lat: L.latitude, lon: L.longitude, detailLat: L.latitude, detailLon: L.longitude,
      zoom: ov === "radar" || ov === "rain" ? 8 : 7, level: "surface", overlay: ov, product: ov === "radar" ? "radar" : "ecmwf",
      menu: "", message: "true", marker: "true", calendar: "now", pressure: "", type: "map", location: "coordinates",
      detail: "", metricWind: "mph", metricTemp: "°F", radarRange: "-1" });
    return "https://embed.windy.com/embed2.html?" + q.toString();
  }
  function showMap(ov) {
    ov = ov || store.get("mapOverlay", "radar");
    store.set("mapOverlay", ov);
    document.querySelectorAll("#wx-maptabs .tab").forEach((b) => b.classList.toggle("active", b.dataset.ov === ov));
    $("wx-map").innerHTML = `<iframe title="Live weather map" loading="lazy" src="${windyUrl(ov)}" allowfullscreen></iframe>`;
  }
  function setupMap() {
    $("wx-maptabs").addEventListener("click", (e) => { const ov = e.target.dataset.ov; if (ov) showMap(ov); });
    $("wx-map-load").addEventListener("click", () => showMap());
    const ov = store.get("mapOverlay", "radar");
    document.querySelectorAll("#wx-maptabs .tab").forEach((b) => b.classList.toggle("active", b.dataset.ov === ov));
    // On bigger screens, load the map right away; on phones wait for a tap (saves data & battery)
    if (window.matchMedia("(min-width: 760px)").matches) showMap(ov);
  }

  function renderAlerts() {
    const box = $("alerts");
    if (!ALERTS.length) { box.classList.add("hidden"); return; }
    box.classList.remove("hidden");
    box.innerHTML = ALERTS.slice(0, 4).map((a) => {
      const severe = ["Extreme", "Severe"].includes(a.severity);
      return `<div class="alert ${severe ? "severe" : ""}"><b>⚠ ${esc(a.event)}</b>
        <span class="small">${esc(a.headline || "")}</span>
        <details><summary>Details &amp; what to do</summary><p>${esc(a.description || "")}\n\n${esc(a.instruction || "")}</p></details></div>`;
    }).join("");
  }

  // ---------------------------------------------------------------- gas
  function gasPick() {
    const g = FEED?.gas;
    if (!g) return null;
    if (g.metro?.regular) return { price: g.metro.regular, label: `Regular · ${g.metro.name} avg`, weekAgo: g.metro.week_ago_regular, g };
    if (g.state?.regular) return { price: g.state.regular, label: "Regular · Texas avg", weekAgo: g.state.week_ago_regular, g };
    const hist = g.eia?.history;
    if (hist?.length) return { price: hist[hist.length - 1].value, label: `Regular · ${g.eia.area} avg (weekly)`, weekAgo: hist.length > 1 ? hist[hist.length - 2].value : null, g };
    return null;
  }
  // Recommendation from the 30-day history when we have a week of it, else from last week's price
  function gasCall() {
    const p = gasPick();
    if (!p) return null;
    const h = p.g.history;
    let base = null, label = "";
    if (h && h.days >= 7 && h.avg_30) { base = h.avg_30; label = `the ${h.days >= 30 ? "30" : h.days}-day average`; }
    else if (p.weekAgo) { base = p.weekAgo; label = "a week ago"; }
    if (base == null) return { strong: false, html: "The trend appeareth after a few days of data." };
    const diff = p.price - base, c = Math.round(Math.abs(diff) * 100);
    if (diff <= -0.05) return { strong: true, html: `📉 <b>${c}¢ below</b> ${label}. <b>Fill up today.</b>`,
      olde: `Fuel runneth ${c}¢ cheaper than ${label.replace("a week ago", "a sennight past")} (${fmt.money(p.price)}). Fill thy tank this day!` };
    if (diff >= 0.05) return { strong: true, html: `📈 <b>${c}¢ above</b> ${label}. Fill up only what you need; prices are high.`,
      olde: `Fuel is dear, ${c}¢ above ${label.replace("a week ago", "a sennight past")}. Buy only what thou needest.` };
    return { strong: false, html: `➖ Within ${c}¢ of ${label}. <b>Fill up whenever</b> it's convenient.` };
  }
  function renderGas() {
    const p = gasPick();
    if (!p) { $("gas-price").textContent = "—"; $("gas-label").textContent = "Gas prices load after the first update runs"; return; }
    const g = p.g;
    $("gas-price").textContent = fmt.money(p.price);
    $("gas-label").textContent = p.label;
    $("gas-src").textContent = `${g.source || ""} · ${fmt.ago(g.updated)}`;
    const rows = [];
    if (g.state?.regular && g.metro) rows.push(["Texas avg (regular)", fmt.money(g.state.regular)]);
    const src = g.metro || g.state;
    if (src?.midgrade) rows.push(["Midgrade", fmt.money(src.midgrade)]);
    if (src?.premium) rows.push(["Premium", fmt.money(src.premium)]);
    if (src?.diesel) rows.push(["Diesel", fmt.money(src.diesel)]);
    const us = g.eia?.us_history;
    if (us?.length) rows.push(["U.S. avg (weekly)", fmt.money(us[us.length - 1].value)]);
    $("gas-rows").innerHTML = rows.map(([a, b]) => `<div><span class="muted">${a}</span><span>${b}</span></div>`).join("");

    const tank = Number(settings().tank) || 15;
    const fill = fmt.money(p.price * tank);
    let verdict = gasCall().html;
    const hist = g.history;
    if (hist?.series?.length >= 2) {
      verdict += `<div class="gas-hist">${spark(hist.series.map((x) => x.v), hist.series[hist.series.length - 1].v <= hist.series[0].v)}
        <span class="small muted">${hist.days}-day trend · low ${fmt.money(hist.min)} · high ${fmt.money(hist.max)}</span></div>`;
    } else verdict += `<div class="small muted gas-hist-note" style="margin-top:4px">Price history is being saved daily; the 30-day comparison builds from here.</div>`;
    renderStations();
    $("gas-verdict").innerHTML = `${verdict}<div class="small muted" style="margin-top:6px">A ${tank}-gal fill-up ≈ <b>${fill}</b> at this price.</div>`;
  }

  // Sam's Club price, always shown under the average
  function renderClub() {
    const c = FEED?.gas_stations?.club, box = $("club-gas"), p = gasPick();
    if (!c) {
      box.innerHTML = `<span class="club-name">Sam's Club</span> <span class="muted">price appears once the Google Maps key is added</span>`;
      return;
    }
    const n = c.nearest, ch = c.cheapest;
    const vs = p ? Math.round((n.price - p.price) * 100) : null;
    box.innerHTML = `<span class="club-name">${esc(c.name)}</span> <b class="club-price">${fmt.money(n.price)}</b>` +
      (vs != null ? ` <span class="${vs < 0 ? "up" : "down"}">${vs < 0 ? Math.abs(vs) + "¢ below" : vs + "¢ above"} avg</span>` : "") +
      `<div class="fine"><a href="${esc(n.maps)}" target="_blank" rel="noopener">${esc(n.address || n.name)}</a>${n.miles != null ? ` · ${n.miles.toFixed(1)} mi` : ""}` +
      (ch && ch !== n && ch.price < n.price - 0.004 ? ` · cheapest Sam's: ${fmt.money(ch.price)} (${esc(ch.address || "")})` : "") + `</div>`;
  }

  function renderStations() {
    renderClub();
    const st = FEED?.gas_stations;
    const box = $("gas-stations");
    if (!st?.stations?.length) {
      box.innerHTML = `<li class="empty small gas-stations-hint">Station-by-station prices appear once a Google Maps key is added (see README). Until then, use the buttons below.</li>`;
      return;
    }
    const best = st.stations[0].price;
    box.innerHTML = st.stations.map((x, i) => `<li>
      <a href="${esc(x.maps)}" target="_blank" rel="noopener"><b>${esc(x.name)}</b><span class="addr">${esc(x.address || "")}${x.miles != null ? ` · ${x.miles.toFixed(1)} mi` : ""}</span></a>
      <span class="sp ${i === 0 ? "best" : ""}">${fmt.money(x.price, 2)}${i > 0 && x.price > best ? `<small>+${Math.round((x.price - best) * 100)}¢</small>` : ""}</span></li>`).join("");
    $("gas-stations-meta").textContent = st.updated ? "updated " + fmt.ago(st.updated) : "";
  }

  // ---------------------------------------------------------------- today
  function renderTransfer() {
    const days = CFG.work_schedule?.transfer_days || [];
    const label = CFG.work_schedule?.transfer_label || "Transfer day";
    const t = todayYmd();
    const box = $("transfer-box");
    if (!days.length) { box.classList.add("hidden"); return; }
    if (days.includes(weekdayOf(t))) {
      box.className = "transfer on";
      box.innerHTML = `<b>🚚 ${esc(label)}</b><div class="small">Scheduled transfer between warehouses today.</div>`;
    } else {
      let n = 1; while (n < 8 && !days.includes(weekdayOf(addDays(t, n)))) n++;
      box.className = "transfer";
      box.innerHTML = `<b>Next transfer: ${prettyYmd(addDays(t, n))}</b><div class="small muted">${n === 1 ? "Tomorrow" : `In ${n} days`}</div>`;
    }
  }

  function renderReminders() {
    const list = store.get("reminders", []);
    $("reminders").innerHTML = list.length ? list.map((r, i) => `<li class="${r.done ? "done" : ""}">
      <input type="checkbox" data-i="${i}" ${r.done ? "checked" : ""}><span>${esc(r.text)}</span><button data-del="${i}" title="Remove">×</button></li>`).join("")
      : `<li class="empty">Nothing yet. Add one below.</li>`;
  }
  $("reminders").addEventListener("change", (e) => {
    const i = e.target.dataset.i; if (i == null) return;
    const list = store.get("reminders", []); list[i].done = e.target.checked; store.set("reminders", list); renderReminders();
  });
  $("reminders").addEventListener("click", (e) => {
    const i = e.target.dataset.del; if (i == null) return;
    const list = store.get("reminders", []); list.splice(i, 1); store.set("reminders", list); renderReminders();
  });
  $("add-reminder").addEventListener("submit", (e) => {
    e.preventDefault();
    const v = $("reminder-text").value.trim(); if (!v) return;
    const list = store.get("reminders", []); list.push({ text: v, done: false }); store.set("reminders", list);
    $("reminder-text").value = ""; renderReminders();
  });

  function nextBillDates() {
    const t = todayYmd();
    const out = [];
    for (const [name, a, b] of parseLines(settings().bills)) {
      let next = null;
      const every = /^every\s+(\d+)/i.exec(a || "");
      if (every && /^\d{4}-\d{2}-\d{2}$/.test(b || "")) {
        const step = +every[1]; let d = b;
        const gap = daysBetween(d, t);
        if (gap > 0) d = addDays(d, Math.ceil(gap / step) * step);
        next = d;
      } else if (/^\d{1,2}$/.test(a || "")) {
        const dom = Math.min(+a, 28) === +a ? +a : +a; // allow 1–31
        const [y, m] = t.split("-").map(Number);
        const mk = (yy, mm) => {
          const last = new Date(Date.UTC(yy, mm, 0)).getUTCDate();
          return `${yy}-${String(mm).padStart(2, "0")}-${String(Math.min(dom, last)).padStart(2, "0")}`;
        };
        next = mk(y, m);
        if (next < t) next = m === 12 ? mk(y + 1, 1) : mk(y, m + 1);
      }
      if (next) out.push({ name, date: next, days: daysBetween(t, next) });
    }
    return out.sort((x, y) => x.days - y.days);
  }
  function renderBills() {
    const bills = nextBillDates();
    $("bills").innerHTML = bills.length ? bills.slice(0, 6).map((b) => `<li class="${b.days === 0 ? "today" : b.days <= 3 ? "soon" : ""}">
      <span>${esc(b.name)}</span><span class="when">${b.days === 0 ? "Today" : b.days === 1 ? "Tomorrow" : `${prettyYmd(b.date)} · ${b.days}d`}</span></li>`).join("")
      : `<li class="empty">Add bills and paydays in Settings. They stay in this browser only.</li>`;
  }

  // ---------------------------------------------------------------- countdowns
  function countdownList() {
    const s = settings();
    const lines = s.countdowns == null ? (CFG.countdowns || []).map((c) => [c.label, c.date]) : parseLines(s.countdowns);
    const t = todayYmd(), y = +t.slice(0, 4);
    return lines.map(([name, d]) => {
      d = d || "";
      // "MM-DD" = every year (birthdays, holidays)
      if (/^\d{2}-\d{2}$/.test(d)) d = `${y}-${d}` >= t ? `${y}-${d}` : `${y + 1}-${d}`;
      return [name, d];
    }).filter(([, d]) => /^\d{4}-\d{2}-\d{2}$/.test(d) && d >= t)
      .map(([name, d]) => ({ name, date: d, days: daysBetween(t, d) })).sort((a, b) => a.days - b.days);
  }
  function renderCountdowns() {
    const list = countdownList();
    $("countdowns").innerHTML = list.length ? list.slice(0, 6).map((c) => `<li class="${c.days === 0 ? "today" : ""}"><span>${esc(c.name)}</span>
      <span class="when">${c.days === 0 ? "Today!" : `${c.days} day${c.days === 1 ? "" : "s"}`}</span></li>`).join("") : `<li class="empty">No countdowns yet.</li>`;
  }

  // ---------------------------------------------------------------- sports
  const VERB = { nhl: "take the ice", nba: "take the hardwood", nfl: "take the field", ncaaf: "take the field" };
  function gameLine(g) {
    if (!g) return "";
    const vs = g.home ? "vs" : "@";
    if (g.state === "in") return `<span class="live-dot"></span><b>${esc(g.score ?? "")}–${esc(g.opp_score ?? "")}</b> ${vs} ${esc(g.opponent)} · ${esc(g.detail || "Live")}`;
    if (g.state === "post" || g.completed) return `<span class="res-${g.result || ""}">${g.result || ""}</span> ${esc(g.score ?? "")}–${esc(g.opp_score ?? "")} ${vs} ${esc(g.opponent)} <span class="muted">· ${fmt.date(g.date)}</span>`;
    const when = ymd(g.date) === todayYmd() ? `Today ${fmt.time(g.date)}` : `${fmt.date(g.date)}, ${fmt.time(g.date)}`;
    return `${vs} ${esc(g.opponent)} · ${when}${g.tv ? ` <span class="muted">· ${esc(g.tv.split(",")[0])}</span>` : ""}`;
  }
  function renderSports() {
    const teams = FEED?.teams || [];
    $("sports-updated").textContent = FEED ? "Updated " + fmt.ago(FEED.generated) : "";
    const phone = isPhone();
    if (phone && teams.length) {
      $("teams").innerHTML = teams.map((t) => {
        const g = t.live || t.last;
        const res = t.live ? `<span class="live-dot"></span>${esc(t.live.score)}–${esc(t.live.opp_score)} ${t.live.home ? "vs" : "@"} ${esc(t.live.opponent)}`
          : t.last ? `<span class="res-${t.last.result || ""}">${t.last.result || ""}</span> ${esc(t.last.score)}–${esc(t.last.opp_score)} ${t.last.home ? "vs" : "@"} ${esc(t.last.opponent)}` : "";
        const nx = t.next ? `Next: ${ymd(t.next.date) === todayYmd() ? "<b>Today " + fmt.time(t.next.date) + "</b>" : fmt.date(t.next.date) + " " + fmt.time(t.next.date)} ${t.next.home ? "vs" : "@"} ${esc(t.next.opponent)}${t.next.tv ? " · " + esc(t.next.tv.split(",")[0]) : ""}` : "No game scheduled";
        return `<div class="team-row">${t.logo ? `<img src="${esc(t.logo)}" alt="">` : ""}<div><div class="l1"><b>${esc(t.short)}</b> <span class="muted">${esc(t.record || "")}</span>${res ? " · " + res : ""}</div><div class="l2">${nx}</div></div></div>`;
      }).join("");
    } else
    $("teams").innerHTML = teams.length ? teams.map((t) => `<div class="team">
      <div class="team-top">${t.logo ? `<img src="${esc(t.logo)}" alt="">` : ""}<div><div class="n">${esc(t.short)}</div>
      <div class="r">${esc(t.record || "")}${t.standing ? " · " + esc(t.standing) : ""}</div></div></div>
      ${t.live ? `<div class="game"><div class="lbl">Live</div>${gameLine(t.live)}</div>` : ""}
      ${t.last ? `<div class="game"><div class="lbl">Last</div>${gameLine(t.last)}</div>` : ""}
      <div class="game"><div class="lbl">Next</div>${t.next ? gameLine(t.next) : '<span class="muted">No game scheduled</span>'}</div>
    </div>`).join("") : `<div class="empty">Scores load after the first update runs.</div>`;

    // game-day banner
    const playing = teamsPlayingToday();
    const gd = $("gameday");
    if (!playing.length) { gd.classList.add("hidden"); }
    else {
      gd.classList.remove("hidden");
      gd.innerHTML = playing.map((t) => {
        const g = t.live || (t.next && ymd(t.next.date) === todayYmd() ? t.next : t.last);
        let line;
        if (t.live) line = `<span class="live">LIVE</span> · ${esc(t.live.score)}–${esc(t.live.opp_score)} ${t.live.home ? "vs" : "@"} ${esc(t.live.opponent)} · ${esc(t.live.detail || "")}`;
        else if (g.state === "pre") line = `Tonight: ${t.short} ${g.home ? "vs" : "@"} ${esc(g.opponent)} · ${fmt.time(g.date)}${g.tv ? " · " + esc(g.tv) : ""}`;
        else line = `Final: ${g.result === "W" ? "Win" : g.result === "L" ? "Loss" : ""} ${esc(g.score)}–${esc(g.opp_score)} ${g.home ? "vs" : "@"} ${esc(g.opponent)}`;
        return `<div class="gd-item">${t.logo ? `<img src="${esc(t.logo)}" alt="">` : ""}<div><div class="gd-title">${esc(t.short)} game day</div><div>${line}</div></div></div>`;
      }).join("");
    }
  }

  function renderGolf() {
    const tours = FEED?.golf_tours || (FEED?.golf ? [{ tour: "PGA Tour", ...FEED.golf }] : []);
    const now = Date.now(), day = 86400000;
    const rel = tours.filter((g) => g.event).map((g) => {
      const start = new Date(g.date).getTime(), end = g.end ? new Date(g.end).getTime() + day : start + 4 * day;
      let kind = null;
      if (g.state === "in") kind = "live";
      else if (g.state === "post" && now - end < 3 * day) kind = "final";
      else if (g.state === "pre" && start - now < 21 * day) kind = "next";
      return { ...g, kind, start };
    });
    const show = rel.filter((g) => g.kind).sort((a, b) => ({ live: 0, final: 1, next: 2 }[a.kind] - { live: 0, final: 1, next: 2 }[b.kind]) || a.start - b.start);
    const lb = (g) => (g.leaders || []).filter((p) => p.name).slice(0, 3);
    let html = show.map((g) => `<div class="golf-ev-row">
        <div class="golf-tour">${esc(g.tour)} · <span class="${g.kind === "live" ? "live" : ""}">${g.kind === "live" ? "LIVE · " + esc(g.detail || "") : g.kind === "final" ? "Final" : "Starts " + prettyYmd(g.date.slice(0, 10))}</span></div>
        <div class="golf-ev">${esc(g.event)}</div>
        ${g.kind !== "next" && lb(g).length ? `<ol class="golf-lb">${lb(g).map((p, i) => `<li><span class="pos">${i + 1}</span><span>${esc(p.name)}</span><span class="sc">${esc(p.score ?? "")}</span></li>`).join("")}</ol>` : ""}
      </div>`).join("");
    if (!html) {
      const nxt = rel.filter((g) => g.state === "pre").sort((a, b) => a.start - b.start)[0];
      html = `<div class="empty">Off-season.${nxt ? ` Next up: <b>${esc(nxt.event)}</b> (${esc(nxt.tour)}), ${prettyYmd(nxt.date.slice(0, 10))}.` : ""}</div>`;
    }
    $("golf").innerHTML = html;
    $("golf-status").textContent = show.some((g) => g.kind === "live") ? "Live now" : "";
    // golf headlines (incl. Optum Golf Games & other TV events)
    const groups = FEED?.golf_news || [];
    const items = [], seen = new Set(), max = Math.max(0, ...groups.map((g) => g.items.length));
    for (let i = 0; i < max; i++) groups.forEach((g) => { const it = g.items[i]; if (it && !seen.has(it.title)) { seen.add(it.title); items.push({ ...it, topic: g.label }); } });
    const golfFromNews = (FEED?.news || []).find((g) => g.label === "Golf")?.items || [];
    const list = (items.length ? items : golfFromNews).slice(0, 4);
    $("golf-news").innerHTML = list.length ? list.map((i) => `<li><a href="${esc(i.link)}" target="_blank" rel="noopener">${esc(i.title)}</a>
      <div class="src">${esc(i.topic && i.topic !== "Golf" ? i.topic + " · " : "")}${esc(i.source || "")}${i.published ? " · " + fmt.ago(i.published) : ""}</div></li>`).join("") : `<li class="empty">No golf headlines right now.</li>`;
  }


  // ---------------------------------------------------------------- news
  function tabbedList(groups, tabsEl, listEl, key, compact) {
    if (!groups?.length) { listEl.innerHTML = `<li class="empty">Headlines load after the first update runs.</li>`; return; }
    let active = store.get(key, "All");
    const labels = ["All", ...groups.map((g) => g.label)];
    if (!labels.includes(active)) active = "All";
    tabsEl.innerHTML = labels.map((l) => `<button class="tab ${l === active ? "active" : ""}" data-l="${esc(l)}">${esc(l)}</button>`).join("");
    let items;
    if (active === "All") {
      // round-robin so every topic shows up near the top
      items = []; const max = Math.max(...groups.map((g) => g.items.length));
      for (let i = 0; i < max; i++) groups.forEach((g) => g.items[i] && items.push({ ...g.items[i], topic: g.label }));
      items = items.slice(0, compact ? 8 : isPhone() ? groups.length : 12);
    } else items = (groups.find((g) => g.label === active)?.items || []).map((i) => ({ ...i, topic: active }));
    listEl.innerHTML = items.length ? items.map((i) => `<li><a href="${esc(i.link)}" target="_blank" rel="noopener">${esc(i.title)}</a>
      <div class="src">${esc(i.topic)} · ${esc(i.source || "")}${i.published ? " · " + fmt.ago(i.published) : ""}</div></li>`).join("")
      : `<li class="empty">Nothing new in the last few days.</li>`;
    tabsEl.onclick = (e) => { const l = e.target.dataset.l; if (!l) return; store.set(key, l); tabbedList(groups, tabsEl, listEl, key, compact); };
  }
  function renderNews() {
    $("news-updated").textContent = FEED ? "Updated " + fmt.ago(FEED.generated) : "";
    tabbedList(FEED?.news, $("news-tabs"), $("news-list"), "newsTab", false);
    tabbedList(FEED?.collectibles, $("col-tabs"), $("col-list"), "colTab", true);
    const heb = (FEED?.heb || []).flatMap((g) => g.items).slice(0, 4);
    $("heb-news").innerHTML = heb.length ? heb.map((i) => `<li><a href="${esc(i.link)}" target="_blank" rel="noopener">${esc(i.title)}</a>
      <div class="src">${esc(i.source || "")}${i.published ? " · " + fmt.ago(i.published) : ""}</div></li>`).join("") : `<li class="empty">No H-E-B news right now.</li>`;
  }

  function renderHebWeek() {
    // H-E-B weekly ad runs Wednesday through Tuesday
    const t = todayYmd();
    const back = (weekdayOf(t) - 3 + 7) % 7;
    const start = addDays(t, -back), next = addDays(start, 7);
    $("heb-week").innerHTML = `<b>${back === 0 ? "🆕 New ad out today!" : "This week's ad"}</b>
      <div class="small muted">Runs ${prettyYmd(start)} – ${prettyYmd(addDays(start, 6))} · next ad ${prettyYmd(next)}</div>`;
  }

  // ---------------------------------------------------------------- markets
  function spark(vals, up) {
    if (!vals || vals.length < 2) return "";
    const min = Math.min(...vals), max = Math.max(...vals), w = 72, h = 26, r = max - min || 1;
    const pts = vals.map((v, i) => `${(i / (vals.length - 1)) * w},${h - 2 - ((v - min) / r) * (h - 4)}`).join(" ");
    return `<svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="none"><polyline fill="none" stroke="var(${up ? "--good" : "--bad"})" stroke-width="1.6" points="${pts}"/></svg>`;
  }
  function renderMarkets() {
    const m = FEED?.markets || [];
    $("mk-updated").textContent = FEED ? fmt.ago(FEED.generated) : "";
    let lastGroup = null;
    $("markets").innerHTML = m.length ? m.map((q) => {
      const grp = q.symbol.endsWith("-USD") ? "Crypto" : "Stock market";
      const head = grp !== lastGroup ? `<li class="mk-group">${grp}</li>` : ""; lastGroup = grp;
      return head + mkRow(q);
    }).join("") : `<li class="empty">Market data loads after the first update runs.</li>`;
  }
  function mkRow(q) {
    return [q].map((q) => {
      if (q.error || q.price == null) return `<li><span class="lbl">${esc(q.label)}</span><span></span><span class="chg muted">n/a</span></li>`;
      const up = (q.change ?? 0) >= 0;
      const px = q.price >= 1000 ? q.price.toLocaleString("en-US", { maximumFractionDigits: 0 }) : q.price >= 10 ? q.price.toFixed(2) : q.price.toFixed(4);
      return `<li><div><div class="lbl">${esc(q.label)}</div><div class="px">${q.symbol.includes("USD") || q.symbol.endsWith("=F") ? "$" : ""}${px}</div></div>
        ${spark(q.spark, up)}<span class="chg ${up ? "up" : "down"}">${up ? "▲" : "▼"} ${Math.abs(q.change_pct ?? 0).toFixed(2)}%</span></li>`;
    }).join("");
  }

  // ---------------------------------------------------------------- collectibles
  const ebaySold = (name) => `https://www.ebay.com/sch/i.html?_nkw=${encodeURIComponent(name)}&LH_Sold=1&LH_Complete=1`;
  const ebayNew = (name) => `https://www.ebay.com/sch/i.html?_nkw=${encodeURIComponent(name)}&_sop=15`;
  const KIND = { want: "Want", own: "Own", sell: "Selling" };

  // ----- eBay fee math (U.S. eBay, most categories incl. action figures)
  // Final value fee = fee% of the buyer's total (item + shipping charged + sales tax) + per-order fee
  // ($0.30 if the order is $10 or less, $0.40 above). All editable under "Fee settings".
  const SELL_DEFAULTS = { fee: 13.6, tax: 8.25, ship: 8, buyerShip: true };
  const sellCfg = () => ({ ...SELL_DEFAULTS, ...store.get("sellcfg", {}) });
  function payout(price, ship) {
    const c = sellCfg();
    ship = ship ?? c.ship;
    const charged = price + (c.buyerShip ? ship : 0);
    const total = charged * (1 + c.tax / 100);
    const fee = total * c.fee / 100 + (total <= 10 ? 0.30 : 0.40);
    return { fee, net: charged - fee - ship, ship };
  }
  function breakEven(paid, ship) {
    let lo = 0, hi = Math.max(50, paid * 3 + 50);
    for (let k = 0; k < 40; k++) { const mid = (lo + hi) / 2; payout(mid, ship).net >= paid ? hi = mid : lo = mid; }
    return hi;
  }
  const signed = (n) => `<b class="${n >= 0 ? "up" : "down"}">${n >= 0 ? "+" : "−"}${fmt.money(Math.abs(n))}</b>`;
  let openPanel = null; // "edit:3" or "sold:3"

  // eBay market data: published under scrambled labels, matched here by name
  const KEYS = {};
  const normName = (n) => n.toLowerCase().split(/\s+/).filter(Boolean).join(" ");
  async function ensureKeys(names) {
    const todo = names.filter((n) => !(n in KEYS));
    if (!todo.length || !crypto?.subtle) return false;
    for (const n of todo) {
      const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(normName(n)));
      KEYS[n] = [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 16);
    }
    return true;
  }
  const market = (name) => (FEED?.ebay && KEYS[name]) ? FEED.ebay[KEYS[name]] : null;
  function marketLine(w) {
    const mk = market(w.name);
    if (!mk) return "";
    if (!mk.count) return `<span class="mk muted">eBay: no current listings found</span>`;
    const base = `eBay now: ${mk.count} listed · low ${fmt.money(mk.low)} · typical ${fmt.money(mk.median)}`;
    if (w.kind === "sell" && w.ask) {
      const pct = Math.round((w.ask / mk.median - 1) * 100);
      const v = pct > 15 ? `<span class="warn">⬆ ${pct}% above typical, may sit a while</span>`
        : pct < -10 ? `<span class="up">⬇ ${-pct}% below typical, you could ask more</span>` : `<span class="up">✓ priced right</span>`;
      return `<span class="mk">${base} · ${v}</span>`;
    }
    if (w.kind === "want" && w.price && mk.low <= w.price)
      return `<span class="mk hot">🔥 <a href="${esc(mk.low_url || ebayNew(w.name))}" target="_blank" rel="noopener">${fmt.money(mk.low)} listed</a>, under your ${fmt.money(w.price)} target!</span>`;
    if (w.kind === "own") return `<span class="mk">${base} · worth about <b>${fmt.money(mk.median)}</b></span>`;
    return `<span class="mk">${base}</span>`;
  }
  function wantDeals() {
    return store.get("watch", []).filter((w) => w.kind === "want" && w.price).map((w) => ({ w, mk: market(w.name) }))
      .filter((x) => x.mk && x.mk.count && x.mk.low <= x.w.price);
  }

  function renderWatch() {
    const list = store.get("watch", []);
    const order = { sell: 0, own: 1, want: 2 };
    const sorted = list.map((w, i) => ({ ...w, i })).sort((a, b) => order[a.kind] - order[b.kind]);
    $("watchlist").innerHTML = sorted.length ? sorted.map((w) => {
      let money = "", actions = "", panel = "";
      if (w.kind === "want" && w.price) money = `<span class="pr">buy at ≤ ${fmt.money(w.price)}</span>`;
      if (w.kind === "own" && w.price) money = `<span class="pr">paid ${fmt.money(w.price)}</span>`;
      if (w.kind === "sell") {
        if (w.ask) {
          const p = payout(w.ask, w.ship);
          const profit = w.price != null ? p.net - w.price : null;
          money = `<span class="pr">ask ${fmt.money(w.ask)} → you keep <b>${fmt.money(p.net)}</b>${profit != null ? ` · profit ${signed(profit)}` : ""}
            <span class="fine">eBay fee ${fmt.money(p.fee)} · shipping ${fmt.money(p.ship)}${w.price != null ? ` · paid ${fmt.money(w.price)} · break-even ask ${fmt.money(breakEven(w.price, w.ship))}` : ""}</span></span>`;
        } else money = `<span class="pr">add an asking price to see your profit</span>`;
        actions = `<span class="acts"><button class="mini" data-act="edit" data-i="${w.i}">Edit</button><button class="mini good" data-act="sold" data-i="${w.i}">✓ Sold</button></span>`;
        if (openPanel === `edit:${w.i}`) panel = `<form class="panel" data-form="edit" data-i="${w.i}">
            <label>Ask $<input name="ask" type="number" step="0.01" min="0" value="${w.ask ?? ""}"></label>
            <label>Paid $<input name="paid" type="number" step="0.01" min="0" value="${w.price ?? ""}"></label>
            <label>Shipping $<input name="ship" type="number" step="0.01" min="0" value="${w.ship ?? sellCfg().ship}"></label>
            <button class="btn">Save</button><button type="button" class="btn ghost" data-act="close">Cancel</button></form>`;
        if (openPanel === `sold:${w.i}`) panel = `<form class="panel" data-form="sold" data-i="${w.i}">
            <label>Sold for $<input name="sold" type="number" step="0.01" min="0" value="${w.ask ?? ""}" required></label>
            <label>Shipping I paid $<input name="ship" type="number" step="0.01" min="0" value="${w.ship ?? sellCfg().ship}"></label>
            <button class="btn">Record sale</button><button type="button" class="btn ghost" data-act="close">Cancel</button></form>`;
      }
      const links = w.kind === "want"
        ? `<a href="${ebayNew(w.name)}" target="_blank" rel="noopener">cheapest listings</a>`
        : `<a href="${ebaySold(w.name)}" target="_blank" rel="noopener">what it sold for</a> · <a href="${ebayNew(w.name)}" target="_blank" rel="noopener">current listings</a>`;
      return `<li><span class="tag ${w.kind}">${KIND[w.kind] || w.kind}</span>
        <span class="name">${esc(w.name)}<span class="links">${links}</span></span>${money}${marketLine(w)}${actions}
        <button class="del" data-del="${w.i}" title="Remove">×</button>${panel}</li>`;
    }).join("") : `<li class="empty">Add figures you're selling (paid + asking price), own, or want (target price).</li>`;

    if (FEED?.ebay) ensureKeys(list.map((w) => w.name)).then((changed) => { if (changed) { renderWatch(); renderOneLiner(); } });
    const sell = list.filter((w) => w.kind === "sell" && w.ask);
    const keep = sell.reduce((a, w) => a + payout(w.ask, w.ship).net, 0);
    const cost = sell.reduce((a, w) => a + (w.price || 0), 0);
    $("watch-summary").innerHTML = sell.length ? `${sell.length} for sale · asking ${fmt.money(sell.reduce((a, w) => a + w.ask, 0))} · you'd keep ${fmt.money(keep)} · profit ${signed(keep - cost)}` : "";
    const links = CFG.collectibles_links || [];
    $("col-links").innerHTML = links.map((l) => `<a class="btn ghost" href="${esc(l.url)}" target="_blank" rel="noopener">${esc(l.label)}</a>`).join("");
    renderSales();
  }

  function renderSales() {
    const sales = store.get("sales", []);
    const box = $("sales-log");
    if (!sales.length) { box.innerHTML = `<p class="small muted">When something sells, tap <b>✓ Sold</b>. Your sales, fees and profit add up here by month.</p>`; return; }
    const byMonth = {};
    sales.forEach((x) => { const m = x.date.slice(0, 7); (byMonth[m] ||= []).push(x); });
    const months = Object.keys(byMonth).sort().reverse();
    const mName = (m) => new Date(m + "-15T12:00:00Z").toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
    const sum = (arr, k) => arr.reduce((a, x) => a + (x[k] || 0), 0);
    const all = sales;
    box.innerHTML = `<div class="sales-total">All time: <b>${all.length}</b> sold · sales ${fmt.money(sum(all, "sold"))} · eBay fees ${fmt.money(sum(all, "fee"))} · profit ${signed(sum(all, "profit"))}</div>` +
      months.slice(0, 6).map((m) => {
        const arr = byMonth[m];
        return `<details ${m === months[0] ? "open" : ""}><summary><span>${mName(m)}</span><span>${arr.length} sold · profit ${signed(sum(arr, "profit"))}</span></summary>
          <ul class="sales">${arr.map((x) => `<li><span>${esc(x.name)}<span class="fine">${prettyYmd(x.date)} · sold ${fmt.money(x.sold)} · fee ${fmt.money(x.fee)} · ship ${fmt.money(x.ship)}${x.paid != null ? ` · paid ${fmt.money(x.paid)}` : ""}</span></span>
            <span>${signed(x.profit)}<button class="del" data-undo="${sales.indexOf(x)}" title="Undo this sale">↺</button></span></li>`).join("")}</ul></details>`;
      }).join("");
  }

  $("watchlist").addEventListener("click", (e) => {
    const b = e.target.closest("button"); if (!b) return;
    if (b.dataset.del != null) {
      const list = store.get("watch", []); list.splice(+b.dataset.del, 1); store.set("watch", list); openPanel = null; renderWatch(); return;
    }
    if (b.dataset.act === "close") { openPanel = null; renderWatch(); return; }
    if (b.dataset.act) { const key = `${b.dataset.act}:${b.dataset.i}`; openPanel = openPanel === key ? null : key; renderWatch(); }
  });
  $("watchlist").addEventListener("submit", (e) => {
    e.preventDefault();
    const f = e.target, i = +f.dataset.i, list = store.get("watch", []), w = list[i];
    if (!w) return;
    const num = (n) => { const v = parseFloat(f[n].value); return isNaN(v) ? null : v; };
    if (f.dataset.form === "edit") {
      w.ask = num("ask"); w.price = num("paid"); w.ship = num("ship");
    } else {
      const sold = num("sold"); if (sold == null) return;
      const p = payout(sold, num("ship"));
      const sales = store.get("sales", []);
      sales.push({ name: w.name, sold, ship: p.ship, fee: +p.fee.toFixed(2), net: +p.net.toFixed(2), paid: w.price,
        profit: +(p.net - (w.price || 0)).toFixed(2), date: todayYmd() });
      store.set("sales", sales);
      list.splice(i, 1);
    }
    store.set("watch", list); openPanel = null; renderWatch();
  });
  $("sales-log").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-undo]"); if (!b) return;
    const sales = store.get("sales", []); const [x] = sales.splice(+b.dataset.undo, 1); store.set("sales", sales);
    // put it back on the for-sale list
    const list = store.get("watch", []); list.push({ name: x.name, kind: "sell", price: x.paid ?? null, ask: x.sold, ship: x.ship }); store.set("watch", list);
    renderWatch();
  });

  const syncWatchForm = () => {
    const k = $("watch-kind").value;
    $("watch-price").placeholder = k === "want" ? "Target $" : "Paid $";
    $("watch-ask").classList.toggle("hidden", k !== "sell");
    $("watch-ask").parentElement.classList.toggle("no-ask", k !== "sell");
    const ask = parseFloat($("watch-ask").value), paid = parseFloat($("watch-price").value);
    const pv = $("watch-preview");
    if (k === "sell" && ask > 0) {
      const p = payout(ask);
      pv.innerHTML = `At ${fmt.money(ask)} you'd keep <b>${fmt.money(p.net)}</b> after a ${fmt.money(p.fee)} eBay fee and ${fmt.money(p.ship)} shipping` +
        (paid >= 0 ? ` · profit ${signed(p.net - paid)} · break-even ${fmt.money(breakEven(paid))}` : "");
    } else if (k === "sell" && paid >= 0) pv.innerHTML = `To break even you'd need to ask at least <b>${fmt.money(breakEven(paid))}</b>.`;
    else pv.innerHTML = "";
  };
  ["watch-kind", "watch-ask", "watch-price"].forEach((id) => $(id).addEventListener("input", syncWatchForm));
  syncWatchForm();
  $("add-watch").addEventListener("submit", (e) => {
    e.preventDefault();
    const name = $("watch-name").value.trim(); if (!name) return;
    const list = store.get("watch", []);
    const num = (id) => { const v = parseFloat($(id).value); return isNaN(v) ? null : v; };
    list.push({ name, kind: $("watch-kind").value, price: num("watch-price"), ask: num("watch-ask") });
    store.set("watch", list); $("watch-name").value = ""; $("watch-price").value = ""; $("watch-ask").value = ""; syncWatchForm(); renderWatch();
  });

  // copy figure list for the EBAY_ITEMS GitHub secret
  $("ebay-copy").addEventListener("click", async () => {
    const lines = store.get("watch", []).map((w) => [w.name, w.kind, w.price ?? "", w.kind === "sell" ? (w.ask ?? "") : ""].join(" | ").replace(/( \| )+$/, ""));
    const box = $("ebay-list");
    box.value = lines.join("\n"); box.classList.remove("hidden"); box.select();
    try { await navigator.clipboard.writeText(box.value); $("ebay-copy").textContent = "Copied ✓"; } catch { document.execCommand("copy"); $("ebay-copy").textContent = "Copied ✓"; }
    setTimeout(() => ($("ebay-copy").textContent = "Copy my list for GitHub"), 2500);
  });

  // fee settings (inline)
  function renderFeeSettings() {
    const c = sellCfg(), f = $("fee-form");
    f.fee.value = c.fee; f.tax.value = c.tax; f.ship.value = c.ship; f.buyerShip.checked = c.buyerShip;
  }
  $("fee-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const f = e.target, v = (n, d) => { const x = parseFloat(f[n].value); return isNaN(x) ? d : x; };
    store.set("sellcfg", { fee: v("fee", 13.6), tax: v("tax", 8.25), ship: v("ship", 8), buyerShip: f.buyerShip.checked });
    $("fee-details").open = false; renderWatch(); syncWatchForm();
  });
  renderFeeSettings();

  // ---------------------------------------------------------------- commute + links
  function renderLinks() {
    const links = parseLines(settings().links).filter(([, u]) => /^https?:\/\//i.test(u || ""));
    $("quick-links").innerHTML = links.map(([n, u]) => {
      let host = ""; try { host = new URL(u).hostname; } catch { /* bad url */ }
      return `<a href="${esc(u)}" target="_blank" rel="noopener"><img alt="" src="https://www.google.com/s2/favicons?domain=${esc(host)}&sz=64">${esc(n)}</a>`;
    }).join("") || `<div class="empty">Add links in Settings.</div>`;
  }

  // ---------------------------------------------------------------- old-English one-liner
  const ORD = ["", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];
  function oldHour(iso) {
    const h24 = +new Date(iso).toLocaleString("en-US", { hour: "numeric", hour12: false, timeZone: TZ }) % 24;
    const min = +new Date(iso).toLocaleString("en-US", { minute: "numeric", timeZone: TZ });
    const h12 = ORD[h24 % 12 || 12];
    const part = h24 < 12 ? "in the morn" : h24 < 17 ? "past noon" : "at eventide";
    return `${min >= 30 ? "half past " : ""}${h12} o'the clock ${part}`;
  }
  // ---------------------------------------------------------------- Today at a Glance (old English)
  // Picks up to 5 of the most important things today, in priority order.
  function glanceItems() {
    const items = []; // {p: priority (lower = more important), icon, text}
    const t = todayYmd();
    const add = (p, icon, text) => items.push({ p, icon, text });

    // 1. official weather alerts
    ALERTS.slice(0, 2).forEach((a) => {
      const sev = ["Extreme", "Severe"].includes(a.severity);
      add(sev ? 0 : 1, "⚠️", `Take heed! A ${a.event} is proclaimed upon the land. Look thou to the warning below.`);
    });
    // 2. freeze / heat from the forecast
    if (WX) {
      const d = WX.daily;
      const lo = Math.round(d.temperature_2m_min[0]), hi = Math.round(d.temperature_2m_max[0]);
      const loTomorrow = Math.round(d.temperature_2m_min[1] ?? 99);
      const freeze = Math.min(lo, loTomorrow);
      if (freeze <= 32 && !ALERTS.some((a) => /freeze|frost|cold/i.test(a.event))) add(1, "🥶", `Frost shall bite ere the morrow's dawn (${freeze}°). Guard thy pipes and warm thy wagon.`);
      if (hi >= 100 && !ALERTS.some((a) => /heat/i.test(a.event))) add(1, "🥵", `The sun is merciless this day (${hi}°). See that thy crew drinketh deep of water.`);
    }
    // 3. your teams today (or live)
    for (const tm of (FEED?.teams || [])) {
      const verb = VERB[(tm.league || "").toLowerCase()] || "take the field";
      if (tm.live) add(2, "🔴", `The ${tm.short} do battle with the ${tm.live.opponent} even now: ${tm.live.score} to ${tm.live.opp_score}.`);
      else if (tm.next && ymd(tm.next.date) === t) add(2, "🏟️", `The ${tm.short} ${verb} against the ${tm.next.opponent} at ${oldHour(tm.next.date)}${tm.next.tv ? `, upon ${tm.next.tv.split(",")[0]}` : ""}.`);
    }
    // 4. payday & bills due today / tomorrow
    nextBillDates().filter((b) => b.days <= 1).forEach((b) => {
      const when = b.days === 0 ? "this very day" : "on the morrow";
      add(3, /pay/i.test(b.name) ? "💰" : "🧾", /pay/i.test(b.name) ? `Rejoice! Thy wages arrive ${when}.` : `Mind thou: ${b.name} cometh due ${when}.`);
    });
    // 4b. heavy traffic on an upcoming drive (within 3 hours)
    if (DRIVE && !DRIVE.error) for (const [k, lbl] of [["work", "the road to thy labors"], ["home", "the road homeward"]]) {
      const d = DRIVE[k]; if (!d) continue;
      const soon = new Date(d.at).getTime() - Date.now();
      if (soon > -20 * 60000 && soon < 3 * 3600000 && d.min - d.free >= 10) add(2, "🚦", `Beware, ${lbl} is choked: ${d.min} minutes, ${d.min - d.free} more than is usual. Depart early.`);
    }
    // 5. transfer day
    if ((CFG.work_schedule?.transfer_days || []).includes(weekdayOf(t))) add(4, "🚚", "'Tis a day of transfers betwixt thy warehouses.");
    // 6. strong gas call only
    const gc = gasCall();
    if (gc && gc.strong) add(5, "⛽", gc.olde);
    // 7. rain before evening
    if (WX) {
      const h = WX.hourly, now = Date.now();
      const i = h.time.findIndex((tt, k) => ymd(tt) === t && new Date(tt).getTime() > now - 3600000 &&
        +new Date(tt).toLocaleString("en-US", { hour: "numeric", hour12: false, timeZone: TZ }) <= 21 && (h.precipitation_probability[k] ?? 0) >= 50);
      if (i >= 0) add(6, "🌧️", `Rain is like to fall near ${oldHour(h.time[i])}. Keep thy cloak at hand.`);
    }
    // 8. birthdays within 14 days
    countdownList().filter((c) => /birthday/i.test(c.name) && c.days <= 14).forEach((c) => {
      add(c.days <= 1 ? 2 : 7, "🎂", c.days === 0 ? `Huzzah! 'Tis ${c.name} this very day!` : c.days === 1 ? `${c.name} falleth on the morrow. Hast thou a gift?` : `${c.name} draweth nigh, ${c.days} days hence. Procure a gift this week.`);
    });
    // 8b. a figure on your want list listed under your target
    wantDeals().slice(0, 2).forEach(({ w, mk }) => add(3, "🔥", `Huzzah! ${w.name} is offered for ${fmt.money(mk.low)}, beneath thy mark of ${fmt.money(w.price)}. Make haste to eBay.`));
    // 9. new H-E-B ad (Wednesday)
    if (weekdayOf(t) === 3) add(8, "🛒", "H-E-B hath posted a fresh bill of wares this day.");
    // 10. last night's results
    for (const tm of (FEED?.teams || [])) {
      if (tm.last?.completed && daysBetween(ymd(tm.last.date), t) === 1 && !tm.live) {
        add(9, tm.last.result === "W" ? "🏆" : "😞", tm.last.result === "W"
          ? `Rejoice, for the ${tm.short} did vanquish the ${tm.last.opponent} yester-eve, ${tm.last.score} to ${tm.last.opp_score}.`
          : `Alas, the ${tm.short} fell to the ${tm.last.opponent} yester-eve, ${tm.last.score} to ${tm.last.opp_score}.`);
      }
    }
    return items.sort((a, b) => a.p - b.p).slice(0, 5);
  }
  function renderOneLiner() {
    if (!CFG) return;
    const s = settings();
    const nowH = +new Date().toLocaleString("en-US", { hour: "numeric", hour12: false, timeZone: TZ });
    const salute = nowH < 12 ? "Good morrow" : nowH < 17 ? "Good day" : "Good even";
    const items = glanceItems();
    let weather = "";
    if (WX) {
      const d = WX.daily;
      const cond = wmo(d.weather_code[0]).text.toLowerCase().replace("mostly clear", "fair skies").replace(/^clear$/, "fair skies").replace("overcast", "a grey and brooding sky").replace("partly cloudy", "skies half veiled in cloud");
      weather = ` The heavens promise ${Math.round(d.temperature_2m_max[0])}° at their warmest and ${Math.round(d.temperature_2m_min[0])}° at their coldest, with ${cond}.`;
    }
    $("glance-salute").textContent = `${salute}${s.name ? ", " + s.name : ""}.${weather}`;
    $("glance-list").innerHTML = items.length
      ? items.map((i) => `<li><span class="gi">${i.icon}</span><span>${esc(i.text)}</span></li>`).join("")
      : `<li><span class="gi">🕊️</span><span>A quiet day lieth before thee; naught demandeth thine attention. Fare thee well.</span></li>`;
  }

  // ---------------------------------------------------------------- settings dialog
  const dlg = $("settings"), form = $("settings-form");
  function openSettings(sectionId) {
    const s = settings();
    form.theme.value = store.get("theme", "auto"); form.vol.value = store.get("musicVol", 40);
    form.name.value = s.name; form.tank.value = s.tank; form.leave.value = s.leave; form.tomtom.value = s.tomtom; form.home_time.value = s.homeTime; form.home.value = s.home; form.work.value = s.work;
    form.bills.value = s.bills;
    form.countdowns.value = s.countdowns ?? (CFG.countdowns || []).map((c) => `${c.label} | ${c.date}`).join("\n");
    form.links.value = s.links; form.bg.value = s.bg;
    dlg.showModal();
    if (sectionId) setTimeout(() => $(sectionId)?.scrollIntoView({ block: "start" }), 30);
  }
  $("open-settings").addEventListener("click", () => openSettings());
  document.querySelectorAll("[data-open]").forEach((b) => b.addEventListener("click", () => openSettings(b.dataset.open)));
  // Save whenever the settings window closes (Save, Close, or Esc) so nothing is lost
  dlg.addEventListener("close", () => saveSettings());
  function saveSettings() {
    setTimeout(() => loadDrives(true), 50);
    store.set("name", form.name.value.trim());
    store.set("theme", form.theme.value);
    store.set("musicVol", +form.vol.value); $("music-vol").value = form.vol.value; window.DDMusic && DDMusic.setVolume(form.vol.value / 100);
    store.set("tank", parseFloat(form.tank.value) || 15);
    store.set("leave", form.leave.value || "05:30");
    store.set("tomtom", form.tomtom.value.trim());
    store.set("homeTime", form.home_time.value || "17:00");
    store.set("home", form.home.value.trim());
    store.set("work", form.work.value.trim());
    store.set("bills", form.bills.value);
    store.set("countdowns", form.countdowns.value);
    store.set("links", form.links.value);
    store.set("bg", form.bg.value.trim());
    renderAll();
  }

  // ---------------------------------------------------------------- phone & collapsible cards
  const isPhone = () => window.matchMedia("(max-width: 600px)").matches;
  function setupCollapse() {
    const saved = store.get("collapsed", {});
    document.querySelectorAll(".card.collapsible").forEach((card) => {
      const head = card.querySelector(".card-head");
      const sum = document.createElement("span"); sum.className = "collapse-sum"; sum.id = card.id + "-sum";
      head.querySelector("h2").after(sum);
      const def = window.matchMedia("(max-width: 760px)").matches; // phones start collapsed
      card.classList.toggle("collapsed", card.id in saved ? saved[card.id] : def);
      head.addEventListener("click", (e) => {
        if (e.target.closest("a, button:not(.card-head)")) return;
        card.classList.toggle("collapsed");
        const st = store.get("collapsed", {}); st[card.id] = card.classList.contains("collapsed"); store.set("collapsed", st);
      });
    });
  }
  function renderSummaries() {
    const set = (id, txt) => { const el = $(id + "-sum"); if (el) el.textContent = txt || ""; };
    const n = (FEED?.news || []).reduce((a, g) => a + g.items.length, 0);
    const top = (FEED?.news || []).find((g) => g.items[0])?.items[0];
    set("card-news", top ? `${n} headlines · ${top.title}` : "");
    const mk = FEED?.markets || [];
    const pick = (sym) => { const q = mk.find((m) => m.symbol === sym); return q && q.change_pct != null ? `${q.label} ${q.change_pct >= 0 ? "▲" : "▼"}${Math.abs(q.change_pct).toFixed(1)}%` : ""; };
    set("card-markets", [pick("^GSPC"), pick("BTC-USD")].filter(Boolean).join(" · "));
    const sell = store.get("watch", []).filter((w) => w.kind === "sell");
    const sales = store.get("sales", []).filter((x) => x.date.slice(0, 7) === todayYmd().slice(0, 7));
    set("card-collect", [sell.length ? `${sell.length} for sale` : "", sales.length ? `${sales.length} sold this month` : "", !sell.length && !sales.length ? "NECA news & your figures" : ""].filter(Boolean).join(" · "));
    set("card-commute", settings().home ? "Routes & traffic cameras" : "Traffic cameras & road conditions");
    set("card-heb", weekdayOf(todayYmd()) === 3 ? "🆕 New ad out today" : "Weekly ad, coupons & news");
    set("card-links", `${parseLines(settings().links).length} shortcuts`);
    const cd = countdownList()[0];
    const g = FEED?.golf;
    const live = (FEED?.golf_tours || []).find((t) => t.state === "in");
    set("card-golf", live ? `LIVE: ${live.event}` : "Tours, results & headlines");
  }
  let wasPhone = null;
  window.addEventListener("resize", () => { const p = isPhone(); if (p !== wasPhone) { wasPhone = p; renderSports(); renderNews(); } });

  // ---------------------------------------------------------------- music
  function setupMusic() {
    if (!window.DDMusic) return;
    const btn = $("music-btn"), vol = $("music-vol"), np = $("now-playing");
    vol.value = store.get("musicVol", 40);
    DDMusic.setVolume(vol.value / 100);
    const skip = $("music-skip");
    const show = (on) => { btn.innerHTML = `♫<span class="lbl-wide"> Music:</span> ${on ? "On" : "Off"}`; btn.classList.toggle("on", on); skip.classList.toggle("hidden", !on); };
    skip.addEventListener("click", () => DDMusic.skip());
    DDMusic.onChange((label) => { np.textContent = label; np.classList.toggle("hidden", !label); });
    btn.addEventListener("click", () => {
      if (DDMusic.isPlaying()) { DDMusic.stop(); store.set("music", false); show(false); }
      else { DDMusic.start(); store.set("music", true); show(true); }
    });
    vol.addEventListener("input", () => { DDMusic.setVolume(vol.value / 100); store.set("musicVol", +vol.value); });
    // Browsers only allow sound after you interact with the page, so if music was
    // on last time, it resumes on your first click or key press.
    if (store.get("music", false)) {
      btn.innerHTML = `♫<span class="lbl-wide"> Music:</span> tap`;
      const resume = (e) => {
        if (e.target.closest?.("#music-btn, #music-skip")) { window.removeEventListener("pointerdown", resume); window.removeEventListener("keydown", resume); return; }
        window.removeEventListener("pointerdown", resume); window.removeEventListener("keydown", resume);
        if (!DDMusic.isPlaying()) { DDMusic.start(); show(true); }
      };
      window.addEventListener("pointerdown", resume); window.addEventListener("keydown", resume);
    }
  }

  // ---------------------------------------------------------------- personal import
  // A link ending in #import=<code> loads personal settings into THIS browser only.
  // The part after # is never sent to any server, and it is removed from the address bar right away.
  function importFromLink() {
    const m = /#import=([^&]+)/.exec(location.hash);
    if (!m) return;
    try {
      const data = JSON.parse(decodeURIComponent(escape(atob(m[1].replace(/-/g, "+").replace(/_/g, "/")))));
      if (data.bills) {
        const cur = store.get("bills", "") || "";
        const add = data.bills.filter((l) => !cur.includes(l.split("|")[0].trim()));
        store.set("bills", [cur, ...add].filter(Boolean).join("\n"));
      }
      if (data.countdowns) {
        const cur = store.get("countdowns", null) ?? (CFG.countdowns || []).map((c) => `${c.label} | ${c.date}`).join("\n");
        const add = data.countdowns.filter((l) => !cur.includes(l.split("|")[0].trim()));
        store.set("countdowns", [cur, ...add].filter(Boolean).join("\n"));
      }
      if (data.name) store.set("name", data.name);
    } catch (e) { console.warn("import", e); }
    history.replaceState(null, "", location.pathname + location.search);
  }

  // ---------------------------------------------------------------- phone app (PWA)
  function setupApp() {
    if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost")) {
      navigator.serviceWorker.register("sw.js").then((reg) => {
        reg.update().catch(() => {});
        // when an updated version finishes installing, reload once so you see it right away
        let reloaded = false;
        navigator.serviceWorker.addEventListener("controllerchange", () => { if (!reloaded && store.get("swSeen", false)) { reloaded = true; location.reload(); } store.set("swSeen", true); });
        store.set("swSeen", !!navigator.serviceWorker.controller);
      }).catch((e) => console.warn("sw", e));
    }
    // Android / desktop Chrome & Edge offer a real install prompt
    let deferred = null;
    const btn = $("install-btn");
    window.addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); deferred = e; btn.classList.remove("hidden"); });
    btn.addEventListener("click", async () => {
      if (!deferred) return;
      deferred.prompt(); await deferred.userChoice; deferred = null; btn.classList.add("hidden");
    });
    window.addEventListener("appinstalled", () => btn.classList.add("hidden"));
    // When opened from the home screen, refresh data each time the app comes back to the front
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        loadFeed(); loadWeather(); loadDrives();
        navigator.serviceWorker?.getRegistration().then((r) => r && r.update()).catch(() => {});
      }
    });
  }

  // ---------------------------------------------------------------- push notifications
  const b64ToBytes = (b64) => { const pad = "=".repeat((4 - (b64.length % 4)) % 4); const raw = atob((b64 + pad).replace(/-/g, "+").replace(/_/g, "/")); return Uint8Array.from(raw, (c) => c.charCodeAt(0)); };
  const isiOS = () => /iPhone|iPad|iPod/.test(navigator.userAgent);
  const standalone = () => window.matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
  async function notifyState() {
    const st = $("notify-status"), en = $("notify-enable"), tst = $("notify-local-test");
    if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) {
      if (isiOS() && !standalone()) { st.innerHTML = "On iPhone, first add the dashboard to your Home Screen (Share → <b>Add to Home Screen</b>), open it from there, then come back here."; }
      else st.textContent = "This browser can't receive notifications. Try Chrome, Edge, or Safari (iPhone: from the Home Screen app).";
      en.classList.add("hidden"); return;
    }
    const reg = await navigator.serviceWorker.getRegistration();
    const sub = reg && await reg.pushManager.getSubscription();
    if (Notification.permission === "denied") { st.textContent = "Notifications are blocked for this site. Allow them in your browser/phone settings, then try again."; return; }
    if (sub) {
      st.innerHTML = "✅ Notifications are on for this device.";
      en.textContent = "Show my device code again"; tst.classList.remove("hidden");
    }
  }
  async function enableNotifications() {
    const key = CFG.push_public_key;
    if (!key) { alertBox("Notifications aren't set up on the site yet."); return; }
    const perm = await Notification.requestPermission();
    if (perm !== "granted") { $("notify-status").textContent = "Notifications weren't allowed. You can turn them on in your browser or phone settings."; return; }
    const reg = await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(key) });
    const code = JSON.stringify(sub.toJSON());
    $("notify-code").value = code;
    $("notify-code-box").classList.remove("hidden");
    $("notify-local-test").classList.remove("hidden");
    $("notify-status").innerHTML = "✅ This device is ready. One last step below.";
  }
  const alertBox = (msg) => { $("notify-status").textContent = msg; };
  function setupNotify() {
    $("notify-enable").addEventListener("click", () => enableNotifications().catch((e) =>
      alertBox(`Couldn't turn on notifications (${e.message}). Open the dashboard in Chrome, Edge or Safari, not inside another app, and make sure notifications are allowed for this site.`)));
    $("notify-copy").addEventListener("click", async () => {
      const t = $("notify-code"); t.select();
      try { await navigator.clipboard.writeText(t.value); $("notify-copy").textContent = "Copied ✓"; } catch { document.execCommand("copy"); $("notify-copy").textContent = "Copied ✓"; }
      setTimeout(() => ($("notify-copy").textContent = "Copy code"), 2000);
    });
    $("notify-local-test").addEventListener("click", async () => {
      const reg = await navigator.serviceWorker.ready;
      reg.showNotification("Daily Driver", { body: "This is how your alerts will look on this device. 🌅", icon: "assets/icons/icon-192.png" });
    });
    notifyState().catch(() => {});
  }

  // ---------------------------------------------------------------- boot
  function renderAll() {
    tickClock(); applyTheme(); renderTransfer(); renderReminders(); renderBills(); renderCountdowns();
    renderGas(); renderSports(); renderGolf(); renderNews(); renderHebWeek(); renderMarkets();
    renderWatch(); renderLinks(); renderWeather(); renderCommute(); renderAlerts(); renderOneLiner(); renderSummaries();
    $("feed-updated").textContent = FEED?.generated ? `Data updated ${fmt.ago(FEED.generated)}` : "Waiting for the first data update";
  }
  async function loadFeed() {
    try { FEED = await fetchJSON("data/feed.json?t=" + Date.now()); }
    catch (e) { if (window.DD_FEED) FEED = window.DD_FEED; else console.warn("feed", e); }
    renderAll();
  }
  async function boot() {
    try { CFG = await fetchJSON("config.json?t=" + Date.now()); } catch {
      if (window.DD_CONFIG) CFG = window.DD_CONFIG; else CFG = { location: { name: "San Antonio, TX", latitude: 29.4241, longitude: -98.4936, timezone: "America/Chicago" } }; }
    TZ = CFG.location.timezone || TZ;
    importFromLink();
    setupCollapse();
    wasPhone = isPhone();
    renderAll();
    setupMusic();
    setupApp();
    setupNotify();
    setupMap();
    await Promise.allSettled([loadFeed(), loadWeather(), loadDrives()]);
    setInterval(() => loadDrives(), 15 * 60 * 1000);
    setInterval(tickClock, 15000);
    setInterval(loadFeed, 10 * 60 * 1000);
    setInterval(loadWeather, 15 * 60 * 1000);
  }
  boot();
})();
