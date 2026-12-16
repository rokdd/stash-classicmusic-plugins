// Marker Improvements — UI addon
//
// For each scene marker, shows a small "bubble" — one image per tag on it
// that has a real custom image uploaded (Settings on a tag page lets you
// upload one) — floating centered above Stash's own colored marker
// indicator on the video's seek bar (class `.vjs-marker-range`, one per
// marker), with a little tail pointing back down at it. It's a real,
// permanent child of that indicator, so it
// shows and hides right along with it — whatever Stash itself does to
// reveal that indicator (e.g. hovering the seek bar) is what reveals the
// bubble too, no separate interaction of its own needed. Click an icon to
// jump straight to that marker.
//
// Since a .vjs-marker-range is React-managed and knows nothing about the
// icon manually injected into it, a seek (which clicking an icon causes)
// can trigger Stash to re-render its marker overlay and wipe that icon
// out as a side effect. ensureSeekRecovery() watches for that per <video>
// element and re-mounts whenever an icon has actually gone missing.
//
// How markers are matched to their indicator:
//   Stash draws one `.vjs-marker-range` element per scene marker on the
//   seek bar, but doesn't expose which is which by id or attribute — so
//   this pairs them up by left-to-right order: every `.vjs-marker-range`
//   found, sorted by its own position along the bar, against every marker
//   from GraphQL, sorted by timestamp. Both lists should always be in the
//   same order and (once the player's finished setting up) the same
//   length, so index i of one is index i of the other.
//   If the counts don't match (the player hasn't drawn its ranges yet, or
//   a future Stash version changes how these are exposed), a console
//   warning says so and only the matching prefix gets icons — nothing
//   crashes, some markers just don't get one that pass. placeSymbols()
//   also waits and retries if no `.vjs-marker-range` elements exist yet
//   at all, since the player can still be initializing when this first
//   runs.
//
// Diagnostics:
//   mountIconsOnMarkerRanges() logs a console.table of the pairing
//   itself — each marker, its matched .vjs-marker-range's measured
//   position/class/pointer-events, and whether an icon was built for it
//   — check that against what actually renders when something looks off.
//
// A tag with no custom image still returns a non-empty `image_path` from
// Stash — it just points at Stash's own generic placeholder, marked with
// a `default=true` query param (the same convention Stash uses for
// performers/studios). hasCustomImage() filters those out, so a tag with
// no real image just doesn't get an icon rather than showing a generic
// placeholder for every tag.

