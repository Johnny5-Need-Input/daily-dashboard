#!/usr/bin/env python3
"""
Fetches everything the dashboard shows (except weather, which loads live in the
browser) and writes it to data/feed.json.

Runs on GitHub Actions on a schedule. Uses only the Python standard library.
Every section is independent: if one source fails, the others still update and
the last good value for the failed section is kept.
"""
import datetime as dt
import email.utils
import html
import json
import os
import re
import sys
import time
import urllib.parse
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CONFIG_PATH = os.path.join(ROOT, "config.json")
FEED_PATH = os.path.join(ROOT, "data", "feed.json")
UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/124.0 Safari/537.36")


def now_iso():
    return dt.datetime.now(dt.timezone.utc).replace(microsecond=0).isoformat()


def get(url, timeout=20, as_json=False):
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "*/*"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        body = r.read().decode("utf-8", errors="replace")
    return json.loads(body) if as_json else body


def log(msg):
    print(msg, file=sys.stderr)


# --------------------------------------------------------------------------- news
def parse_rss(xml_text, limit):
    items = []
    root = ET.fromstring(xml_text)
    for it in root.iter("item"):
        title = (it.findtext("title") or "").strip()
        link = (it.findtext("link") or "").strip()
        pub = it.findtext("pubDate")
        source_el = it.find("source")
        source = source_el.text.strip() if source_el is not None and source_el.text else ""
        # Google News appends " - Source" to titles
        if source and title.endswith(" - " + source):
            title = title[: -len(" - " + source)]
        published = None
        if pub:
            try:
                published = email.utils.parsedate_to_datetime(pub).astimezone(
                    dt.timezone.utc).replace(microsecond=0).isoformat()
            except Exception:
                pass
        if title and link:
            items.append({"title": html.unescape(title), "link": link,
                          "source": source, "published": published})
    items.sort(key=lambda x: x["published"] or "", reverse=True)
    return items[:limit]


def google_news(query, limit, days=3):
    q = urllib.parse.quote(f"{query} when:{days}d")
    url = f"https://news.google.com/rss/search?q={q}&hl=en-US&gl=US&ceid=US:en"
    for attempt in range(3):
        try:
            time.sleep(2 + attempt * 6)   # be polite; Google rate-limits bursts
            return parse_rss(get(url), limit)
        except urllib.error.HTTPError as e:
            if e.code != 429 or attempt == 2:
                raise


BLOCK = []


def fetch_topics(topics, limit):
    out, seen = [], set()
    for t in topics:
        try:
            items = [i for i in google_news(t["query"], limit * 3, t.get("days", 3))
                     if i["title"].lower() not in seen
                     and not any(w in i["title"].lower() for w in BLOCK)][:limit]
            seen.update(i["title"].lower() for i in items)
            out.append({"label": t["label"], "items": items})
        except Exception as e:
            log(f"news '{t['label']}' failed: {e}")
            out.append({"label": t["label"], "items": [], "error": True})
    return out


# ---------------------------------------------------------------------------- gas
def gas_aaa(cfg):
    """Daily averages from AAA's state page. Returns dict or raises."""
    page = get(f"https://gasprices.aaa.com/?state={cfg['aaa_state']}")

    def first_row(fragment):
        m = re.search(r"Current Avg\.?\s*</td>(.*?)</tr>", fragment, re.S | re.I)
        if not m:
            return None
        vals = re.findall(r"\$\s*(\d+\.\d+)", m.group(1))
        return [float(v) for v in vals[:4]] if len(vals) >= 4 else None

    def week_row(fragment):
        m = re.search(r"Week Ago Avg\.?\s*</td>(.*?)</tr>", fragment, re.S | re.I)
        if not m:
            return None
        vals = re.findall(r"\$\s*(\d+\.\d+)", m.group(1))
        return float(vals[0]) if vals else None

    result = {"source": "AAA (daily)", "updated": now_iso()}
    state_vals = first_row(page)
    if state_vals:
        result["state"] = {"regular": state_vals[0], "midgrade": state_vals[1],
                           "premium": state_vals[2], "diesel": state_vals[3],
                           "week_ago_regular": week_row(page)}
    idx = page.find(cfg["aaa_metro"])
    if idx != -1:
        metro_vals = first_row(page[idx: idx + 6000])
        if metro_vals:
            result["metro"] = {"name": cfg["aaa_metro"], "regular": metro_vals[0],
                               "midgrade": metro_vals[1], "premium": metro_vals[2],
                               "diesel": metro_vals[3],
                               "week_ago_regular": week_row(page[idx: idx + 6000])}
    if "state" not in result and "metro" not in result:
        raise ValueError("AAA page layout not recognised")
    return result


