#!/usr/bin/env python3
"""
Phone alerts for the Daily Driver dashboard. Runs on GitHub Actions right after
update.py (every ~30 minutes) and sends a push only when something is worth it:

  - Morning briefing (once a day, at/after alerts.brief_time)
  - Severe weather / NWS warnings & advisories (as soon as they're issued)
  - Game heads-up (~1 hour before your teams play) and final scores
  - Gas price drops (well below the 30-day average, or a sharp one-day drop)
  - Paydays, bills and birthdays (inside the morning briefing)

Where alerts go (set as GitHub repository secrets; none are stored in this repo):
  VAPID_PRIVATE_KEY + PUSH_SUBSCRIPTIONS             -> notifications from the Daily Driver app (recommended)
  TELEGRAM_BOT_TOKEN  (+ optional TELEGRAM_CHAT_ID)  -> Telegram (recommended)
  NTFY_TOPIC          (+ optional NTFY_TOKEN)        -> ntfy app
Private dates come from the PERSONAL_DATES secret, one per line, same format as
the dashboard's Settings:
  Payday | every 14 | 2026-12-18
  Andrea's birthday | 01-12
  Car payment | 15

To avoid repeats it keeps data/alerts_state.json, which only stores one-way
hashes of what was sent (nothing readable about you).
"""
import datetime as dt
import hashlib
import json
import os
import re
import sys
import urllib.parse
import urllib.request
from zoneinfo import ZoneInfo

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CFG = json.load(open(os.path.join(ROOT, "config.json")))
A = {"enabled": True, "brief_time": "05:15", "quiet_start": "22:00", "quiet_end": "05:00",
     "game_heads_up_minutes": 60, "gas_drop_cents": 5, "birthday_days": [14, 7, 1, 0],
     "weather_alerts": True, "game_alerts": True, "final_scores": True, "gas_alerts": True,
     **CFG.get("alerts", {})}
TZ = ZoneInfo(CFG["location"].get("timezone", "America/Chicago"))
NOW = dt.datetime.fromisoformat(os.environ["ALERTS_NOW"]).replace(tzinfo=TZ) if os.environ.get("ALERTS_NOW") else dt.datetime.now(TZ)
TODAY = NOW.date()
STATE_PATH = os.path.join(ROOT, "data", "alerts_state.json")
FEED = json.load(open(os.path.join(ROOT, "data", "feed.json")))
DASH = os.environ.get("DASHBOARD_URL", "")
UA = "DailyDriverDashboard/1.0 (personal dashboard)"
SPORT = {"NHL": "🏒", "NBA": "🏀", "NFL": "🏈", "NCAAF": "🏈"}


def log(m):
    print(m, file=sys.stderr)


def h(key):
    return hashlib.sha256(key.encode()).hexdigest()[:16]


def hm(s):
    a, b = s.split(":")
    return int(a) * 60 + int(b)


def mins_now():
    return NOW.hour * 60 + NOW.minute


def quiet():
    s, e, n = hm(A["quiet_start"]), hm(A["quiet_end"]), mins_now()
    return (n >= s or n < e) if s > e else (s <= n < e)


def clock(d):
    return d.strftime("%-I:%M %p").replace(":00 ", " ")


def get(url, as_json=True):
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "application/geo+json, application/json"})
    with urllib.request.urlopen(req, timeout=20) as r:
        b = r.read().decode()
    return json.loads(b) if as_json else b


# ------------------------------------------------------------------ state
try:
    STATE = json.load(open(STATE_PATH))
except Exception:
    STATE = {}
STATE.setdefault("sent", {})


def already(key):
    return h(key) in STATE["sent"]


def mark(key):
    STATE["sent"][h(key)] = NOW.isoformat(timespec="minutes")


def save_state():
    cutoff = (NOW - dt.timedelta(days=4)).isoformat()
    STATE["sent"] = {k: v for k, v in STATE["sent"].items() if v >= cutoff}
    with open(STATE_PATH, "w") as f:
        json.dump(STATE, f, indent=1, sort_keys=True)


# ------------------------------------------------------------------ sending
def telegram_chat_id(token):
    cid = os.environ.get("TELEGRAM_CHAT_ID", "").strip() or STATE.get("tg_chat")
    if cid:
        return cid
    # Not set yet: find it from the latest message someone sent to the bot ("/start")
    try:
        ups = get(f"https://api.telegram.org/bot{token}/getUpdates").get("result", [])
        for u in reversed(ups):
            chat = (u.get("message") or u.get("my_chat_member") or {}).get("chat")
            if chat:
                STATE["tg_chat"] = str(chat["id"])
                return STATE["tg_chat"]
    except Exception as e:
        log(f"telegram getUpdates failed: {e}")
    return None