(function () {
  "use strict";

  // Height of a tag icon in the bubbles (seek bar and hover), and in the
  // Markers tab's timeline list. Wide icons get up to twice this in width.
  const ICON_SIZE_PX = 88;
  // The bubble starts this far left of its marker range's start, so its
  // tail (this far in from the bubble's left edge) points exactly at the
  // start of the range.
  const TAIL_INSET_PX = 8;
  const LIST_ICON_SIZE_PX = 56;
  // Corner rounding of the bubble and of each image in it. 0 = square.
  const BUBBLE_RADIUS_PX = 0;
  const ICON_RADIUS_PX = 0;
  const MARKER_RANGE_SELECTOR = ".vjs-marker-range";
  // Must match the filename of this plugin's yml manifest (minus .yml).
  const PLUGIN_ID = "markerImprovements";

  const MAX_PLACEMENT_RETRIES = 20;
  const PLACEMENT_RETRY_MS = 500;
  // How many of those retries to spend waiting for the number of ranges
  // to match the number of markers before pairing up what's there anyway.
  const MISMATCH_RETRIES = 6;

  // -- GraphQL -------------------------------------------------------

  function callGQL(query, variables) {
    return fetch("graphql", {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
    })
      .then((r) => r.json())
      .then((json) => {
        if (json.errors) {
          throw new Error(json.errors.map((e) => e.message).join("; "));
        }
        return json.data;
      });
  }

  // Also asks for each marker's end time (Stash v0.27+) and screenshot,
  // for the timeline view. Older versions don't have end_seconds and
  // reject the whole query, so that's retried without it.
  async function fetchMarkers(sceneId) {
    const query = (extra) => `
      query($id: ID!) {
        findScene(id: $id) {
          scene_markers {
            id
            seconds
            ${extra}
            title
            screenshot
            preview
            stream
            primary_tag { id name image_path }
            tags { id name image_path }
          }
        }
      }`;
    let data;
    try {
      data = await callGQL(query("end_seconds"), { id: sceneId });
    } catch (err) {
      data = await callGQL(query(""), { id: sceneId });
    }
    return data.findScene.scene_markers || [];
  }

  // This plugin's settings (Settings > Plugins), as saved. Read fresh on
  // every scene load, so a change shows up on the next one.
  async function fetchPluginSettings() {
    let settings;
    try {
      const data = await callGQL(`query { configuration { plugins } }`);
      settings = (data.configuration.plugins || {})[PLUGIN_ID] || {};
    } catch (err) {
      console.warn("[Marker Symbols] Couldn't read plugin settings:", err);
      return { editMarkerOnClick: true };
    }
    return applySettingDefaults(settings);
  }

  // Stash plugin settings can't declare a default: one never touched is
  // just missing, and its switch shows "off". "Click opens the marker
  // editor" should start out on, so the first time it's missing this saves
  // it as on — the switch then shows what actually happens. Also carries
  // over the older, inverted "disableEditOnClick" switch if it was set.
  async function applySettingDefaults(settings) {
    if (typeof settings.editMarkerOnClick === "boolean") return settings;
    const updated = { ...settings, editMarkerOnClick: settings.disableEditOnClick !== true };
    delete updated.disableEditOnClick;
    try {
      await callGQL(
        `mutation($plugin_id: ID!, $input: Map!) { configurePlugin(plugin_id: $plugin_id, input: $input) }`,
        { plugin_id: PLUGIN_ID, input: updated }
      );
    } catch (err) {
      console.warn("[Marker Symbols] Couldn't save the default for the marker editor setting:", err);
    }
    return updated;
  }

  // Parses the setting — CSS rules with tag names in place of selectors,
  // e.g. `Violin { outline: 2px solid gold } Piano, Cello { opacity: .6 }`
  // — into a Map of lowercased name text → CSS declarations, in the order
  // written. `*` is kept as its own key and applies to every icon. Text
  // listed in more than one rule gets all of them, in order.
  function parseTagStyles(text) {
    const styles = new Map();
    const rule = /([^{}]+)\{([^{}]*)\}/g;
    let match;
    while ((match = rule.exec(text || "")) !== null) {
      const css = match[2].trim();
      if (!css) continue;
      match[1].split(",").forEach((name) => {
        const key = name.trim().toLowerCase();
        if (!key) return;
        styles.set(key, styles.has(key) ? `${styles.get(key)};${css}` : css);
      });
    }
    return styles;
  }

  // -- helpers ---------------------------------------------------------

  function currentSceneId() {
    const match = window.location.pathname.match(/\/scenes\/(\d+)/);
    return match ? match[1] : null;
  }

  function formatTime(seconds) {
    const s = Math.floor(seconds % 60).toString().padStart(2, "0");
    const m = Math.floor(seconds / 60);
    return `${m}:${s}`;
  }

  // The scene player's video — not just the first <video> on the page,
  // which can be a preview (e.g. in the Markers tab) on some layouts.
  function findVideoEl() {
    return document.querySelector(".video-js video, video.vjs-tech") || document.querySelector("video");
  }

  // -- state / cleanup --------------------------------------------------

  // Every icon-group element we've appended into a .vjs-marker-range, so
  // clearOverlay() can remove just those without touching Stash's own
  // marker-range elements themselves.
  let mountedIcons = [];
  // The marker ranges on screen when bubbles were last mounted (see
  // rangeSignature), and a counter of mounts — so the page watcher near the
  // end can tell when the seek bar no longer matches the bubbles.
  let lastMountSignature = null;
  let mountGeneration = 0;
  let placementTimer = null;
  // {el, prop, original} for every inline overflow style unclipAncestors()
  // overrode, so clearOverlay() can put each one back exactly as found.
  let overflowOverrides = [];
  // Last markers fetched for the current scene, kept around so the seek
  // recovery below (see ensureSeekRecovery) can re-mount without another
  // GraphQL round trip.
  let lastMarkers = null;
  // Parsed "Custom styles per tag" setting for the current scene load
  // (see parseTagStyles), kept alongside lastMarkers for the same reason.
  let tagStyles = new Map();
  // The "Custom styles per bubble" setting, parsed the same way; its CSS
  // goes on a whole bubble (see applyBubbleStyles).
  let bubbleStyles = new Map();
  // Whether clicking a marker's range or icon opens Stash's marker editor
  // (the "Click on a marker opens the edit marker dialog" setting).
  let editOnClick = true;
  // The "Marker tags: only under" / "Marker tags: not under" settings, as
  // lists of tag names (see restrictMarkerTagSearch).
  let markerTagsOnlyUnder = [];
  let markerTagsNotUnder = [];
  // The "Also show Stash's own marker list" setting.
  let showStashMarkerList = false;
  // Icon overlay combiner and marker-form quick-modifier settings.
  let combineModifierIcons = true;
  let hideCombinedModifiers = false;
  // Comma-separated tag or parent-tag names (e.g. "Accompaniment, Encore"). Empty: off.
  let quickModifierTagsRaw = "";
  // With the "Custom styles also match parent tags" setting on: tag id →
  // lowercased names of every tag above it in the hierarchy (parents,
  // their parents, …). Empty with the setting off.
  let tagAncestorNames = new Map();
  // Every marker paired with its .vjs-marker-range on the current mount —
  // including markers without an icon — for the range click handler.
  let tickPairs = [];

  function clearOverlay() {
    // (Only ever called after this script has finished loading, so the
    // observer, defined further down, exists by then.)
    if (bubbleResizeObserver) bubbleResizeObserver.disconnect();
    mountedIcons.forEach((el) => el.remove());
    mountedIcons = [];
    tickPairs = [];
    // `original` is whatever that inline style property held before we
    // touched it — including "" if it wasn't set at all, which correctly
    // clears our override back to "nothing" rather than "visible".
    overflowOverrides.forEach(({ el, prop, original }) => {
      el.style[prop] = original;
    });
    overflowOverrides = [];
    if (placementTimer) {
      clearTimeout(placementTimer);
      placementTimer = null;
    }
  }

  // A tag with no custom image uploaded still returns a non-empty
  // `image_path` from Stash — it just points at Stash's own generic
  // placeholder icon, marked with a `default=true` query param (the same
  // convention Stash uses for performers/studios). Without checking for
  // that, every tag would look like it "has an image".
  function hasCustomImage(tag) {
    if (!tag || !tag.image_path) return false;
    try {
      return new URL(tag.image_path, window.location.origin).searchParams.get("default") !== "true";
    } catch (e) {
      // Not a parseable URL for some reason — fall back to a plain
      // substring check rather than assuming it's a real image.
      return !/[?&]default=true\b/.test(tag.image_path);
    }
  }

  // A marker's primary tag plus its other tags, deduped.
  function dedupedTags(marker) {
    const seen = new Set();
    const result = [];
    const consider = (tag) => {
      if (!tag) return;
      const key = tag.id != null ? `id:${tag.id}` : `name:${tag.name}`;
      if (seen.has(key)) return;
      seen.add(key);
      result.push(tag);
    };
    consider(marker.primary_tag);
    (marker.tags || []).forEach(consider);
    return result;
  }

  // -- generic icon overlay extension API -------------------------------------
  // Companion plugins can register custom <canvas> overlay renderers via:
  //   window.MarkerImprovements.registerOverlay(tagNames, renderFn)
  // where `tagNames` is an array of lowercased tag names (e.g. ["soloist",
  // "encore"]) and `renderFn(baseImagePath, activeTagNames)` returns a Promise
  // resolving to a data URL (or null to leave the base icon unchanged).

  const overlayEntries = []; // { names: Set<string>, render: fn }
  const overlayCompositeCache = new Map();

  window.MarkerImprovements = Object.assign(window.MarkerImprovements || {}, {
    registerOverlay(tagNames, renderFn) {
      if (!Array.isArray(tagNames) || typeof renderFn !== "function") return;
      const names = new Set(tagNames.map((n) => String(n).trim().toLowerCase()).filter(Boolean));
      if (!names.size) return;
      overlayEntries.push({ names, render: renderFn });
      overlayCompositeCache.clear();
      if (lastMarkers && lastMarkers.length) scheduleMarkerReload();
    },
  });

  function isOverlayTag(tag) {
    if (!tag || !tag.name) return false;
    const name = tag.name.trim().toLowerCase();
    return overlayEntries.some((e) => e.names.has(name));
  }

  function overlayTagsOnMarker(marker) {
    const out = [];
    const seen = new Set();
    dedupedTags(marker).forEach((t) => {
      if (marker.primary_tag && String(t.id) === String(marker.primary_tag.id)) return;
      if (isOverlayTag(t)) {
        const name = t.name.trim().toLowerCase();
        if (!seen.has(name)) {
          seen.add(name);
          out.push(name);
        }
      }
    });
    return out;
  }

  function renderOverlayComposite(imagePath, activeTagNames) {
    if (!overlayEntries.length || !activeTagNames.length) return Promise.resolve(null);
    const key = `${imagePath}|${activeTagNames.join(",")}`;
    if (overlayCompositeCache.has(key)) return overlayCompositeCache.get(key);
    const entry = overlayEntries.find((e) => activeTagNames.some((n) => e.names.has(n)));
    if (!entry) return Promise.resolve(null);
    const promise = Promise.resolve()
      .then(() => entry.render(imagePath, activeTagNames))
      .catch(() => null);
    overlayCompositeCache.set(key, promise);
    return promise;
  }

  function applyOverlayComposite(img, marker, tag, overlayNames) {
    if (!combineModifierIcons || !overlayNames.length) return;
    if (!marker.primary_tag || String(tag.id) !== String(marker.primary_tag.id)) return;
    renderOverlayComposite(tag.image_path, overlayNames).then((dataUrl) => {
      if (dataUrl && img.isConnected) img.src = dataUrl;
    });
  }

  function tagsWithImages(marker) {
    const seenPaths = new Set();
    const overlays = combineModifierIcons && hideCombinedModifiers && marker.primary_tag && hasCustomImage(marker.primary_tag)
      ? overlayTagsOnMarker(marker)
      : [];
    return dedupedTags(marker).filter((tag) => {
      if (!hasCustomImage(tag) || seenPaths.has(tag.image_path)) return false;
      if (overlays.length && String(tag.id) !== String(marker.primary_tag.id) && isOverlayTag(tag)) return false;
      seenPaths.add(tag.image_path);
      return true;
    });
  }

  // Two different tags can have the very same picture uploaded, but Stash
  // serves each from its own URL (/tag/<id>/image), so the path check in
  // tagsWithImages() can't catch that. This fingerprints the actual image
  // bytes instead. FNV-1a rather than crypto.subtle, since the latter only
  // exists in secure contexts and Stash is often reached over plain http.
  // Cached per URL so seek recovery re-mounts don't refetch anything.
  const imageFingerprints = new Map();

  function imageFingerprint(url) {
    if (!imageFingerprints.has(url)) {
      const promise = fetch(url, { credentials: "include" })
        .then((r) => {
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          return r.arrayBuffer();
        })
        .then((buf) => {
          const bytes = new Uint8Array(buf);
          let hash = 0x811c9dc5;
          for (let i = 0; i < bytes.length; i++) {
            hash ^= bytes[i];
            hash = Math.imul(hash, 0x01000193);
          }
          return `${bytes.length}:${(hash >>> 0).toString(16)}`;
        })
        .catch(() => null);
      imageFingerprints.set(url, promise);
    }
    return imageFingerprints.get(url);
  }

  // Drops every image in `bubble` whose bytes match one earlier in it, so
  // the same picture only shows once per marker. The kept image's tooltip
  // gets the dropped tag's name added, so no tag silently disappears.
  async function removeDuplicateImages(bubble) {
    const imgs = Array.from(bubble.querySelectorAll("img"));
    const fingerprints = await Promise.all(imgs.map((img) => imageFingerprint(img.src)));
    const keptByFingerprint = new Map();
    imgs.forEach((img, i) => {
      const fp = fingerprints[i];
      if (!fp) return; // couldn't fetch — keep it rather than guess
      const kept = keptByFingerprint.get(fp);
      if (!kept) {
        keptByFingerprint.set(fp, img);
        return;
      }
      if (img.alt) {
        kept.title = kept.title.replace(/\)$/, `, ${img.alt})`);
      }
      img.remove();
    });
  }

  // Builds a small "bubble" for one marker: one image per tag on it that
  // has an image uploaded (primary tag included), floating centered above
  // its .vjs-marker-range container with a little tail pointing back down
  // at it — like a tooltip callout rather than plain icons sitting flush
  // on the bar. Returns null if none of its tags have an image — that
  // marker just gets no bubble, rather than a generic placeholder.
  //
  // `preview` builds the same bubble to show on its own, e.g. when
  // hovering a tag (see showTagBubble): no tail and nothing to click.
  function makeMarkerIcons(marker, video, { preview = false } = {}) {
    const tags = tagsWithImages(marker);
    if (tags.length === 0) return null;

    const primaryName = (marker.primary_tag && marker.primary_tag.name) || "";
    const baseLabel = `${formatTime(marker.seconds)} — ${marker.title || primaryName || "marker"}`;

    const bubble = document.createElement("div");
    bubble.className = "marker-symbols-bubble";
    if (!preview) bubble.dataset.markerId = String(marker.id);
    const placement = preview
      ? ["position:relative", "display:inline-flex"]
      : [
        "position:absolute",
        // Aligned to the start of the marker's range (its left edge), not
        // centered on it.
        `left:-${TAIL_INSET_PX}px`,
        "bottom:100%",
        "margin-bottom:6px",
        "display:flex",
      ];
    bubble.style.cssText = [
      ...placement,
      "flex-direction:column",
      "align-items:center",
      "gap:2px",
      "padding:3px 4px",
      // Solid white, like the images' own background (below), so an
      // image's white or transparent areas and the bubble around it match.
      "background:#fff",
      `border-radius:${BUBBLE_RADIUS_PX}px`,
      "box-shadow:0 2px 6px rgba(0,0,0,0.55)",
      // Always visible/interactive — this is a real child of the marker's
      // own .vjs-marker-range now, so it shows and hides right along with
      // that indicator (however Stash itself decides to show it) rather
      // than needing a separate hover trigger of its own. pointer-events
      // is set explicitly since it's an inherited CSS property — a
      // .vjs-marker-range styled pointer-events:none (common, so it
      // doesn't interfere with dragging the real seek handle) would
      // otherwise make this unclickable too.
      "pointer-events:auto",
    ].join(";");

    // The tail: a small square rotated 45° so one corner points straight
    // down at the marker's range, half-overlapping the bubble's own bottom edge.
    const tail = document.createElement("div");
    tail.className = "marker-symbols-tail";
    tail.style.cssText = [
      "position:absolute",
      `left:${TAIL_INSET_PX}px`,
      "top:100%",
      "width:8px",
      "height:8px",
      "margin:-4px 0 0 -4px",
      // Same background as the bubble, including one set by a custom
      // bubble style, so the tail always matches.
      "background:inherit",
      "transform:rotate(45deg)",
      "pointer-events:none",
    ].join(";");
    if (!preview) bubble.appendChild(tail);

    const jumpToMarker = (e) => {
      e.stopPropagation();
      e.preventDefault();
      video.currentTime = marker.seconds;
      if (editOnClick) openMarkerEditor(marker);
    };

    const overlayNames = preview ? [] : overlayTagsOnMarker(marker);
    tags.forEach((tag) => {
      const label = preview ? tag.name || "" : tag.name ? `${baseLabel} (${tag.name})` : baseLabel;
      const img = document.createElement("img");
      img.src = tag.image_path;
      img.alt = tag.name || "marker";
      img.dataset.tagName = tag.name || "";
      img.dataset.tagId = tag.id || "";
      img.title = label;
      img.style.cssText = [
        preview ? "cursor:default" : "cursor:pointer", "user-select:none", "flex:none",
        // Fixed height, width following the image's own shape (capped so
        // a very wide banner doesn't stretch the bubble across the bar),
        // and `contain` so nothing is ever cropped — a square box with
        // `cover` cut the sides/top off any image that wasn't square.
        `height:${ICON_SIZE_PX}px`,
        "width:auto",
        `max-width:${ICON_SIZE_PX * 2}px`,
        "object-fit:contain",
        `border-radius:${ICON_RADIUS_PX}px`,
        "border:1px solid rgba(0,0,0,0.2)",
        // Always a white background behind the image — transparent areas
        // of a tag image show white, whatever is behind the bubble. (No
        // blend mode: blending mixed that white with the video showing
        // through the bubble, which came out grey.)
        "background:#fff",
      ].join(";");
      if (!preview) img.addEventListener("click", jumpToMarker);
      // If this particular tag's image fails to load, just drop it — the
      // marker's other tag images (if any) are unaffected.
      img.addEventListener("error", () => img.remove());
      bubble.appendChild(img);
      applyOverlayComposite(img, marker, tag, overlayNames);
    });

    if (tags.length > 1) removeDuplicateImages(bubble);
    applyTagStyles(bubble);
    applyBubbleStyles(bubble, dedupedTags(marker));

    return bubble;
  }

  // Applies the "Custom styles per tag" setting to a bubble's icons. They
  // go on last, so they can override the icon's built-in styles above.
  // A rule matches every tag whose name contains its text, so `Violin`
  // also styles "Violin I" and "Solo Violin". `*` goes first; the rest
  // follow in the order they're written, so a later rule wins where two
  // match the same icon and set the same property.
  //
  // With "Custom styles also match parent tags" on, the names of every tag
  // above this one count too (see tagAncestorNames), so a rule for
  // `Strings` also styles a Violin tag that sits under a Strings tag.
  function applyTagStyles(bubble) {
    bubble.querySelectorAll("img").forEach((img) => {
      const names = namesToMatch([{ id: img.dataset.tagId, name: img.dataset.tagName }]);
      matchingCss(tagStyles, names).forEach((css) => {
        img.style.cssText += `;${css}`;
      });
    });
  }

  // Applies the "Custom styles per bubble" setting to a whole bubble. A
  // rule matches when any of the marker's tags matches it — all of them,
  // including tags without an image — with the same name-contains and
  // parent-tag rules as the icon styles.
  function applyBubbleStyles(bubble, tags) {
    matchingCss(bubbleStyles, namesToMatch(tags)).forEach((css) => {
      bubble.style.cssText += `;${css}`;
    });
  }

  // The lowercased names a style rule is matched against for `tags`: their
  // own names, plus — with "also match parent tags" on — the names of
  // every tag above them.
  function namesToMatch(tags) {
    const names = [];
    tags.forEach((tag) => {
      if (!tag) return;
      names.push((tag.name || "").toLowerCase());
      names.push(...(tagAncestorNames.get(tag.id) || []));
    });
    return names;
  }

  // The CSS of every rule in `rules` that matches one of `names`: `*`
  // first, then the rest in the order written.
  function matchingCss(rules, names) {
    const css = [];
    if (rules.has("*")) css.push(rules.get("*"));
    rules.forEach((ruleCss, key) => {
      if (key !== "*" && names.some((name) => ruleMatches(key, name))) css.push(ruleCss);
    });
    return css;
  }

  // Whether a rule's name matches a (lowercased) tag name. Without a `*`
  // the name only has to appear somewhere in the tag name ("violin"
  // matches "solo violin"). With a `*` it's a pattern for the whole tag
  // name, `*` standing for any text: "solo*" = starts with "solo",
  // "*concerto" = ends with "concerto", "concerto*piano" = both.
  const rulePatterns = new Map(); // rule name → RegExp, built once each
  function ruleMatches(key, name) {
    if (!key.includes("*")) return name.includes(key);
    if (!rulePatterns.has(key)) {
      const escaped = key.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"));
      rulePatterns.set(key, new RegExp(`^${escaped.join(".*")}$`));
    }
    return rulePatterns.get(key).test(name);
  }

  // Every tag's ancestors' names (lowercased), from one request for the
  // whole tag hierarchy. A tag that is (through some chain) its own
  // ancestor is only visited once, so a loop can't hang this.
  async function fetchTagAncestorNames() {
    const data = await callGQL(`query { findTags(filter: { per_page: -1 }) { tags { id name parents { id } } } }`);
    const byId = new Map(data.findTags.tags.map((t) => [t.id, t]));
    const result = new Map();
    byId.forEach((tag, id) => {
      const names = [];
      const seen = new Set([id]);
      const stack = (tag.parents || []).map((p) => p.id);
      while (stack.length) {
        const parent = byId.get(stack.pop());
        if (!parent || seen.has(parent.id)) continue;
        seen.add(parent.id);
        names.push(parent.name.toLowerCase());
        (parent.parents || []).forEach((p) => stack.push(p.id));
      }
      if (names.length) result.set(id, names);
    });
    return result;
  }

  // A .vjs-marker-range element — and sometimes an ancestor of it too —
  // can clip its content (overflow:hidden), usually just to keep the
  // rounded-corner track/fill looking tidy. A 22px icon appended *inside*
  // it would get silently cut down to an invisible sliver by that. This
  // walks up from `el` to `stop` (inclusive) and forces
  // `overflow: visible` on anything found clipping, so the icon can be a
  // true DOM child and still show up poking slightly above/below the
  // range's own thin box. Original values are recorded in
  // `overflowOverrides` for clearOverlay() to restore.
  function unclipAncestors(el, stop) {
    let node = el;
    let guard = 0;
    while (node && node.nodeType === 1 && guard < 8) {
      const computed = getComputedStyle(node);
      ["overflow", "overflowX", "overflowY"].forEach((prop) => {
        if (computed[prop] === "hidden" || computed[prop] === "clip") {
          overflowOverrides.push({ el: node, prop, original: node.style[prop] });
          node.style[prop] = "visible";
        }
      });
      if (node === stop) break;
      node = node.parentElement;
      guard++;
    }
  }

  // Where every marker range on the page sits, as one string: changes when
  // a range is added, removed or moved, not when anything else changes.
  // Rounded to 0.1% of the bar: finer than that, a position read from the
  // layout (when Stash doesn't set it as a percentage) can shift slightly
  // just because something else on the page resized — e.g. a dropdown
  // opening — which would look like the markers moved.
  // Where every range starts and how wide it is: a marker given a new end
  // only changes its width.
  function rangeSignature() {
    return findMarkerRangeElements(document)
      .map((t) => `${tickLeftPct(t).toFixed(1)}+${tickWidthPct(t).toFixed(1)}`).sort().join(",");
  }

  function tickWidthPct(tick) {
    const inline = tick.style.width;
    if (inline && inline.endsWith("%")) {
      const v = parseFloat(inline);
      if (!Number.isNaN(v)) return v;
    }
    const parent = tick.offsetParent;
    const parentWidth = parent ? parent.getBoundingClientRect().width : 0;
    return parentWidth ? (tick.getBoundingClientRect().width / parentWidth) * 100 : 0;
  }

  function findMarkerRangeElements(root) {
    return Array.from((root || document).querySelectorAll(MARKER_RANGE_SELECTOR));
  }

  // Where a marker-range element sits along the bar, as a % — read from
  // its own inline `left` style first (how Stash actually positions these
  // — works even before/without layout), falling back to measuring
  // against its offsetParent if that's not set for some reason.
  function tickLeftPct(tick) {
    const inlineLeft = tick.style.left;
    if (inlineLeft && inlineLeft.endsWith("%")) {
      const v = parseFloat(inlineLeft);
      if (!Number.isNaN(v)) return v;
    }
    const parent = tick.offsetParent;
    if (parent) {
      const parentRect = parent.getBoundingClientRect();
      if (parentRect.width) {
        return ((tick.getBoundingClientRect().left - parentRect.left) / parentRect.width) * 100;
      }
    }
    return 0;
  }

  // Mounts `iconGroupEl` as an actual child of `tick` — one of Stash's own
  // .vjs-marker-range elements.
  function mountIconOnTick(tick, iconGroupEl, unclipRoot) {
    const computed = getComputedStyle(tick);
    if (computed.position === "static") {
      overflowOverrides.push({ el: tick, prop: "position", original: tick.style.position });
      tick.style.position = "relative";
    }
    // Decorative marker indicators like this are commonly styled
    // pointer-events:none by the player so they don't interfere with
    // dragging the real seek handle underneath — but that's harmless
    // here, since the icon group explicitly sets its own
    // pointer-events:auto (see makeMarkerIcons), which — being an
    // inherited CSS property — takes over for its own subtree regardless
    // of what the tick itself is set to. No need to touch the tick's own
    // pointer-events at all.
    unclipAncestors(tick, unclipRoot);

    tick.appendChild(iconGroupEl);
  }

  // .vjs-marker-range is a React-managed element that knows nothing about
  // the icon we manually injected into it. Clicking an icon seeks the
  // video (see jumpToMarker in makeMarkerIcons), and Stash re-rendering
  // its marker overlay in response to that (e.g. to update which marker
  // is "active") can wipe our injected children out from under us as a
  // side effect, even though nothing we did asked for that. This binds a
  // one-time "seeked" listener per <video> element that re-mounts
  // whenever any of our icons has actually gone missing from the DOM.
  function ensureSeekRecovery(video) {
    if (video.__markerSymbolsSeekBound) return;
    video.__markerSymbolsSeekBound = true;
    video.addEventListener("seeked", () => {
      if (!lastMarkers || !lastMarkers.length) return;
      if (mountedIcons.length && mountedIcons.some((el) => !el.isConnected)) {
        clearOverlay();
        mountIconsOnMarkerRanges(video, lastMarkers);
      }
    });
  }

  // Parses a Stash timestamp ("1:23", "01:23" or "1:02:03") to seconds.
  function timestampToSeconds(text) {
    return text.split(":").reduce((total, part) => total * 60 + Number(part), 0);
  }

  // Opens Stash's own edit form for `marker`. That form only exists in the
  // scene page's Markers tab, where every marker is listed with an Edit
  // button — so this switches to that tab, finds the marker's row by its
  // start time (and title, when it has one), and clicks the row's button.
  // Stash doesn't mark rows or buttons with ids, so this goes by what's
  // visible: if a Stash update changes that layout, it still switches to
  // the Markers tab and warns in the console instead of doing nothing.
  // Closes the marker form that's open — Stash's own, or the one moved
  // under a row — with its Cancel button, as if clicked. True if there was
  // one.
  function cancelOpenForm() {
    const panel = findMarkersPanel();
    const form = (movedForm && movedForm.form) || (panel && findStashMarkerForm(panel));
    if (!form) return false;
    const cancel = Array.from(form.querySelectorAll("button")).find(
      (b) => b.type !== "submit" && !b.classList.contains("btn-danger") && CLOSING_WORDS.test(b.textContent.trim())
    ) || form.querySelector("button.btn-secondary");
    if (!cancel) return false;
    cancel.click(); // restoreBeforeStash puts a moved form back first
    return true;
  }

  function openMarkerEditor(marker, afterCancel) {
    // While a marker form is open, Stash's Markers tab shows only that form —
    // not its list with the Edit buttons this presses. So an open form is
    // cancelled first (unsaved changes in it are dropped, as with Cancel),
    // and the marker opened once Stash's list is back.
    if (!afterCancel && cancelOpenForm()) {
      let waited = 0;
      const wait = () => {
        const panel = findMarkersPanel();
        if (panel && findStashMarkerForm(panel) && (waited += 100) < 2000) {
          setTimeout(wait, 100);
          return;
        }
        openMarkerEditor(marker, true);
      };
      setTimeout(wait, 100);
      return;
    }
    // Opens as an accordion under the marker's row in the timeline view, if
    // it's there (and puts back any form that's open elsewhere first).
    requestAccordion(marker);
    const tab =
      document.querySelector('[data-rb-event-key="scene-markers-panel"]') ||
      Array.from(document.querySelectorAll(".nav-tabs .nav-link"))
        .find((el) => /marker/i.test(el.textContent));
    if (!tab) {
      console.warn("[Marker Symbols] Couldn't find the scene's Markers tab to open the editor");
      return;
    }
    if (!tab.classList.contains("active")) tab.click();

    // The tab's content renders a moment after the click, so look a few
    // times before giving up.
    let attempts = 0;
    const tryOpen = () => {
      const panel =
        document.getElementById("scene-markers-panel") ||
        document.querySelector(".tab-pane.active");
      const row = panel && findMarkerRow(panel, marker);
      if (row) {
        const buttons = Array.from(row.querySelectorAll("button"));
        const edit =
          buttons.find((b) => /^(edit|bearbeiten)$/i.test(b.textContent.trim())) ||
          buttons[buttons.length - 1];
        row.scrollIntoView({ block: "nearest", behavior: "smooth" });
        if (edit) edit.click();
        return;
      }
      if (++attempts < 10) {
        setTimeout(tryOpen, 100);
      } else {
        console.warn(`[Marker Symbols] Opened the Markers tab but couldn't find the row for the ${formatTime(marker.seconds)} marker`);
      }
    };
    tryOpen();
  }

  // The smallest element in the Markers tab that holds one marker's
  // buttons and its time — found by walking up from each button until an
  // ancestor shows a timestamp, then comparing that timestamp (±1s, for
  // rounding) and the title with `marker`'s.
  function findMarkerRow(panel, marker) {
    const timestamp = /\d+(?::\d{1,2}){1,2}/;
    const wanted = Math.floor(marker.seconds);
    const title = (marker.title || "").trim().toLowerCase();
    for (const button of panel.querySelectorAll("button")) {
      // Skip this plugin's own timeline view, which sits in the same tab
      // and shows the same times and titles — its Edit button calls this.
      if (button.closest(`#${TIMELINE_ID}`)) continue;
      let row = button.parentElement;
      while (row && row !== panel && !timestamp.test(row.textContent)) row = row.parentElement;
      if (!row || row === panel) continue;
      const start = timestampToSeconds(row.textContent.match(timestamp)[0]);
      if (Math.abs(start - wanted) > 1) continue;
      if (title && !row.textContent.toLowerCase().includes(title)) continue;
      return row;
    }
    return null;
  }

  // Clicking a marker's own colored range on the seek bar opens its
  // editor too. The range is often pointer-events:none (so it doesn't get
  // in the way of dragging the seek handle), which means it never gets a
  // click itself — so this listens on the whole player instead and checks
  // whether the click landed inside a range's box. Clicks on our own
  // bubbles are left to their own handler. The player's usual seek still
  // happens, since nothing here stops the event.
  function ensureRangeClickEditing(root) {
    if (root.__markerSymbolsClickBound) return;
    root.__markerSymbolsClickBound = true;
    root.addEventListener("click", (e) => {
      if (!editOnClick || e.target.closest(".marker-symbols-bubble")) return;
      const pair = tickPairs.find(({ tick }) => {
        const r = tick.getBoundingClientRect();
        // A few px of slack vertically: the range is often only 2-4px tall.
        return e.clientX >= r.left && e.clientX <= r.right &&
          e.clientY >= r.top - 3 && e.clientY <= r.bottom + 3;
      });
      if (pair) openMarkerEditor(pair.marker);
    }, true);
  }

  // -- bubbles only once the video has started ----------------------------------
  //
  // Before the video has played at all, the seek bar shows no bubbles. A
  // class on the player marks that state and a style rule hides the bubbles
  // inside it (the hover bubbles in the Markers tab aren't inside the player,
  // so they're unaffected). It's set again when a new video loads.

  const NOT_STARTED_CLASS = "marker-symbols-not-started";
  const CURRENT_CLASS = "marker-symbols-current";
  const CURRENT_COLOR = "#f5a623";
  const SEEKING_CLASS = "marker-symbols-seeking";

  function ensureStyleSheet() {
    if (document.getElementById("marker-symbols-style")) return;
    const style = document.createElement("style");
    style.id = "marker-symbols-style";
    style.textContent = [
      `.${NOT_STARTED_CLASS} .marker-symbols-bubble { display: none !important; }`,
      ".marker-symbols-bubble:hover { z-index: 50 !important; }",
      ".marker-symbols-connector-svg { position: absolute; left: 0; top: 100%; width: 1px; height: 1px; overflow: visible; pointer-events: none; }",
      // The marker playing right now (see updateTimelineProgress): an
      // amber outline on its seek bar bubble, and an amber frame, tint and
      // "Playing" badge on its row in the marker list.
      `.marker-symbols-bubble.${CURRENT_CLASS} { outline: 3px solid ${CURRENT_COLOR}; outline-offset: 1px; }`,
      `.marker-symbols-row.${CURRENT_CLASS} { background: rgba(245, 166, 35, 0.16) !important; box-shadow: inset 0 0 0 2px ${CURRENT_COLOR}; }`,
      ".marker-symbols-now { display: none; }",
      // Stash's seek preview (the frame shown while hovering the seek bar)
      // sits right where the bubbles are: keep it on top of them, and fade
      // the bubbles while the pointer is on the bar itself (see
      // ensureSeekPreviewRoom).
      ".vjs-vtt-thumbnail-display, .vjs-thumbnail-holder, .vjs-preview-thumbnail, .vjs-mouse-display { z-index: 100 !important; }",
      `.${SEEKING_CLASS} .marker-symbols-bubble:not(:hover) { opacity: 0.08; transition: opacity 0.1s; }`,
      `.marker-symbols-row.${CURRENT_CLASS} .marker-symbols-now { display: inline-block; }`,
    ].join("\n");
    document.head.appendChild(style);
  }

  // While the pointer is on the seek bar itself — the thin bar, not the
  // bubbles above it — the player gets SEEKING_CLASS, which fades the
  // bubbles so Stash's seek preview isn't hidden behind them. Moving up off
  // the bar brings them back, still clickable.
  function ensureSeekPreviewRoom(video) {
    const root = video.closest(".video-js") || video.parentElement;
    if (!root || root.__markerSymbolsSeekRoom) return;
    root.__markerSymbolsSeekRoom = true;
    const SLACK_PX = 6; // a little above and below the bar counts too
    const update = (e) => {
      const bar = root.querySelector(".vjs-progress-holder");
      let onBar = false;
      if (bar && !(e.target.closest && e.target.closest(".marker-symbols-bubble"))) {
        const r = bar.getBoundingClientRect();
        onBar = e.clientX >= r.left && e.clientX <= r.right &&
          e.clientY >= r.top - SLACK_PX && e.clientY <= r.bottom + SLACK_PX;
      }
      root.classList.toggle(SEEKING_CLASS, onBar);
    };
    root.addEventListener("mousemove", update);
    root.addEventListener("mouseleave", () => root.classList.remove(SEEKING_CLASS));
  }

  function ensureStartTracking(video) {
    ensureStyleSheet();
    const root = video.closest(".video-js") || video.parentElement;
    const update = () => {
      // `played` is empty until the video has actually played, and is
      // emptied again when a new video loads.
      const started = video.played && video.played.length > 0;
      root.classList.toggle(NOT_STARTED_CLASS, !started);
      if (started) scheduleBubbleLayout();
    };
    update();
    if (video.__markerSymbolsStartBound) return;
    video.__markerSymbolsStartBound = true;
    ["playing", "emptied", "loadstart"].forEach((type) => video.addEventListener(type, update));
  }

  // -- bubbles don't overlap -------------------------------------------------------
  //
  // Bubbles of markers close together would sit on top of each other. This
  // packs them as low as possible without crossing connector lines:
  //   1. Within each row, bubbles slide gently left/right (via Pool Adjacent
  //      Violators isotonic regression, preserving left-to-right order) so
  //      nearby bubbles sit side by side on row 0 instead of towering upward.
  //   2. Only when a row can't accommodate a bubble within a reasonable shift
  //      limit (or total width exceeds the seek bar) does it lift to the next
  //      row — using a local 2D skyline (only lifting above the bubbles
  //      actually below its x-interval, never the tallest bubble on the bar).
  //   3. Whenever a bubble still overlaps its own marker range on row 0, its
  //      speech-bubble tail simply moves along its bottom edge to sit directly
  //      on its own range (zero stem). Otherwise a crisp SVG connector runs
  //      from the bubble's bottom edge to its range — monotonic on row 0 so
  //      connectors never cross, and lower z-index on upper rows so stems pass
  //      behind lower bubbles instead of cutting across them.
  //
  // Sizes change as images load, when the player is resized, and when the
  // ranges (and so the bubbles) are shown or hidden, so a ResizeObserver
  // re-runs the layout whenever any bubble changes size.

  const BUBBLE_GAP_PX = 4;
  const MAX_SHIFT_ROW0_PX = 160;
  const MAX_SHIFT_UPPER_PX = 110;
  const SHIFTED_LIFT_PX = 14;
  const SVG_NS = "http://www.w3.org/2000/svg";
  let layoutPending = false;
  const bubbleResizeObserver =
    typeof ResizeObserver === "function" ? new ResizeObserver(() => scheduleBubbleLayout()) : null;

  function scheduleBubbleLayout() {
    if (layoutPending) return;
    layoutPending = true;
    requestAnimationFrame(() => {
      layoutPending = false;
      layoutBubbles();
    });
  }

  // Exact minimum-displacement monotonic packing of `rowItems` inside
  // [minX, maxX] with at least `gap` px between neighbours (Pool Adjacent
  // Violators). Returns { xs, maxShift } or null if total width exceeds bar.
  function packRowHorizontal(rowItems, minX, maxX, gap) {
    const n = rowItems.length;
    if (!n) return { xs: [], maxShift: 0 };
    const offsets = new Array(n);
    let totalW = 0;
    for (let i = 0; i < n; i++) {
      offsets[i] = totalW;
      totalW += rowItems[i].width + (i < n - 1 ? gap : 0);
    }
    const avail = maxX - minX;
    if (n > 1 && totalW > avail) return null;

    const blocks = [];
    for (let i = 0; i < n; i++) {
      const target = rowItems[i].idealLeft - offsets[i];
      blocks.push({ sum: target, count: 1, start: i, end: i });
      while (blocks.length >= 2) {
        const b = blocks[blocks.length - 1];
        const a = blocks[blocks.length - 2];
        if (a.sum / a.count > b.sum / b.count) {
          a.sum += b.sum;
          a.count += b.count;
          a.end = b.end;
          blocks.pop();
        } else {
          break;
        }
      }
    }

    const lo = minX;
    const hi = Math.max(minX, maxX - totalW);
    const xs = new Array(n);
    let maxShift = 0;
    for (let k = 0; k < blocks.length; k++) {
      const blk = blocks[k];
      const base = Math.max(lo, Math.min(hi, blk.sum / blk.count));
      for (let i = blk.start; i <= blk.end; i++) {
        xs[i] = base + offsets[i];
        const sh = Math.abs(xs[i] - rowItems[i].idealLeft);
        if (sh > maxShift) maxShift = sh;
      }
    }
    return { xs, maxShift };
  }

  function applyBubblePlacement(item) {
    const { b, x, width, lift, row, tickLeft, rangeStart, rangeEnd, overOwnRange } = item;
    b.style.left = `${Math.round(x - tickLeft)}px`;
    b.style.marginBottom = `${6 + lift}px`;
    // Lower rows sit above upper rows so an upper row's connector passes
    // behind lower bubbles rather than drawing across them.
    b.style.zIndex = String(Math.max(1, 10 - row));

    const oldLine = b.querySelector(".marker-symbols-connector");
    if (oldLine) oldLine.remove();
    const oldSvg = b.querySelector(".marker-symbols-connector-svg");
    if (oldSvg) oldSvg.remove();

    const tail = b.querySelector(".marker-symbols-tail");
    const tailMin = x + Math.min(TAIL_INSET_PX, width / 2);
    const tailMax = x + Math.max(width - TAIL_INSET_PX, width / 2);

    if (lift === 0 && overOwnRange) {
      if (tail) {
        const preferred = Math.min(rangeEnd, rangeStart + Math.min(TAIL_INSET_PX, (rangeEnd - rangeStart) / 2));
        const tailScreenX = Math.max(tailMin, Math.min(tailMax, preferred));
        tail.style.left = `${Math.round(tailScreenX - x)}px`;
        tail.style.display = "";
      }
      return;
    }

    const anchorX = Math.max(rangeStart, Math.min(rangeEnd, x + width / 2));
    const exitX = Math.max(tailMin, Math.min(tailMax, anchorX));
    if (tail) {
      tail.style.left = `${Math.round(exitX - x)}px`;
      tail.style.display = "";
    }

    const x1 = Math.round(exitX - x);
    const x2 = Math.round(anchorX - x);
    const y2 = Math.round(lift + 6);

    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("class", "marker-symbols-connector-svg");
    const casing = document.createElementNS(SVG_NS, "line");
    casing.setAttribute("x1", String(x1));
    casing.setAttribute("y1", "0");
    casing.setAttribute("x2", String(x2));
    casing.setAttribute("y2", String(y2));
    casing.setAttribute("stroke", "rgba(0,0,0,0.45)");
    casing.setAttribute("stroke-width", "4");
    casing.setAttribute("stroke-linecap", "round");
    const stroke = document.createElementNS(SVG_NS, "line");
    stroke.setAttribute("x1", String(x1));
    stroke.setAttribute("y1", "0");
    stroke.setAttribute("x2", String(x2));
    stroke.setAttribute("y2", String(y2));
    stroke.setAttribute("stroke", "#ffffff");
    stroke.setAttribute("stroke-width", "2");
    stroke.setAttribute("stroke-linecap", "round");
    svg.appendChild(casing);
    svg.appendChild(stroke);
    b.appendChild(svg);
  }

  function layoutBubbles() {
    const visible = mountedIcons.filter((b) => b.isConnected && b.offsetWidth);
    if (!visible.length) return;

    const firstTick = visible[0].parentElement;
    const barEl =
      (firstTick && firstTick.closest && firstTick.closest(".vjs-progress-holder")) ||
      (firstTick && firstTick.offsetParent) ||
      null;
    const barRect = barEl ? barEl.getBoundingClientRect() : null;
    const barLeft = barRect && barRect.width ? barRect.left : 0;
    const barRight = barRect && barRect.width ? barRect.right : window.innerWidth;

    const items = visible
      .map((b) => {
        const tick = b.parentElement.getBoundingClientRect();
        const width = b.offsetWidth;
        const height = b.offsetHeight;
        const tickLeft = tick.left;
        const rangeStart = tick.left;
        const rangeEnd = Math.max(tick.right, tick.left + 2);
        const idealLeft = Math.max(barLeft, Math.min(barRight - width, tickLeft - TAIL_INSET_PX));
        return { b, tickLeft, rangeStart, rangeEnd, idealLeft, width, height };
      })
      .sort((a, b) => a.tickLeft - b.tickLeft);

    // Step 1: pack into minimum rows, sliding horizontally within each row.
    const rows = []; // { items: [], xs: [] }
    items.forEach((item) => {
      let placed = false;
      for (let r = 0; r < rows.length; r++) {
        const cand = rows[r].items.concat(item);
        const res = packRowHorizontal(cand, barLeft, barRight, BUBBLE_GAP_PX);
        const limit = r === 0 ? MAX_SHIFT_ROW0_PX : MAX_SHIFT_UPPER_PX;
        if (res && res.maxShift <= limit) {
          rows[r].items = cand;
          rows[r].xs = res.xs;
          placed = true;
          break;
        }
      }
      if (!placed) {
        const res = packRowHorizontal([item], barLeft, barRight, BUBBLE_GAP_PX);
        rows.push({ items: [item], xs: res ? res.xs : [item.idealLeft] });
      }
    });

    // Step 2: compute local 2D skyline lift per bubble (only lifted above
    // bubbles that actually overlap its x-interval on lower rows).
    const placedAll = [];
    rows.forEach((rowObj, r) => {
      rowObj.items.forEach((item, idx) => {
        const x = rowObj.xs[idx];
        const tailMin = x + Math.min(TAIL_INSET_PX, item.width / 2);
        const tailMax = x + Math.max(item.width - TAIL_INSET_PX, item.width / 2);
        const overOwnRange = tailMin <= item.rangeEnd + 1 && tailMax >= item.rangeStart - 1;

        let lift = 0;
        if (r === 0) {
          lift = overOwnRange ? 0 : SHIFTED_LIFT_PX;
        } else {
          for (let j = 0; j < placedAll.length; j++) {
            const below = placedAll[j];
            if (below.x + below.width + BUBBLE_GAP_PX > x && below.x < x + item.width + BUBBLE_GAP_PX) {
              lift = Math.max(lift, below.lift + below.height + BUBBLE_GAP_PX);
            }
          }
          if (lift === 0 && !overOwnRange) lift = SHIFTED_LIFT_PX;
        }

        item.x = x;
        item.row = r;
        item.lift = lift;
        item.overOwnRange = overOwnRange;
        placedAll.push(item);
      });
    });

    placedAll.forEach(applyBubblePlacement);
  }

  // Pairs every .vjs-marker-range found (sorted left-to-right) against
  // every marker from Stash (sorted by timestamp), index for index, and
  // mounts each marker's icon(s) into its matched element.
  function mountIconsOnMarkerRanges(video, markers) {
    lastMountSignature = rangeSignature();
    mountGeneration++;
    const root = video.closest(".video-js, .vjs-container") || document;
    const ticks = findMarkerRangeElements(root).sort((a, b) => tickLeftPct(a) - tickLeftPct(b));
    const sortedMarkers = markers.slice().sort((a, b) => a.seconds - b.seconds);

    const pairCount = Math.min(ticks.length, sortedMarkers.length);
    if (ticks.length !== sortedMarkers.length) {
      console.warn(
        `[Marker Symbols] Found ${ticks.length} ${MARKER_RANGE_SELECTOR} element(s) for ` +
        `${sortedMarkers.length} marker(s) from Stash — counts don't match, so only the first ` +
        `${pairCount} (by left-to-right order) got paired up. The rest get no icon this pass.`
      );
    }

    const pairingLog = [];
    let mountedCount = 0;
    tickPairs = [];
    ensureRangeClickEditing(root);
    for (let i = 0; i < pairCount; i++) {
      const marker = sortedMarkers[i];
      const tick = ticks[i];
      tickPairs.push({ tick, marker });
      const computed = getComputedStyle(tick);
      const iconGroup = makeMarkerIcons(marker, video);
      const label = `${formatTime(marker.seconds)} ${marker.title || (marker.primary_tag && marker.primary_tag.name) || marker.id}`;
      pairingLog.push({
        i,
        marker: label,
        "tick left%": tickLeftPct(tick).toFixed(2),
        "tick class": tick.className,
        "tick pointer-events": computed.pointerEvents,
        "icon built": !!iconGroup,
      });
      if (!iconGroup) continue;
      // console.table can't show a live, clickable DOM node — this can:
      // click the element in devtools to jump straight to it in Elements.
      console.log(`[Marker Symbols] #${i} "${label}" → attaching into:`, tick);
      mountIconOnTick(tick, iconGroup, root);
      mountedIcons.push(iconGroup);
      mountedCount++;
    }

    console.info(
      `[Marker Symbols] Paired ${pairCount} marker(s) to ${MARKER_RANGE_SELECTOR} element(s) ` +
      `by left-to-right order; mounted ${mountedCount} icon(s) ("icon built": false means that ` +
      "marker has no tag with a real custom image). Pairing detail:"
    );
    console.table(pairingLog);

    ensureStartTracking(video);
    ensureSeekPreviewRoom(video);
    if (bubbleResizeObserver) mountedIcons.forEach((b) => bubbleResizeObserver.observe(b));
    scheduleBubbleLayout();
  }

  async function placeSymbols(sceneId, attempt) {
    attempt = attempt || 0;
    const video = findVideoEl();
    if (!video) {
      retryPlacement(sceneId, attempt);
      return;
    }

    let markers, settings;
    try {
      [markers, settings] = await Promise.all([fetchMarkers(sceneId), fetchPluginSettings()]);
    } catch (err) {
      console.error("[Marker Symbols] Failed to fetch markers:", err);
      return;
    }
    if (currentSceneId() !== sceneId) return; // navigated away while fetching
    // Settings first: the hover bubble needs the tag styles even on a
    // scene that has no markers yet.
    tagStyles = parseTagStyles(settings.tagStyles || "");
    bubbleStyles = parseTagStyles(settings.bubbleStyles || "");
    editOnClick = settings.editMarkerOnClick !== false;
    const names = (text) => (text || "").split(",").map((n) => n.trim()).filter(Boolean);
    markerTagsOnlyUnder = names(settings.markerTagsOnlyUnder);
    markerTagsNotUnder = names(settings.markerTagsNotUnder);
    showStashMarkerList = settings.showStashMarkerList === true;
    combineModifierIcons = settings.disableIconCombine !== true;
    hideCombinedModifiers = settings.hideCombinedModifiers === true;
    quickModifierTagsRaw = settings.quickModifierTags != null ? String(settings.quickModifierTags) : "";
    watchTrackingOff = settings.disableWatchTracking === true;
    quickBarTagCache = null;
    quickBarCatalogData = null;
    quickBarHasTags = false;
    loadQuickBarCatalog().then(() => {
      try {
        mountAllQuickModifierBars();
        syncPrimaryQuickMenu();
      } catch (e) { /* never throw into Stash */ }
    });
    tagAncestorNames = new Map();
    if (settings.styleParentTags && (tagStyles.size || bubbleStyles.size)) {
      try {
        tagAncestorNames = await fetchTagAncestorNames();
      } catch (err) {
        console.warn("[Marker Symbols] Couldn't load the tag hierarchy; styles match own tag names only:", err);
      }
      if (currentSceneId() !== sceneId) return;
    }
    showTimeline(markers);
    if (!markers.length) return;

    const root = video.closest(".video-js, .vjs-container") || document;
    const tickCount = findMarkerRangeElements(root).length;
    if (!tickCount) {
      // Stash hasn't drawn its marker-range elements yet (player still
      // initializing) — wait and try again rather than giving up.
      retryPlacement(sceneId, attempt);
      return;
    }
    if (tickCount !== markers.length && attempt < MISMATCH_RETRIES) {
      // Right after a marker is added or deleted, Stash can still be
      // redrawing its ranges — give it a moment before pairing them up,
      // or every marker after the change would get the wrong icon.
      retryPlacement(sceneId, attempt);
      return;
    }

    lastMarkers = markers;
    ensureSeekRecovery(video);
    clearOverlay();
    mountIconsOnMarkerRanges(video, markers);
  }

  function retryPlacement(sceneId, attempt) {
    if (attempt >= MAX_PLACEMENT_RETRIES) return;
    placementTimer = setTimeout(() => {
      if (currentSceneId() !== sceneId) return;
      placeSymbols(sceneId, attempt + 1);
    }, PLACEMENT_RETRY_MS);
  }

  function refreshForCurrentPage() {
    clearOverlay();
    // The marker list stays while its scene does: renderTimeline only
    // rebuilds it once the fresh markers turn out to differ.
    if (currentSceneId() !== timelineSceneId) {
      timelineMarkers = [];
      removeTimeline();
    }
    const sceneId = currentSceneId();
    if (!sceneId) return;
    placeSymbols(sceneId, 0);
  }

  // -- marker list view in the Markers tab -------------------------------------
  //
  // At the top of the scene's Markers tab: a list with one row per marker —
  // its screenshot on the left, all its details on the right. Clicking a
  // row jumps to that marker; the row's Edit button opens Stash's own edit
  // form (see openMarkerEditor). The marker playing right now is
  // highlighted, following playback. Stash's own marker list below it is
  // hidden (see hideStashMarkerList), unless the "Also show Stash's own
  // marker list" setting is on.

  const TIMELINE_ID = "marker-symbols-timeline";
  const TIMELINE_COLLAPSED_KEY = "markerImprovements.timelineCollapsed";
  const THUMB_WIDTH_PX = 144;

  // Markers of the scene on screen, sorted by start, each with `start`,
  // `end` and `index` worked out for the view.
  let timelineMarkers = [];

  function readCollapsed() {
    try {
      return localStorage.getItem(TIMELINE_COLLAPSED_KEY) === "1";
    } catch (e) {
      return false;
    }
  }

  function writeCollapsed(collapsed) {
    try {
      localStorage.setItem(TIMELINE_COLLAPSED_KEY, collapsed ? "1" : "0");
    } catch (e) {
      // Not remembered this time — nothing else depends on it.
    }
  }

  function formatDuration(seconds) {
    const total = Math.max(0, Math.round(seconds));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = String(total % 60).padStart(2, "0");
    return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
  }

  // A steady color per primary tag, so markers of the same kind match.
  function colorFor(name) {
    let hash = 0;
    for (const ch of name || "") hash = (hash * 31 + ch.charCodeAt(0)) | 0;
    return `hsl(${Math.abs(hash) % 360}, 55%, 50%)`;
  }

  function sceneDuration() {
    const video = findVideoEl();
    return video && Number.isFinite(video.duration) && video.duration > 0 ? video.duration : null;
  }

  // Start/end for every marker: its own end time if it has one, else the
  // next marker's start, else the end of the scene.
  function prepareTimeline(markers) {
    const sorted = markers.slice().sort((a, b) => a.seconds - b.seconds);
    const duration = sceneDuration();
    return sorted.map((m, index) => {
      const next = sorted.find((o) => o.seconds > m.seconds);
      let end = m.end_seconds != null && m.end_seconds > m.seconds ? m.end_seconds : next ? next.seconds : duration;
      if (end == null) end = m.seconds; // duration not known yet; fixed once the video has loaded
      return { ...m, start: m.seconds, end, index };
    });
  }

  // Seeks to a marker's start.
  function seekTo(marker) {
    const video = findVideoEl();
    if (video) video.currentTime = marker.start;
  }

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  // Extracts a tag option's own name, ignoring icons/parents/descriptions added
  // by Tag Improvements or Marker Improvements and any trailing alias span.
  function extractOptionName(option) {
    if (!option) return "";
    const named = option.querySelector(".react-select-image-option > span:first-child");
    if (named) return named.textContent.trim();
    let text = "";
    option.childNodes.forEach((n) => {
      if (n.nodeType === 1 && /tag-search-|marker-symbols-parents|\balias\b/.test(n.className || "")) return;
      text += n.textContent;
    });
    return text.trim();
  }

  // Types `text` into a react-select of Stash's form and picks the option
  // that is that tag / title (a tag option's own name comes first in it,
  // followed by its parent tags). Resolves when picked, false if none came.
  async function fillSelect(container, text, createOk) {
    const input = container && container.querySelector("input");
    if (!input || !text) return false;
    if (document.activeElement && document.activeElement !== input && typeof document.activeElement.blur === "function") {
      document.activeElement.blur();
      await sleep(30);
    }
    input.focus();
    const tracker = input._valueTracker;
    if (tracker) tracker.setValue("");
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    const want = text.trim().toLowerCase();
    const nameOf = (o) => extractOptionName(o).toLowerCase();
    for (let tries = 0; tries < 30; tries++) {
      await sleep(100);
      const localMenu = container.querySelector('[class*="react-select__menu"]');
      const scope = localMenu || document;
      const options = Array.from(scope.querySelectorAll('[class*="react-select__option"]'));
      const wanted = options.find((o) => nameOf(o) === want) ||
        (createOk && options.find((o) => /^create\b/i.test(o.textContent.trim()) && o.textContent.toLowerCase().includes(want)));
      if (wanted) {
        wanted.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0 }));
        await sleep(100);
        input.blur();
        return true;
      }
    }
    input.blur();
    return false;
  }

  // "Clone": opens Stash's own Create Marker form (which starts at the
  // video's current position, with no end) and fills in the title, primary
  // tag and other tags of `m`. Nothing is created until it is saved there.
  async function cloneMarker(m, button) {
    const label = button.textContent;
    button.disabled = true;
    // The dropdowns open while the tags are typed in; kept invisible meanwhile.
    if (!document.getElementById("marker-symbols-quiet-style")) {
      const quiet = document.createElement("style");
      quiet.id = "marker-symbols-quiet-style";
      quiet.textContent = 'html.marker-symbols-filling [class*="react-select__menu"] { visibility: hidden !important; box-shadow: none !important; }';
      document.head.appendChild(quiet);
    }
    document.documentElement.classList.add("marker-symbols-filling");
    try {
      if (cancelOpenForm()) await sleep(300);
      const panel = findMarkersPanel();
      const create = panel && Array.from(panel.querySelectorAll("button.btn-primary")).find((b) => !b.closest("form"));
      if (!create) throw new Error("Couldn't find Stash's Create Marker button in the Markers tab");
      create.click();
      let form = null;
      for (let i = 0; i < 30 && !form; i++) {
        await sleep(100);
        form = findStashMarkerForm(panel);
      }
      if (!form) throw new Error("Stash's marker form didn't open");
      form.scrollIntoView({ block: "start", behavior: "smooth" });
      await sleep(200);
      const selects = Array.from(form.querySelectorAll('[class*="react-select__control"]')).map((c) => c.parentElement);
      const multi = (c) => !!c.querySelector('[class*="--is-multi"]');
      const title = form.querySelector(".select-suggest");
      const primary = selects.find((c) => c !== title && !multi(c));
      const tags = selects.find(multi);
      const missing = [];
      if (m.title && title && !(await fillSelect(title, m.title, true))) missing.push(m.title);
      if (m.primary_tag && primary && !(await fillSelect(primary, m.primary_tag.name))) missing.push(m.primary_tag.name);
      const others = (m.tags || []).filter((t) => !m.primary_tag || t.id !== m.primary_tag.id);
      for (const t of others) {
        if (tags && !(await fillSelect(tags, t.name))) missing.push(t.name);
      }
      if (missing.length) console.warn("[Marker Symbols] Clone: couldn't fill in", missing);
      button.title = missing.length ? `Not filled in: ${missing.join(", ")}` : button.title;
    } catch (err) {
      console.warn("[Marker Symbols] Couldn't clone the marker:", err);
      button.textContent = "Failed";
      button.title = String(err.message || err);
      await sleep(2000);
    }
    document.documentElement.classList.remove("marker-symbols-filling");
    button.textContent = label;
    button.disabled = false;
  }

  function buildMarkerRow(m) {
    const name = m.title || (m.primary_tag && m.primary_tag.name) || "Marker";
    const row = document.createElement("div");
    row.dataset.markerIndex = String(m.index);
    row.dataset.markerId = String(m.id);
    row.className = "marker-symbols-row";
    row.style.cssText =
      "display:flex;gap:12px;padding:8px;border-radius:4px;cursor:pointer;" +
      `border-left:4px solid ${colorFor(m.primary_tag && m.primary_tag.name)};margin-bottom:6px;` +
      "background:rgba(255,255,255,0.04);";
    row.addEventListener("click", () => seekTo(m));

    // Left: the marker's screenshot, playing its preview while hovered.
    const thumbBox = document.createElement("div");
    thumbBox.style.cssText =
      `position:relative;width:${THUMB_WIDTH_PX}px;aspect-ratio:16/9;flex:none;border-radius:3px;overflow:hidden;background:#000;`;
    const thumb = document.createElement("img");
    thumb.src = m.screenshot || "";
    thumb.alt = "";
    thumb.loading = "lazy";
    thumb.style.cssText = "width:100%;height:100%;object-fit:cover;display:block;";
    thumb.addEventListener("error", () => {
      thumb.style.visibility = "hidden";
    });
    thumbBox.appendChild(thumb);
    addPreviewOnHover(thumbBox, m);
    row.appendChild(thumbBox);

    // Right: all the details.
    const details = document.createElement("div");
    details.style.cssText = "flex:1;min-width:0;display:flex;flex-direction:column;gap:4px;";

    const head = document.createElement("div");
    head.style.cssText = "display:flex;align-items:baseline;gap:8px;";
    const title = document.createElement("strong");
    title.textContent = name;
    title.style.cssText = "overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";
    head.appendChild(title);
    const now = document.createElement("span");
    now.className = "badge marker-symbols-now";
    now.textContent = "▶ Playing";
    now.style.cssText = `background:${CURRENT_COLOR};color:#000;flex:none;`;
    head.appendChild(now);
    const edit = document.createElement("button");
    edit.type = "button";
    edit.className = "btn btn-link btn-sm marker-symbols-edit";
    edit.textContent = "Edit";
    edit.style.cssText = "padding:0;flex:none;";
    edit.addEventListener("click", (e) => {
      e.stopPropagation();
      // Clicking Edit on the row whose form is open closes it again.
      if (movedForm && movedForm.row === row && closeAccordion()) return;
      seekTo(m);
      openMarkerEditor(m);
    });
    const clone = document.createElement("button");
    clone.type = "button";
    clone.className = "btn btn-link btn-sm marker-symbols-clone";
    clone.textContent = "Clone";
    clone.title = "Open a new marker with the same title and tags, starting at the video's current position (saved only when you save it)";
    clone.style.cssText = "margin-left:auto;padding:0;flex:none;";
    clone.addEventListener("click", (e) => {
      e.stopPropagation();
      cloneMarker(m, clone);
    });
    head.appendChild(clone);
    head.appendChild(edit);
    details.appendChild(head);

    const time = document.createElement("div");
    time.style.cssText = "font-size:0.85em;opacity:0.75;";
    time.textContent = `${formatDuration(m.start)} – ${formatDuration(m.end)} · ${formatDuration(m.end - m.start)}`;
    details.appendChild(time);

    if (m.primary_tag) {
      const primary = document.createElement("div");
      primary.style.cssText = "font-size:0.85em;";
      primary.textContent = `Primary tag: ${m.primary_tag.name}`;
      details.appendChild(primary);
    }

    const others = (m.tags || []).filter((t) => !m.primary_tag || t.id !== m.primary_tag.id);
    if (others.length) {
      const tags = document.createElement("div");
      tags.style.cssText = "display:flex;flex-wrap:wrap;gap:4px;";
      others.forEach((t) => {
        const badge = document.createElement("span");
        badge.className = "badge badge-secondary";
        badge.textContent = t.name;
        tags.appendChild(badge);
      });
      details.appendChild(tags);
    }

    // The same icons the marker's bubble shows on the seek bar.
    const images = tagsWithImages(m);
    if (images.length) {
      const icons = document.createElement("div");
      icons.style.cssText = "display:flex;gap:4px;";
      const overlayNames = overlayTagsOnMarker(m);
      images.forEach((t) => {
        const img = document.createElement("img");
        img.src = t.image_path;
        img.alt = t.name || "";
        img.title = t.name || "";
        img.dataset.tagName = t.name || "";
        img.dataset.tagId = t.id || "";
        img.style.cssText =
          `height:${LIST_ICON_SIZE_PX}px;width:auto;max-width:${LIST_ICON_SIZE_PX * 2}px;` +
          "object-fit:contain;background:#fff;";
        img.addEventListener("error", () => img.remove());
        icons.appendChild(img);
        applyOverlayComposite(img, m, t, overlayNames);
      });
      applyTagStyles(icons);
      details.appendChild(icons);
    }

    row.appendChild(details);
    return row;
  }

  // Marker ids whose preview video couldn't be played — not generated
  // (Tasks → Generate → Marker previews) — so their animated preview image
  // is shown instead, or the screenshot stays if there's none either.
  const videosMissing = new Set();

  // While the pointer is over `box`, plays the marker's preview on top of
  // its screenshot, like Stash's own marker wall: the marker video (Stash's
  // `stream`) muted and looping, or — if that can't play — the animated
  // preview image (Stash's `preview`, a WebP).
  function addPreviewOnHover(box, marker) {
    if (!marker.stream && !marker.preview) return;
    let shown = null;
    const cover = "position:absolute;inset:0;width:100%;height:100%;object-fit:cover;";
    const stop = () => {
      if (shown) shown.remove();
      shown = null;
    };
    const showImage = () => {
      stop();
      if (!marker.preview) return;
      const img = document.createElement("img");
      img.src = marker.preview;
      img.alt = "";
      img.style.cssText = cover;
      img.addEventListener("error", stop);
      box.appendChild(img);
      shown = img;
    };
    box.addEventListener("mouseenter", () => {
      if (shown) return;
      if (!marker.stream || videosMissing.has(marker.id)) {
        showImage();
        return;
      }
      const video = document.createElement("video");
      video.src = marker.stream;
      video.muted = true;
      video.loop = true;
      video.playsInline = true;
      video.style.cssText = cover;
      video.addEventListener("error", () => {
        videosMissing.add(marker.id);
        if (shown === video) showImage();
      });
      box.appendChild(video);
      shown = video;
      video.play().catch(() => {}); // e.g. stopped by leaving before it started
    });
    box.addEventListener("mouseleave", stop);
  }

  function removeTimeline() {
    // Put Stash's form back first if it's open inside this view — see
    // "edit form as an accordion" below.
    restoreForm();
    const view = document.getElementById(TIMELINE_ID);
    if (view) view.remove();
  }

  // (Re)builds the view at the top of the Markers tab. Does nothing until
  // that tab is on screen; the observer below brings us back when it is.
  // What the list shows, as one string — the list is only rebuilt when this
  // changes. (Rebuilding redraws the whole tab, so the page jumps, and it
  // would close an edit form that's open in the list.)
  function timelineKey(markers) {
    return JSON.stringify([
      Math.round(sceneDuration() || 0),
      markers.map((m) => [
        m.id, m.seconds, m.end_seconds, m.title, m.screenshot,
        m.primary_tag && m.primary_tag.id, (m.tags || []).map((t) => t.id),
      ]),
    ]);
  }

  // Set while a rebuild waits for the open edit form to close.
  let timelineRenderPending = false;

  function renderTimeline() {
    const panel = findMarkersPanel();
    if (!panel || !timelineMarkers.length) {
      removeTimeline();
      return;
    }
    const key = timelineKey(timelineMarkers);
    const existing = document.getElementById(TIMELINE_ID);
    if (existing && existing.parentElement === panel && existing.dataset.key === key) return;
    if (movedForm) {
      // Don't pull the form out from under someone typing: rebuild once
      // it's closed (see restoreForm).
      timelineRenderPending = true;
      return;
    }
    timelineRenderPending = false;
    timelineMarkers = prepareTimeline(timelineMarkers);
    lastFollowedIndex = null; // scroll to the playing marker again in the new list

    removeTimeline();
    const view = document.createElement("div");
    view.id = TIMELINE_ID;
    view.dataset.key = key;
    view.style.cssText = "margin-bottom:16px;";

    const header = document.createElement("div");
    header.style.cssText = "display:flex;align-items:center;gap:8px;margin-bottom:8px;";
    const heading = document.createElement("strong");
    heading.textContent = `${timelineMarkers.length} marker${timelineMarkers.length === 1 ? "" : "s"}`;
    header.appendChild(heading);
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "btn btn-secondary btn-sm";
    toggle.style.marginLeft = "auto";
    header.appendChild(toggle);
    view.appendChild(header);

    const body = document.createElement("div");
    timelineMarkers.forEach((m) => body.appendChild(buildMarkerRow(m)));
    view.appendChild(body);

    const applyCollapsed = (collapsed) => {
      body.style.display = collapsed ? "none" : "";
      toggle.textContent = collapsed ? "Show" : "Hide";
    };
    applyCollapsed(readCollapsed());
    toggle.addEventListener("click", () => {
      const collapsed = body.style.display !== "none";
      writeCollapsed(collapsed);
      applyCollapsed(collapsed);
    });

    panel.insertBefore(view, panel.firstChild);
    placeTimeline(panel, view);
    updateTimelineProgress();
    hideStashMarkerList(panel);
  }

  // Puts the list right after Stash's "Create Marker" button, so the button
  // sits above the markers. Stash doesn't label that button, so it's found
  // as the tab's regular (primary) button outside any form — the list's own
  // buttons are link-style. While it isn't there (e.g. Stash shows its form
  // in that spot), the list stays where it is.
  function placeTimeline(panel, view) {
    const create = Array.from(panel.querySelectorAll("button.btn-primary")).find(
      (b) => !b.closest(`#${TIMELINE_ID}`) && !b.closest("form")
    );
    let anchor = create;
    while (anchor && anchor.parentElement !== panel) anchor = anchor.parentElement;
    if (anchor && anchor.nextSibling !== view) anchor.after(view);
  }

  // Hides Stash's own marker list in the Markers tab, which this view
  // replaces. Only the list: the "Create Marker" button and Stash's edit
  // form stay. Nothing is removed — its rows and their Edit buttons stay in
  // the page, hidden, because openMarkerEditor presses those for us.
  //
  // Stash doesn't label the list, so this goes by content: a part of the
  // tab that shows marker times (like "1:23") is list; the "Create Marker"
  // button bar has none. A part that holds something to keep as well as
  // times — the form, or a regular button like "Create Marker" (the list's
  // own buttons are link-style) — is looked into, so just the list inside
  // it is hidden.
  function hideStashMarkerList(container) {
    if (showStashMarkerList) return;
    for (const child of Array.from(container.children)) {
      if (child.id === TIMELINE_ID || child.dataset.markerSymbolsHidden) continue;
      if (child.tagName === "FORM" || child.matches("button.btn-primary")) continue;
      if (!/\d+:\d{2}/.test(child.textContent)) continue;
      if (child.querySelector("form, button.btn-primary")) {
        hideStashMarkerList(child);
        continue;
      }
      child.style.display = "none";
      child.dataset.markerSymbolsHidden = "1";
    }
  }

  // Highlights the marker playing right now, and scrolls the list to it
  // when a new one starts (see followRow).
  function updateTimelineProgress() {
    const video = findVideoEl();
    if (!video) return;
    const t = video.currentTime;
    const playingMarkers = timelineMarkers.filter((m) => t >= m.start && t < m.end);
    const playingIds = new Set(playingMarkers.map((m) => String(m.id)));
    // The seek bar bubbles — whether or not the Markers tab is open.
    document.querySelectorAll(".marker-symbols-bubble[data-marker-id]").forEach((bubble) => {
      bubble.classList.toggle(CURRENT_CLASS, playingIds.has(bubble.dataset.markerId));
    });
    const view = document.getElementById(TIMELINE_ID);
    if (!view) return;
    view.querySelectorAll(".marker-symbols-row").forEach((row) => {
      row.classList.toggle(CURRENT_CLASS, playingIds.has(row.dataset.markerId));
    });
    // With overlapping markers, follow the one that started last.
    const current = playingMarkers[playingMarkers.length - 1];
    if (current && current.index !== lastFollowedIndex) {
      lastFollowedIndex = current.index;
      followRow(view.querySelector(`[data-marker-index="${current.index}"]`));
    }
  }

  // -- watch statistics (tracking on scenes, UI on the global Markers page) ----
  //
  // While a scene's video plays, seconds are counted silently for the marker
  // playing right now (the one that started last if several overlap). A marker
  // counts as played once per visit after a minute of it (or half of a shorter
  // one). The numbers go to marker_watch.py every 30 s and when leaving the
  // page. Filtering, sorting and per-tag stats live exclusively on Stash's
  // global Markers page (/scenes/markers), keeping the scene's Markers tab
  // uncluttered.

  const GLOBAL_WATCH_ID = "marker-symbols-global-watch";
  const WATCH_FILTER_KEY = "markerImprovements.globalWatchFilter";
  const WATCH_FLUSH_MS = 30000;
  let watchTrackingOff = false;
  const watchTracker = { scene: null, last: null, pending: {}, counted: new Set(), watched: {} };

  function isGlobalMarkersPage() {
    return /^\/scenes\/markers(\/|$)/.test(window.location.pathname);
  }

  function watchOp(args, keepalive) {
    return fetch("graphql", {
      method: "POST",
      credentials: "include",
      keepalive: !!keepalive,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        query: "mutation($plugin_id: ID!, $args: Map) { runPluginOperation(plugin_id: $plugin_id, args: $args) }",
        variables: { plugin_id: PLUGIN_ID, args },
      }),
    })
      .then((r) => r.json())
      .then((json) => {
        if (json.errors) throw new Error(json.errors.map((e) => e.message).join("; "));
        return json.data.runPluginOperation;
      });
  }

  function flushWatch(leaving) {
    const plays = watchTracker.pending;
    if (!Object.keys(plays).length) return;
    watchTracker.pending = {};
    watchOp({ mode: "watch_add", plays: JSON.stringify(plays) }, leaving).catch((err) => {
      console.warn("[Marker Symbols] Couldn't save the watch statistics:", err);
      Object.keys(plays).forEach((id) => {
        const back = watchTracker.pending[id] || (watchTracker.pending[id] = { seconds: 0, play: false, scene: plays[id].scene });
        back.seconds += plays[id].seconds;
        back.play = back.play || plays[id].play;
      });
    });
  }

  function trackWatch() {
    if (watchTrackingOff) return;
    const id = currentSceneId();
    if (id !== watchTracker.scene) {
      flushWatch();
      watchTracker.scene = id;
      watchTracker.last = null;
      watchTracker.counted = new Set();
      watchTracker.watched = {};
      return;
    }
    if (!id || timelineSceneId !== id || !timelineMarkers.length) return;
    const video = findVideoEl();
    if (!video || video.paused || video.seeking || video.ended) {
      watchTracker.last = null;
      return;
    }
    const t = video.currentTime;
    const step = watchTracker.last == null ? 0 : t - watchTracker.last;
    watchTracker.last = t;
    if (step <= 0 || step > 5) return; // a jump, not playing
    const playing = timelineMarkers.filter((m) => t >= m.start && t < m.end);
    if (!playing.length) return;
    const m = playing[playing.length - 1];
    const mid = String(m.id);
    const p = watchTracker.pending[mid] || (watchTracker.pending[mid] = { seconds: 0, play: false, scene: id });
    p.seconds += step;
    watchTracker.watched[mid] = (watchTracker.watched[mid] || 0) + step;
    const needed = Math.min(60, Math.max(5, (m.end - m.start) / 2));
    if (!watchTracker.counted.has(mid) && watchTracker.watched[mid] >= needed) {
      watchTracker.counted.add(mid);
      p.play = true;
    }
  }

  setInterval(() => { try { trackWatch(); } catch (e) { /* never into Stash's page */ } }, 1000);
  setInterval(() => flushWatch(), WATCH_FLUSH_MS);
  window.addEventListener("pagehide", () => flushWatch(true));

  function ago(epochSeconds) {
    const diff = Math.max(0, Date.now() / 1000 - epochSeconds);
    if (diff < 90) return "just now";
    if (diff < 3600) return `${Math.round(diff / 60)} min ago`;
    if (diff < 86400) return `${Math.round(diff / 3600)} h ago`;
    const days = Math.round(diff / 86400);
    return days === 1 ? "yesterday" : `${days} days ago`;
  }

  function defaultGlobalWatchFilter() {
    return { plays: "any", last: "any", sort: "default", tag_id: "", page: 1 };
  }

  function readGlobalWatchFilter() {
    try {
      return { ...defaultGlobalWatchFilter(), ...JSON.parse(localStorage.getItem(WATCH_FILTER_KEY) || "{}"), page: 1 };
    } catch (e) {
      return defaultGlobalWatchFilter();
    }
  }

  function writeGlobalWatchFilter(filter) {
    try {
      localStorage.setItem(WATCH_FILTER_KEY, JSON.stringify({
        plays: filter.plays, last: filter.last, sort: filter.sort, tag_id: filter.tag_id,
      }));
    } catch (e) { /* ignore storage errors */ }
  }

  function isGlobalWatchFilterActive(f) {
    return f.plays !== "any" || f.last !== "any" || f.sort !== "default" || !!f.tag_id;
  }

  let globalWatchState = readGlobalWatchFilter();
  let globalWatchSummaryDays = 0;
  let globalWatchSummaryOpen = false;
  let globalWatchKnownTags = [];

  function setStashNativeListHidden(container, hide) {
    if (!container) return;
    const ourEl = document.getElementById(GLOBAL_WATCH_ID);
    if (!ourEl) return;
    Array.from(container.children).forEach((child) => {
      if (child === ourEl) return;
      if (child.classList && (child.classList.contains("filtered-list-toolbar") || child.querySelector(".filtered-list-toolbar"))) return;
      if (hide) {
        if (!child.dataset.msGlobalHidden) {
          child.dataset.msGlobalOrigDisplay = child.style.display || "";
          child.dataset.msGlobalHidden = "1";
          child.style.display = "none";
        }
      } else if (child.dataset.msGlobalHidden) {
        child.style.display = child.dataset.msGlobalOrigDisplay || "";
        delete child.dataset.msGlobalHidden;
        delete child.dataset.msGlobalOrigDisplay;
      }
    });
  }

  function renderGlobalWatchSummary(box, summary) {
    box.textContent = "";
    const bar = document.createElement("div");
    bar.style.cssText = "display:flex;align-items:center;gap:8px;margin-bottom:8px;flex-wrap:wrap;";
    const title = document.createElement("strong");
    title.textContent = "Plays per primary tag";
    bar.appendChild(title);
    const period = document.createElement("select");
    period.className = "form-control form-control-sm";
    period.style.cssText = "width:auto;height:auto;padding:2px 6px;";
    [["0", "All time"], ["30", "Last 30 days"], ["7", "Last 7 days"]].forEach(([value, text]) => {
      const o = document.createElement("option");
      o.value = value;
      o.textContent = text;
      period.appendChild(o);
    });
    period.value = String(globalWatchSummaryDays);
    period.addEventListener("change", () => {
      globalWatchSummaryDays = Number(period.value);
      loadGlobalWatchSummary(box);
    });
    bar.appendChild(period);
    const hint = document.createElement("span");
    hint.style.cssText = "font-size:0.8em;opacity:0.65;margin-left:auto;";
    hint.textContent = "Click any tag to filter markers below";
    bar.appendChild(hint);
    box.appendChild(bar);

    const items = (summary && summary.items) || [];
    const max = Math.max(1, ...items.map((i) => i.plays));
    const list = document.createElement("div");
    list.style.cssText = "max-height:340px;overflow-y:auto;display:flex;flex-direction:column;gap:4px;";
    items.forEach((item) => {
      const row = document.createElement("div");
      row.style.cssText = "display:flex;align-items:center;gap:8px;font-size:0.85em;padding:2px 4px;border-radius:3px;cursor:pointer;";
      row.style.opacity = item.plays ? "1" : "0.6";
      if (globalWatchState.tag_id && globalWatchState.tag_id === String(item.tag_id)) {
        row.style.background = "rgba(245,166,35,0.2)";
      }
      row.addEventListener("click", () => {
        globalWatchState.tag_id = globalWatchState.tag_id === String(item.tag_id) ? "" : String(item.tag_id);
        if (globalWatchState.tag_id && globalWatchState.sort === "default") globalWatchState.sort = "most";
        globalWatchState.page = 1;
        writeGlobalWatchFilter(globalWatchState);
        syncGlobalWatchControls();
        refreshGlobalWatchResults();
      });
      const name = document.createElement("span");
      name.textContent = item.name;
      name.title = item.name;
      name.style.cssText = "width:210px;flex:none;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";
      const track = document.createElement("div");
      track.style.cssText = "flex:1;min-width:60px;height:10px;background:rgba(255,255,255,0.08);border-radius:2px;";
      const fill = document.createElement("div");
      fill.style.cssText =
        `height:100%;width:${Math.round((item.plays / max) * 100)}%;border-radius:2px;background:${colorFor(item.name)};`;
      track.appendChild(fill);
      const text = document.createElement("span");
      text.style.cssText = "flex:none;min-width:230px;text-align:right;";
      text.textContent = `${item.plays}\u00D7 \u00B7 ${formatDuration(item.seconds)} \u00B7 ` +
        `${item.markers} marker${item.markers === 1 ? "" : "s"}` +
        (item.never ? ` (${item.never} never)` : "") + (item.last ? ` \u00B7 ${ago(item.last)}` : "");
      row.appendChild(name);
      row.appendChild(track);
      row.appendChild(text);
      list.appendChild(row);
    });
    box.appendChild(list);
  }

  function loadGlobalWatchSummary(box) {
    box.textContent = "Loading statistics\u2026";
    watchOp({ mode: "watch_summary", days: String(globalWatchSummaryDays) })
      .then((summary) => renderGlobalWatchSummary(box, summary))
      .catch((err) => {
        box.textContent = `Couldn't load the statistics: ${err.message || err}`;
      });
  }

  function populateGlobalTagSelect(sel, tags) {
    if (!sel || !tags || !tags.length) return;
    const prev = globalWatchState.tag_id || "";
    sel.textContent = "";
    const anyOpt = document.createElement("option");
    anyOpt.value = "";
    anyOpt.textContent = "Primary tag: any";
    sel.appendChild(anyOpt);
    tags.forEach((t) => {
      const o = document.createElement("option");
      o.value = String(t.id);
      o.textContent = `${t.name} (${t.count})`;
      sel.appendChild(o);
    });
    sel.value = prev;
  }

  function syncGlobalWatchControls() {
    const root = document.getElementById(GLOBAL_WATCH_ID);
    if (!root) return;
    ["plays", "last", "sort", "tag_id"].forEach((k) => {
      const el = root.querySelector(`[data-watch-control="${k}"]`);
      if (el) el.value = globalWatchState[k];
    });
    const resetBtn = root.querySelector("[data-watch-reset]");
    if (resetBtn) resetBtn.style.display = isGlobalWatchFilterActive(globalWatchState) ? "" : "none";
  }

  function renderGlobalWatchGrid(resultsEl, data) {
    resultsEl.textContent = "";
    const markers = (data && data.markers) || [];
    const total = (data && data.total) || 0;
    const page = (data && data.page) || 1;
    const perPage = (data && data.per_page) || 40;
    const pages = Math.max(1, Math.ceil(total / perPage));

    if (data && data.tags && data.tags.length) {
      globalWatchKnownTags = data.tags;
      const root = document.getElementById(GLOBAL_WATCH_ID);
      if (root) populateGlobalTagSelect(root.querySelector('[data-watch-control="tag_id"]'), data.tags);
    }

    const meta = document.createElement("div");
    meta.style.cssText = "display:flex;align-items:center;gap:10px;margin:8px 0 10px 0;font-size:0.9em;";
    const countEl = document.createElement("strong");
    countEl.textContent = `${total} marker${total === 1 ? "" : "s"}`;
    meta.appendChild(countEl);
    if (pages > 1) {
      const nav = document.createElement("div");
      nav.style.cssText = "margin-left:auto;display:flex;align-items:center;gap:6px;";
      const prevBtn = document.createElement("button");
      prevBtn.type = "button";
      prevBtn.className = "btn btn-secondary btn-sm";
      prevBtn.textContent = "\u2190 Prev";
      prevBtn.disabled = page <= 1;
      prevBtn.addEventListener("click", () => {
        globalWatchState.page = Math.max(1, page - 1);
        refreshGlobalWatchResults();
      });
      const pageLbl = document.createElement("span");
      pageLbl.textContent = `Page ${page} / ${pages}`;
      const nextBtn = document.createElement("button");
      nextBtn.type = "button";
      nextBtn.className = "btn btn-secondary btn-sm";
      nextBtn.textContent = "Next \u2192";
      nextBtn.disabled = page >= pages;
      nextBtn.addEventListener("click", () => {
        globalWatchState.page = Math.min(pages, page + 1);
        refreshGlobalWatchResults();
      });
      nav.appendChild(prevBtn);
      nav.appendChild(pageLbl);
      nav.appendChild(nextBtn);
      meta.appendChild(nav);
    }
    resultsEl.appendChild(meta);

    if (!markers.length) {
      const empty = document.createElement("div");
      empty.style.cssText = "padding:24px;text-align:center;opacity:0.7;";
      empty.textContent = "No markers match this watch filter yet.";
      resultsEl.appendChild(empty);
      return;
    }

    const grid = document.createElement("div");
    grid.style.cssText = "display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:12px;";
    markers.forEach((m) => {
      const card = document.createElement("a");
      const secInt = Math.floor(m.seconds || 0);
      card.href = m.scene && m.scene.id ? `/scenes/${m.scene.id}?t=${secInt}` : "#";
      card.style.cssText =
        "display:flex;flex-direction:column;border-radius:6px;overflow:hidden;text-decoration:none;color:inherit;" +
        `background:rgba(255,255,255,0.05);border:1px solid rgba(255,255,255,0.1);border-top:3px solid ${colorFor(m.primary_tag && m.primary_tag.name)};`;

      const thumbBox = document.createElement("div");
      thumbBox.style.cssText = "position:relative;width:100%;aspect-ratio:16/9;background:#000;overflow:hidden;";
      const img = document.createElement("img");
      img.src = m.screenshot || "";
      img.alt = "";
      img.loading = "lazy";
      img.style.cssText = "width:100%;height:100%;object-fit:cover;display:block;";
      thumbBox.appendChild(img);
      addPreviewOnHover(thumbBox, m);

      const badge = document.createElement("span");
      badge.className = "badge";
      badge.style.cssText =
        "position:absolute;top:6px;right:6px;background:rgba(0,0,0,0.78);color:#fff;font-size:0.8em;padding:3px 6px;";
      badge.textContent = m.plays
        ? `\u25B6 ${m.plays}\u00D7`
        : m.seconds_watched ? `${Math.round(m.seconds_watched)} s` : "not watched";
      badge.title = m.plays || m.seconds_watched
        ? `Played ${m.plays} time${m.plays === 1 ? "" : "s"}, ${formatDuration(m.seconds_watched)} watched` +
          (m.last ? `, last ${ago(m.last)}` : "")
        : "Not watched yet";
      thumbBox.appendChild(badge);

      const ts = document.createElement("span");
      ts.className = "badge";
      ts.style.cssText = "position:absolute;bottom:6px;left:6px;background:rgba(0,0,0,0.75);color:#fff;font-size:0.78em;";
      ts.textContent = formatDuration(m.seconds || 0);
      thumbBox.appendChild(ts);
      card.appendChild(thumbBox);

      const info = document.createElement("div");
      info.style.cssText = "padding:8px 10px;display:flex;flex-direction:column;gap:4px;";
      const top = document.createElement("div");
      top.style.cssText = "display:flex;align-items:center;gap:6px;";
      if (m.primary_tag && hasCustomImage(m.primary_tag)) {
        const ic = document.createElement("img");
        ic.src = m.primary_tag.image_path;
        ic.alt = "";
        ic.style.cssText = "width:28px;height:28px;object-fit:contain;background:#fff;border-radius:3px;flex:none;";
        top.appendChild(ic);
      }
      const titleEl = document.createElement("strong");
      titleEl.style.cssText = "overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:0.92em;";
      titleEl.textContent = (m.primary_tag && m.primary_tag.name) || m.title || "Marker";
      top.appendChild(titleEl);
      info.appendChild(top);

      if (m.scene && m.scene.title) {
        const sc = document.createElement("div");
        sc.style.cssText = "font-size:0.8em;opacity:0.72;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";
        sc.textContent = m.scene.title;
        info.appendChild(sc);
      }

      const sub = document.createElement("div");
      sub.style.cssText = "font-size:0.78em;opacity:0.65;";
      sub.textContent = m.last
        ? `${formatDuration(m.seconds_watched)} watched \u00B7 ${ago(m.last)}`
        : m.seconds_watched ? `${formatDuration(m.seconds_watched)} watched` : "Never played";
      info.appendChild(sub);

      card.appendChild(info);
      grid.appendChild(card);
    });
    resultsEl.appendChild(grid);
  }

  function refreshGlobalWatchResults() {
    const root = document.getElementById(GLOBAL_WATCH_ID);
    if (!root) return;
    const resultsEl = root.querySelector(".marker-symbols-global-results");
    const container = root.parentElement;
    if (!resultsEl) return;

    const active = isGlobalWatchFilterActive(globalWatchState);
    setStashNativeListHidden(container, active);
    if (!active) {
      resultsEl.style.display = "none";
      resultsEl.textContent = "";
      return;
    }

    resultsEl.style.display = "";
    resultsEl.textContent = "Loading markers\u2026";
    const sortArg = globalWatchState.sort === "default" ? "most" : globalWatchState.sort;
    watchOp({
      mode: "watch_markers",
      plays: globalWatchState.plays,
      last: globalWatchState.last,
      sort: sortArg,
      tag_id: globalWatchState.tag_id,
      page: String(globalWatchState.page || 1),
      per_page: "40",
    })
      .then((data) => renderGlobalWatchGrid(resultsEl, data))
      .catch((err) => {
        resultsEl.textContent = `Couldn't load watched markers: ${err.message || err}`;
      });
  }

  function mountGlobalWatchBar() {
    const existing = document.getElementById(GLOBAL_WATCH_ID);
    if (!isGlobalMarkersPage()) {
      if (existing) {
        setStashNativeListHidden(existing.parentElement, false);
        existing.remove();
      }
      return;
    }
    if (existing) return;

    const toolbar = document.querySelector(".filtered-list-toolbar");
    const container = (toolbar && toolbar.parentElement) || document.querySelector(".main");
    if (!container) return;

    const root = document.createElement("div");
    root.id = GLOBAL_WATCH_ID;
    root.style.cssText = "margin:8px 16px 12px 16px;";

    const bar = document.createElement("div");
    bar.style.cssText =
      "display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:8px 10px;border-radius:6px;" +
      "background:rgba(255,255,255,0.05);border:1px solid rgba(255,255,255,0.12);";

    const label = document.createElement("strong");
    label.style.cssText = "font-size:0.88em;margin-right:4px;";
    label.textContent = "Watch filter:";
    bar.appendChild(label);

    const makeSelect = (key, title, options) => {
      const sel = document.createElement("select");
      sel.className = "form-control form-control-sm";
      sel.dataset.watchControl = key;
      sel.title = title;
      sel.style.cssText = "width:auto;height:auto;padding:2px 6px;";
      options.forEach(([val, txt]) => {
        const o = document.createElement("option");
        o.value = val;
        o.textContent = txt;
        sel.appendChild(o);
      });
      sel.value = globalWatchState[key];
      sel.addEventListener("change", () => {
        globalWatchState[key] = sel.value;
        globalWatchState.page = 1;
        writeGlobalWatchFilter(globalWatchState);
        syncGlobalWatchControls();
        refreshGlobalWatchResults();
      });
      bar.appendChild(sel);
      return sel;
    };

    makeSelect("plays", "Filter by how often a marker was played", [
      ["any", "Plays: any"], ["never", "Never played"], ["1", "Played 1+"], ["3", "Played 3+"],
      ["5", "Played 5+"], ["10", "Played 10+"],
    ]);
    makeSelect("last", "Filter by when a marker was last played", [
      ["any", "Last played: any"], ["1", "Today"], ["7", "Last 7 days"], ["30", "Last 30 days"],
      ["old", "Older than 30 days"],
    ]);
    const tagSel = makeSelect("tag_id", "Filter by primary tag", [["", "Primary tag: any"]]);
    if (globalWatchKnownTags.length) populateGlobalTagSelect(tagSel, globalWatchKnownTags);
    makeSelect("sort", "Sort watched markers", [
      ["default", "Sort: Stash default"], ["most", "Most played"], ["least", "Least played"],
      ["recent", "Recently played"], ["oldest", "Played longest ago"], ["newest", "Newest marker"],
    ]);

    const resetBtn = document.createElement("button");
    resetBtn.type = "button";
    resetBtn.className = "btn btn-link btn-sm";
    resetBtn.dataset.watchReset = "1";
    resetBtn.textContent = "Reset";
    resetBtn.style.display = isGlobalWatchFilterActive(globalWatchState) ? "" : "none";
    resetBtn.addEventListener("click", () => {
      globalWatchState = defaultGlobalWatchFilter();
      writeGlobalWatchFilter(globalWatchState);
      syncGlobalWatchControls();
      refreshGlobalWatchResults();
    });
    bar.appendChild(resetBtn);

    const statsBtn = document.createElement("button");
    statsBtn.type = "button";
    statsBtn.className = "btn btn-secondary btn-sm";
    statsBtn.style.marginLeft = "auto";
    statsBtn.textContent = "Stats";
    statsBtn.title = "Most-watched and least-watched primary tags across the whole library";
    bar.appendChild(statsBtn);

    const statsBox = document.createElement("div");
    statsBox.className = "marker-symbols-watch-stats";
    statsBox.style.cssText =
      "display:none;margin-top:8px;padding:10px;border-radius:6px;background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.1);";

    statsBtn.addEventListener("click", () => {
      globalWatchSummaryOpen = !globalWatchSummaryOpen;
      statsBox.style.display = globalWatchSummaryOpen ? "" : "none";
      if (globalWatchSummaryOpen) loadGlobalWatchSummary(statsBox);
    });

    const resultsEl = document.createElement("div");
    resultsEl.className = "marker-symbols-global-results";
    resultsEl.style.display = "none";

    root.appendChild(bar);
    root.appendChild(statsBox);
    root.appendChild(resultsEl);

    if (toolbar && toolbar.parentElement === container) toolbar.after(root);
    else container.insertBefore(root, container.firstChild);

    // Preload primary tags list for the tag dropdown.
    if (!globalWatchKnownTags.length) {
      watchOp({ mode: "watch_summary", days: "0" })
        .then((summary) => {
          const tags = ((summary && summary.items) || []).map((i) => ({ id: i.tag_id, name: i.name, count: i.markers }));
          if (tags.length) {
            globalWatchKnownTags = tags;
            populateGlobalTagSelect(tagSel, tags);
          }
        })
        .catch(() => {});
    }

    if (globalWatchSummaryOpen) {
      statsBox.style.display = "";
      loadGlobalWatchSummary(statsBox);
    }
    if (isGlobalWatchFilterActive(globalWatchState)) {
      refreshGlobalWatchResults();
    }
  }

  let globalWatchCheckPending = false;
  new MutationObserver(() => {
    if (globalWatchCheckPending) return;
    globalWatchCheckPending = true;
    setTimeout(() => {
      globalWatchCheckPending = false;
      try { mountGlobalWatchBar(); } catch (e) { /* never throw into Stash */ }
    }, 200);
  }).observe(document.body, { childList: true, subtree: true });

  // -- the list follows playback ------------------------------------------------
  //
  // When a new marker starts playing, its row scrolls to the middle of the
  // sidebar. Only the sidebar itself scrolls: on a phone, where the whole
  // page scrolls instead, it doesn't move at all — that would pull the
  // video out of view. It also holds still while an edit form is open, while
  // the list is collapsed, and for a few seconds after you scroll yourself.

  const FOLLOW_PAUSE_AFTER_USER_SCROLL_MS = 5000;
  let lastFollowedIndex = null;
  let lastUserScroll = 0;

  // The nearest element around the list that scrolls on its own (the
  // sidebar), or null when it's the page that scrolls.
  function scrollBoxOf(el) {
    for (let node = el.parentElement; node && node !== document.body; node = node.parentElement) {
      const overflow = getComputedStyle(node).overflowY;
      if ((overflow === "auto" || overflow === "scroll") && node.scrollHeight > node.clientHeight) return node;
    }
    return null;
  }

  function followRow(row) {
    if (!row || !row.offsetParent) return; // not on screen, or the list is collapsed
    if (movedForm || Date.now() - lastUserScroll < FOLLOW_PAUSE_AFTER_USER_SCROLL_MS) return;
    const box = scrollBoxOf(row);
    if (!box) return;
    if (!box.__markerSymbolsScrollWatched) {
      box.__markerSymbolsScrollWatched = true;
      const noteUserScroll = () => {
        lastUserScroll = Date.now();
      };
      ["wheel", "touchmove", "keydown"].forEach((type) => box.addEventListener(type, noteUserScroll, { passive: true }));
    }
    const boxRect = box.getBoundingClientRect();
    const rowRect = row.getBoundingClientRect();
    const top = box.scrollTop + (rowRect.top - boxRect.top) - (boxRect.height - rowRect.height) / 2;
    box.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
  }

  function ensureTimelineTracking(video) {
    if (video.__markerSymbolsTimelineBound) return;
    video.__markerSymbolsTimelineBound = true;
    video.addEventListener("timeupdate", updateTimelineProgress);
    // The scene's length is only known once the video has loaded, and the
    // last marker's end (and the bar's scale) depend on it.
    video.addEventListener("loadedmetadata", () => {
      timelineMarkers = prepareTimeline(timelineMarkers);
      renderTimeline();
    });
  }

  // The scene the marker list belongs to.
  let timelineSceneId = null;

  function showTimeline(markers) {
    // Start and end right away, so the playing marker's bubble can be
    // highlighted even while the Markers tab isn't open.
    timelineMarkers = prepareTimeline(markers);
    ensureStyleSheet();
    timelineSceneId = currentSceneId();
    const video = findVideoEl();
    if (video) ensureTimelineTracking(video);
    renderTimeline();
  }

  // Stash redraws its own marker list at times (e.g. while you edit), which
  // would show it again. This hides it right away — observer callbacks run
  // before the browser paints, so it never shows up in between.
  new MutationObserver(() => {
    if (showStashMarkerList) return;
    const view = document.getElementById(TIMELINE_ID);
    if (view && view.parentElement) hideStashMarkerList(view.parentElement);
  }).observe(document.body, { childList: true, subtree: true });

  // The Markers tab is only rendered when it's opened, and re-rendered by
  // Stash at times, so the view is put back whenever it's missing.
  let timelineCheckPending = false;
  new MutationObserver(() => {
    if (timelineCheckPending) return;
    timelineCheckPending = true;
    setTimeout(() => {
      timelineCheckPending = false;
      const panel = findMarkersPanel();
      const view = document.getElementById(TIMELINE_ID);
      if (panel && timelineMarkers.length && (!view || view.parentElement !== panel)) renderTimeline();
      // Stash redraws its list at times (e.g. after an edit): hide it again.
      else if (panel && view) {
        // Stash may draw its button only after the list is placed.
        placeTimeline(panel, view);
        hideStashMarkerList(panel);
      }
      try {
        mountAllQuickModifierBars();
        syncPrimaryQuickMenu();
      } catch (e) { /* never throw into Stash */ }
    }, 200);
  }).observe(document.body, { childList: true, subtree: true });

  // -- edit form as an accordion under the marker's row --------------------------
  //
  // When a marker is edited from this plugin — its Edit button in the
  // timeline list, or a click on the marker on the seek bar — Stash's own
  // edit form is moved from the top of the Markers tab to right below that
  // marker's row, like an accordion.
  //
  // The form belongs to Stash's React UI, which expects it to stay where it
  // rendered it. So a placeholder marks its original spot, and the form is
  // put back there the moment Save, Cancel or Delete is used — before Stash
  // reacts to that click — and whenever this view is rebuilt. Otherwise
  // React, when it later removes the form, wouldn't find it where it left it.

  // The marker whose row should get the form, and when that was asked for.
  let accordionRequest = null; // { markerId, at }
  // The form while it's moved: { form, placeholder, holder, row }.
  let movedForm = null;

  function findStashMarkerForm(panel) {
    return Array.from(panel.querySelectorAll("form")).find(
      (f) => !f.closest(`#${TIMELINE_ID}`) && f.querySelector('[class*="react-select__control"]')
    ) || null;
  }

  // -- Quick modifier bar in the marker form -----------------------------------
  // Adds a compact icon toggle row for the tags configured in
  // `quickModifierTags` (e.g. "Accompaniment, Encore") directly below Primary
  // Tag in Stash's Create / Edit Marker form, with a live preview of the
  // combined icon when an overlay renderer is registered. Invisible when empty.

  let quickBarTagCache = null; // Promise<{ quickTags: Tag[], byName: Map<lower, Tag> }>
  let quickBarCatalogData = null; // Last resolved { quickTags, byName }
  let quickBarHasTags = false;

  function parseQuickTagSpec(raw) {
    const text = raw && raw.trim() ? raw.trim() : "";
    if (text === "-") return [];
    return text.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  }

  function loadQuickBarCatalog() {
    if (quickBarTagCache) return quickBarTagCache;
    const spec = parseQuickTagSpec(quickModifierTagsRaw);
    if (!spec.length) {
      quickBarTagCache = Promise.resolve({ quickTags: [], byName: new Map() });
      return quickBarTagCache;
    }
    quickBarTagCache = callGQL(`
      query {
        findTags(filter: { per_page: -1, sort: "name", direction: ASC }) {
          tags { id name image_path parents { id name } }
        }
      }
    `)
      .then((data) => {
        const all = (data.findTags && data.findTags.tags) || [];
        const byName = new Map();
        all.forEach((t) => {
          if (t && t.name) byName.set(t.name.trim().toLowerCase(), t);
        });
        const picked = [];
        const seen = new Set();
        const add = (t) => {
          if (!t || seen.has(String(t.id))) return;
          seen.add(String(t.id));
          picked.push(t);
        };
        // Follow the order in `spec`: if a name is a parent with children, add
        // its children (sorted); otherwise add the tag itself.
        spec.forEach((want) => {
          const children = all.filter((t) =>
            (t.parents || []).some((p) => (p.name || "").trim().toLowerCase() === want)
          );
          if (children.length) {
            children.sort((a, b) => (a.name || "").localeCompare(b.name || ""));
            children.forEach(add);
          } else {
            const direct = byName.get(want);
            if (direct) add(direct);
          }
        });
        quickBarHasTags = picked.length > 0;
        quickBarCatalogData = { quickTags: picked, byName };
        return quickBarCatalogData;
      })
      .catch((err) => {
        console.warn("[Marker Symbols] Quick modifier catalog failed:", err);
        quickBarTagCache = null;
        return { quickTags: [], byName: new Map() };
      });
    return quickBarTagCache;
  }

  function ensureQuietSelectStyle() {
    if (document.getElementById("marker-symbols-quiet-style")) return;
    const quiet = document.createElement("style");
    quiet.id = "marker-symbols-quiet-style";
    quiet.textContent = 'html.marker-symbols-filling [class*="react-select__menu"] { visibility: hidden !important; box-shadow: none !important; }';
    document.head.appendChild(quiet);
  }

  function formSelects(form) {
    const selects = Array.from(form.querySelectorAll('[class*="react-select__control"]')).map((c) => c.parentElement);
    const multi = (c) => !!c.querySelector('[class*="--is-multi"]');
    const title = form.querySelector(".select-suggest");
    const primary = selects.find((c) => c !== title && !multi(c)) || null;
    const tags = selects.find(multi) || null;
    return { primary, tags };
  }

  function readPrimaryName(primary) {
    if (!primary) return "";
    const el = primary.querySelector('[class*="single-value"]');
    return el ? el.textContent.trim() : "";
  }

  function readMultiTagPills(tagsContainer) {
    if (!tagsContainer) return [];
    return Array.from(tagsContainer.querySelectorAll('[class*="multi-value"]')).filter(
      (el) => !/multi-value__(label|remove)/.test(el.className)
    );
  }

  function readMultiTagNames(tagsContainer) {
    const out = new Set();
    readMultiTagPills(tagsContainer).forEach((pill) => {
      const lbl = pill.querySelector('[class*="multi-value__label"]') || pill;
      const txt = lbl.textContent.trim().toLowerCase();
      if (txt) out.add(txt);
    });
    return out;
  }

  async function toggleTagInForm(tagsContainer, tagName) {
    if (!tagsContainer || !tagName) return;
    const want = tagName.trim().toLowerCase();
    // If already selected, click its remove × button directly.
    for (const pill of readMultiTagPills(tagsContainer)) {
      const lbl = pill.querySelector('[class*="multi-value__label"]') || pill;
      if (lbl.textContent.trim().toLowerCase() === want) {
        const rem = pill.querySelector('[class*="multi-value__remove"]');
        if (rem) {
          rem.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
          rem.click();
          return;
        }
      }
    }
    // Otherwise quietly add it via fillSelect.
    ensureQuietSelectStyle();
    document.documentElement.classList.add("marker-symbols-filling");
    try {
      await fillSelect(tagsContainer, tagName);
    } finally {
      document.documentElement.classList.remove("marker-symbols-filling");
    }
  }

  function allOpenMarkerForms() {
    const out = [];
    const seen = new Set();
    const add = (f) => {
      if (!f || seen.has(f) || !f.isConnected) return;
      if (!f.querySelector('[class*="react-select__control"]')) return;
      seen.add(f);
      out.push(f);
    };
    const panel = findMarkersPanel();
    if (panel) {
      add(findStashMarkerForm(panel));
      panel.querySelectorAll(".marker-symbols-accordion form").forEach(add);
    }
    if (movedForm && movedForm.form) add(movedForm.form);
    return out;
  }

  function mountAllQuickModifierBars() {
    allOpenMarkerForms().forEach((form) => mountQuickModifierBarForForm(form));
  }

  function mountQuickModifierBarForForm(form) {
    if (!form || form.querySelector(".marker-symbols-quick-bar")) return;
    if (!parseQuickTagSpec(quickModifierTagsRaw).length) return;
    const { primary, tags } = formSelects(form);
    if (!primary || !tags) return;
    if (form.dataset.quickBarLoading === quickModifierTagsRaw) return;
    form.dataset.quickBarLoading = quickModifierTagsRaw;

    loadQuickBarCatalog().then(({ quickTags, byName }) => {
      if (!quickTags.length || !form.isConnected) return;
      if (form.querySelector(".marker-symbols-quick-bar")) return;

      const bar = document.createElement("div");
      bar.className = "marker-symbols-quick-bar";
      bar.style.cssText = [
        "display:flex",
        "align-items:center",
        "gap:8px",
        "flex-wrap:wrap",
        "margin:6px 0 10px 0",
        "padding:6px 8px",
        "border-radius:6px",
        "background:rgba(255,255,255,0.05)",
        "border:1px solid rgba(255,255,255,0.12)",
      ].join(";");

      // Live combined icon preview (shown once a primary tag with an image is picked).
      const previewImg = document.createElement("img");
      previewImg.alt = "Combined preview";
      previewImg.style.cssText = [
        "display:none",
        "width:54px",
        "height:54px",
        "object-fit:contain",
        "background:#fff",
        "border-radius:4px",
        "border:1px solid rgba(0,0,0,0.25)",
        "flex:none",
      ].join(";");
      bar.appendChild(previewImg);

      const btnWrap = document.createElement("div");
      btnWrap.style.cssText = "display:flex;flex-wrap:wrap;gap:5px;align-items:center;flex:1;min-width:0;";
      bar.appendChild(btnWrap);

      let busy = false;
      const buttons = quickTags.map((qt) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.dataset.quickTag = (qt.name || "").trim().toLowerCase();
        btn.title = `Toggle ${qt.name}`;
        btn.style.cssText = [
          "display:inline-flex",
          "align-items:center",
          "gap:4px",
          "padding:3px 7px",
          "border-radius:4px",
          "border:1px solid rgba(255,255,255,0.22)",
          "background:rgba(255,255,255,0.06)",
          "color:inherit",
          "font-size:12px",
          "line-height:1.2",
          "cursor:pointer",
          "user-select:none",
        ].join(";");
        if (hasCustomImage(qt)) {
          const ic = document.createElement("img");
          ic.src = qt.image_path;
          ic.alt = "";
          ic.style.cssText = "width:22px;height:22px;object-fit:contain;background:#fff;border-radius:2px;flex:none;";
          btn.appendChild(ic);
        }
        const lbl = document.createElement("span");
        lbl.textContent = qt.name;
        btn.appendChild(lbl);
        btn.addEventListener("click", async (e) => {
          e.preventDefault();
          e.stopPropagation();
          if (busy) return;
          busy = true;
          btn.style.opacity = "0.6";
          try {
            const cur = formSelects(form);
            await toggleTagInForm(cur.tags, qt.name);
          } catch (err) {
            console.warn("[Marker Symbols] Quick modifier toggle failed:", err);
          } finally {
            busy = false;
            btn.style.opacity = "";
            syncBar();
          }
        });
        btnWrap.appendChild(btn);
        return { btn, tag: qt };
      });

      let lastPreviewKey = "";
      function syncBar() {
        if (!form.isConnected) return;
        const cur = formSelects(form);
        const activeNames = readMultiTagNames(cur.tags);
        const activeOverlays = [];
        buttons.forEach(({ btn, tag }) => {
          const tLower = (tag.name || "").trim().toLowerCase();
          const active = activeNames.has(tLower);
          btn.style.borderColor = active ? "#f867a6" : "rgba(255,255,255,0.22)";
          btn.style.background = active ? "rgba(248,103,166,0.24)" : "rgba(255,255,255,0.06)";
          btn.style.fontWeight = active ? "600" : "";
          if (active && isOverlayTag(tag) && !activeOverlays.includes(tLower)) {
            activeOverlays.push(tLower);
          }
        });

        const primName = readPrimaryName(cur.primary);
        const primTag = primName ? byName.get(primName.toLowerCase()) : null;
        if (!primTag || !hasCustomImage(primTag)) {
          previewImg.style.display = "none";
          lastPreviewKey = "";
          return;
        }
        const pKey = `${primTag.image_path}|${activeOverlays.join(",")}`;
        if (pKey === lastPreviewKey) return;
        lastPreviewKey = pKey;
        previewImg.style.display = "block";
        previewImg.title = activeOverlays.length ? `${primTag.name} + ${activeOverlays.join(", ")}` : primTag.name;
        if (combineModifierIcons && activeOverlays.length) {
          previewImg.src = primTag.image_path;
          renderOverlayComposite(primTag.image_path, activeOverlays).then((url) => {
            if (url && previewImg.isConnected && lastPreviewKey === pKey) previewImg.src = url;
          });
        } else {
          previewImg.src = primTag.image_path;
        }
      }

      // Place cleanly right after Primary Tag's form row (above Tags).
      const anchor = primary.closest(".form-group") || primary.closest(".row") || primary;
      if (anchor && anchor.parentElement) anchor.after(bar);
      else form.appendChild(bar);

      syncBar();
      const formObs = new MutationObserver(() => {
        if (!form.isConnected) {
          formObs.disconnect();
          return;
        }
        syncBar();
      });
      formObs.observe(form, { childList: true, subtree: true, characterData: true });
    });
  }

  function setRowOpen(row, open) {
    row.style.marginBottom = open ? "0" : "6px";
    row.style.borderBottomLeftRadius = open ? "0" : "4px";
    row.style.borderBottomRightRadius = open ? "0" : "4px";
    const edit = row.querySelector(".marker-symbols-edit");
    if (edit) edit.textContent = open ? "Close" : "Edit";
  }

  function restoreForm() {
    if (!movedForm) return;
    const { form, placeholder, holder, row } = movedForm;
    movedForm = null;
    if (placeholder.parentNode) {
      placeholder.parentNode.insertBefore(form, placeholder);
    } else {
      // Its original spot is gone (Stash re-rendered the tab), so React no
      // longer manages this form — just take it away.
      form.remove();
    }
    placeholder.remove();
    holder.remove();
    if (row.isConnected) setRowOpen(row, false);
    // A rebuild that waited for the form to close — after Stash has
    // handled the click that closed it.
    if (timelineRenderPending) setTimeout(renderTimeline, 0);
  }

  function moveFormUnder(form, row) {
    const placeholder = document.createComment("marker-symbols: Stash's marker form belongs here");
    form.parentNode.insertBefore(placeholder, form);
    const holder = document.createElement("div");
    holder.className = "marker-symbols-accordion";
    holder.style.cssText =
      "padding:12px;margin-bottom:6px;background:rgba(255,255,255,0.08);" +
      `border-left:${row.style.borderLeft ? row.style.borderLeft.split(" ").slice(0, 2).join(" ") : "4px solid"} ${row.style.borderLeftColor};` +
      "border-bottom-left-radius:4px;border-bottom-right-radius:4px;";
    row.after(holder);
    holder.appendChild(form);
    movedForm = { form, placeholder, holder, row };
    setRowOpen(row, true);
    scrollToTop(row);
    try { mountQuickModifierBarForForm(form); } catch (e) { /* never throw into Stash */ }
  }

  // Asks for the form to open under `marker`'s row, if the timeline view
  // shows one. Called by openMarkerEditor.
  function requestAccordion(marker) {
    restoreForm();
    const row = document.querySelector(`#${TIMELINE_ID} [data-marker-id="${CSS.escape(String(marker.id))}"]`);
    // With a row: the form opens under it. Without: it opens in Stash's
    // usual place, and the sidebar just scrolls to it.
    accordionRequest = { markerId: row ? String(marker.id) : null, at: Date.now() };
  }

  // Scrolls the sidebar (and whatever else scrolls around it) so `el` sits
  // at the top — after the browser has laid the form out, so the scroll
  // lands where the form really is.
  function scrollToTop(el) {
    requestAnimationFrame(() => el.scrollIntoView({ block: "start", behavior: "smooth" }));
  }

  function syncAccordion() {
    if (movedForm) {
      // Stash re-rendered around it, or the page changed: tidy up.
      if (!movedForm.form.isConnected || !movedForm.placeholder.isConnected || !movedForm.row.isConnected) restoreForm();
      return;
    }
    if (!accordionRequest) return;
    if (Date.now() - accordionRequest.at > 5000) {
      accordionRequest = null; // the form never showed up
      return;
    }
    const panel = findMarkersPanel();
    const form = panel && findStashMarkerForm(panel);
    if (!form) return;
    const { markerId } = accordionRequest;
    const row = markerId && document.querySelector(`#${TIMELINE_ID} [data-marker-id="${CSS.escape(markerId)}"]`);
    accordionRequest = null;
    if (row) moveFormUnder(form, row); // scrolls the row to the top
    else scrollToTop(form);
  }

  // The form's Save, Cancel and Delete: put the form back before Stash's own
  // handler runs (Stash's handlers run as the event bubbles up; this runs on
  // the way down). Other buttons in the form — like setting the current
  // time — leave it where it is.
  const CLOSING_WORDS = /^(cancel|delete|close|abbrechen|löschen|schließen)$/i;

  // Saving or deleting in Stash's marker form — wherever it is — reloads the
  // list and bubbles a moment later. Usually the request itself is seen
  // (see the fetch wrapper below), but Stash's data layer may keep its own
  // reference to fetch from before this plugin loaded; this doesn't rely on
  // that. Twice, for slow servers.
  function reloadAfterSave(e) {
    const panel = findMarkersPanel();
    const form = e.target.closest ? e.target.closest("form") : null;
    if (!form || !((panel && panel.contains(form)) || (movedForm && movedForm.form === form) || form.closest(".marker-symbols-accordion"))) return;
    if (e.type === "click") {
      const button = e.target.closest("button");
      if (!button || !(button.type === "submit" || button.classList.contains("btn-primary") || button.classList.contains("btn-danger"))) return;
    }
    setTimeout(() => scheduleMarkerReload(), 900);
    setTimeout(() => scheduleMarkerReload(), 2500);
  }
  document.addEventListener("click", reloadAfterSave, true);
  document.addEventListener("submit", reloadAfterSave, true);
  function restoreBeforeStash(e) {
    if (!movedForm || !movedForm.form.contains(e.target)) return;
    if (e.type === "submit") {
      restoreForm();
      return;
    }
    const button = e.target.closest("button");
    if (!button) return;
    if (
      button.type === "submit" ||
      button.classList.contains("btn-primary") ||
      button.classList.contains("btn-danger") ||
      CLOSING_WORDS.test(button.textContent.trim())
    ) {
      restoreForm();
    }
  }
  document.addEventListener("click", restoreBeforeStash, true);
  document.addEventListener("submit", restoreBeforeStash, true);

  // Stash's "Create Marker" button — its regular (primary) button in the
  // Markers tab, outside any form: scroll to the new form once it appears,
  // like editing does (see syncAccordion). Any edit form open in the list
  // goes back first, before Stash swaps it for the new one.
  document.addEventListener("click", (e) => {
    const button = e.target.closest ? e.target.closest("button.btn-primary") : null;
    if (!button || button.closest("form") || button.closest(`#${TIMELINE_ID}`)) return;
    const panel = findMarkersPanel();
    if (!panel || !panel.contains(button)) return;
    restoreForm();
    accordionRequest = { markerId: null, at: Date.now() };
  }, true);

  // The row's Edit button, while its form is open: close it with the form's
  // own Cancel, so Stash leaves edit mode too.
  function closeAccordion() {
    if (!movedForm) return false;
    const cancel = Array.from(movedForm.form.querySelectorAll("button")).find(
      (b) => b.type !== "submit" && !b.classList.contains("btn-danger") && CLOSING_WORDS.test(b.textContent.trim())
    ) || movedForm.form.querySelector("button.btn-secondary");
    if (cancel) cancel.click(); // restoreBeforeStash puts the form back first
    else restoreForm();
    return true;
  }

  let accordionCheckPending = false;
  new MutationObserver(() => {
    if (accordionCheckPending) return;
    accordionCheckPending = true;
    setTimeout(() => {
      accordionCheckPending = false;
      syncAccordion();
    }, 100);
  }).observe(document.body, { childList: true, subtree: true });

  // -- navigation wiring -------------------------------------------------

  function debounce(fn, ms) {
    let t;
    return (...a) => {
      clearTimeout(t);
      t = setTimeout(() => fn(...a), ms);
    };
  }

  const scheduleRefresh = debounce(refreshForCurrentPage, 300);

  // -- tag bubble on hover -----------------------------------------------------
  //
  // Hovering a tag shows the bubble it gives a marker, next to the pointer:
  // options in the tag dropdown while a marker is being created or edited,
  // tags already picked in that form, and tag badges in the Markers tab's
  // list. Stash only shows tag *names* there, so each name is looked up
  // once to get the tag's image, then cached. A tag without an image (or
  // a name that isn't a tag, like a performer) shows nothing.

  const tagsByName = new Map(); // lowercased name → Promise<tag or null>

  function lookupTagByName(name) {
    const key = name.toLowerCase();
    if (!tagsByName.has(key)) {
      const query = `
        query($name: String!) {
          findTags(tag_filter: { name: { value: $name, modifier: EQUALS } }, filter: { per_page: 1 }) {
            tags { id name description image_path parents { id name } }
          }
        }`;
      tagsByName.set(key, callGQL(query, { name })
        .then((data) => data.findTags.tags[0] || null)
        .catch((err) => {
          console.warn(`[Marker Symbols] Couldn't look up tag "${name}":`, err);
          tagsByName.delete(key); // try again next time
          return null;
        }));
    }
    return tagsByName.get(key);
  }

  // The scene's Markers tab. Its pane id comes from react-bootstrap
  // ("…-tabpane-scene-markers-panel"); older layouts are matched by the
  // plain id or the active tab's label.
  function findMarkersPanel() {
    const panel =
      document.querySelector('[id$="tabpane-scene-markers-panel"]') ||
      document.getElementById("scene-markers-panel");
    if (panel) return panel;
    const activeTab = document.querySelector(".nav-tabs .nav-link.active");
    return activeTab && /marker/i.test(activeTab.textContent) ? document.querySelector(".tab-pane.active") : null;
  }

  // What counts as "a tag" to hover: react-select options and picked
  // values (Stash's tag pickers), and Stash's tag badges.
  const HOVER_TARGETS =
    '[class*="react-select__option"], [class*="react-select__multi-value"], ' +
    '[class*="react-select__single-value"], .tag-item';

  // Only in the marker context: inside the Markers tab, or — since the
  // dropdown's option list can be rendered elsewhere in the page — while
  // a field inside the Markers tab has focus.
  function inMarkerContext(el) {
    const panel = findMarkersPanel();
    if (!panel) return false;
    return panel.contains(el) || panel.contains(document.activeElement);
  }



  // What this plugin and Tag Improvements add to dropdown options (parent
  // tags, image, description) — left out when reading an option's name.
  const ADDED = ".marker-symbols-parents, .tag-search-parents, .tag-search-image, .tag-search-description, .tag-search-query";

  // An element's text without the parent-tag hint this plugin adds to
  // dropdown options (see annotateTagOptions), so names still match.
  function ownText(el) {
    let text = "";
    el.childNodes.forEach((node) => {
      if (node.nodeType === 1 && node.matches(ADDED)) return;
      text += node.textContent;
    });
    return text.trim();
  }

  // The tag an element (a dropdown option, a picked tag, a badge) shows,
  // found by name. Stash's dropdown options can show more than the bare
  // name — an alias in brackets, extra labels — so this tries, in order:
  // the whole text, then without a trailing "(…)", then each separate piece
  // of text inside it. Lookups are cached, so trying again costs nothing.
  async function findTagIn(el) {
    const candidates = [];
    const seen = new Set();
    const add = (text) => {
      const name = (text || "").trim();
      if (name && !seen.has(name.toLowerCase())) {
        seen.add(name.toLowerCase());
        candidates.push(name);
      }
    };
    const withoutBrackets = (text) => (text || "").replace(/\s*\([^()]*\)\s*$/, "");
    const full = ownText(el);
    add(full);
    add(withoutBrackets(full));
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.parentElement && node.parentElement.closest(ADDED)) continue;
      add(node.textContent);
      add(withoutBrackets(node.textContent));
    }
    for (const name of candidates.slice(0, 6)) {
      const tag = await lookupTagByName(name);
      if (tag) return tag;
    }
    return null;
  }

  let hoverTarget = null;
  let hoverBubble = null;

  function hideTagBubble() {
    if (hoverBubble) hoverBubble.remove();
    hoverBubble = null;
    hoverTarget = null;
  }

  async function showTagBubble(target) {
    hoverTarget = target;
    const tag = await findTagIn(target.querySelector('[class*="multi-value__label"]') || target);
    // The pointer may have moved on while the lookup ran.
    if (hoverTarget !== target || !target.isConnected) return;
    let bubble = tag && makeMarkerIcons({ primary_tag: tag, tags: [], seconds: 0 }, null, { preview: true });
    const description = ((tag && tag.description) || "").trim();
    if (!bubble && description) {
      // No image, but a description worth showing: a plain bubble for it.
      bubble = document.createElement("div");
      bubble.className = "marker-symbols-bubble";
      bubble.style.cssText =
        "display:inline-flex;flex-direction:column;padding:3px 4px;background:#fff;" +
        `border-radius:${BUBBLE_RADIUS_PX}px;box-shadow:0 2px 6px rgba(0,0,0,0.55);`;
    }
    if (!bubble) return;
    if (description) {
      // Under the image: the tag's description, cut off after a few lines
      // so a long one doesn't cover the page.
      const text = document.createElement("div");
      text.className = "marker-symbols-description";
      text.textContent = description;
      text.style.cssText = [
        "max-width:280px",
        "margin-top:4px",
        "color:#222",
        "font-size:12px",
        "line-height:1.35",
        "text-align:left",
        "white-space:pre-line",
        "overflow:hidden",
        "display:-webkit-box",
        "-webkit-box-orient:vertical",
        "-webkit-line-clamp:8",
      ].join(";");
      bubble.appendChild(text);
    }

    if (hoverBubble) hoverBubble.remove();
    bubble.style.position = "fixed";
    bubble.style.zIndex = "5000";
    bubble.style.pointerEvents = "none";
    // Beside the tag, vertically centered on it — to the right, or to the
    // left when there's no room on the right.
    const r = target.getBoundingClientRect();
    bubble.style.top = `${r.top + r.height / 2}px`;
    bubble.style.transform = "translateY(-50%)";
    document.body.appendChild(bubble);
    const width = bubble.getBoundingClientRect().width;
    const left = r.right + 8 + width <= window.innerWidth ? r.right + 8 : r.left - 8 - width;
    bubble.style.left = `${Math.max(4, left)}px`;
    hoverBubble = bubble;
  }

  document.addEventListener("mouseover", (e) => {
    const el = e.target.closest ? e.target.closest(HOVER_TARGETS) : null;
    // Picked values nest a label inside the value itself — treat the pair
    // as one target.
    const target = el && (el.parentElement && el.parentElement.closest('[class*="react-select__multi-value"]')) || el;
    if (target === hoverTarget) return;
    hideTagBubble();
    if (target && inMarkerContext(target)) showTagBubble(target);
  });
  // Scrolling or clicking moves things out from under the bubble.
  document.addEventListener("scroll", hideTagBubble, true);
  document.addEventListener("mousedown", hideTagBubble, true);

  // -- parent tags in the marker form's tag dropdown ----------------------------
  //
  // Stash's tag dropdown only lists names, so tags with the same kind of
  // name ("Solo" under Violin, "Solo" under Piano) or a whole family of
  // sub-tags are hard to tell apart. This adds each option's parent tags
  // after its name, greyed out: "Violin (Strings)". Only in the marker
  // context (see inMarkerContext), and only for names that are real tags.

  async function annotateOption(option) {
    const name = ownText(option);
    if (!name || option.dataset.markerSymbolsParentsFor === name) return;
    option.dataset.markerSymbolsParentsFor = name;
    const old = option.querySelector(".marker-symbols-parents");
    if (old) old.remove();
    // Tag Improvements shows parent tags in every tag dropdown already.
    if (option.querySelector(".tag-search-parents")) return;

    const tag = await findTagIn(option);
    // The option may show another tag by now (React reuses option
    // elements while you type), in which case that one gets its own pass.
    if (!tag || !option.isConnected || ownText(option) !== name) return;
    const parents = (tag.parents || []).map((p) => p.name).sort((a, b) => a.localeCompare(b));
    if (!parents.length) return;
    const hint = document.createElement("span");
    hint.className = "marker-symbols-parents";
    hint.style.cssText = "margin-left:6px;opacity:0.6;font-size:0.85em;";
    hint.textContent = `(${parents.join(", ")})`;
    option.appendChild(hint);
  }

  function annotateTagOptions() {
    document.querySelectorAll('[class*="react-select__option"]').forEach((option) => {
      if (inMarkerContext(option)) annotateOption(option);
    });
  }

  // The dropdown's options appear, change as you type and disappear again,
  // so this watches the page and re-checks at most every 150ms.
  let optionsCheckPending = false;
  new MutationObserver(() => {
    if (optionsCheckPending) return;
    optionsCheckPending = true;
    setTimeout(() => {
      optionsCheckPending = false;
      annotateTagOptions();
    }, 150);
  }).observe(document.body, { childList: true, subtree: true, characterData: true });

  // -- editing the marker title as text ------------------------------------------
  //
  // Stash's marker title field is a dropdown of titles used before: a new
  // title can be typed, but the current one can't be edited. A ✎ next to it
  // turns it into a plain text box with the current title; Enter (or
  // leaving the box) types the result into Stash's own field and picks it
  // there — so Stash's form has the new title, and its Save stores it with
  // everything else. Esc cancels; an empty box clears the title.

  const TITLE_EDIT_CLASS = "marker-symbols-title-edit";

  function setReactSelectText(container, text) {
    if (!text.trim()) {
      const clear = container.querySelector('[class*="react-select__clear-indicator"]');
      if (clear) clear.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
      return;
    }
    const input = container.querySelector("input");
    if (!input) return;
    input.focus();
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    setter.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    let tries = 0;
    const pick = () => {
      const options = Array.from(document.querySelectorAll('[class*="react-select__option"]'));
      const wanted = options.find((o) => o.textContent.trim() === text) ||
        options.find((o) => /^create\b/i.test(o.textContent.trim()) && o.textContent.includes(text));
      if (wanted) {
        wanted.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0 }));
        setTimeout(() => input.blur(), 0);
        return;
      }
      if (++tries < 20) {
        setTimeout(pick, 50);
      } else {
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true }));
        setTimeout(() => input.blur(), 0);
      }
    };
    setTimeout(pick, 50);
  }

  function addTitleEditor(container) {
    if (container.dataset.markerSymbolsTitleEdit) return;
    container.dataset.markerSymbolsTitleEdit = "1";
    const button = document.createElement("button");
    button.type = "button";
    button.className = `btn btn-secondary btn-sm ${TITLE_EDIT_CLASS}`;
    button.textContent = "✎";
    button.title = "Edit the title as text";
    button.style.cssText = "margin-left:6px;flex:0 0 auto;";
    const box = document.createElement("input");
    box.type = "text";
    box.className = "form-control";
    box.style.display = "none";
    // Stash's field stays exactly where React put it; the box and the button
    // are added after it, and its column lines them up in a row.
    const parent = container.parentNode;
    parent.style.display = "flex";
    parent.style.alignItems = "center";
    container.after(box, button);
    container.style.flex = "1 1 auto";
    container.style.minWidth = "0";
    let editing = false;
    const finish = (apply) => {
      if (!editing) return;
      editing = false;
      box.style.display = "none";
      container.style.display = "";
      button.style.display = "";
      if (apply) setReactSelectText(container, box.value);
    };
    button.addEventListener("click", (e) => {
      e.preventDefault();
      const current = container.querySelector('[class*="react-select__single-value"]');
      box.value = current ? current.textContent : "";
      editing = true;
      container.style.display = "none";
      button.style.display = "none";
      box.style.display = "";
      box.style.flex = "1 1 auto";
      box.focus();
      box.select();
    });
    box.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); finish(true); }
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); finish(false); }
    });
    box.addEventListener("blur", () => finish(true));
  }

  function addTitleEditors() {
    const panel = findMarkersPanel();
    const forms = [];
    if (panel) forms.push(...panel.querySelectorAll("form"));
    if (movedForm && movedForm.form) forms.push(movedForm.form);
    forms.forEach((form) => form.querySelectorAll(".select-suggest").forEach(addTitleEditor));
  }

  let titleEditPending = false;
  new MutationObserver(() => {
    if (titleEditPending) return;
    titleEditPending = true;
    setTimeout(() => {
      titleEditPending = false;
      addTitleEditors();
    }, 200);
  }).observe(document.body, { childList: true, subtree: true });

  // -- reload after a marker is saved ----------------------------------------
  //
  // Stash's own UI saves markers through GraphQL mutations over fetch().
  // Wrapping fetch lets this notice a marker being created, updated or
  // deleted — from the edit form, the Markers tab, anywhere — and redraw
  // every bubble with fresh data once it succeeded. The longer delay gives
  // Stash time to redraw its own marker ranges first.
  const MARKER_MUTATION = /\bsceneMarkers?\w*(Create|Update|Destroy)\b/i;
  const scheduleMarkerReload = debounce(refreshForCurrentPage, 800);

  // -- which tags the marker form offers ----------------------------------------
  //
  // Stash's tag pickers ask the server for matching tags as you type
  // (FindTagsForSelect). When one in the marker form asks — the form in the
  // Markers tab, or the edit accordion in the list — the request gets an
  // extra filter: only tags under the "only under" tags (at any depth), and
  // none under the "not under" tags. Stash then returns just those, sorted
  // and complete. Tag pickers anywhere else are left alone.

  function markerFormHasFocus() {
    const active = document.activeElement;
    if (!active || !active.closest) return false;
    const form = active.closest("form");
    const panel = findMarkersPanel();
    return !!(form && ((panel && panel.contains(form)) || (movedForm && movedForm.form === form)));
  }

  async function idsOf(names) {
    const tags = await Promise.all(names.map((n) => lookupTagByName(n)));
    return tags.filter(Boolean).map((t) => String(t.id));
  }

  // The request body with the extra filter, and the "not under" tags' own
  // ids (they aren't their own sub-tags, so they're dropped from the answer).
  async function restrictMarkerTagSearch(body) {
    const request = JSON.parse(body);
    // The same query also loads the tags already picked, by their ids, to
    // show them — those must never be filtered away.
    if (request.variables && Array.isArray(request.variables.ids) && request.variables.ids.length) return null;
    const only = await idsOf(markerTagsOnlyUnder);
    const not = await idsOf(markerTagsNotUnder);
    if (!only.length && !not.length) return null;
    // Stash allows only one of AND / OR / NOT per filter level, so this is a
    // chain of plain levels joined by AND: "below these" and "not below
    // those" (EXCLUDES) as criteria of their own, then Stash's own filter.
    const levels = [];
    if (only.length) levels.push({ parents: { value: only, modifier: "INCLUDES", depth: -1 } });
    if (not.length) levels.push({ parents: { value: not, modifier: "EXCLUDES", depth: -1 } });
    const vars = request.variables || (request.variables = {});
    let chain = vars.tag_filter || null;
    for (let i = levels.length - 1; i >= 0; i--) chain = chain ? { ...levels[i], AND: chain } : levels[i];
    vars.tag_filter = chain;
    return { body: JSON.stringify(request), dropIds: new Set(not) };
  }

  async function dropTags(response, dropIds) {
    if (!dropIds.size) return response;
    const json = await response.clone().json();
    const found = json && json.data && json.data.findTags;
    if (!found || !Array.isArray(found.tags)) return response;
    const kept = found.tags.filter((t) => !dropIds.has(String(t.id)));
    if (kept.length === found.tags.length) return response;
    found.count = Math.max(0, (found.count || 0) - (found.tags.length - kept.length));
    found.tags = kept;
    return new Response(JSON.stringify(json), { status: response.status, statusText: response.statusText, headers: response.headers });
  }

  // -- Primary Tag quick-modifier picker ---------------------------------------
  // When Primary Tag in the marker form ALREADY has a tag selected and the user
  // hasn't cleared it or typed a search yet, opening Primary Tag renders a
  // dedicated quick-modifier panel right inside Primary Tag's dropdown showing
  // ONLY the tags configured in `quickModifierTags` (e.g. Accompaniment,
  // Encore). Clicking a modifier toggles it in the secondary Tags field without
  // overwriting Primary Tag. Typing any text, clearing Primary Tag, or clicking
  // "All primary tags" immediately reveals the full tag list so you can change
  // Primary Tag.

  let forceFullPrimary = false;
  let quickPickBusy = false;

  function ensureQuickMenuStyle() {
    if (document.getElementById("marker-symbols-quick-menu-style")) return;
    const st = document.createElement("style");
    st.id = "marker-symbols-quick-menu-style";
    st.textContent = [
      '.marker-symbols-quick-menu > [class*="react-select__menu-list"],',
      '.marker-symbols-quick-menu > .tag-search-switch { display: none !important; }',
      '.marker-symbols-quick-panel { display: flex; flex-direction: column; min-height: 0; flex: 1 1 auto; color: #f5f8fa; }',
      '.marker-symbols-quick-head { display: flex; align-items: center; gap: 8px; padding: 6px 10px; font-size: 0.8em;' +
        ' border-bottom: 1px solid rgba(128,128,128,.3); background: rgba(0,0,0,.2); }',
      '.marker-symbols-quick-head span { opacity: .82; flex: 1; min-width: 0; }',
      '.marker-symbols-quick-head button { background: none; border: 1px solid rgba(255,255,255,.28); border-radius: 4px;' +
        ' padding: 2px 7px; color: inherit; cursor: pointer; font-size: 0.95em; flex: none; }',
      '.marker-symbols-quick-head button:hover { background: rgba(255,255,255,.12); }',
      '.marker-symbols-quick-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(140px, 1fr));' +
        ' gap: 6px; padding: 8px; overflow-y: auto; max-height: 320px; align-content: start; }',
      'html.tag-search-large .marker-symbols-quick-grid { max-height: none; flex: 1 1 auto;' +
        ' grid-template-columns: repeat(auto-fill, minmax(170px, 1fr)); }',
      '.marker-symbols-quick-tile { display: flex; flex-direction: column; align-items: center; justify-content: flex-start;' +
        ' gap: 5px; padding: 8px 6px; border-radius: 5px; border: 1px solid rgba(255,255,255,.16);' +
        ' background: rgba(255,255,255,.06); color: inherit; cursor: pointer; text-align: center; font-size: 0.88em;' +
        ' line-height: 1.2; position: relative; }',
      '.marker-symbols-quick-tile:hover { background: rgba(138,155,168,.28); border-color: rgba(255,255,255,.4); }',
      '.marker-symbols-quick-tile.is-active { border-color: #f867a6; background: rgba(248,103,166,.22); font-weight: 600; }',
      '.marker-symbols-quick-tile img { width: 100%; height: 68px; object-fit: contain; background: #fff; border-radius: 3px; }',
      'html.tag-search-large .marker-symbols-quick-tile img { height: 90px; }',
      '.marker-symbols-quick-badge { position: absolute; top: 4px; right: 6px; font-size: 0.85em; color: #f867a6; }',
    ].join("\n");
    document.head.appendChild(st);
  }

  function clearQuickMenu(menu) {
    if (!menu) return;
    menu.classList.remove("marker-symbols-quick-menu");
    const existing = menu.querySelector(":scope > .marker-symbols-quick-panel");
    if (existing) existing.remove();
  }

  function syncPrimaryQuickMenu() {
    const forms = allOpenMarkerForms();
    let anyOpenPrimaryMenu = false;

    forms.forEach((form) => {
      const { primary, tags } = formSelects(form);
      if (!primary || !tags) return;
      const menu = primary.querySelector('[class*="react-select__menu"]');
      if (!menu) return;
      anyOpenPrimaryMenu = true;

      const primName = readPrimaryName(primary);
      const inp = primary.querySelector("input");
      const typed = inp ? (inp.value || "").trim() : "";
      const catalog = quickBarCatalogData;
      const shouldShow =
        !forceFullPrimary &&
        !document.documentElement.classList.contains("marker-symbols-filling") &&
        !!primName &&
        !typed &&
        !!(catalog && catalog.quickTags && catalog.quickTags.length);

      if (!shouldShow) {
        clearQuickMenu(menu);
        return;
      }

      ensureQuickMenuStyle();
      menu.classList.add("marker-symbols-quick-menu");

      const activeNames = readMultiTagNames(tags);
      let panel = menu.querySelector(":scope > .marker-symbols-quick-panel");
      if (!panel) {
        panel = document.createElement("div");
        panel.className = "marker-symbols-quick-panel";

        const head = document.createElement("div");
        head.className = "marker-symbols-quick-head";
        const hint = document.createElement("span");
        hint.textContent = "Quick modifiers — type or clear Primary Tag to change it";
        head.appendChild(hint);

        const fullBtn = document.createElement("button");
        fullBtn.type = "button";
        fullBtn.textContent = "All primary tags";
        fullBtn.addEventListener("mousedown", (e) => {
          e.preventDefault();
          e.stopPropagation();
        });
        fullBtn.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          forceFullPrimary = true;
          clearQuickMenu(menu);
        });
        head.appendChild(fullBtn);
        panel.appendChild(head);

        const grid = document.createElement("div");
        grid.className = "marker-symbols-quick-grid";
        catalog.quickTags.forEach((qt) => {
          const tile = document.createElement("button");
          tile.type = "button";
          tile.className = "marker-symbols-quick-tile";
          tile.dataset.quickTag = (qt.name || "").trim().toLowerCase();
          tile.title = `Toggle ${qt.name}`;
          if (hasCustomImage(qt)) {
            const img = document.createElement("img");
            img.src = qt.image_path;
            img.alt = "";
            tile.appendChild(img);
          }
          const lbl = document.createElement("span");
          lbl.textContent = qt.name;
          tile.appendChild(lbl);
          const badge = document.createElement("span");
          badge.className = "marker-symbols-quick-badge";
          tile.appendChild(badge);

          // Prevent mousedown from blurring Primary Tag prematurely; perform
          // the toggle on click (after mouseup) so nothing blurs Tags mid-fill.
          tile.addEventListener("mousedown", (e) => {
            e.preventDefault();
            e.stopPropagation();
          });
          tile.addEventListener("click", async (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (quickPickBusy) return;
            quickPickBusy = true;
            tile.style.opacity = "0.6";
            try {
              const cur = formSelects(form);
              const pInp = cur.primary && cur.primary.querySelector("input");
              if (pInp) pInp.blur();
              await toggleTagInForm(cur.tags, qt.name);
            } catch (err) {
              console.warn("[Marker Symbols] Primary quick-modifier pick failed:", err);
            } finally {
              quickPickBusy = false;
              tile.style.opacity = "";
            }
          });
          grid.appendChild(tile);
        });
        panel.appendChild(grid);
        menu.insertBefore(panel, menu.firstChild);
      }

      panel.querySelectorAll(".marker-symbols-quick-tile").forEach((tile) => {
        const isActive = activeNames.has(tile.dataset.quickTag || "");
        tile.classList.toggle("is-active", isActive);
        const badge = tile.querySelector(".marker-symbols-quick-badge");
        if (badge) badge.textContent = isActive ? "✓" : "";
      });
    });

    if (!anyOpenPrimaryMenu) {
      forceFullPrimary = false;
    }
  }

  let quickMenuPending = false;
  function scheduleQuickMenuSync() {
    if (quickMenuPending) return;
    quickMenuPending = true;
    requestAnimationFrame(() => {
      quickMenuPending = false;
      try { syncPrimaryQuickMenu(); } catch (e) { /* never throw into Stash */ }
    });
  }

  new MutationObserver(scheduleQuickMenuSync).observe(document.body, { childList: true, subtree: true });
  document.addEventListener("input", scheduleQuickMenuSync, true);
  document.addEventListener("focusin", scheduleQuickMenuSync, true);
  document.addEventListener("keydown", (e) => {
    try {
      if (e.key === "Enter") {
        const active = document.activeElement;
        const primaryMenu = active && active.closest && active.closest('[class*="react-select"]') &&
          active.closest('[class*="react-select"]').querySelector(".marker-symbols-quick-menu");
        if (primaryMenu) {
          // Don't let Enter pick a hidden option underneath the quick-modifier panel.
          e.preventDefault();
          e.stopPropagation();
        }
      } else if (e.key === "Backspace" || e.key === "Delete") {
        setTimeout(scheduleQuickMenuSync, 30);
      }
    } catch (err) { /* never throw into Stash */ }
  }, true);

  // With Tag Improvements installed, it answers tag searches itself from
  // the whole tag list; the limits are applied there, by tag names.
  function registerWithTagImprovements() {
    if (!window.TagImprovementsSearch || registerWithTagImprovements.done) return;
    registerWithTagImprovements.done = true;
    window.TagImprovementsSearch.addFilter((tag, ancestorIds, ancestorNames) => {
      if (!markerFormHasFocus()) return true;
      const only = markerTagsOnlyUnder.map((n) => n.toLowerCase());
      const not = markerTagsNotUnder.map((n) => n.toLowerCase());
      if (only.length && !ancestorNames.some((n) => only.includes(n))) return false;
      if (not.length && (not.includes((tag.name || "").toLowerCase()) || ancestorNames.some((n) => not.includes(n)))) return false;
      return true;
    });
  }
  registerWithTagImprovements();
  // Plugins load in no fixed order: try again once everything has loaded.
  window.addEventListener("load", registerWithTagImprovements);
  setTimeout(registerWithTagImprovements, 2000);

  if (typeof window.fetch === "function" && !window.fetch.__markerSymbolsWrapped) {
    const originalFetch = window.fetch;
    const wrappedFetch = function (input, init) {
      const tagSearch = init && typeof init.body === "string" && init.body.includes("FindTagsForSelect");
      // With Tag Improvements answering tag searches itself, its filter hook
      // (below) applies the limits instead.
      const tagImprovements = window.TagImprovementsSearch && window.TagImprovementsSearch.handles();
      if (tagSearch && !tagImprovements && (markerTagsOnlyUnder.length || markerTagsNotUnder.length) && markerFormHasFocus()) {
        const self = this;
        // Anything going wrong here falls back to Stash's own request.
        return restrictMarkerTagSearch(init.body)
          .then((rewritten) => {
            if (!rewritten) return originalFetch.call(self, input, init);
            return originalFetch.call(self, input, { ...init, body: rewritten.body })
              .then((response) => dropTags(response, rewritten.dropIds).catch(() => response));
          })
          .catch((err) => {
            console.warn("[Marker Symbols] Couldn't limit the marker tag search; showing all tags:", err);
            return originalFetch.call(self, input, init);
          });
      }
      const result = originalFetch.apply(this, arguments);
      const body = init && init.body;
      if (typeof body === "string" && body.includes("mutation") && MARKER_MUTATION.test(body)) {
        result.then((r) => { if (r.ok) scheduleMarkerReload(); }).catch(() => {});
      }
      return result;
    };
    wrappedFetch.__markerSymbolsWrapped = true;
    window.fetch = wrappedFetch;
  }

  // Backup in case a Stash version sends those requests some other way:
  // when the seek bar's marker ranges change (one added, removed or moved
  // to a new time), reload too. Compared by count and position, so our own
  // bubbles being mounted into those ranges doesn't count as a change.
  //
  // It also catches everything else that leaves the seek bar without
  // bubbles, by comparing what's on screen with the last time they were
  // mounted (see mountIconsOnMarkerRanges):
  //   - the ranges differ from then: added, removed, moved, or appearing
  //     only now — e.g. on a phone, where the player often doesn't load
  //     the video (and so draws no ranges) until you tap play, long after
  //     the placement retries gave up;
  //   - the ranges are the same, but Stash redrew them after an edit and
  //     our bubbles went with the old ones.
  // Each situation asks for one reload, so a state that doesn't settle
  // can't keep reloading.
  let lastReloadRequest = null;
  function requestReload(reason) {
    if (reason === lastReloadRequest) return;
    lastReloadRequest = reason;
    scheduleMarkerReload();
  }
  // The player rewrites inline styles several times a second while
  // playing, so the check runs at most every 250ms however often this fires.
  let rangeCheckPending = false;
  new MutationObserver(() => {
    if (rangeCheckPending) return;
    rangeCheckPending = true;
    setTimeout(() => {
      rangeCheckPending = false;
      if (!currentSceneId()) return;
      const signature = rangeSignature();
      if (!signature) return; // no ranges (yet): nothing to put bubbles on
      if (signature !== lastMountSignature) {
        requestReload(`ranges:${signature}`);
      } else if (mountedIcons.some((el) => !el.isConnected)) {
        requestReload(`lost:${mountGeneration}`);
      }
    }, 250);
  }).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["style"] });

  if (window.PluginApi && window.PluginApi.Event && typeof window.PluginApi.Event.addEventListener === "function") {
    window.PluginApi.Event.addEventListener("stash:location", scheduleRefresh);
    scheduleRefresh();
  } else {
    scheduleRefresh();
    const observer = new MutationObserver(scheduleRefresh);
    observer.observe(document.body, { childList: true, subtree: true });
  }
})();
