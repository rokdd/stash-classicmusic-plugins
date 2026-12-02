// Tag Improvements — better tag search in every tag picker
//
// Stash's tag pickers (scene, marker, performer forms, filters …) search
// tag names and aliases for the text as typed. This answers their searches
// itself instead, from the whole tag list kept in the browser:
//   - every word you type has to appear somewhere — in any order — among a
//     tag's name, its aliases, its description and the names of the tags
//     above it ("symph beet" finds "Beethoven: Symphony No. 5");
//   - tags whose name matches come first.
// The pickers send these searches as FindTagsForSelect queries; this
// answers them in exactly that query's own shape, so the pickers can't tell
// the difference. The tag list is fetched with the picker's own query (so
// it has every field the picker needs), and fetched again when tags change.
// Searches by id (loading tags already picked) and by StashDB ID go to the
// server as usual, and if anything here goes wrong, so does the search.
//
// Other plugins can narrow the results: window.TagImprovementsSearch.
// addFilter(fn) — fn(tag, ancestorIds, ancestorNames) returns false to leave
// a tag out (names lower case)
// (Marker Improvements uses this for its "Marker tags" settings).
//
// Also a switch at the top of every tag dropdown, "Larger, with images":
// the dropdown uses most of the window's height, shows each tag's image and
// description, and closes once a tag is picked (remembered per browser;
// the "Large tag dropdown" setting is how it starts).

