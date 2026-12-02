#!/usr/bin/env python3
"""
Expand compound tags (e.g. StashDB scrape-receiver tags under ``stashdb-expand``)
into two or more simpler tags (Base Position + Modifier).

Rules come from either:
  - the descriptions of tags under the configured parent tag (default:
    ``stashdb-expand``): any line starting with ``expand:`` lists target tag
    names separated by ``+``, e.g. ``expand: Doggy Style + +blowjob``;
  - or the ``expandRules`` plugin setting (one ``Source => Target 1 + Target 2``
    rule per line).

Triggered automatically by ``Scene.Update.Post``, ``SceneMarker.Create.Post``,
and ``SceneMarker.Update.Post``, or run across the whole library via the
``Expand compound tags`` task.

Standard library only (Python 3.8+).
"""

import re

EXPAND_LINE_RE = re.compile(r"^\s*expand\s*:\s*(.+?)\s*$", re.IGNORECASE | re.MULTILINE)


def _parse_targets(text):
    return [part.strip() for part in text.split(" + ") if part.strip()]


def _load_tag_catalog(stash):
    data = stash.call(
        """
        query {
          findTags(filter: { per_page: -1 }) {
            tags { id name description parents { id name } }
          }
        }
        """
    )
    tags = (data.get("findTags") or {}).get("tags") or []
    by_id = {str(t["id"]): t for t in tags}
    by_name = {}
    for t in tags:
        name = (t.get("name") or "").strip().lower()
        if name:
            by_name[name] = str(t["id"])
    return tags, by_id, by_name


def _has_ancestor(tag, by_id, parent_name_lower):
    seen = set()
    stack = [str(p["id"]) for p in (tag.get("parents") or [])]
    while stack:
        pid = stack.pop()
        if pid in seen:
            continue
        seen.add(pid)
        parent = by_id.get(pid)
        if not parent:
            continue
        if (parent.get("name") or "").strip().lower() == parent_name_lower:
            return True
        for gp in parent.get("parents") or []:
            stack.append(str(gp["id"]))
    return False


def _build_rules(tags, by_id, by_name, settings):
    """Return {source_tag_id: [target_tag_id, ...]}."""
    parent_name = (settings.get("expandParentTag") or "stashdb-expand").strip()
    rules = {}

    if parent_name and parent_name != "-":
        parent_lower = parent_name.lower()
        for t in tags:
            if not _has_ancestor(t, by_id, parent_lower):
                continue
            desc = t.get("description") or ""
            m = EXPAND_LINE_RE.search(desc)
            if not m:
                continue
            target_ids = []
            for target_name in _parse_targets(m.group(1)):
                tid = by_name.get(target_name.lower())
                if tid and tid != str(t["id"]) and tid not in target_ids:
                    target_ids.append(tid)
            if target_ids:
                rules[str(t["id"])] = target_ids

    extra = (settings.get("expandRules") or "").strip()
    for line in extra.splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=>" not in line:
            continue
        src_name, rhs = line.split("=>", 1)
        src_id = by_name.get(src_name.strip().lower())
        if not src_id:
            continue
        target_ids = []
        for target_name in _parse_targets(rhs):
            tid = by_name.get(target_name.lower())
            if tid and tid != src_id and tid not in target_ids:
                target_ids.append(tid)
        if target_ids:
            rules[src_id] = target_ids

    return rules


def _expand_scene(stash, scene_id, rules, log_info):
    data = stash.call(
        """
        query($id: ID!) {
          findScene(id: $id) { id tags { id } }
        }
        """,
        {"id": str(scene_id)},
    )
    scene = data.get("findScene")
    if not scene:
        return False
    current = [str(t["id"]) for t in (scene.get("tags") or [])]
    if not any(tid in rules for tid in current):
        return False
    updated = []
    for tid in current:
        if tid in rules:
            for repl in rules[tid]:
                if repl not in updated:
                    updated.append(repl)
        elif tid not in updated:
            updated.append(tid)
    stash.call(
        "mutation($input: SceneUpdateInput!) { sceneUpdate(input: $input) { id } }",
        {"input": {"id": str(scene_id), "tag_ids": updated}},
    )
    log_info(f"Expanded compound tag(s) on scene {scene_id}")
    return True