def send_webpush(title, body, priority, url=None):
    """Push to every device listed in PUSH_SUBSCRIPTIONS (one JSON per line). Returns True if any worked."""
    key = os.environ.get("VAPID_PRIVATE_KEY", "").strip()
    subs = [l.strip() for l in os.environ.get("PUSH_SUBSCRIPTIONS", "").splitlines() if l.strip().startswith("{")]
    if not key or not subs:
        return None
    try:
        from pywebpush import webpush, WebPushException
    except ImportError:
        log("pywebpush not installed")
        return False
    payload = json.dumps({"title": title, "body": body, "url": url or DASH or "./", "urgent": priority >= 5,
                          "tag": None if priority >= 4 else title.split("·")[0].strip()[:40]})
    ok = False
    for i, raw in enumerate(subs, 1):
        try:
            sub = json.loads(raw)
            webpush(subscription_info=sub, data=payload, vapid_private_key=key,
                    vapid_claims={"sub": "mailto:dashboard-bot@users.noreply.github.com"},
                    ttl=6 * 3600 if priority >= 4 else 12 * 3600,
                    headers={"Urgency": "high" if priority >= 4 else "normal"}, timeout=20)
            ok = True
        except WebPushException as e:
            code = getattr(getattr(e, "response", None), "status_code", None)
            if code in (404, 410):
                log(f"device {i}: its notification code has expired. Re-enable notifications on that device and update PUSH_SUBSCRIPTIONS.")
            else:
                log(f"device {i}: push failed ({code}): {e}")
        except Exception as e:
            log(f"device {i}: push failed: {e}")
    return ok


def send(title, lines, priority=3, tags=None, url=None):
    """Send to every configured channel. Returns True if at least one worked."""
    body = "\n".join(l for l in lines if l)
    ok = False
    wp = send_webpush(title, body, priority, url)
    if wp:
        ok = True
    tg = os.environ.get("TELEGRAM_BOT_TOKEN", "").strip()
    if tg:
        cid = telegram_chat_id(tg)
        if not cid:
            log("Telegram: no chat yet. Open your bot in Telegram and press Start, then run again.")
        else:
            esc = lambda s: s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
            text = f"<b>{esc(title)}</b>\n{esc(body)}" + (f'\n<a href="{DASH}">Open dashboard</a>' if DASH else "")
            data = json.dumps({"chat_id": cid, "text": text, "parse_mode": "HTML", "disable_web_page_preview": True,
                               "disable_notification": priority <= 2}).encode()
            try:
                req = urllib.request.Request(f"https://api.telegram.org/bot{tg}/sendMessage", data=data,
                                             headers={"Content-Type": "application/json"})
                urllib.request.urlopen(req, timeout=20).read()
                ok = True
            except Exception as e:
                log(f"Telegram send failed: {e}")
    topic = os.environ.get("NTFY_TOPIC", "").strip()
    if topic:
        msg = {"topic": topic, "title": title, "message": body, "priority": priority, "tags": tags or []}
        if DASH:
            msg["click"] = DASH
        headers = {"Content-Type": "application/json"}
        if os.environ.get("NTFY_TOKEN"):
            headers["Authorization"] = "Bearer " + os.environ["NTFY_TOKEN"].strip()
        try:
            req = urllib.request.Request("https://ntfy.sh/", data=json.dumps(msg).encode(), headers=headers)
            urllib.request.urlopen(req, timeout=20).read()
            ok = True
        except Exception as e:
            log(f"ntfy send failed: {e}")
    if not tg and not topic and wp is None:
        log(f"(no alert channel set) {title}: {body}")
        if os.environ.get("ALERTS_DRYRUN"):
            return True
    else:
        log(f"sent={ok}: {title}")
    return ok