def gas_eia(cfg, key):
    """Weekly EIA retail regular gasoline for the state + U.S. average."""
    def series(area):
        params = [("api_key", key), ("frequency", "weekly"), ("data[0]", "value"),
                  ("facets[duoarea][]", area), ("facets[product][]", "EPMR"),
                  ("sort[0][column]", "period"), ("sort[0][direction]", "desc"),
                  ("length", "8")]
        url = "https://api.eia.gov/v2/petroleum/pri/gnd/data/?" + urllib.parse.urlencode(params)
        rows = get(url, as_json=True)["response"]["data"]
        return [{"period": r["period"], "value": float(r["value"])} for r in rows]

    state = series(cfg["eia_area"])
    us = series("NUS")
    return {"source": "U.S. EIA (weekly)", "updated": now_iso(),
            "eia": {"area": cfg["eia_area_name"], "history": state[::-1],
                    "us_history": us[::-1]}}


def fetch_gas(cfg):
    result = {}
    try:
        result.update(gas_aaa(cfg))
    except Exception as e:
        log(f"AAA gas failed: {e}")
    key = os.environ.get("EIA_API_KEY", "").strip()
    if key:
        try:
            eia = gas_eia(cfg, key)
            result["eia"] = eia["eia"]
            result.setdefault("source", eia["source"])
            result.setdefault("updated", eia["updated"])
        except Exception as e:
            log(f"EIA gas failed: {e}")
    return result or None


def fetch_gas_stations(cfg, old):
    """Cheapest stations near a point, from Google Places (needs GOOGLE_MAPS_API_KEY).
    Only refreshes every `refresh_minutes` to stay inside Google's free monthly allowance."""
    import math
    key = os.environ.get("GOOGLE_MAPS_API_KEY", "").strip()
    if not key or not cfg:
        return None
    prev = (old or {}).get("gas_stations")
    if prev and prev.get("updated"):
        age = (dt.datetime.now(dt.timezone.utc) - dt.datetime.fromisoformat(prev["updated"])).total_seconds() / 60
        if age < cfg.get("refresh_minutes", 120):
            return prev
    lat, lon = cfg["latitude"], cfg["longitude"]
    want = cfg.get("fuel", "REGULAR_UNLEADED")
    now = dt.datetime.now(dt.timezone.utc)

    def search(query, radius_miles, max_miles):
        body = json.dumps({
            "textQuery": query,
            "includedType": "gas_station",
            "pageSize": 20,
            "locationBias": {"circle": {"center": {"latitude": lat, "longitude": lon}, "radius": min(50000, radius_miles * 1609)}},
        }).encode()
        req = urllib.request.Request(
            "https://places.googleapis.com/v1/places:searchText", data=body, method="POST",
            headers={"Content-Type": "application/json", "X-Goog-Api-Key": key,
                     "X-Goog-FieldMask": "places.displayName,places.shortFormattedAddress,places.location,places.googleMapsUri,places.fuelOptions"})
        with urllib.request.urlopen(req, timeout=30) as r:
            places = json.loads(r.read().decode()).get("places", [])
        found = []
        for p in places:
            for fp in (p.get("fuelOptions") or {}).get("fuelPrices", []):
                if fp.get("type") != want or "price" not in fp:
                    continue
                price = int(fp["price"].get("units", 0)) + fp["price"].get("nanos", 0) / 1e9
                upd = fp.get("updateTime")
                if upd:
                    try:
                        if (now - dt.datetime.fromisoformat(upd.replace("Z", "+00:00"))).days > 3:
                            continue  # stale price
                    except ValueError:
                        pass
                loc = p.get("location", {})
                miles = None
                if loc:
                    dlat, dlon = math.radians(loc["latitude"] - lat), math.radians(loc["longitude"] - lon)
                    a = math.sin(dlat / 2) ** 2 + math.cos(math.radians(lat)) * math.cos(math.radians(loc["latitude"])) * math.sin(dlon / 2) ** 2
                    miles = 3958.8 * 2 * math.asin(math.sqrt(a))
                if miles is not None and miles > max_miles:
                    continue
                found.append({"name": p.get("displayName", {}).get("text", "Gas station"),
                              "address": p.get("shortFormattedAddress"), "maps": p.get("googleMapsUri"),
                              "price": round(price, 3), "price_updated": upd,
                              "miles": round(miles, 2) if miles is not None else None})
        return found

    r = cfg.get("radius_miles", 8)
    out = search("gas station", r, r * 1.5)
    out.sort(key=lambda x: (x["price"], x["miles"] or 99))
    result = {"updated": now_iso(), "fuel": want, "stations": out[: cfg.get("show", 6)]}
    # Your warehouse club's gas, always shown (nearest location + the cheapest one in town)
    club = cfg.get("club")
    if club:
        try:
            cl = [x for x in search(club.get("query", "Sam's Club gas"), club.get("radius_miles", 25), club.get("radius_miles", 25))
                  if club.get("match", "sam").lower() in x["name"].lower()]
            if cl:
                nearest = min(cl, key=lambda x: x["miles"] if x["miles"] is not None else 99)
                cheapest = min(cl, key=lambda x: x["price"])
                result["club"] = {"name": club.get("label", "Sam's Club"), "nearest": nearest, "cheapest": cheapest, "count": len(cl)}
        except Exception as e:
            log(f"club gas failed: {e}")
    return result


