"""Watch statistics for markers — the Python side of Marker Improvements.

The scene page counts, while a video plays, how long each marker was watched
and whether it counts as "played" (see marker-symbols.js) and sends that here
every half minute. Kept in one JSON file in Stash's generated folder (so a
plugin update or reinstall doesn't lose it; next to the plugin if Stash has no
generated folder):

    {marker id: {"plays": n, "seconds": total, "last": epoch seconds,
                 "scene": scene id, "days": {"YYYY-MM-DD": {"s": seconds, "p": plays}}}}

Runs through Stash's runPluginOperation:
  - watch_add:     args "plays" — JSON {marker id: {"seconds": s, "play": bool, "scene": id}}
  - watch_stats:   args "scene_id" — the saved numbers of that scene's markers
  - watch_summary: args "days" (0 = all time) — per primary tag: markers, plays,
                   seconds watched, last watched, and how many markers were never played
  - watch_all:     compact map {marker id: {"p": plays, "s": seconds, "l": last}}
                   used to filter and sort Stash's own FindSceneMarkers results
Standard library only.
"""

import datetime
import json
import os
import sys
import time
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
KEEP_DAYS = 800


def make_gql(server_connection):
    scheme = server_connection.get("Scheme", "http")
    host = server_connection.get("Host") or "localhost"
    if host in ("0.0.0.0", ""):
        host = "localhost"
    url = "%s://%s:%s/graphql" % (scheme, host, server_connection.get("Port", 9999))
    headers = {"Content-Type": "application/json"}
    cookie = server_connection.get("SessionCookie") or {}
    if cookie.get("Name") and cookie.get("Value"):
        headers["Cookie"] = "%s=%s" % (cookie["Name"], cookie["Value"])
    api_key = server_connection.get("ApiKey") or os.environ.get("STASH_API_KEY")
    if api_key:
        headers["ApiKey"] = api_key

    def gql(query, variables=None):
        body = json.dumps({"query": query, "variables": variables or {}}).encode()
        req = urllib.request.Request(url, data=body, headers=headers, method="POST")
        with urllib.request.urlopen(req, timeout=120) as resp:
            payload = json.loads(resp.read().decode())
        if payload.get("errors"):
            raise RuntimeError("GraphQL error: %s" % (payload["errors"],))
        return payload["data"]

    return gql


def store_path(gql):
    """watch.json in Stash's generated folder (made absolute: plugins run in
    Stash's working directory); next to this file when there is none."""
    folder = HERE
    try:
        generated = gql("query { configuration { general { generatedPath } } }")["configuration"]["general"]["generatedPath"]
        if generated:
            folder = os.path.join(os.path.abspath(generated), "marker-improvements")
            os.makedirs(folder, exist_ok=True)
    except Exception:  # noqa: BLE001
        folder = HERE
    return os.path.join(folder, "watch.json" if folder != HERE else ".watch.json")


def load(path):
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
            return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def save(path, data):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f)
    os.replace(tmp, path)


def add(path, plays, today=None, now=None):
    """plays: {marker id: {"seconds": s, "play": bool, "scene": id}}."""
    today = today or datetime.date.today().isoformat()
    now = int(now if now is not None else time.time())
    cutoff = (datetime.date.fromisoformat(today) - datetime.timedelta(days=KEEP_DAYS)).isoformat()
    data = load(path)
    saved = 0
    for mid, p in (plays or {}).items():
        seconds = max(0.0, float(p.get("seconds") or 0))
        played = bool(p.get("play"))
        if not seconds and not played:
            continue
        entry = data.setdefault(str(mid), {"plays": 0, "seconds": 0, "last": None, "scene": None, "days": {}})
        entry["seconds"] = round(entry.get("seconds", 0) + seconds, 1)
        entry["last"] = now
        if p.get("scene"):
            entry["scene"] = str(p["scene"])
        day = entry.setdefault("days", {}).setdefault(today, {"s": 0, "p": 0})
        day["s"] = round(day["s"] + seconds, 1)
        if played:
            entry["plays"] = entry.get("plays", 0) + 1
            day["p"] += 1
        for d in [d for d in entry["days"] if d < cutoff]:
            del entry["days"][d]
        saved += 1
    if saved:
        save(path, data)
    return {"saved": saved}


def stats(path, gql, scene_id):
    markers = (gql("query($id: ID!) { findScene(id: $id) { scene_markers { id } } }", {"id": scene_id}).get("findScene")
               or {}).get("scene_markers") or []
    data = load(path)
    out = {}
    for m in markers:
        e = data.get(str(m["id"]))
        if e:
            out[str(m["id"])] = {"plays": e.get("plays", 0), "seconds": e.get("seconds", 0), "last": e.get("last")}
    return out