def _expand_marker(stash, marker_id, rules, log_info):
    data = stash.call(
        """
        query($id: ID!) {
          findSceneMarkers(scene_marker_filter: {}, filter: { per_page: 1 }, ids: [$id]) {
            scene_markers {
              id title seconds end_seconds
              scene { id }
              primary_tag { id }
              tags { id }
            }
          }
        }
        """,
        {"id": str(marker_id)},
    )
    markers = (data.get("findSceneMarkers") or {}).get("scene_markers") or []
    if not markers:
        return False
    m = markers[0]
    prim = str((m.get("primary_tag") or {}).get("id") or "")
    sec = [str(t["id"]) for t in (m.get("tags") or [])]
    if prim not in rules and not any(tid in rules for tid in sec):
        return False

    new_prim = prim
    new_sec = []
    if prim in rules:
        targets = rules[prim]
        new_prim = targets[0]
        for extra in targets[1:]:
            if extra != new_prim and extra not in new_sec:
                new_sec.append(extra)
    for tid in sec:
        if tid in rules:
            for repl in rules[tid]:
                if repl != new_prim and repl not in new_sec:
                    new_sec.append(repl)
        elif tid != new_prim and tid not in new_sec:
            new_sec.append(tid)

    inp = {
        "id": str(m["id"]),
        "scene_id": str(m["scene"]["id"]),
        "title": m.get("title") or "",
        "seconds": m["seconds"],
        "primary_tag_id": new_prim,
        "tag_ids": new_sec,
    }
    if m.get("end_seconds") is not None:
        inp["end_seconds"] = m["end_seconds"]
    stash.call(
        "mutation($input: SceneMarkerUpdateInput!) { sceneMarkerUpdate(input: $input) { id } }",
        {"input": inp},
    )
    log_info(f"Expanded compound tag(s) on marker {marker_id}")
    return True


def run(stash, settings, log_info, log_progress, hook=None):
    tags, by_id, by_name = _load_tag_catalog(stash)
    rules = _build_rules(tags, by_id, by_name, settings)
    if not rules:
        return ""

    if hook:
        htype = hook.get("type") or ""
        obj_id = hook.get("id")
        if not obj_id:
            return ""
        if htype.startswith("Scene."):
            return "Expanded scene tags." if _expand_scene(stash, obj_id, rules, log_info) else ""
        if htype.startswith("SceneMarker."):
            return "Expanded marker tags." if _expand_marker(stash, obj_id, rules, log_info) else ""
        return ""

    # Full-library task: expand every scene and marker carrying any source tag
    source_ids = list(rules.keys())
    scenes_done = 0
    markers_done = 0
    total = len(source_ids)
    seen_scenes = set()
    seen_markers = set()
    for idx, src_id in enumerate(source_ids):
        log_progress((idx + 0.5) / max(total, 1))
        s_data = stash.call(
            """
            query($tid: [ID!]) {
              findScenes(scene_filter: { tags: { value: $tid, modifier: INCLUDES } }, filter: { per_page: -1 }) {
                scenes { id }
              }
            }
            """,
            {"tid": [src_id]},
        )
        for s in (s_data.get("findScenes") or {}).get("scenes") or []:
            sid = str(s["id"])
            if sid not in seen_scenes:
                seen_scenes.add(sid)
                if _expand_scene(stash, sid, rules, log_info):
                    scenes_done += 1
        m_data = stash.call(
            """
            query($tid: [ID!]) {
              findSceneMarkers(scene_marker_filter: { tags: { value: $tid, modifier: INCLUDES } }, filter: { per_page: -1 }) {
                scene_markers { id }
              }
            }
            """,
            {"tid": [src_id]},
        )
        for m in (m_data.get("findSceneMarkers") or {}).get("scene_markers") or []:
            mid = str(m["id"])
            if mid not in seen_markers:
                seen_markers.add(mid)
                if _expand_marker(stash, mid, rules, log_info):
                    markers_done += 1
    log_progress(1.0)
    return f"Expanded compound tags on {scenes_done} scene(s) and {markers_done} marker(s)."