HISTORY_PATH = os.path.join(ROOT, "data", "gas_history.json")


def add_gas_history(feed):
    """Keep one regular-gas price per day (San Antonio avg, else Texas) and attach stats."""
    g = feed.get("gas") or {}
    price = (g.get("metro") or {}).get("regular") or (g.get("state") or {}).get("regular")
    try:
        hist = json.load(open(HISTORY_PATH))
    except Exception:
        hist = {}
    today = dt.datetime.now(dt.timezone(dt.timedelta(hours=-6))).date().isoformat()  # Central time
    if price:
        hist[today] = round(float(price), 3)
    days = sorted(hist)[-120:]
    hist = {d: hist[d] for d in days}
    with open(HISTORY_PATH, "w") as f:
        json.dump(hist, f, indent=1)
    last30 = [hist[d] for d in days[-30:]]
    last7 = [hist[d] for d in days[-7:]]
    if last30 and g:
        g["history"] = {"days": len(last30), "avg_30": round(sum(last30) / len(last30), 3),
                        "avg_7": round(sum(last7) / len(last7), 3), "min": min(last30), "max": max(last30),
                        "series": [{"d": d, "v": hist[d]} for d in days[-30:]]}


# ------------------------------------------------------------------------- eBay prices
def figure_key(name):
    """Scrambled, one-way label for a figure name (so public data doesn't reveal your list)."""
    import hashlib
    norm = " ".join(name.lower().split())
    return hashlib.sha256(norm.encode()).hexdigest()[:16]


def ebay_items():
    """EBAY_ITEMS secret: one figure per line -> Name | sell/own/want | paid-or-target | ask"""
    out = []
    for line in os.environ.get("EBAY_ITEMS", "").splitlines():
        parts = [p.strip() for p in line.split("|")]
        if parts and parts[0]:
            num = lambda i: float(parts[i]) if len(parts) > i and parts[i].replace(".", "", 1).isdigit() else None
            out.append({"name": parts[0], "kind": (parts[1] if len(parts) > 1 else "own").lower(), "price": num(2), "ask": num(3)})
    return out