def summary(path, gql, days=0, today=None):
    """Per primary tag: how many markers it has, plays and seconds (within the
    last `days` days when given), when last played, and markers never played."""
    today = today or datetime.date.today()
    start = (today - datetime.timedelta(days=int(days) - 1)).isoformat() if days else None
    markers = gql("query { findSceneMarkers(filter: { per_page: -1 }) { scene_markers { id primary_tag { id name } } } }")[
        "findSceneMarkers"]["scene_markers"]
    data = load(path)
    groups = {}
    for m in markers:
        tag = m.get("primary_tag") or {}
        g = groups.setdefault(str(tag.get("id")), {
            "tag_id": str(tag.get("id")), "name": tag.get("name") or "(none)",
            "markers": 0, "plays": 0, "seconds": 0, "last": None, "never": 0})
        g["markers"] += 1
        e = data.get(str(m["id"]))
        plays = seconds = 0
        if e:
            if start is None:
                plays, seconds = e.get("plays", 0), e.get("seconds", 0)
            else:
                for d, v in (e.get("days") or {}).items():
                    if d >= start:
                        plays += v.get("p", 0)
                        seconds += v.get("s", 0)
            if (start is None or plays or seconds) and e.get("last"):
                g["last"] = max(g["last"] or 0, e["last"])
        if not plays:
            g["never"] += 1
        g["plays"] += plays
        g["seconds"] = round(g["seconds"] + seconds, 1)
    items = sorted(groups.values(), key=lambda g: (-g["plays"], -g["seconds"], g["name"].lower()))
    return {"days": int(days or 0), "items": items}


def list_markers(path, gql, args, now=None):
    """Filter and sort markers across the whole library by watch statistics."""
    now = float(now if now is not None else time.time())
    plays_f = str(args.get("plays") or "any")
    last_f = str(args.get("last") or "any")
    sort_f = str(args.get("sort") or "most")
    tag_f = str(args.get("tag_id") or "").strip()
    page = max(1, int(args.get("page") or 1))
    per_page = min(200, max(1, int(args.get("per_page") or 40)))

    raw = gql("""
    query {
      findSceneMarkers(filter: { per_page: -1 }) {
        scene_markers {
          id title seconds end_seconds screenshot preview stream
          scene { id title }
          primary_tag { id name image_path }
          tags { id name }
        }
      }
    }
    """)["findSceneMarkers"]["scene_markers"]

    data = load(path)
    tag_counts = {}
    matched = []
    for m in raw:
        pt = m.get("primary_tag") or {}
        pt_id = str(pt.get("id") or "")
        pt_name = pt.get("name") or "(none)"
        if pt_id:
            tc = tag_counts.setdefault(pt_id, {"id": pt_id, "name": pt_name, "count": 0})
            tc["count"] += 1

        if tag_f and pt_id != tag_f:
            continue

        e = data.get(str(m["id"])) or {}
        plays = int(e.get("plays") or 0)
        secs = float(e.get("seconds") or 0)
        last = e.get("last")

        if plays_f == "never" and plays > 0:
            continue
        elif plays_f.isdigit() and plays < int(plays_f):
            continue

        age = (now - float(last)) / 86400.0 if last else float("inf")
        if last_f == "old" and not (last and age > 30):
            continue
        elif last_f.isdigit() and age > float(last_f):
            continue

        matched.append({
            "id": str(m["id"]),
            "title": m.get("title") or "",
            "seconds": m.get("seconds") or 0,
            "end_seconds": m.get("end_seconds"),
            "screenshot": m.get("screenshot") or "",
            "preview": m.get("preview") or "",
            "stream": m.get("stream") or "",
            "scene": m.get("scene") or {},
            "primary_tag": pt,
            "tags": m.get("tags") or [],
            "plays": plays,
            "seconds_watched": secs,
            "last": last,
        })

    if sort_f == "least":
        matched.sort(key=lambda x: (x["plays"], x["seconds_watched"], -int(x["id"])))
    elif sort_f == "recent":
        matched.sort(key=lambda x: (-(x["last"] or 0), -x["plays"], -int(x["id"])))
    elif sort_f == "oldest":
        matched.sort(key=lambda x: (x["last"] if x["last"] else float("inf"), x["plays"], int(x["id"])))
    elif sort_f == "newest":
        matched.sort(key=lambda x: -int(x["id"]))
    else:  # most
        matched.sort(key=lambda x: (-x["plays"], -x["seconds_watched"], -(x["last"] or 0), -int(x["id"])))

    total = len(matched)
    start = (page - 1) * per_page
    tags_sorted = sorted(tag_counts.values(), key=lambda t: t["name"].lower())
    return {
        "total": total,
        "page": page,
        "per_page": per_page,
        "tags": tags_sorted,
        "markers": matched[start:start + per_page],
    }


def all_stats(path):
    """Compact {marker id: {"p": plays, "s": seconds, "l": last}} for all watched markers."""
    data = load(path)
    out = {}
    for mid, e in data.items():
        if not isinstance(e, dict):
            continue
        p = int(e.get("plays") or 0)
        s = float(e.get("seconds") or 0)
        l = e.get("last")
        if p or s or l:
            out[str(mid)] = {"p": p, "s": s, "l": l}
    return out


def main():
    raw = sys.stdin.read()
    plugin_input = json.loads(raw) if raw.strip() else {}
    args = plugin_input.get("args") or {}
    try:
        gql = make_gql(plugin_input.get("server_connection") or {})
        path = store_path(gql)
        mode = args.get("mode")
        if mode == "watch_add":
            output = add(path, json.loads(args.get("plays") or "{}"))
        elif mode == "watch_stats":
            output = stats(path, gql, args.get("scene_id"))
        elif mode == "watch_summary":
            output = summary(path, gql, int(args.get("days") or 0))
        elif mode == "watch_markers":
            output = list_markers(path, gql, args)
        elif mode == "watch_all":
            output = all_stats(path)
        else:
            raise ValueError("Unknown mode %r" % (mode,))
        print(json.dumps({"output": output}))
    except Exception as exc:  # noqa: BLE001
        print(json.dumps({"error": str(exc)}))


if __name__ == "__main__":
    main()