# ------------------------------------------------------------------ personal dates
def personal():
    out = []
    for line in os.environ.get("PERSONAL_DATES", "").splitlines():
        parts = [p.strip() for p in line.split("|")]
        if len(parts) < 2 or not parts[0]:
            continue
        name, a = parts[0], parts[1]
        b = parts[2] if len(parts) > 2 else ""
        nxt = None
        try:
            if a.lower().startswith("every") and b:
                step = int(a.split()[1])
                d = dt.date.fromisoformat(b)
                gap = (TODAY - d).days
                if gap > 0:
                    d += dt.timedelta(days=-(-gap // step) * step)
                nxt = d
            elif len(a) == 5 and a[2] == "-":            # MM-DD every year
                d = dt.date(TODAY.year, int(a[:2]), int(a[3:]))
                nxt = d if d >= TODAY else dt.date(TODAY.year + 1, int(a[:2]), int(a[3:]))
            elif len(a) == 10:                            # one-time YYYY-MM-DD
                nxt = dt.date.fromisoformat(a)
            elif a.isdigit():                             # day of month
                dom = int(a)

                def mk(y, m):
                    last = (dt.date(y + (m == 12), m % 12 + 1, 1) - dt.timedelta(days=1)).day
                    return dt.date(y, m, min(dom, last))
                nxt = mk(TODAY.year, TODAY.month)
                if nxt < TODAY:
                    nxt = mk(TODAY.year + (TODAY.month == 12), TODAY.month % 12 + 1)
        except Exception:
            continue
        if nxt and nxt >= TODAY:
            out.append({"name": name, "days": (nxt - TODAY).days, "date": nxt})
    return out


# ------------------------------------------------------------------ weather
def forecast():
    L = CFG["location"]
    try:
        return get("https://api.open-meteo.com/v1/forecast?" + urllib.parse.urlencode({
            "latitude": L["latitude"], "longitude": L["longitude"], "timezone": str(TZ),
            "daily": "weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max",
            "hourly": "precipitation_probability", "temperature_unit": "fahrenheit", "forecast_days": 2}))
    except Exception as e:
        log(f"forecast failed ({e}); trying the National Weather Service")
    try:  # backup: NWS, reshaped to the same fields
        pt = get(f"https://api.weather.gov/points/{L['latitude']},{L['longitude']}")["properties"]
        daily = get(pt["forecast"])["properties"]["periods"]
        hourly = get(pt["forecastHourly"])["properties"]["periods"][:24]
        day = next((p for p in daily if p["isDaytime"]), daily[0])
        night = next((p for p in daily if not p["isDaytime"]), daily[0])
        night2 = [p for p in daily if not p["isDaytime"]][1:2] or [night]
        def code(txt):
            t = (txt or "").lower()
            return 95 if "thunder" in t else 63 if "rain" in t or "shower" in t else 3 if "cloudy" in t and "partly" not in t else 2 if "partly" in t else 0
        return {"daily": {"temperature_2m_max": [day["temperature"]], "temperature_2m_min": [night["temperature"], night2[0]["temperature"]],
                          "weather_code": [code(day["shortForecast"])]},
                "hourly": {"time": [p["startTime"][:16] for p in hourly],
                           "precipitation_probability": [(p.get("probabilityOfPrecipitation") or {}).get("value") or 0 for p in hourly]}}
    except Exception as e:
        log(f"NWS forecast failed: {e}")
        return None


WMO = {0: "clear", 1: "mostly clear", 2: "partly cloudy", 3: "cloudy", 45: "foggy", 48: "foggy", 51: "drizzle", 53: "drizzle",
       55: "drizzle", 61: "light rain", 63: "rain", 65: "heavy rain", 66: "freezing rain", 67: "freezing rain", 71: "snow",
       73: "snow", 75: "heavy snow", 80: "showers", 81: "showers", 82: "heavy showers", 95: "thunderstorms", 96: "storms & hail", 99: "storms & hail"}


def nws_alerts():
    L = CFG["location"]
    try:
        return [f["properties"] for f in get(f"https://api.weather.gov/alerts/active?point={L['latitude']},{L['longitude']}").get("features", [])]
    except Exception as e:
        log(f"NWS failed: {e}")
        return []


# ------------------------------------------------------------------ gas
def gas_now():
    g = FEED.get("gas") or {}
    price = (g.get("metro") or {}).get("regular") or (g.get("state") or {}).get("regular")
    hist = g.get("history") or {}
    return price, hist


def gas_line():
    price, hist = gas_now()
    if not price:
        return None
    if hist.get("days", 0) >= 7 and hist.get("avg_30"):
        diff = round((price - hist["avg_30"]) * 100)
        if diff <= -A["gas_drop_cents"]:
            return f"⛽ Gas ${price:.2f}, {abs(diff)}¢ below the 30-day average. Fill up today."
        if diff >= A["gas_drop_cents"]:
            return f"⛽ Gas ${price:.2f}, {diff}¢ above average. Buy only what you need."
    return None


# ------------------------------------------------------------------ jobs
def game_time(g):
    return dt.datetime.fromisoformat(g["date"].replace("Z", "+00:00")).astimezone(TZ)


def morning_brief():
    key = f"brief:{TODAY}"
    if already(key) or mins_now() < hm(A["brief_time"]) or NOW.hour >= 12:
        return
    lines = []
    fc = forecast()
    if fc:
        d = fc["daily"]
        hi, lo = round(d["temperature_2m_max"][0]), round(d["temperature_2m_min"][0])
        lo_next = round(d["temperature_2m_min"][1]) if len(d["temperature_2m_min"]) > 1 else lo
        cond = WMO.get(d["weather_code"][0], "")
        w = f"🌡️ High {hi}°, low {lo}°{', ' + cond if cond else ''}."
        hrs = fc["hourly"]
        for t, p in zip(hrs["time"], hrs["precipitation_probability"]):
            tt = dt.datetime.fromisoformat(t).replace(tzinfo=TZ)
            if tt.date() == TODAY and tt >= NOW - dt.timedelta(hours=1) and tt.hour <= 21 and (p or 0) >= 50:
                w += f" Rain likely around {clock(tt)}."
                break
        lines.append(w)
        if min(lo, lo_next) <= 32:
            lines.append(f"🥶 Freezing temps ({min(lo, lo_next)}°). Protect pipes, warm up the truck.")
        if hi >= 100:
            lines.append(f"🥵 Heat: {hi}°. Push water for the crew.")
    for a in nws_alerts()[:2]:
        lines.append(f"⚠️ {a.get('event')} in effect.")
    # transfer_days uses 0 = Sunday ... 6 = Saturday (same as the dashboard)
    if (TODAY.weekday() + 1) % 7 in CFG.get("work_schedule", {}).get("transfer_days", []):
        lines.append("🚚 Transfer day.")
    for t in FEED.get("teams", []):
        n = t.get("next")
        if n and n.get("state") == "pre" and game_time(n).date() == TODAY:
            tv = (n.get("tv") or "").split(",")[0]
            lines.append(f"{SPORT.get(t.get('league'), '🏟️')} {t['short']} {'vs' if n.get('home') else '@'} {n['opponent']} at {clock(game_time(n))}{' · ' + tv if tv else ''}.")
        last = t.get("last")
        if last and last.get("completed") and game_time(last).date() == TODAY - dt.timedelta(days=1):
            verb = "beat" if last.get("result") == "W" else "lost to"
            lines.append(f"{'🏆' if last.get('result') == 'W' else '😞'} {t['short']} {verb} {last['opponent']} {last.get('score')}–{last.get('opp_score')} last night.")
    for p in personal():
        pay = bool(re.search(r"\bpay(day|check)?\b", p["name"], re.I))
        if p["days"] == 0:
            lines.append("💰 Payday today!" if pay else f"🧾 {p['name']} today.")
        elif p["days"] == 1:
            lines.append("💰 Payday tomorrow." if pay else f"🧾 {p['name']} tomorrow.")
        elif "birthday" in p["name"].lower() and p["days"] in A["birthday_days"]:
            lines.append(f"🎂 {p['name']} in {p['days']} days.")
        if "birthday" in p["name"].lower() and p["days"] == 0:
            lines[-1] = f"🎂 Today is {p['name']}!"
    gl = gas_line()
    if gl:
        lines.append(gl)
        mark(f"gas:{TODAY}")
    if TODAY.weekday() == 2:
        lines.append("🛒 New H-E-B weekly ad is out.")
    if not lines:
        lines.append("Nothing urgent today. Have a good one.")
    title = f"Good morning · {NOW.strftime('%a %b %-d')}"
    if send(title, lines, priority=3, tags=["sunrise"]):
        mark(key)


def weather_alerts():
    if not A["weather_alerts"]:
        return
    for a in nws_alerts():
        sev = a.get("severity")
        if sev not in ("Extreme", "Severe", "Moderate"):
            continue
        key = f"nws:{a.get('id')}"
        if already(key):
            continue
        # moderate advisories wait for daytime; severe/extreme go out any time
        if sev == "Moderate" and quiet():
            continue
        ends = a.get("ends") or a.get("expires") or ""
        try:
            ends = clock(dt.datetime.fromisoformat(ends).astimezone(TZ)) + " " + dt.datetime.fromisoformat(ends).astimezone(TZ).strftime("%a")
        except Exception:
            ends = ""
        lines = [a.get("headline") or "", (a.get("instruction") or "").strip().split("\n\n")[0][:300]]
        if ends:
            lines.append(f"Until {ends}.")
        if send(f"⚠️ {a.get('event')}", lines, priority=5 if sev in ("Extreme", "Severe") else 4, tags=["warning"]):
            mark(key)


def game_alerts():
    if quiet():
        return
    for t in FEED.get("teams", []):
        n = t.get("next")
        if A["game_alerts"] and n and n.get("state") == "pre":
            start = game_time(n)
            mins = (start - NOW).total_seconds() / 60
            key = f"pre:{t['short']}:{n['date']}"
            if 0 < mins <= A["game_heads_up_minutes"] + 25 and not already(key):
                tv = (n.get("tv") or "").split(",")[0]
                if send(f"{SPORT.get(t.get('league'), '🏟️')} {t['short']} start at {clock(start)}",
                        [f"{'vs' if n.get('home') else '@'} {n['opponent']}{' · on ' + tv if tv else ''}"], priority=3, tags=["stadium"]):
                    mark(key)
        last = t.get("last")
        if A["final_scores"] and last and last.get("completed"):
            end_guess = game_time(last) + dt.timedelta(hours=3)
            key = f"final:{t['short']}:{last['date']}"
            if NOW - end_guess < dt.timedelta(hours=10) and not already(key):
                won = last.get("result") == "W"
                verb = "beat" if won else "lost to"
                if send(f"{'🏆' if won else '😞'} Final: {t['short']} {last.get('score')}–{last.get('opp_score')}",
                        [f"{t['short']} {verb} the {last['opponent']}."], priority=2, tags=["trophy" if won else "sports"]):
                    mark(key)


def gas_alert():
    if not A["gas_alerts"] or quiet() or already(f"gas:{TODAY}") or mins_now() < hm(A["brief_time"]):
        return
    price, hist = gas_now()
    series = hist.get("series") or []
    line = gas_line()
    if not line and len(series) >= 2 and price:
        drop = round((series[-2]["v"] - price) * 100)
        if drop >= A["gas_drop_cents"]:
            line = f"⛽ Gas dropped {drop}¢ since yesterday, now ${price:.2f}."
    if line and ("below" in line or "dropped" in line):
        if send("⛽ Good time to fill up", [line], priority=3, tags=["fuelpump"]):
            mark(f"gas:{TODAY}")


def deal_alerts():
    """A figure on your want list is listed at or under your target price."""
    if quiet():
        return
    import hashlib
    eb = FEED.get("ebay") or {}
    for line in os.environ.get("EBAY_ITEMS", "").splitlines():
        parts = [p.strip() for p in line.split("|")]
        if len(parts) < 3 or parts[1].lower() != "want":
            continue
        try:
            target = float(parts[2])
        except ValueError:
            continue
        k = hashlib.sha256(" ".join(parts[0].lower().split()).encode()).hexdigest()[:16]
        mk = eb.get(k)
        if not mk or not mk.get("count") or mk.get("low") is None or mk["low"] > target:
            continue
        key = f"deal:{parts[0]}:{mk['low']}"
        if already(key):
            continue
        if send(f"🔥 {parts[0]}: ${mk['low']:.2f}", [f"Listed on eBay under your ${target:.2f} target ({mk.get('low_condition') or 'condition not listed'}). Tap to view."],
                priority=4, tags=["fire"], url=mk.get("low_url")):
            mark(key)


def test_alert():
    lines = ["Your Daily Driver phone alerts are working. 🎉",
             f"Morning briefing: every day at {clock(dt.datetime.combine(TODAY, dt.time(*map(int, A['brief_time'].split(':')))))}.",
             "Also: severe weather, game heads-ups, final scores and gas drops."]
    dates = personal()
    lines.append(f"Private dates loaded: {len(dates)}." if dates else "No private dates loaded yet (PERSONAL_DATES secret).")
    send("✅ Test alert", lines, priority=3, tags=["white_check_mark"])


def main():
    if not A.get("enabled", True):
        return
    if os.environ.get("TEST_ALERT", "").lower() in ("1", "true", "yes"):
        test_alert()
    for job in (weather_alerts, morning_brief, game_alerts, gas_alert, deal_alerts):
        try:
            job()
        except Exception as e:
            log(f"{job.__name__} failed: {e}")
    save_state()


if __name__ == "__main__":
    main()