(function () {
  "use strict";

  // Must match the filename of this plugin's yml manifest (minus .yml).
  const PLUGIN_ID = "tagTree";
  const CACHE_MS = 5 * 60 * 1000;
  const TAG_CHANGE = /\b(tagCreate|tagUpdate|tagDestroy|tagsDestroy|tagsMerge|bulkTagUpdate)\b/;

  const originalFetch = window.fetch;
  if (typeof originalFetch !== "function" || originalFetch.__tagSearchWrapped) return;

  const filters = [];
  // handles(): whether this answers tag searches itself (false with the
  // "Use Stash's plain tag search" setting) — so other plugins know whether
  // to narrow searches themselves instead.
  let handling = true;
  window.TagImprovementsSearch = { addFilter: (fn) => filters.push(fn), handles: () => handling };

  // -- settings -------------------------------------------------------------------

  let hiddenParents = ["stashdb-expand"];
  function parseHiddenParents(raw) {
    const text = (raw == null || raw === "") ? "stashdb-expand" : String(raw).trim();
    if (!text || text === "-") return [];
    return text.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  }

  let settings = null;
  function loadSettings() {
    if (!settings) {
      settings = originalFetch("graphql", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: "query { configuration { plugins } }" }),
      })
        .then((r) => r.json())
        .then((json) => (json.data.configuration.plugins || {})[PLUGIN_ID] || {})
        .catch(() => ({}))
        .then((s) => {
          handling = s.plainTagSearch !== true;
          hiddenParents = parseHiddenParents(s.hideTagsUnder);
          return s;
        });
    }
    return settings;
  }

  // -- the tag list ------------------------------------------------------------------

  let cache = null; // { at, tags, byId, resultTypename, search: Map(id → text) }

  // The list is used for up to CACHE_MS, but once it's older than
  // REFRESH_MS it's fetched again in the background — so tags changed
  // elsewhere (another browser, a plugin task on the server) show up soon.
  const REFRESH_MS = 30 * 1000;
  let refreshing = null;

  async function loadTags(query, init) {
    if (cache && Date.now() - cache.at < CACHE_MS) {
      if (Date.now() - cache.at > REFRESH_MS && !refreshing) {
        refreshing = fetchTags(query, init)
          .then((fresh) => { cache = fresh; })
          .catch(() => {})
          .then(() => { refreshing = null; });
      }
      return cache;
    }
    cache = await fetchTags(query, init);
    return cache;
  }

  async function fetchTags(query, init) {
    const body = JSON.stringify({
      operationName: "FindTagsForSelect",
      query,
      variables: { filter: { per_page: -1, sort: "name", direction: "ASC" } },
    });
    const response = await originalFetch("graphql", { ...init, body });
    const json = await response.json();
    const found = json.data.findTags;
    const byId = new Map(found.tags.map((t) => [String(t.id), t]));
    const ancestorIds = (t) => {
      const out = new Set();
      const stack = (t.parents || []).map((p) => String(p.id));
      while (stack.length) {
        const id = stack.pop();
        if (out.has(id)) continue;
        out.add(id);
        const p = byId.get(id);
        if (p) (p.parents || []).forEach((pp) => stack.push(String(pp.id)));
      }
      return out;
    };
    const entries = found.tags.map((t) => {
      const ancestors = ancestorIds(t);
      const parentNames = Array.from(ancestors).map((id) => (byId.get(id) || {}).name || "");
      return {
        tag: t,
        ancestors,
        ancestorNames: parentNames.map((n) => n.toLowerCase()),
        name: (t.name || "").toLowerCase(),
        aliases: (t.aliases || []).join(" ").toLowerCase(),
        rest: [t.description || "", ...parentNames].join(" ").toLowerCase(),
      };
    });
    return { at: Date.now(), entries, resultTypename: found.__typename };
  }

  // Every word somewhere in name, aliases, description or parent names; the
  // better the name matches, the earlier.
  function search(entries, q, limit) {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    const scored = [];
    entries.forEach((e) => {
      if (hiddenParents.length && (hiddenParents.includes(e.name) || hiddenParents.some((hp) => e.ancestorNames.includes(hp)))) return;
      if (filters.some((f) => f(e.tag, e.ancestors, e.ancestorNames) === false)) return;
      const all = `${e.name} ${e.aliases} ${e.rest}`;
      if (!words.every((w) => all.includes(w))) return;
      let score = 5;
      const phrase = words.join(" ");
      if (!words.length) score = 0;
      else if (e.name === phrase) score = 0;
      else if (e.name.startsWith(phrase)) score = 1;
      else if (words.every((w) => e.name.includes(w))) score = 2;
      else if (words.every((w) => `${e.name} ${e.aliases}`.includes(w))) score = 3;
      else if (words.some((w) => e.name.includes(w))) score = 4;
      scored.push({ e, score });
    });
    scored.sort((a, b) => a.score - b.score || a.e.name.localeCompare(b.e.name));
    return { count: scored.length, tags: scored.slice(0, limit > 0 ? limit : scored.length).map((s) => s.e.tag) };
  }

  async function answer(input, init, request) {
    const s = await loadSettings();
    if (s.plainTagSearch === true) return null; // Stash's own search, please
    const cached = await loadTags(request.query, init);
    const vars = request.variables || {};
    const filter = vars.filter || {};
    const result = search(cached.entries, filter.q || "", filter.per_page);
    const json = {
      data: { findTags: { __typename: cached.resultTypename || "FindTagsResultType", count: result.count, tags: result.tags } },
    };
    return new Response(JSON.stringify(json), { status: 200, headers: { "Content-Type": "application/json" } });
  }

  // Stash (v0.31) always sends a tag_filter, usually an empty one ({}).
  // Only one with an actual criterion in it (e.g. the StashDB ID search) is
  // a search of its own, for the server.
  function hasCriteria(value) {
    if (value == null) return false;
    if (Array.isArray(value)) return value.some(hasCriteria);
    if (typeof value === "object") return Object.values(value).some(hasCriteria);
    return value !== "";
  }

  const wrapped = function (input, init) {
    const body = init && typeof init.body === "string" ? init.body : "";
    if (TAG_CHANGE.test(body)) cache = null; // tags changed: fetch the list again next time
    if (body.includes("FindTagsForSelect")) {
      let request = null;
      try {
        request = JSON.parse(body);
      } catch (e) {
        // not JSON: leave it to Stash
      }
      const vars = (request && request.variables) || {};
      // Loading picked tags by id, or a search with Stash's own filter (e.g.
      // by StashDB ID): the server's job, as usual.
      const ours = request && request.query && !(vars.ids && vars.ids.length) && !hasCriteria(vars.tag_filter);
      if (ours) {
        const self = this;
        const args = arguments;
        return answer(input, init, request)
          .then((response) => response || originalFetch.apply(self, args))
          .catch((err) => {
            console.warn("[Tag Improvements] Tag search fell back to Stash's own:", err);
            return originalFetch.apply(self, args);
          });
      }
    }
    return originalFetch.apply(this, arguments);
  };
  wrapped.__tagSearchWrapped = true;
  window.fetch = wrapped;

  // -- large tag dropdown ---------------------------------------------------------------
  //
  // Every tag dropdown gets a switch at its top: "Larger, with images" makes
  // it use most of the window's height and shows each tag's image and
  // description; it then closes once a tag is picked. The choice is kept in
  // this browser; the "Large tag dropdown" setting is how it starts.

  const LARGE_KEY = "tagImprovements.largeTagDropdown";
  const LARGE_CLASS = "tag-search-large";
  const MENU_CLASS = "tag-search-menu";
  const SWITCH_CLASS = "tag-search-switch";

  function readLarge(fallback) {
    try {
      const v = window.localStorage.getItem(LARGE_KEY);
      return v == null ? fallback : v === "1";
    } catch (e) {
      return fallback;
    }
  }
  function writeLarge(on) {
    try {
      window.localStorage.setItem(LARGE_KEY, on ? "1" : "0");
    } catch (e) {
      // not remembered then
    }
  }

  loadSettings().then((s) => {
    let large = readLarge(s.largeTagDropdown === true);
    const root = document.documentElement;
    root.classList.toggle(LARGE_CLASS, large);

    const LIST = '[class*="react-select__menu-list"]';
    const OPTION = '[class*="react-select__option"]';
    const large_ = `.${LARGE_CLASS} .${MENU_CLASS}`;
    // Background of the large panel: "Large dropdown opacity" in percent
    // (100 = solid; lower lets the page show through, and dims it less).
    let opacity = parseFloat(s.largeTagDropdownOpacity);
    if (!(opacity >= 0)) opacity = 100;
    const alpha = Math.min(100, Math.max(10, opacity)) / 100;
    const dim = (0.55 * alpha).toFixed(2);
    const style = document.createElement("style");
    style.textContent = [
      // Large: a panel the whole height of the window, in front of the page
      // (wherever Stash put the dropdown — above the field, it would grow
      // off the top of the screen). What's typed shows in its top bar.
      `${large_} { position: fixed !important; top: 8px !important; bottom: 8px !important; left: 50% !important;` +
        " right: auto !important; transform: translateX(-50%); width: min(1100px, 96vw) !important; margin: 0 !important;" +
        " z-index: 2000 !important; display: flex !important; flex-direction: column;" +
        // Stash's dropdown colour, set outright: the panel stands in front
        // of the page, which is dimmed behind it.
        ` background-color: rgba(57,75,89,${alpha}) !important; color: #f5f8fa; border-radius: 6px; overflow: hidden;` +
        ` box-shadow: 0 0 0 100vmax rgba(0,0,0,${dim}), 0 8px 32px rgba(0,0,0,.6) !important; }`,
      `${large_} ${LIST} { max-height: none !important; flex: 1 1 auto; min-height: 0; position: static !important; }`,
      `.${SWITCH_CLASS} { display: flex; align-items: center; gap: 8px; padding: 4px 10px; font-size: 0.8em;` +
        " border-bottom: 1px solid rgba(128,128,128,.3); }",
      `.${SWITCH_CLASS} .tag-search-query { flex: 1; opacity: .75; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }`,
      `.${SWITCH_CLASS} button { margin-left: auto; background: none; border: 0; padding: 0; color: inherit; opacity: .75; cursor: pointer; }`,
      `.${SWITCH_CLASS} button:hover { opacity: 1; text-decoration: underline; }`,
      // Parent tags right after the name, greyed out — always. Stash makes
      // the name a flex block; inline, the parents stay on its line.
      `.${MENU_CLASS} ${OPTION} > .react-select-image-option { display: inline-flex !important; flex-wrap: wrap; align-items: baseline; gap: 0 4px; max-width: 100%; }`,
      ".tag-search-parents { margin-left: 6px; opacity: .6; font-size: .85em; }",
      // Styled by their own classes, not by one on the option: React resets an
      // option's classes when it is hovered or focused.
      ".tag-search-image, .tag-search-image-spacer, .tag-search-description { display: none; }",
      // Large: a grid of tiles — image on top, name, parents and description below.
      // Rows where at least one tile has an image are 200px tall (tiles without an
      // image get a 90px spacer so every title in the row lines up horizontally).
      // Rows where no tile has an image omit the spacer and shrink to 106px.
      // Keyed on child elements via :has() because React resets option classes on hover/focus.
      `${large_} ${LIST} { display: grid !important; grid-template-columns: repeat(auto-fill, minmax(170px, 1fr));` +
        " grid-auto-rows: auto; gap: 6px; padding: 6px !important; align-content: start; }",
      `${large_} ${OPTION} { display: block !important; padding: 6px !important; border-radius: 4px; overflow: hidden;` +
        " white-space: normal !important; word-break: normal; overflow-wrap: break-word;" +
        " font-size: 0.88em; line-height: 1.25; height: 106px !important; max-height: 106px !important;" +
        " min-height: 0 !important; box-sizing: border-box;" +
        " background-color: rgba(255,255,255,.05); border: 1px solid rgba(255,255,255,.08); }",
      `${large_} ${OPTION}:has(> .tag-search-image, > .tag-search-image-spacer) { height: 200px !important; max-height: 200px !important; }`,
      // Inside a narrow tile, flatten ALL Stash-rendered wrappers/spans/aliases
      // to inline normal-wrapping text so no flex/nowrap container can split
      // the tag name and alias into side-by-side columns or clip the alias.
      `${large_} ${OPTION} :not(.tag-search-image):not(.tag-search-image-spacer):not(.tag-search-description):not(.tag-search-parents):not(img)` +
        " { display: inline !important; white-space: normal !important; overflow-wrap: break-word !important;" +
        " word-break: normal !important; max-width: 100% !important; float: none !important; }",
      `${large_} ${OPTION} b, ${large_} ${OPTION} strong, ${large_} ${OPTION} [class*="alias"]` +
        " { font-weight: 400 !important; opacity: .75; font-size: .9em; margin-left: 4px; }",
      `${large_} ${OPTION}[class*="--is-focused"] { background-color: rgba(138,155,168,.3) !important; border-color: rgba(255,255,255,.35); }`,
      `.${LARGE_CLASS} .${MENU_CLASS} .${SWITCH_CLASS} { background-color: rgba(0,0,0,.2); }`,
      // Hovering or focusing a tile never changes its size: whatever Stash
      // shows on hover (full image, whole description) stays inside the tile.
      `${large_} ${OPTION}:hover, ${large_} ${OPTION}[class*="--is-focused"] { height: 106px !important; max-height: 106px !important; overflow: hidden !important; }`,
      `${large_} ${OPTION}:has(> .tag-search-image, > .tag-search-image-spacer):hover,` +
        ` ${large_} ${OPTION}:has(> .tag-search-image, > .tag-search-image-spacer)[class*="--is-focused"] { height: 200px !important; max-height: 200px !important; overflow: hidden !important; }`,
      `${large_} ${OPTION} img:not(.tag-search-image) { max-height: 90px !important; max-width: 100% !important; }`,
      `${large_} ${OPTION} > .tag-search-image { display: block; width: 100%; height: 90px; min-height: 90px;` +
        " object-fit: contain; background: #fff; margin-bottom: 4px; border-radius: 3px; }",
      `${large_} ${OPTION} > .tag-search-image-spacer { display: block; width: 100%; height: 90px; min-height: 90px;` +
        " margin-bottom: 4px; border-radius: 3px; background: rgba(255,255,255,.03); }",
      `${large_} ${OPTION} > .tag-search-description { display: -webkit-box; margin-top: 2px; font-size: 0.75em;` +
        " opacity: 0.75; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }",
    ].join("\n");
    document.head.appendChild(style);

    const setLarge = (on) => {
      large = on;
      writeLarge(on);
      root.classList.toggle(LARGE_CLASS, on);
      document.querySelectorAll(`.${SWITCH_CLASS} button`).forEach(labelSwitch);
      showQuery();
      if (large) requestAnimationFrame(() => decorate());
    };
    const labelSwitch = (button) => {
      button.textContent = large ? "⤡ Smaller" : "⤢ Larger, with images";
    };
    // What's typed in the field, shown in the bar (the large panel covers
    // the field itself).
    const showQuery = () => {
      const active = document.activeElement;
      const text = active && active.tagName === "INPUT" ? active.value : "";
      document.querySelectorAll(`.${SWITCH_CLASS} .tag-search-query`).forEach((q) => {
        q.textContent = large && text ? `Search: ${text}` : "";
      });
    };
    document.addEventListener("input", showQuery, true);

    // Each option gets its tag's image and description, from the tag list
    // (shown only while large). Only added around the option's own
    // content, never moving it — that content is React's, and it must stay
    // where React put it. Options are reused for other tags as you type, so
    // it's redone when the name changes.
    const ownName = (option) => {
      // Stash's own name element (next to it may be an alias in brackets).
      const named = option.querySelector(".react-select-image-option > span:first-child");
      if (named) return named.textContent.trim().toLowerCase();
      let text = "";
      option.childNodes.forEach((n) => {
        if (n.nodeType === 1 && /tag-search-|marker-symbols-parents/.test(n.className || "")) return;
        text += n.textContent;
      });
      return text.trim().toLowerCase();
    };
    const decorate = () => {
      if (!cache) return;
      const byName = new Map(cache.entries.map((e) => [e.name, e.tag]));
      const byAlias = new Map();
      cache.entries.forEach((e) => (e.tag.aliases || []).forEach((a) => {
        const key = a.toLowerCase();
        if (!byAlias.has(key)) byAlias.set(key, e.tag);
      }));
      const tagFor = (name) =>
        byName.get(name) || byAlias.get(name) || byName.get(name.replace(/\s*\([^()]*\)\s*$/, ""));
      const generation = String(cache.at);
      document.querySelectorAll('[class*="react-select__menu-list"]').forEach((list) => {
        const options = list.querySelectorAll('[class*="react-select__option"]');
        // A tag dropdown: one whose options are tags.
        const isTagMenu = Array.from(options).some((o) => tagFor(ownName(o)));
        const menu = list.parentElement;
        if (!isTagMenu || !menu) return;
        menu.classList.add(MENU_CLASS); // React may reset its classes: re-added each time
        if (!menu.querySelector(`:scope > .${SWITCH_CLASS}`)) {
          const button = document.createElement("button");
          button.type = "button";
          labelSwitch(button);
          // mousedown, with the default prevented: the field keeps its focus,
          // so the dropdown stays open.
          button.addEventListener("mousedown", (e) => {
            e.preventDefault();
            e.stopPropagation();
            setLarge(!large);
          });
          const bar = document.createElement("div");
          bar.className = SWITCH_CLASS;
          const query = document.createElement("span");
          query.className = "tag-search-query";
          bar.appendChild(query);
          bar.appendChild(button);
          menu.insertBefore(bar, list);
          showQuery();
        }
        options.forEach((option) => {
          const name = ownName(option);
          // Redone when the option shows another tag, or the list was reloaded.
          const key = `${name}|${generation}`;
          if (option.dataset.tagSearchFor === key) return;
          option.dataset.tagSearchFor = key;
          option.querySelectorAll(":scope > .tag-search-image, :scope > .tag-search-image-spacer, :scope > .tag-search-description, :scope > .tag-search-parents")
            .forEach((n) => n.remove());
          option.classList.remove("tag-search-extra");
          const tag = tagFor(name);
          if (!tag) return;
          // Parent tags after the name (Marker Improvements may have added
          // them already in the marker form).
          const parents = (tag.parents || []).map((p) => p.name).filter(Boolean).sort((a, b) => a.localeCompare(b));
          if (parents.length && !option.querySelector(".marker-symbols-parents")) {
            const hint = document.createElement("span");
            hint.className = "tag-search-parents";
            hint.textContent = `(${parents.join(", ")})`;
            option.appendChild(hint);
          }
          const hasImage = tag.image_path && !/[?&]default=true\b/.test(tag.image_path);
          if (!hasImage && !tag.description) return;
          option.classList.add("tag-search-extra");
          if (hasImage) {
            const img = document.createElement("img");
            img.className = "tag-search-image";
            img.src = tag.image_path;
            img.alt = "";
            option.insertBefore(img, option.firstChild);
          }
          if (tag.description) {
            const d = document.createElement("div");
            d.className = "tag-search-description";
            d.textContent = tag.description;
            option.appendChild(d);
          }
        });
        // Per-row alignment in large mode: if any tile in a grid row has an
        // image, give image-less tiles in that row a 90px spacer so all titles
        // in the row align horizontally; if no tile in the row has an image,
        // omit spacers so the whole row stays compact (106px).
        if (large) {
          const optArr = Array.from(options);
          const cols = Math.max(1, getComputedStyle(list).gridTemplateColumns.split(" ").filter(Boolean).length);
          for (let i = 0; i < optArr.length; i += cols) {
            const row = optArr.slice(i, i + cols);
            const rowHasImg = row.some((o) => !!o.querySelector(":scope > .tag-search-image"));
            row.forEach((o) => {
              const hasImg = !!o.querySelector(":scope > .tag-search-image");
              const spacer = o.querySelector(":scope > .tag-search-image-spacer");
              if (rowHasImg && !hasImg) {
                if (!spacer) {
                  const sp = document.createElement("div");
                  sp.className = "tag-search-image-spacer";
                  o.insertBefore(sp, o.firstChild);
                }
              } else if (spacer) {
                spacer.remove();
              }
            });
          }
        }
      });
    };
    window.addEventListener("resize", () => {
      if (large) requestAnimationFrame(decorate);
    });
    let pending = false;
    new MutationObserver(() => {
      if (pending) return;
      pending = true;
      requestAnimationFrame(() => {
        pending = false;
        decorate();
      });
    }).observe(document.body, { childList: true, subtree: true });

    // In the large dropdown the tags are a grid: left / right move to the
    // neighbouring tile, up / down a whole row. react-select itself only
    // knows "previous" and "next" (its up / down), so those are sent to it
    // as many times as it takes. Enter picks, as before.
    document.addEventListener("keydown", (e) => {
      if (!large || e.isTrusted === false || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      if (!/^Arrow(Left|Right|Up|Down)$/.test(e.key)) return;
      const input = e.target;
      const menu = input && input.closest && input.tagName === "INPUT" ? document.querySelector(`.${MENU_CLASS}`) : null;
      if (!menu) return;
      const list = menu.querySelector(LIST);
      if (!list) return;
      const options = Array.from(list.querySelectorAll(OPTION));
      if (!options.length) return;
      const current = options.findIndex((o) => /--is-focused/.test(o.className));
      const columns = Math.max(1, getComputedStyle(list).gridTemplateColumns.split(" ").filter(Boolean).length);
      const step = e.key === "ArrowLeft" ? -1 : e.key === "ArrowRight" ? 1 : e.key === "ArrowUp" ? -columns : columns;
      e.preventDefault();
      e.stopPropagation();
      const target = current < 0 ? 0 : current + step;
      if (target < 0 || target >= options.length) return; // no wrapping round the ends
      const times = current < 0 ? 1 : Math.abs(step);
      const key = step < 0 ? "ArrowUp" : "ArrowDown";
      for (let i = 0; i < times; i++) {
        input.dispatchEvent(new KeyboardEvent("keydown", { key, code: key, keyCode: key === "ArrowUp" ? 38 : 40, bubbles: true, cancelable: true }));
      }
    }, true);

    // In the large dropdown, close it once a tag is picked — also in fields
    // that pick several tags, which normally stay open.
    document.addEventListener("click", (e) => {
      if (!large || !e.target.closest) return;
      const option = e.target.closest('[class*="react-select__option"]');
      if (!option || !option.closest(`.${MENU_CLASS}`)) return;
      setTimeout(() => {
        const active = document.activeElement;
        if (active && active.blur) active.blur();
      }, 0);
    }, true);
  });
})();
