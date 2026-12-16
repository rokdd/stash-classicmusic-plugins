// Scene Improvements — UI addon
//
// Adds three actions to the "⋮" operations menu on individual scene pages
// (Stash's own menu with Rescan, Generate, Delete, …):
//   - "Convert to H265…"  — opens a small dialog to pick a quality preset
//                            (or a custom CRF), then re-encodes just this
//                            scene's file. Greyed out once the file's
//                            already H265. With "keep original" checked
//                            (the default), the source file is never
//                            deleted — the new file is attached to the
//                            same scene and set as its primary file, and
//                            the original stays on the scene as a
//                            secondary file.
//   - "Split at Markers…" — cut the file at every marker into separate
//                            scenes, carrying markers/title/performers/
//                            tags/studio into each new part
//   - "Repair File…"       — check the file for decode errors and streaming
//                            problems and fix them
// instead of only being able to run these from Settings > Tasks against
// the whole library.
//
// Where the actions go:
//   Appended below a divider in Stash's own scene operations menu (the
//   "⋮" button, id "operation-menu" in Stash's ScenePage). That menu is
//   React-managed and can be re-created at any time, so the items are
//   re-added whenever they go missing (see syncStashMenu). If a Stash
//   version has no such menu, a small scissors dropdown of our own is
//   used instead — slotted into the toolbar via TOOLBAR_SELECTORS below,
//   or floating in the page corner if none of those match either.