def fetch_ebay(old):
    cid, sec = os.environ.get("EBAY_CLIENT_ID", "").strip(), os.environ.get("EBAY_CLIENT_SECRET", "").strip()
    items = ebay_items()
    if not cid or not sec or not items:
        return None
    prev = (old or {}).get("ebay") or {}
    fresh_for = 3 * 3600  # re-check each figure every 3 hours
    now = dt.datetime.now(dt.timezone.utc)
    todo = [it for it in items if not (prev.get(figure_key(it["name"])) and
            (now - dt.datetime.fromisoformat(prev[figure_key(it["name"])]["updated"])).total_seconds() < fresh_for)]
    result = {figure_key(it["name"]): prev[figure_key(it["name"])] for it in items if figure_key(it["name"]) in prev}
    if not todo:
        return result
    import base64
    tok_req = urllib.request.Request("https://api.ebay.com/identity/v1/oauth2/token", method="POST",
        data=urllib.parse.urlencode({"grant_type": "client_credentials", "scope": "https://api.ebay.com/oauth/api_scope"}).encode(),
        headers={"Content-Type": "application/x-www-form-urlencoded",
                 "Authorization": "Basic " + base64.b64encode(f"{cid}:{sec}".encode()).decode()})
    with urllib.request.urlopen(tok_req, timeout=20) as r:
        token = json.loads(r.read().decode())["access_token"]
    skip = ("lot of", " lot ", "custom", "for parts", "broken", "read description", "empty box", "box only")
    for it in todo:
        try:
            q = urllib.parse.urlencode({"q": it["name"], "limit": "50",
                                        "filter": "buyingOptions:{FIXED_PRICE},deliveryCountry:US,priceCurrency:USD"})
            req = urllib.request.Request("https://api.ebay.com/buy/browse/v1/item_summary/search?" + q,
                                         headers={"Authorization": "Bearer " + token, "X-EBAY-C-MARKETPLACE-ID": "EBAY_US"})
            with urllib.request.urlopen(req, timeout=20) as r:
                found = json.loads(r.read().decode()).get("itemSummaries", [])
            words = [w for w in it["name"].lower().replace("neca", "").split() if len(w) > 2]
            prices, best = [], None
            for x in found:
                title = " " + x.get("title", "").lower() + " "
                if any(k in title for k in skip):
                    continue
                if words and sum(w in title for w in words) < max(1, (len(words) + 1) // 2):
                    continue  # not really the same figure
                try:
                    pr = float(x["price"]["value"])
                    ship = x.get("shippingOptions") or []
                    if ship and ship[0].get("shippingCost"):
                        pr += float(ship[0]["shippingCost"]["value"])
                except (KeyError, ValueError):
                    continue
                prices.append(pr)
                if best is None or pr < best[0]:
                    best = (pr, x.get("itemWebUrl"), x.get("condition"))
            prices.sort()
            entry = {"updated": now_iso(), "count": len(prices)}
            if prices:
                entry.update({"low": round(prices[0], 2), "median": round(prices[len(prices) // 2], 2),
                              "high": round(prices[-1], 2), "low_url": best[1], "low_condition": best[2]})
            result[figure_key(it["name"])] = entry
        except Exception as e:
            log(f"eBay lookup failed for one figure: {e}")
    return result


# ------------------------------------------------------------------------- sports
def _score(c):
    s = c.get("score")
    if isinstance(s, dict):
        return s.get("displayValue") or (str(int(s["value"])) if "value" in s else None)
    return s


def _record(c):
    rec = c.get("record") or c.get("records")
    if isinstance(rec, list) and rec:
        return rec[0].get("displayValue") or rec[0].get("summary")
    return None


def summarize_event(ev, team_id):
    comp = ev["competitions"][0]
    status = comp.get("status", ev.get("status", {})).get("type", {})
    teams = comp.get("competitors", [])
    us = next((c for c in teams if str(c.get("team", {}).get("abbreviation", "")).lower() == team_id.lower()
               or str(c.get("team", {}).get("id", "")) == str(team_id)
               or str(c.get("id", "")) == str(team_id)), None)
    them = next((c for c in teams if c is not us), None)
    if us is None and len(teams) == 2:
        us, them = teams[0], teams[1]
    opp = (them or {}).get("team", {})
    out = {
        "date": ev.get("date"),
        "name": ev.get("shortName") or ev.get("name"),
        "home": (us or {}).get("homeAway") == "home",
        "opponent": opp.get("shortDisplayName") or opp.get("displayName") or opp.get("abbreviation"),
        "opponent_logo": (opp.get("logos") or [{}])[0].get("href") or opp.get("logo"),
        "state": status.get("state"),            # pre / in / post
        "completed": bool(status.get("completed")),
        "detail": status.get("shortDetail") or status.get("detail"),
    }
    if out["state"] in ("in", "post"):
        out["score"] = _score(us or {})
        out["opp_score"] = _score(them or {})
        if out["completed"] and us is not None:
            w = us.get("winner")
            out["result"] = "W" if w is True else "L" if w is False else None
    broadcasts = comp.get("broadcasts") or comp.get("geoBroadcasts") or []
    names = []
    for b in broadcasts:
        if isinstance(b, dict):
            names += b.get("names") or ([b["media"]["shortName"]] if b.get("media", {}).get("shortName") else [])
    out["tv"] = ", ".join(dict.fromkeys(names)) or None
    return out


def fetch_team(t):
    base = f"https://site.api.espn.com/apis/site/v2/sports/{t['sport']}/{t['league']}/teams/{t['id']}"
    info = get(base, as_json=True).get("team", {})
    record = None
    items = (info.get("record") or {}).get("items") or []
    if items:
        record = items[0].get("summary")
    standing = info.get("standingSummary")
    logo = (info.get("logos") or [{}])[0].get("href")
    events = []
    try:
        sched = get(base + "/schedule", as_json=True)
        events = sched.get("events", [])
    except Exception as e:
        log(f"schedule {t['short']} failed: {e}")
    summaries = [summarize_event(e, t["id"]) for e in events]
    live = [s for s in summaries if s["state"] == "in"]
    done = [s for s in summaries if s["state"] == "post" or s["completed"]]
    upcoming = [s for s in summaries if s["state"] == "pre"]
    # nextEvent from the team endpoint is a good fallback (also covers off-season gaps)
    if not upcoming and info.get("nextEvent"):
        ne = summarize_event(info["nextEvent"][0], t["id"])
        if ne["state"] == "pre":
            upcoming = [ne]
        elif ne["state"] == "in":
            live = [ne]
    if not done:  # e.g. bowl season: regular-season results live in seasontype=2
        try:
            reg = get(base + "/schedule?seasontype=2", as_json=True).get("events", [])
            done = [s for s in (summarize_event(e, t["id"]) for e in reg) if s["state"] == "post" or s["completed"]]
        except Exception as e:
            log(f"regular season {t['short']} failed: {e}")
    done.sort(key=lambda s: s["date"] or "")
    upcoming.sort(key=lambda s: s["date"] or "")
    return {
        "name": t["name"], "short": t["short"], "league": t["league"].upper().replace("COLLEGE-FOOTBALL", "NCAAF"),
        "logo": logo, "record": record, "standing": standing,
        "live": live[0] if live else None,
        "last": done[-1] if done else None,
        "next": upcoming[0] if upcoming else None,
    }


def fetch_golf(tour):
    data = get(f"https://site.api.espn.com/apis/site/v2/sports/golf/{tour}/scoreboard", as_json=True)
    events = data.get("events", [])
    if not events:
        return {"event": None}
    ev = events[0]
    comp = ev["competitions"][0]
    status = comp.get("status", ev.get("status", {})).get("type", {})
    players = []
    for c in comp.get("competitors", []):
        players.append({
            "pos": c.get("sortOrder") or c.get("order"),
            "name": c.get("athlete", {}).get("displayName"),
            "score": _score(c) if not isinstance(c.get("score"), (int, float)) else str(c.get("score")),
        })
    players = [p for p in players if p["name"]]
    players.sort(key=lambda p: p["pos"] or 999)
    return {"event": ev.get("name"), "date": ev.get("date"), "end": ev.get("endDate"),
            "state": status.get("state"), "detail": status.get("shortDetail") or status.get("detail"),
            "leaders": players[:5]}


# ------------------------------------------------------------------------ markets
def fetch_quote(sym):
    url = ("https://query1.finance.yahoo.com/v8/finance/chart/"
           + urllib.parse.quote(sym) + "?range=1mo&interval=1d")
    res = get(url, as_json=True)["chart"]["result"][0]
    meta = res["meta"]
    closes = [c for c in res["indicators"]["quote"][0]["close"] if c is not None]
    price = meta.get("regularMarketPrice") or closes[-1]
    # the last daily bar is the current session, so the one before it is the previous close
    prev = closes[-2] if len(closes) >= 2 else meta.get("chartPreviousClose")
    change = price - prev if prev else None
    return {"price": price, "change": change,
            "change_pct": (change / prev * 100) if prev else None,
            "currency": meta.get("currency"), "spark": [round(c, 4) for c in closes[-22:]]}


def fetch_markets(items):
    out = []
    for m in items:
        try:
            out.append({"label": m["label"], "symbol": m["symbol"], **fetch_quote(m["symbol"])})
        except Exception as e:
            log(f"market {m['symbol']} failed: {e}")
            out.append({"label": m["label"], "symbol": m["symbol"], "error": True})
    return out


# --------------------------------------------------------------------------- main
def main():
    cfg = json.load(open(CONFIG_PATH))
    try:
        old = json.load(open(FEED_PATH))
    except Exception:
        old = {}
    n = cfg.get("headlines_per_topic", 4)
    BLOCK[:] = [w.lower() for w in cfg.get("hide_headlines_with", [])]

    feed = {"generated": now_iso()}

    def section(name, fn):
        try:
            val = fn()
            if val is None:
                raise ValueError("no data")
            feed[name] = val
        except Exception as e:
            log(f"section {name} failed, keeping previous: {e}")
            if name in old:
                feed[name] = old[name]

    section("gas", lambda: fetch_gas(cfg["gas"]))
    try:
        add_gas_history(feed)
    except Exception as e:
        log(f"gas history failed: {e}")
    section("gas_stations", lambda: fetch_gas_stations(cfg.get("gas_stations"), old))
    section("news", lambda: fetch_topics(cfg["news_topics"], n))
    section("collectibles", lambda: fetch_topics(cfg["collectibles_topics"], n))
    section("heb", lambda: fetch_topics(cfg.get("heb_topics", []), 5))

    teams = []
    old_teams = {t["short"]: t for t in old.get("teams", [])}
    for t in cfg["teams"]:
        try:
            teams.append(fetch_team(t))
        except Exception as e:
            log(f"team {t['short']} failed: {e}")
            if t["short"] in old_teams:
                teams.append(old_teams[t["short"]])
    feed["teams"] = teams
    section("golf", lambda: fetch_golf(cfg.get("golf_tour", "pga")))

    def all_tours():
        out = []
        for t in cfg.get("golf_tours", []):
            try:
                out.append({"tour": t["label"], **fetch_golf(t["id"])})
            except Exception as e:
                log(f"golf {t['id']} failed: {e}")
        return out or None
    section("golf_tours", all_tours)
    section("golf_news", lambda: fetch_topics(cfg.get("golf_topics", []), 4))
    section("markets", lambda: fetch_markets(cfg["markets"]))
    section("ebay", lambda: fetch_ebay(old))

    os.makedirs(os.path.dirname(FEED_PATH), exist_ok=True)
    with open(FEED_PATH, "w") as f:
        json.dump(feed, f, indent=1)
    # Script copies so the page also works when opened straight from a computer
    # (browsers block file:// pages from reading .json files, but allow <script> tags).
    data_dir = os.path.dirname(FEED_PATH)
    with open(os.path.join(data_dir, "feed.js"), "w") as f:
        f.write("window.DD_FEED = " + json.dumps(feed) + ";\n")
    with open(os.path.join(data_dir, "config.js"), "w") as f:
        f.write("window.DD_CONFIG = " + json.dumps(cfg) + ";\n")
    log("wrote " + FEED_PATH)


if __name__ == "__main__":
    main()