(function () {
  "use strict";

  // Must match the filename of this plugin's yml manifest (minus .yml).
  const PLUGIN_ID = "advancedFileOperations";

  const TOOLBAR_SELECTORS = [
    ".scene-toolbar-group",
    ".scene-toolbar .btn-toolbar",
    ".scene-header .operations",
  ];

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

  // Tries the modern args_map form first (Stash v0.25+), falls back to the
  // older PluginArgInput list form for older servers.
  async function runTask(description, argsMap) {
    const modern = `
      mutation($plugin_id: ID!, $description: String, $args_map: Map) {
        runPluginTask(plugin_id: $plugin_id, description: $description, args_map: $args_map)
      }`;
    const legacy = `
      mutation($plugin_id: ID!, $description: String, $args: [PluginArgInput!]) {
        runPluginTask(plugin_id: $plugin_id, description: $description, args: $args)
      }`;

    try {
      await callGQL(modern, { plugin_id: PLUGIN_ID, description, args_map: argsMap });
    } catch (err) {
      console.warn("[H265 Transcoder] args_map form failed, trying legacy args form:", err);
      const args = Object.entries(argsMap).map(([key, value]) => ({ key, value: { str: String(value) } }));
      await callGQL(legacy, { plugin_id: PLUGIN_ID, description, args });
    }
  }

  // How a scene is named in the task list: its title, or — since Stash
  // leaves the title empty for scenes that never got one — its file name,
  // falling back to the id only if the lookup fails.
  async function sceneLabel(sceneId) {
    try {
      const data = await callGQL(
        `query($id: ID!) { findScene(id: $id) { title files { basename } } }`,
        { id: sceneId }
      );
      const scene = data.findScene;
      const name = (scene && (scene.title || (scene.files[0] && scene.files[0].basename))) || "";
      if (name) return `"${name}"`;
    } catch (err) {
      console.warn("[H265 Transcoder] Couldn't look up scene name for the task description:", err);
    }
    return `scene ${sceneId}`;
  }

  // Marks a task that only starts the work in the background (see
  // start_in_background in h265_transcode.py), so it's clear in the task
  // list why it finished within seconds.
  function backgroundSuffix(opts) {
    return opts && opts.background ? " (started in background)" : "";
  }

  async function runConvertScene(sceneId, opts) {
    opts = opts || {};
    const argsMap = {
      mode: "convert_scene",
      scene_id: String(sceneId),
      keep_original: opts.keepOriginal ? "true" : "false",
      lossless_audio: opts.losslessAudio ? "true" : "false",
    };
    // A custom numeric CRF wins if given; otherwise send the named preset
    // (see QUALITY_PRESETS in h265_transcode.py — keep these in sync).
    if (opts.quality === "custom" && opts.crf != null) {
      argsMap.crf = String(opts.crf);
    } else {
      argsMap.quality = opts.quality || "visually_lossless";
    }
    argsMap.background = opts.background ? "true" : "false";
    // Also passed along, so a background run can name itself in the task history.
    argsMap.task_description = `Convert ${await sceneLabel(sceneId)} to H265`;
    return runTask(`${argsMap.task_description}${backgroundSuffix(opts)}`, argsMap);
  }

  async function runRepairScene(sceneId, opts) {
    const description = `Repair ${await sceneLabel(sceneId)}`;
    return runTask(`${description}${backgroundSuffix(opts)}`, {
      background: opts.background ? "true" : "false",
      task_description: description,
      mode: "repair_scene",
      scene_id: String(sceneId),
      keep_original: opts.keepOriginal ? "true" : "false",
      lossless_audio: opts.losslessAudio ? "true" : "false",
    });
  }

  async function runSplitScene(sceneId, opts) {
    const argsMap = {
      mode: "split_scene",
      scene_id: String(sceneId),
      keep_original: opts.keepOriginal ? "true" : "false",
      accurate: opts.accurate ? "true" : "false",
    };
    if (opts.ranges && opts.ranges.length) {
      argsMap.ranges = opts.ranges.join(",");
    } else if (opts.cutSeconds && opts.cutSeconds.length) {
      argsMap.cut_seconds = opts.cutSeconds.join(",");
    }
    argsMap.background = opts.background ? "true" : "false";
    argsMap.task_description = `Split ${await sceneLabel(sceneId)} at markers`;
    return runTask(`${argsMap.task_description}${backgroundSuffix(opts)}`, argsMap);
  }

  // Asks for each marker's end_seconds too (Stash v0.27+). Older versions
  // don't have that field and reject the whole query, so fall back to one
  // without it — markers then just have no end of their own.
  async function fetchMarkers(sceneId) {
    const query = (fields) => `
      query($id: ID!) {
        findScene(id: $id) {
          scene_markers { ${fields} }
        }
      }`;
    let data;
    try {
      data = await callGQL(query("id seconds end_seconds title primary_tag { name }"), { id: sceneId });
    } catch (err) {
      data = await callGQL(query("id seconds title primary_tag { name }"), { id: sceneId });
    }
    return (data.findScene.scene_markers || [])
      .slice()
      .sort((a, b) => a.seconds - b.seconds);
  }

  // Where a marker's clip ends in "whole marker" mode: its own end time if
  // it has one, else the next marker's start. null means "to the end of
  // the video" — the backend fills that in from the file's duration.
  function markerRangeEnd(marker, allMarkers) {
    if (marker.end_seconds != null && marker.end_seconds > marker.seconds) {
      return { end: marker.end_seconds, inferred: false };
    }
    const next = allMarkers.find((m) => m.seconds > marker.seconds);
    return { end: next ? next.seconds : null, inferred: true };
  }

  function formatTime(seconds) {
    const s = Math.floor(seconds % 60).toString().padStart(2, "0");
    const m = Math.floor(seconds / 60);
    return `${m}:${s}`;
  }

  // The "Run in the background" checkbox shared by all three dialogs,
  // appended to `optionsWrap`. Returns the checkbox.
  function addBackgroundOption(optionsWrap) {
    const label = document.createElement("label");
    label.style.cssText = "display:flex;align-items:flex-start;gap:8px;cursor:pointer;";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = false;
    cb.style.marginTop = "3px";
    label.appendChild(cb);
    label.appendChild(document.createTextNode(
      "Run in the background — Stash's task queue is free again at once, so " +
      "other tasks don't wait. Progress goes to a log file on the server " +
      "instead of Stash's progress bar, and it can't be cancelled from Stash."
    ));
    optionsWrap.appendChild(label);
    return cb;
  }

  // Shows a checklist of the scene's markers in one of two modes:
  //   - "whole" (default): each checked marker becomes its own clip, from
  //     its start to its end (see markerRangeEnd).
  //   - "points": the file is cut at each checked marker, so the parts
  //     together cover the whole video.
  // Resolves to { ranges | cutSeconds, keepOriginal, accurate }, or null if
  // cancelled.
  function openSplitDialog(markers) {
    return new Promise((resolve) => {
      const overlay = document.createElement("div");
      overlay.id = "h265-split-dialog-overlay";
      overlay.style.cssText =
        "position:fixed;inset:0;background:rgba(0,0,0,0.6);z-index:3000;" +
        "display:flex;align-items:center;justify-content:center;font-family:sans-serif;";

      const box = document.createElement("div");
      box.style.cssText =
        "background:#242730;color:#eee;padding:20px 24px;border-radius:8px;" +
        "max-width:440px;width:90%;max-height:80vh;overflow:auto;box-shadow:0 4px 24px rgba(0,0,0,0.5);";

      const heading = document.createElement("h5");
      heading.style.marginTop = "0";
      heading.textContent = "Split scene — choose where to cut";
      box.appendChild(heading);

      let mode = "whole";
      const modeWrap = document.createElement("div");
      modeWrap.style.cssText = "display:flex;flex-direction:column;gap:4px;margin-bottom:12px;font-size:0.9em;";
      [
        { value: "whole", text: "Each marker as its own clip (start → end)" },
        { value: "points", text: "Cut the video at each marker" },
      ].forEach((opt) => {
        const label = document.createElement("label");
        label.style.cssText = "display:flex;align-items:center;gap:8px;cursor:pointer;";
        const radio = document.createElement("input");
        radio.type = "radio";
        radio.name = "h265-split-mode";
        radio.value = opt.value;
        radio.checked = opt.value === mode;
        radio.addEventListener("change", () => {
          mode = opt.value;
          renderList();
        });
        label.appendChild(radio);
        label.appendChild(document.createTextNode(opt.text));
        modeWrap.appendChild(label);
      });
      box.appendChild(modeWrap);

      const hint = document.createElement("p");
      hint.style.cssText = "font-size:0.85em;opacity:0.75;margin-bottom:14px;";
      box.appendChild(hint);

      const list = document.createElement("div");
      list.style.cssText = "display:flex;flex-direction:column;gap:6px;margin-bottom:16px;";
      box.appendChild(list);

      let checkboxes = [];

      // Rebuilds the checklist for the current mode. "points" can't cut at
      // 0:00, so it leaves those markers out; "whole" lists every marker
      // with the range it would be cut to.
      function renderList() {
        hint.textContent = mode === "whole"
          ? "Each checked marker becomes its own new scene, from where it starts " +
            "to where it ends (or to the next marker, if it has no end set). " +
            "Parts of the video outside every checked marker aren't in any new file."
          : "Check the markers you want to cut at. Markers you leave unchecked " +
            "aren't cut points, but they're still carried into whichever part " +
            "they end up in.";

        list.textContent = "";
        checkboxes = [];
        const shown = mode === "whole" ? markers : markers.filter((m) => m.seconds > 0);

        if (shown.length === 0) {
          const none = document.createElement("p");
          none.textContent = mode === "whole"
            ? "This scene has no markers."
            : "This scene has no markers after 0:00 to cut at.";
          list.appendChild(none);
        }

        shown.forEach((m) => {
          const label = document.createElement("label");
          label.style.cssText = "display:flex;align-items:center;gap:8px;cursor:pointer;";
          const cb = document.createElement("input");
          cb.type = "checkbox";
          cb.checked = true;
          cb.dataset.seconds = String(m.seconds);
          const text = document.createElement("span");
          const name = m.title || (m.primary_tag && m.primary_tag.name) || "marker";
          if (mode === "whole") {
            const { end, inferred } = markerRangeEnd(m, markers);
            cb.dataset.end = end == null ? "" : String(end);
            const endText = end == null ? "end" : formatTime(end);
            text.textContent = `${formatTime(m.seconds)} – ${endText}${inferred ? "*" : ""} — ${name}`;
            if (inferred) {
              text.title = end == null
                ? "No end time set — runs to the end of the video"
                : "No end time set — runs until the next marker";
            }
          } else {
            text.textContent = `${formatTime(m.seconds)} — ${name}`;
          }
          label.appendChild(cb);
          label.appendChild(text);
          list.appendChild(label);
          checkboxes.push(cb);
        });

        confirmBtn.disabled = shown.length === 0;
      }

      const optionsWrap = document.createElement("div");
      optionsWrap.style.cssText = "display:flex;flex-direction:column;gap:6px;margin-bottom:18px;font-size:0.9em;";

      const keepLabel = document.createElement("label");
      keepLabel.style.cssText = "display:flex;align-items:center;gap:8px;cursor:pointer;";
      const keepCb = document.createElement("input");
      keepCb.type = "checkbox";
      keepCb.checked = true;
      keepLabel.appendChild(keepCb);
      keepLabel.appendChild(document.createTextNode("Keep original file"));
      optionsWrap.appendChild(keepLabel);

      const accLabel = document.createElement("label");
      accLabel.style.cssText = "display:flex;align-items:center;gap:8px;cursor:pointer;";
      const accCb = document.createElement("input");
      accCb.type = "checkbox";
      accCb.checked = false;
      accLabel.appendChild(accCb);
      accLabel.appendChild(document.createTextNode("Frame-accurate cuts (slower, re-encodes)"));
      optionsWrap.appendChild(accLabel);

      const bgCb = addBackgroundOption(optionsWrap);
      box.appendChild(optionsWrap);

      const btnRow = document.createElement("div");
      btnRow.style.cssText = "display:flex;justify-content:flex-end;gap:8px;";

      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "btn btn-secondary";
      cancelBtn.textContent = "Cancel";
      cancelBtn.addEventListener("click", () => {
        overlay.remove();
        resolve(null);
      });

      const confirmBtn = document.createElement("button");
      confirmBtn.type = "button";
      confirmBtn.className = "btn btn-primary";
      confirmBtn.textContent = "Split";
      confirmBtn.addEventListener("click", () => {
        const checked = checkboxes.filter((cb) => cb.checked);
        if (checked.length === 0) {
          window.alert("Check at least one marker.");
          return;
        }
        overlay.remove();
        const common = { keepOriginal: keepCb.checked, accurate: accCb.checked, background: bgCb.checked };
        if (mode === "whole") {
          // "start-end", with an empty end meaning "to the end of the video".
          resolve({ ...common, ranges: checked.map((cb) => `${cb.dataset.seconds}-${cb.dataset.end}`) });
        } else {
          resolve({ ...common, cutSeconds: checked.map((cb) => cb.dataset.seconds) });
        }
      });

      btnRow.appendChild(cancelBtn);
      btnRow.appendChild(confirmBtn);
      box.appendChild(btnRow);
      // Only now — renderList() touches confirmBtn.
      renderList();

      overlay.appendChild(box);
      overlay.addEventListener("click", (e) => {
        if (e.target === overlay) {
          overlay.remove();
          resolve(null);
        }
      });
      document.body.appendChild(overlay);
    });
  }

  // Quality presets offered here — keep the `value`s in sync with
  // QUALITY_PRESETS in h265_transcode.py.
  const QUALITY_OPTIONS = [
    { value: "highest", label: "Highest quality (CRF 16) — largest files" },
    { value: "visually_lossless", label: "Visually lossless (CRF 18) — recommended" },
    { value: "balanced", label: "Balanced (CRF 20) — smaller, minimal visible difference" },
    { value: "smaller", label: "Smaller files (CRF 23)" },
    { value: "smallest", label: "Smallest files (CRF 28) — visibly softer" },
    { value: "custom", label: "Custom CRF…" },
  ];

  // Lets the person pick an encode quality (and whether to keep the
  // original file) before queuing a single-scene H265 conversion, instead
  // of always encoding at a hardcoded default.
  // Small dialog shown before a repair: whether the repaired file is
  // attached as the scene's primary file (original kept as a secondary
  // file) or replaces the original, and whether to keep the best audio.
  // Resolves to { keepOriginal, losslessAudio }, or null if cancelled.
  // -- joining a recording's parts ---------------------------------------
  //
  // A VDR recording's parts (001.vdr, 002.vdr … / 00001.ts …) are each a
  // scene of their own in Stash. The scene's file's folder is asked for its
  // other parts (as Stash knows them), shown with their scenes and lengths.
  const PART_RE = /^(\d{3,5})(\s*\(.*\))?\.(vdr|ts)$/i;

  async function fetchParts(sceneId) {
    const data = await callGQL("query($id: ID!) { findScene(id: $id) { files { path } } }", { id: sceneId });
    const path = (((data.findScene || {}).files || [])[0] || {}).path || "";
    const slash = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
    const folder = path.slice(0, slash + 1);
    const own = PART_RE.exec(path.slice(slash + 1));
    if (!own) return { path, parts: [] };
    const found = await callGQL(
      "query($p: String!) { findScenes(scene_filter: { path: { value: $p, modifier: INCLUDES } }, filter: { per_page: -1 }) { scenes { id title files { path duration } } } }",
      { p: folder });
    const parts = [];
    ((found.findScenes || {}).scenes || []).forEach((sc) => (sc.files || []).forEach((f) => {
      const name = f.path.slice(f.path.lastIndexOf("/") + 1);
      const m = PART_RE.exec(name);
      if (f.path.startsWith(folder) && !f.path.slice(folder.length).includes("/") && m
          && (m[2] || "") === (own[2] || "") && m[3].toLowerCase() === own[3].toLowerCase()) {
        parts.push({ n: Number(m[1]), name, scene: sc.id, duration: f.duration });
      }
    }));
    parts.sort((a, b) => a.n - b.n);
    return { path, parts };
  }

  function openJoinDialog(info, sceneId) {
    return new Promise((resolve) => {
      const overlay = document.createElement("div");
      overlay.style.cssText =
        "position:fixed;inset:0;background:rgba(0,0,0,0.6);z-index:3000;" +
        "display:flex;align-items:center;justify-content:center;font-family:sans-serif;";
      const box = document.createElement("div");
      box.style.cssText =
        "background:#242730;color:#eee;padding:20px 24px;border-radius:8px;" +
        "max-width:480px;width:92%;max-height:80vh;overflow:auto;box-shadow:0 4px 24px rgba(0,0,0,0.5);";
      const heading = document.createElement("h5");
      heading.style.marginTop = "0";
      heading.textContent = "Join the recording's parts";
      box.appendChild(heading);
      const hint = document.createElement("p");
      hint.style.cssText = "font-size:0.85em;opacity:0.75;margin-bottom:10px;";
      const fmt = (s) => { s = Math.round(s || 0); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
        return `${h ? `${h}:${String(m).padStart(2, "0")}` : m}:${String(s % 60).padStart(2, "0")}`; };
      const parts = info.parts;
      if (parts.length < 2) {
        hint.textContent = "This scene's file isn't one of several parts of a recording (VDR's 001.vdr, 002.vdr … " +
          "or 00001.ts … in one folder) — or Stash doesn't know the other parts yet (scan the folder).";
      } else {
        hint.textContent = `${parts.length} parts, ${fmt(parts.reduce((t, p) => t + (p.duration || 0), 0))} together. ` +
          "They're joined end to end into one .mkv next to the recording's folder — without re-encoding, nothing " +
          "is lost. The new file becomes this scene's primary file.";
      }
      box.appendChild(hint);
      const list = document.createElement("div");
      list.style.cssText = "font-size:0.85em;margin-bottom:12px;";
      parts.forEach((p) => {
        const row = document.createElement("div");
        row.textContent = `${p.name} — ${fmt(p.duration)} — scene ${p.scene}${String(p.scene) === String(sceneId) ? " (this one)" : ""}`;
        list.appendChild(row);
      });
      box.appendChild(list);
      const optionsWrap = document.createElement("div");
      optionsWrap.style.cssText = "display:flex;flex-direction:column;gap:8px;margin-bottom:18px;font-size:0.9em;";
      const label = document.createElement("label");
      label.style.cssText = "display:flex;align-items:flex-start;gap:8px;cursor:pointer;";
      const moveCb = document.createElement("input");
      moveCb.type = "checkbox";
      moveCb.checked = true;
      moveCb.style.marginTop = "3px";
      label.appendChild(moveCb);
      label.appendChild(document.createTextNode(
        "Move the other parts' scenes into this one — their markers shifted to where their part starts in the " +
        "joined file; their files stay with the scene as further files (nothing deleted)"));
      optionsWrap.appendChild(label);
      const bgCb = addBackgroundOption(optionsWrap);
      box.appendChild(optionsWrap);
      const btnRow = document.createElement("div");
      btnRow.style.cssText = "display:flex;justify-content:flex-end;gap:8px;";
      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "btn btn-secondary";
      cancelBtn.textContent = "Cancel";
      cancelBtn.addEventListener("click", () => { overlay.remove(); resolve(null); });
      const confirmBtn = document.createElement("button");
      confirmBtn.type = "button";
      confirmBtn.className = "btn btn-primary";
      confirmBtn.textContent = "Join";
      confirmBtn.disabled = parts.length < 2;
      confirmBtn.addEventListener("click", () => { overlay.remove(); resolve({ moveScenes: moveCb.checked, background: bgCb.checked }); });
      btnRow.appendChild(cancelBtn);
      btnRow.appendChild(confirmBtn);
      box.appendChild(btnRow);
      overlay.appendChild(box);
      overlay.addEventListener("click", (e) => { if (e.target === overlay) { overlay.remove(); resolve(null); } });
      document.body.appendChild(overlay);
    });
  }

  async function runJoinParts(sceneId, opts) {
    const description = `Join the parts of ${await sceneLabel(sceneId)}`;
    return runTask(`${description}${backgroundSuffix(opts)}`, {
      background: opts.background ? "true" : "false",
      task_description: description,
      mode: "join_parts",
      scene_id: String(sceneId),
      move_scenes: opts.moveScenes ? "true" : "false",
    });
  }

  function openRepairDialog() {
    return new Promise((resolve) => {
      const overlay = document.createElement("div");
      overlay.id = "h265-repair-dialog-overlay";
      overlay.style.cssText =
        "position:fixed;inset:0;background:rgba(0,0,0,0.6);z-index:3000;" +
        "display:flex;align-items:center;justify-content:center;font-family:sans-serif;";

      const box = document.createElement("div");
      box.style.cssText =
        "background:#242730;color:#eee;padding:20px 24px;border-radius:8px;" +
        "max-width:420px;width:90%;max-height:80vh;overflow:auto;box-shadow:0 4px 24px rgba(0,0,0,0.5);";

      const heading = document.createElement("h5");
      heading.style.marginTop = "0";
      heading.textContent = "Repair file";
      box.appendChild(heading);

      const hint = document.createElement("p");
      hint.style.cssText = "font-size:0.85em;opacity:0.75;margin-bottom:14px;";
      hint.textContent =
        "Checks the whole file for corruption and for anything that stops it " +
        "streaming well in a browser, and fixes what it finds. A healthy file " +
        "is left alone. Checking decodes the entire file, so it can take a while.";
      box.appendChild(hint);

      const optionsWrap = document.createElement("div");
      optionsWrap.style.cssText = "display:flex;flex-direction:column;gap:8px;margin-bottom:18px;font-size:0.9em;";
      const addCheckbox = (text, checked) => {
        const label = document.createElement("label");
        label.style.cssText = "display:flex;align-items:center;gap:8px;cursor:pointer;";
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.checked = checked;
        label.appendChild(cb);
        label.appendChild(document.createTextNode(text));
        optionsWrap.appendChild(label);
        return cb;
      };
      // What happens to the original: a real either/or, so radio buttons.
      const fileQuestion = document.createElement("div");
      fileQuestion.style.cssText = "font-weight:600;";
      fileQuestion.textContent = "The repaired file should…";
      optionsWrap.appendChild(fileQuestion);
      const addRadio = (value, text, checked) => {
        const label = document.createElement("label");
        label.style.cssText = "display:flex;align-items:flex-start;gap:8px;cursor:pointer;margin-left:4px;";
        const radio = document.createElement("input");
        radio.type = "radio";
        radio.name = "h265-repair-file-mode";
        radio.value = value;
        radio.checked = checked;
        radio.style.marginTop = "3px";
        label.appendChild(radio);
        label.appendChild(document.createTextNode(text));
        optionsWrap.appendChild(label);
        return radio;
      };
      const attachRadio = addRadio(
        "attach",
        "Be attached to the scene as its primary file — the original stays on " +
        "the scene as a secondary file (recommended: nothing is deleted)",
        true
      );
      addRadio(
        "replace",
        "Replace the original — the original file is deleted",
        false
      );
      const audioCb = addCheckbox(
        "Best audio — for concerts and films: audio a browser can't play " +
        "(AC3, DTS, PCM…) becomes lossless FLAC instead of AAC. Bigger files.",
        false
      );
      const bgCb = addBackgroundOption(optionsWrap);
      box.appendChild(optionsWrap);

      const btnRow = document.createElement("div");
      btnRow.style.cssText = "display:flex;justify-content:flex-end;gap:8px;";

      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "btn btn-secondary";
      cancelBtn.textContent = "Cancel";
      cancelBtn.addEventListener("click", () => {
        overlay.remove();
        resolve(null);
      });

      const confirmBtn = document.createElement("button");
      confirmBtn.type = "button";
      confirmBtn.className = "btn btn-primary";
      confirmBtn.textContent = "Check & repair";
      confirmBtn.addEventListener("click", () => {
        overlay.remove();
        resolve({ keepOriginal: attachRadio.checked, losslessAudio: audioCb.checked, background: bgCb.checked });
      });

      btnRow.appendChild(cancelBtn);
      btnRow.appendChild(confirmBtn);
      box.appendChild(btnRow);

      overlay.appendChild(box);
      overlay.addEventListener("click", (e) => {
        if (e.target === overlay) {
          overlay.remove();
          resolve(null);
        }
      });
      document.body.appendChild(overlay);
    });
  }

  function openQualityDialog() {
    return new Promise((resolve) => {
      const overlay = document.createElement("div");
      overlay.id = "h265-quality-dialog-overlay";
      overlay.style.cssText =
        "position:fixed;inset:0;background:rgba(0,0,0,0.6);z-index:3000;" +
        "display:flex;align-items:center;justify-content:center;font-family:sans-serif;";

      const box = document.createElement("div");
      box.style.cssText =
        "background:#242730;color:#eee;padding:20px 24px;border-radius:8px;" +
        "max-width:420px;width:90%;max-height:80vh;overflow:auto;box-shadow:0 4px 24px rgba(0,0,0,0.5);";

      const heading = document.createElement("h5");
      heading.style.marginTop = "0";
      heading.textContent = "Convert to H265 — choose quality";
      box.appendChild(heading);

      const hint = document.createElement("p");
      hint.style.cssText = "font-size:0.85em;opacity:0.75;margin-bottom:14px;";
      hint.textContent =
        "Lower CRF = closer to source quality, bigger files. Higher CRF = " +
        "smaller files, softer picture.";
      box.appendChild(hint);

      const select = document.createElement("select");
      select.className = "form-control";
      select.style.cssText = "width:100%;margin-bottom:12px;";
      QUALITY_OPTIONS.forEach((opt) => {
        const option = document.createElement("option");
        option.value = opt.value;
        option.textContent = opt.label;
        select.appendChild(option);
      });
      select.value = "visually_lossless";
      box.appendChild(select);

      const customWrap = document.createElement("div");
      customWrap.style.cssText = "display:none;margin-bottom:12px;";
      const customLabel = document.createElement("label");
      customLabel.style.cssText = "display:block;font-size:0.85em;margin-bottom:4px;";
      customLabel.textContent = "CRF (0-51, lower = higher quality)";
      const customInput = document.createElement("input");
      customInput.type = "number";
      customInput.min = "0";
      customInput.max = "51";
      customInput.value = "18";
      customInput.className = "form-control";
      customWrap.appendChild(customLabel);
      customWrap.appendChild(customInput);
      box.appendChild(customWrap);

      select.addEventListener("change", () => {
        customWrap.style.display = select.value === "custom" ? "block" : "none";
      });

      const optionsWrap = document.createElement("div");
      optionsWrap.style.cssText = "display:flex;flex-direction:column;gap:8px;margin-bottom:18px;font-size:0.9em;";
      const keepLabel = document.createElement("label");
      keepLabel.style.cssText = "display:flex;align-items:center;gap:8px;cursor:pointer;";
      const keepCb = document.createElement("input");
      keepCb.type = "checkbox";
      keepCb.checked = true;
      keepLabel.appendChild(keepCb);
      keepLabel.appendChild(document.createTextNode(
        "Keep original file (recommended — new file becomes the scene's " +
        "primary file, original stays attached as a secondary file)"
      ));
      optionsWrap.appendChild(keepLabel);

      const audioLabel = document.createElement("label");
      audioLabel.style.cssText = "display:flex;align-items:center;gap:8px;cursor:pointer;";
      const audioCb = document.createElement("input");
      audioCb.type = "checkbox";
      audioCb.checked = false;
      audioLabel.appendChild(audioCb);
      audioLabel.appendChild(document.createTextNode(
        "Best audio — for concerts and films: audio a browser can't play " +
        "(AC3, DTS, PCM…) becomes lossless FLAC instead of AAC. Bigger files."
      ));
      optionsWrap.appendChild(audioLabel);
      const bgCb = addBackgroundOption(optionsWrap);
      box.appendChild(optionsWrap);

      const btnRow = document.createElement("div");
      btnRow.style.cssText = "display:flex;justify-content:flex-end;gap:8px;";

      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "btn btn-secondary";
      cancelBtn.textContent = "Cancel";
      cancelBtn.addEventListener("click", () => {
        overlay.remove();
        resolve(null);
      });

      const confirmBtn = document.createElement("button");
      confirmBtn.type = "button";
      confirmBtn.className = "btn btn-primary";
      confirmBtn.textContent = "Convert";
      confirmBtn.addEventListener("click", () => {
        const quality = select.value;
        let crf = null;
        if (quality === "custom") {
          crf = parseInt(customInput.value, 10);
          if (Number.isNaN(crf) || crf < 0 || crf > 51) {
            window.alert("Enter a CRF between 0 and 51.");
            return;
          }
        }
        overlay.remove();
        resolve({ quality, crf, keepOriginal: keepCb.checked, losslessAudio: audioCb.checked, background: bgCb.checked });
      });

      btnRow.appendChild(cancelBtn);
      btnRow.appendChild(confirmBtn);
      box.appendChild(btnRow);

      overlay.appendChild(box);
      overlay.addEventListener("click", (e) => {
        if (e.target === overlay) {
          overlay.remove();
          resolve(null);
        }
      });
      document.body.appendChild(overlay);
    });
  }

  function currentSceneId() {
    const match = window.location.pathname.match(/\/scenes\/(\d+)/);
    return match ? match[1] : null;
  }

  // Mirrors ALREADY_DONE_CODECS / DONE_TAG_NAME in h265_transcode.py —
  // keep in sync. Used purely to grey out "Convert to H265" client-side;
  // the task itself re-checks server-side regardless.
  const ALREADY_DONE_CODECS = new Set(["hevc", "h265", "x265"]);
  const DONE_TAG_NAME = "H265 Converted";

  async function fetchSceneCodecInfo(sceneId) {
    const query = `
      query($id: ID!) {
        findScene(id: $id) {
          files { video_codec }
          tags { name }
        }
      }`;
    const data = await callGQL(query, { id: sceneId });
    const scene = data.findScene || {};
    const files = scene.files || [];
    const codec = ((files[0] && files[0].video_codec) || "").toLowerCase();
    const tagNames = (scene.tags || []).map((t) => t.name);
    return { codec, tagNames, hasFile: files.length > 0 };
  }

  function isAlreadyH265({ codec, tagNames }) {
    return ALREADY_DONE_CODECS.has(codec) || tagNames.includes(DONE_TAG_NAME);
  }

  // Feather-style scissors icon, inlined so the plugin has no external
  // asset/CDN dependency. currentColor means it follows Stash's own
  // toolbar button text color in both light and dark themes.
  const SCISSORS_ICON_SVG =
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" ' +
    'fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" ' +
    'style="display:block;flex:none;">' +
    '<circle cx="6" cy="6" r="3"></circle><circle cx="6" cy="18" r="3"></circle>' +
    '<line x1="20" y1="4" x2="8.12" y2="15.88"></line>' +
    '<line x1="14.47" y1="14.48" x2="20" y2="20"></line>' +
    '<line x1="8.12" y1="8.12" x2="12" y2="12"></line></svg>';

  // One row in a menu — Stash's own scene operations menu, or the
  // fallback scissors dropdown. Handles its own working/success/failure
  // feedback, then hands control back to the caller via closeMenu.
  // `stashStyle` gives it Stash's own dropdown-item classes instead of
  // the fallback menu's inline look.
  function makeMenuItem({ id, label, title, onClick, closeMenu, stashStyle }) {
    const item = document.createElement("button");
    item.type = "button";
    item.id = id;
    item.title = title;
    item.textContent = label;
    if (stashStyle) {
      item.className = "dropdown-item bg-secondary text-white h265-stash-item";
    } else {
      item.style.cssText =
        "display:block;width:100%;text-align:left;background:none;border:0;" +
        "padding:8px 16px;cursor:pointer;color:inherit;font-size:0.9em;white-space:nowrap;";
      item.addEventListener("mouseenter", () => {
        if (!item.disabled) item.style.background = "rgba(255,255,255,0.08)";
      });
      item.addEventListener("mouseleave", () => {
        item.style.background = "none";
      });
    }

    item.addEventListener("click", async (e) => {
      e.stopPropagation();
      const originalText = item.textContent;
      item.disabled = true;
      item.textContent = "Working…";
      try {
        const result = await onClick();
        if (result && result.cancelled) {
          item.textContent = originalText;
          item.disabled = false;
          return;
        }
        item.textContent = "Queued ✓";
        setTimeout(() => {
          item.textContent = originalText;
          item.disabled = false;
          closeMenu();
        }, 1200);
      } catch (err) {
        console.error(`[Scene Improvements] ${id} failed:`, err);
        window.alert(`Couldn't start the task: ${err.message || err}`);
        item.textContent = "Failed — see console";
        item.style.color = "#e35d6a";
        setTimeout(() => {
          item.textContent = originalText;
          item.style.color = "";
          item.disabled = false;
        }, 4000);
      }
    });

    return item;
  }

  // The three actions, as menu items for `sceneId`. `closeMenu` closes
  // whichever menu they end up in.
  function buildMenuItems(sceneId, closeMenu, stashStyle) {
    const convertItem = makeMenuItem({
      id: "h265-convert-btn",
      label: "Convert to H265…",
      title: "Re-encode this scene's video to H.265, choosing a quality first",
      onClick: async () => {
        closeMenu();
        const choice = await openQualityDialog();
        if (!choice) {
          return { cancelled: true };
        }
        return runConvertScene(sceneId, choice);
      },
      closeMenu,
      stashStyle,
    });

    // Grey the item out once we know the scene's already H265 (or already
    // tagged converted) — best-effort, and only if no conversion is
    // currently in flight/just finished on this item (don't clobber that
    // state out from under the busy/success/failure feedback).
    fetchSceneCodecInfo(sceneId)
      .then((info) => {
        if (!info.hasFile || !isAlreadyH265(info) || convertItem.disabled) return;
        convertItem.disabled = true;
        convertItem.textContent = "Already H265";
        convertItem.title = "This scene's file is already H265/HEVC (or already tagged \"H265 Converted\") — nothing to convert.";
        convertItem.style.opacity = "0.5";
        convertItem.style.cursor = "not-allowed";
      })
      .catch((err) => {
        console.warn("[Scene Improvements] Couldn't check current codec:", err);
      });

    const splitItem = makeMenuItem({
      id: "h265-split-btn",
      label: "Split at Markers…",
      title: "Cut this scene into a new scene per chosen marker, carrying markers, title, performers, tags and studio into each part",
      onClick: async () => {
        closeMenu();
        const markers = await fetchMarkers(sceneId);
        const choice = await openSplitDialog(markers);
        if (!choice) {
          return { cancelled: true };
        }
        return runSplitScene(sceneId, choice);
      },
      closeMenu,
      stashStyle,
    });

    const repairItem = makeMenuItem({
      id: "h265-repair-btn",
      label: "Repair File…",
      title: "Check this scene's file for corruption and streaming problems and fix them (lossless remux first, tolerant re-encode as a fallback). Safe on a healthy file — it'll just report nothing to do.",
      onClick: async () => {
        closeMenu();
        const choice = await openRepairDialog();
        if (!choice) {
          return { cancelled: true };
        }
        return runRepairScene(sceneId, choice);
      },
      closeMenu,
      stashStyle,
    });

    const joinItem = makeMenuItem({
      id: "h265-join-btn",
      label: "Join Recording Parts…",
      title: "A recording in parts (VDR's 001.vdr, 002.vdr … / 00001.ts …): join them into one file, without re-encoding, and the parts' scenes into this one",
      onClick: async () => {
        closeMenu();
        const info = await fetchParts(sceneId);
        const choice = await openJoinDialog(info, sceneId);
        if (!choice) {
          return { cancelled: true };
        }
        return runJoinParts(sceneId, choice);
      },
      closeMenu,
      stashStyle,
    });
    // only where it applies: a file named like a part
    fetchParts(sceneId)
      .then((info) => { if (info.parts.length < 2) joinItem.style.display = "none"; })
      .catch(() => { joinItem.style.display = "none"; });

    return [convertItem, splitItem, repairItem, joinItem];
  }

  // -- Stash's own scene operations menu ------------------------------------
  //
  // The "⋮" button in a scene's toolbar (id "operation-menu" in Stash's
  // ScenePage) opens Stash's operations menu — Rescan, Generate, Delete,
  // etc. Our items are appended at the bottom of it, below a divider.
  // That menu is React-managed and may only be created the first time it
  // opens, or re-created on re-render, so this is re-checked whenever the
  // page changes and re-adds the items whenever they're missing.
  function syncStashMenu() {
    const sceneId = currentSceneId();
    const toggle = sceneId && document.getElementById("operation-menu");
    if (!toggle) return false;
    const menu =
      document.querySelector('[aria-labelledby="operation-menu"]') ||
      (toggle.parentElement && toggle.parentElement.querySelector(".dropdown-menu"));
    // Toggle there but menu not rendered yet: it's created on first open,
    // and the next page change (that opening) brings us back here.
    if (!menu) return true;
    if (menu.dataset.h265Scene === sceneId && menu.querySelector("#h265-convert-btn")) return true;

    menu.querySelectorAll(".h265-stash-item").forEach((el) => el.remove());
    menu.dataset.h265Scene = sceneId;
    const closeMenu = () => {
      if (menu.classList.contains("show")) toggle.click();
    };
    const divider = document.createElement("div");
    divider.className = "dropdown-divider h265-stash-item";
    menu.appendChild(divider);
    buildMenuItems(sceneId, closeMenu, true).forEach((item) => menu.appendChild(item));
    return true;
  }

  // -- fallback: our own scissors dropdown -----------------------------------
  //
  // Only used if a Stash version has no "operation-menu" to join.

  function removeAnyExistingButtons() {
    const existing = document.getElementById("h265-ops-wrap");
    if (existing) existing.remove();
  }

  function placeFallbackButton() {
    const sceneId = currentSceneId();
    removeAnyExistingButtons();
    if (!sceneId || document.getElementById("operation-menu")) return;

    const wrap = document.createElement("div");
    wrap.id = "h265-ops-wrap";
    wrap.style.cssText = "position:relative;display:inline-block;";

    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.id = "h265-ops-toggle";
    toggle.className = "btn btn-secondary";
    toggle.title = "File operations — convert to H265, split at markers, or repair this scene's file";
    toggle.setAttribute("aria-label", "File operations");
    toggle.style.cssText = "display:inline-flex;align-items:center;justify-content:center;padding-left:10px;padding-right:10px;";
    toggle.innerHTML = SCISSORS_ICON_SVG;

    const menu = document.createElement("div");
    menu.id = "h265-ops-menu";
    menu.style.cssText =
      "display:none;position:absolute;top:100%;left:0;margin-top:4px;" +
      "background:#242730;color:#eee;border-radius:6px;box-shadow:0 4px 16px rgba(0,0,0,0.5);" +
      "min-width:230px;z-index:2500;overflow:hidden;padding:4px 0;";

    const closeMenu = () => {
      menu.style.display = "none";
    };
    toggle.addEventListener("click", (e) => {
      e.stopPropagation();
      menu.style.display = menu.style.display === "none" ? "block" : "none";
    });

    buildMenuItems(sceneId, closeMenu, false).forEach((item) => menu.appendChild(item));
    wrap.appendChild(toggle);
    wrap.appendChild(menu);

    for (const selector of TOOLBAR_SELECTORS) {
      const container = document.querySelector(selector);
      if (container) {
        container.appendChild(wrap);
        return;
      }
    }

    // Last resort: a small floating button, guaranteed to work regardless
    // of Stash's internal toolbar markup for this version.
    wrap.style.position = "fixed";
    wrap.style.bottom = "16px";
    wrap.style.right = "16px";
    wrap.style.zIndex = "2000";
    toggle.style.boxShadow = "0 2px 8px rgba(0,0,0,0.4)";
    document.body.appendChild(wrap);
  }

  // Closes the fallback dropdown on any click outside it. Registered once —
  // the wrap element is looked up fresh each time so this keeps working
  // across re-renders/navigation without piling up duplicate listeners.
  document.addEventListener("click", (e) => {
    const wrap = document.getElementById("h265-ops-wrap");
    const menu = document.getElementById("h265-ops-menu");
    if (wrap && menu && !wrap.contains(e.target)) {
      menu.style.display = "none";
    }
  });

  // -- unified Playback menu in the video player -------------------------------
  // Groups Repeat Scene, Playback Speed, Auto-start/Resume (.vjs-autostart-button)
  // and A-B Loop (.abLoopButton) into one compact menu button (↻) placed near
  // the left of Video.js's control bar (right after the time display, so it's
  // never clipped). Works in fullscreen too.

  const REPEAT_KEY = "sceneImprovements.repeatScene";
  const LOOP_MENU_CLASS = "scene-improvements-loop-menu";
  const LOOP_POPUP_CLASS = "scene-improvements-loop-popup";
  const SPEED_STEPS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];

  function readRepeat() {
    try { return localStorage.getItem(REPEAT_KEY) === "1"; } catch (e) { return false; }
  }
  function writeRepeat(on) {
    try { localStorage.setItem(REPEAT_KEY, on ? "1" : "0"); } catch (e) { /* ignore */ }
  }

  let repeatSceneOn = readRepeat();

  function ensureLoopMenuStyle() {
    if (document.getElementById("scene-improvements-loop-style")) return;
    const st = document.createElement("style");
    st.id = "scene-improvements-loop-style";
    st.textContent = [
      // Hide Video.js's own playback-rate button on the bar (moved into our menu).
      ".video-js .vjs-control-bar > .vjs-playback-rate { display: none !important; }",
      `.${LOOP_MENU_CLASS} { position: relative; display: inline-flex; align-items: center; justify-content: center; width: 3em; }`,
      `.${LOOP_MENU_CLASS} > button { display: inline-flex; align-items: center; justify-content: center; gap: 2px; width: 100%; height: 100%; cursor: pointer; background: none; border: 0; color: inherit; padding: 0; }`,
      `.${LOOP_POPUP_CLASS} { display: none; position: absolute; bottom: 100%; left: 0; margin-bottom: 8px; z-index: 60;` +
        " min-width: 245px; padding: 9px 10px; border-radius: 6px; background: rgba(20, 26, 33, 0.96);" +
        " border: 1px solid rgba(255,255,255,0.18); box-shadow: 0 6px 20px rgba(0,0,0,0.65); color: #f5f8fa;" +
        " font-size: 12px; line-height: 1.3; text-align: left; white-space: nowrap; }",
      `.${LOOP_MENU_CLASS}.is-open .${LOOP_POPUP_CLASS} { display: flex; flex-direction: column; gap: 8px; }`,
      `.${LOOP_POPUP_CLASS} .si-loop-row { display: flex; align-items: center; justify-content: space-between; gap: 10px;` +
        " padding: 5px 8px; border-radius: 4px; background: rgba(255,255,255,0.06); border: 1px solid rgba(255,255,255,0.12);" +
        " color: inherit; cursor: pointer; width: 100%; font-size: 12px; }",
      `.${LOOP_POPUP_CLASS} .si-loop-row:hover { background: rgba(255,255,255,0.14); }`,
      `.${LOOP_POPUP_CLASS} .si-loop-row.is-on { border-color: #f5a623; background: rgba(245,166,35,0.2); color: #ffd080; font-weight: 600; }`,
      `.${LOOP_POPUP_CLASS} .si-loop-sep { border-top: 1px solid rgba(255,255,255,0.14); padding-top: 6px; display: flex; flex-direction: column; gap: 5px; }`,
      `.${LOOP_POPUP_CLASS} .si-loop-lbl { font-size: 11px; opacity: 0.7; }`,
      `.${LOOP_POPUP_CLASS} .si-speed-grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 4px; }`,
      `.${LOOP_POPUP_CLASS} .si-speed-btn { padding: 4px 4px; border-radius: 4px; background: rgba(255,255,255,0.08);` +
        " border: 1px solid rgba(255,255,255,0.16); color: #f5f8fa; font-size: 11px; cursor: pointer; text-align: center; }",
      `.${LOOP_POPUP_CLASS} .si-speed-btn:hover { background: rgba(255,255,255,0.18); }`,
      `.${LOOP_POPUP_CLASS} .si-speed-btn.is-on { border-color: #f5a623; background: rgba(245,166,35,0.24); color: #ffd080; font-weight: 600; }`,
      `.${LOOP_POPUP_CLASS} .si-loop-ab { display: flex; flex-wrap: wrap; gap: 4px; align-items: center; }`,
      `.${LOOP_POPUP_CLASS} .si-loop-ab .abLoopButton, .${LOOP_POPUP_CLASS} .si-autostart-slot .vjs-autostart-button { position: static !important; width: auto !important; height: auto !important;` +
        " min-width: 34px; padding: 4px 8px !important; border-radius: 4px !important; line-height: 1.2 !important;" +
        " background: rgba(255,255,255,0.09) !important; border: 1px solid rgba(255,255,255,0.18) !important;" +
        " color: #f5f8fa !important; font-size: 12px !important; display: inline-flex !important; align-items: center; justify-content: center; gap: 6px; }",
      `.${LOOP_POPUP_CLASS} .si-autostart-slot .vjs-autostart-button { width: 100% !important; justify-content: flex-start; padding: 5px 8px !important; }`,
      `.${LOOP_POPUP_CLASS} .si-loop-ab .abLoopButton:hover, .${LOOP_POPUP_CLASS} .si-autostart-slot .vjs-autostart-button:hover { background: rgba(255,255,255,0.2) !important; }`,
      `.${LOOP_POPUP_CLASS} .si-loop-ab .abLoopButton .vjs-control-text, .${LOOP_POPUP_CLASS} .si-autostart-slot .vjs-autostart-button .vjs-control-text { position: static !important; clip: auto !important; width: auto !important; height: auto !important; overflow: visible !important; }`,
    ].join("\n");
    document.head.appendChild(st);
  }

  function findSceneVideo() {
    return document.querySelector(".video-js video, video.vjs-tech");
  }

  function applyRepeatToVideo(video) {
    if (!video) return;
    if (!video.__sceneImpRepeatBound) {
      video.__sceneImpRepeatBound = true;
      const keepLoop = () => {
        if (repeatSceneOn && !video.loop) video.loop = true;
      };
      ["loadedmetadata", "durationchange", "play"].forEach((ev) => video.addEventListener(ev, keepLoop));
      video.addEventListener("ratechange", () => {
        document.querySelectorAll(`.${LOOP_MENU_CLASS}`).forEach(updateLoopMenuUI);
      });
      video.addEventListener("ended", (e) => {
        if (!repeatSceneOn) return;
        e.stopImmediatePropagation();
        video.currentTime = 0;
        video.play().catch(() => {});
      }, true);
    }
    video.loop = !!repeatSceneOn;
  }

  function updateLoopMenuUI(wrap) {
    if (!wrap) return;
    const video = findSceneVideo();
    const rate = video ? Number(video.playbackRate || 1) : 1;
    const trigger = wrap.querySelector(":scope > button");
    const repRow = wrap.querySelector(".si-loop-row");
    const abActive = !!wrap.querySelector(".abLoopButton.enabled, .abLoopButton.vjs-abloop-enabled");
    if (trigger) {
      const lit = repeatSceneOn || abActive || Math.abs(rate - 1) > 0.01;
      trigger.style.color = lit ? "#f5a623" : "";
      trigger.style.opacity = lit ? "1" : "0.8";
      const parts = [];
      if (repeatSceneOn) parts.push("Repeat: ON");
      if (Math.abs(rate - 1) > 0.01) parts.push(`${rate}x`);
      trigger.title = parts.length ? `Playback options (${parts.join(", ")})` : "Playback options (Repeat, Speed, Auto-start, A-B Loop)";
    }
    if (repRow) {
      repRow.classList.toggle("is-on", repeatSceneOn);
      const st = repRow.querySelector(".si-loop-state");
      if (st) st.textContent = repeatSceneOn ? "ON" : "OFF";
    }
    wrap.querySelectorAll(".si-speed-btn").forEach((b) => {
      b.classList.toggle("is-on", Math.abs(Number(b.dataset.rate) - rate) < 0.01);
    });
  }

  function syncRepeatButton() {
    const bar = document.querySelector(".video-js .vjs-control-bar");
    const video = findSceneVideo();
    if (video) applyRepeatToVideo(video);
    if (!bar) return;

    ensureLoopMenuStyle();
    let wrap = bar.querySelector(`.${LOOP_MENU_CLASS}`);
    if (!wrap) {
      wrap = document.createElement("div");
      wrap.className = `vjs-control ${LOOP_MENU_CLASS}`;

      const trigger = document.createElement("button");
      trigger.type = "button";
      trigger.innerHTML =
        '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
        '<polyline points="17 1 21 5 17 9"></polyline>' +
        '<path d="M3 11V9a4 4 0 0 1 4-4h14"></path>' +
        '<polyline points="7 23 3 19 7 15"></polyline>' +
        '<path d="M21 13v2a4 4 0 0 1-4 4H3"></path>' +
        '</svg>';
      trigger.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        wrap.classList.toggle("is-open");
        updateLoopMenuUI(wrap);
      });
      wrap.appendChild(trigger);

      const popup = document.createElement("div");
      popup.className = LOOP_POPUP_CLASS;
      popup.addEventListener("click", (e) => e.stopPropagation());

      // 1. Repeat scene toggle
      const repRow = document.createElement("button");
      repRow.type = "button";
      repRow.className = "si-loop-row";
      repRow.innerHTML = '<span>Repeat scene</span><span class="si-loop-state">OFF</span>';
      repRow.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        repeatSceneOn = !repeatSceneOn;
        writeRepeat(repeatSceneOn);
        applyRepeatToVideo(findSceneVideo());
        document.querySelectorAll(`.${LOOP_MENU_CLASS}`).forEach(updateLoopMenuUI);
      });
      popup.appendChild(repRow);

      // 2. Playback speed pills
      const spdSection = document.createElement("div");
      spdSection.className = "si-loop-sep";
      const spdLbl = document.createElement("div");
      spdLbl.className = "si-loop-lbl";
      spdLbl.textContent = "Speed";
      const spdGrid = document.createElement("div");
      spdGrid.className = "si-speed-grid";
      SPEED_STEPS.forEach((r) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "si-speed-btn";
        b.dataset.rate = String(r);
        b.textContent = `${r}\u00D7`;
        b.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          const v = findSceneVideo();
          if (v) v.playbackRate = r;
          document.querySelectorAll(`.${LOOP_MENU_CLASS}`).forEach(updateLoopMenuUI);
        });
        spdGrid.appendChild(b);
      });
      spdSection.appendChild(spdLbl);
      spdSection.appendChild(spdGrid);
      popup.appendChild(spdSection);

      // 3. Auto-start / Resume button slot
      const autoSection = document.createElement("div");
      autoSection.className = "si-loop-sep si-autostart-section";
      autoSection.style.display = "none";
      const autoLbl = document.createElement("div");
      autoLbl.className = "si-loop-lbl";
      autoLbl.textContent = "Auto-start / Resume";
      const autoSlot = document.createElement("div");
      autoSlot.className = "si-autostart-slot";
      autoSection.appendChild(autoLbl);
      autoSection.appendChild(autoSlot);
      popup.appendChild(autoSection);

      // 4. A-B Loop controls slot
      const abSection = document.createElement("div");
      abSection.className = "si-loop-sep si-ab-section";
      abSection.style.display = "none";
      const abLbl = document.createElement("div");
      abLbl.className = "si-loop-lbl";
      abLbl.textContent = "A-B Loop";
      const abRow = document.createElement("div");
      abRow.className = "si-loop-ab";
      abSection.appendChild(abLbl);
      abSection.appendChild(abRow);
      popup.appendChild(abSection);

      wrap.appendChild(popup);

      // Place cleanly on the left side right after the time display / volume panel
      // so it's always visible and never clipped on the right edge.
      const anchor =
        bar.querySelector(".vjs-remaining-time") ||
        bar.querySelector(".vjs-duration") ||
        bar.querySelector(".vjs-time-control") ||
        bar.querySelector(".vjs-volume-panel");
      if (anchor && anchor.parentElement === bar) anchor.after(wrap);
      else bar.insertBefore(wrap, bar.firstChild);
    }

    // Move Stash's .vjs-autostart-button (Auto-start / Resume) and .abLoopButton
    // controls from the bar into our popup.
    const autoSection = wrap.querySelector(".si-autostart-section");
    const autoSlot = wrap.querySelector(".si-autostart-slot");
    const abSection = wrap.querySelector(".si-ab-section");
    const abRow = wrap.querySelector(".si-loop-ab");
    Array.from(bar.children).forEach((el) => {
      if (el === wrap || !el.classList) return;
      if (autoSlot && el.classList.contains("vjs-autostart-button")) {
        autoSlot.appendChild(el);
      } else if (abRow && el.classList.contains("abLoopButton")) {
        abRow.appendChild(el);
      }
    });
    if (autoSection && autoSlot) autoSection.style.display = autoSlot.children.length ? "" : "none";
    if (abSection && abRow) abSection.style.display = abRow.children.length ? "" : "none";

    updateLoopMenuUI(wrap);
  }

  document.addEventListener("click", (e) => {
    document.querySelectorAll(`.${LOOP_MENU_CLASS}.is-open`).forEach((w) => {
      if (!w.contains(e.target)) w.classList.remove("is-open");
    });
  });

  // -- wiring -----------------------------------------------------------------

  function debounce(fn, ms) {
    let t;
    return (...a) => {
      clearTimeout(t);
      t = setTimeout(() => fn(...a), ms);
    };
  }

  // After navigating to a scene, give Stash a moment to render its
  // toolbar before deciding the fallback button is needed — otherwise it
  // would flash up and vanish again on every page load.
  const scheduleFallbackCheck = debounce(() => {
    if (!syncStashMenu()) placeFallbackButton();
  }, 2000);

  // Whenever the page changes: keep our items in Stash's menu (and drop the
  // fallback button once that menu shows up). Coalesced to at most one
  // check per 100ms, since this fires on every DOM change.
  let syncPending = false;
  new MutationObserver(() => {
    if (syncPending) return;
    syncPending = true;
    setTimeout(() => {
      syncPending = false;
      if (syncStashMenu()) removeAnyExistingButtons();
      try { syncRepeatButton(); } catch (e) { /* never throw into Stash */ }
    }, 100);
  }).observe(document.body, { childList: true, subtree: true });

  const onLocationChange = () => {
    removeAnyExistingButtons();
    if (!syncStashMenu()) scheduleFallbackCheck();
    try { syncRepeatButton(); } catch (e) { /* never throw into Stash */ }
  };
  if (window.PluginApi && window.PluginApi.Event && typeof window.PluginApi.Event.addEventListener === "function") {
    window.PluginApi.Event.addEventListener("stash:location", onLocationChange);
  }
  onLocationChange();
})();
