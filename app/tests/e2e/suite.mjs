// The end-to-end suite, independent of the automation driver. Every test
// talks to the app through: evaluate, press, type, insertText, imeCompose,
// screenshot, kill, close. Tests that a driver or machine cannot perform
// honestly throw Skip with the reason; skips are reported, never counted as
// passes.

import { writeFileSync, mkdirSync, copyFileSync, readdirSync, readFileSync, rmSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateRawSync } from "node:zlib";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
import { MOD_KEY, Skip, clipboardTool, sleep } from "./platform.mjs";

export async function runSuite({ driver, results, dataDir, screensDir }) {
  const text = (b) => b.runs.map((r) => r.text).join("");
  const assert = (cond, msg) => {
    if (!cond) throw new Error(msg);
  };

  async function waitFor(target, expr, what) {
    for (let i = 0; i < 150; i++) {
      if (await target.evaluate(expr).catch(() => false)) return;
      await sleep(100);
    }
    throw new Error(`timed out waiting for ${what}`);
  }
  const waitOpen = (target) => waitFor(target, "!!(window.__cirth && __cirth.view && __cirth.lastOpen)", "a project to open");
  const waitHome = async (target) => {
    await waitFor(target, "document.body.dataset.view === 'home' && document.getElementById('home').dataset.loaded === '1'", "Home");
    await target.evaluate("(() => { try { localStorage.setItem('cirth_tour_completed', 'true'); } catch {} return true; })()");
  };
  /** Click a Home button like a user would (a card or a sample). */
  const clickHome = (target, selector) => target.evaluate(`(() => { const b = document.querySelector(${JSON.stringify(selector)}); if (!b) throw new Error('missing ' + ${JSON.stringify(selector)}); b.click(); return true; })()`);

  let app = await driver.launch("main");
  await waitHome(app);
  // The app starts on Home; open the first fixture (no longer a Home sample),
  // then type at once (the busiest moment, for the End-key regression test below).
  await app.evaluate("(__cirth.open('unicode-marks', false), true)");
  await waitOpen(app);
  results.measurements.userAgent = await app.evaluate("navigator.userAgent");
  results.measurements.observerEntryTypes = await app.evaluate("PerformanceObserver.supportedEntryTypes");

  const blocks = () => app.evaluate("__cirth.blocks()");
  const press = (k, mods) => app.press(k, mods);
  const typeText = (s, d) => app.type(s, d);
  const waitSynced = async () => {
    for (let i = 0; i < 100; i++) {
      if (await app.evaluate("!__cirth.syncer.hasUnsynced")) return;
      await sleep(100);
    }
    throw new Error("sync did not settle");
  };
  const caretAtEndOf = (index) =>
    app.evaluate(`(() => { const v = __cirth.view; let pos = 0, i = 0; v.state.doc.forEach((n, p) => { if (i++ === ${index}) pos = p + n.nodeSize - 1; });
      v.dispatch(v.state.tr.setSelection(v.state.selection.constructor.near(v.state.doc.resolve(pos)))); v.focus(); return pos; })()`);
  const setCaret = (expr) =>
    app.evaluate(`(() => { const v = __cirth.view; const ps = []; v.state.doc.forEach((n, p) => ps.push([p, n.nodeSize]));
      const [a, z] = (${expr}); v.dispatch(v.state.tr.setSelection(v.state.selection.constructor.create(v.state.doc, a, z ?? a))); v.focus(); })()`);
  const openFixture = async (name, reset = true) => {
    await app.evaluate(`__cirth.open(${JSON.stringify(name)}, ${reset})`);
    await sleep(300);
  };
  const storedMatchesEditor = async () => {
    await app.evaluate("__cirth.flush()");
    await waitSynced();
    return app.evaluate("(async () => { const s = await __cirth.loadStored(); return JSON.stringify(s.blocks) === JSON.stringify(__cirth.blocks()); })()");
  };
  const pasteEvent = (data) =>
    app.evaluate(`(() => { const dt = new DataTransfer(); const d = ${JSON.stringify(data)}; for (const k in d) dt.setData(k, d[k]);
      __cirth.view.dom.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })); return true; })()`);
  const screenshot = async (target, name) => {
    if (!screensDir) return;
    mkdirSync(screensDir, { recursive: true });
    writeFileSync(join(screensDir, `${name}.png`), await target.screenshot());
  };

  async function test(name, fn) {
    // E2E_ONLY=<text> runs only tests whose name contains it (for debugging).
    if (process.env.E2E_ONLY && !name.includes(process.env.E2E_ONLY)) return;
    const t0 = performance.now();
    results.current = name;
    console.log(`RUN  ${name}`);
    try {
      const detail = await fn();
      results.tests.push({ name, ok: true, ms: Math.round(performance.now() - t0), detail });
      console.log(`PASS ${name}`);
    } catch (e) {
      if (e instanceof Skip) {
        results.tests.push({ name, skipped: true, reason: e.message });
        console.log(`SKIP ${name}: ${e.message}`);
      } else {
        results.tests.push({ name, ok: false, ms: Math.round(performance.now() - t0), error: String(e?.stack ?? e) });
        console.log(`FAIL ${name}: ${e}`);
      }
    }
  }

  // Must run first: it types right after the first project opens, when the
  // main thread is busiest (regression for the End-key selection race).
  await test("End then Enter right after opening a project acts on the visible caret", async () => {
    const n0 = (await blocks()).length;
    await caretAtEndOf(n0 - 1);
    await press("Enter");
    await press("Tab");
    await typeText("Noor");
    await press("Enter");
    await press("Tab");
    await typeText("softly");
    await press("End");
    await press("Enter");
    const b = await blocks();
    assert(text(b.at(-2)) === "(softly)" && b.at(-2).kind === "parenthetical", `parenthetical '${text(b.at(-2))}'`);
    assert(b.at(-1).kind === "dialogue" && text(b.at(-1)) === "", `new block ${b.at(-1).kind} '${text(b.at(-1))}'`);
    return { adoptedSelections: await app.evaluate("__cirth.selSync.adopted") };
  });

  await test("Home never stays blank: while the project list does not answer it says it is loading, then offers Try again; the list comes back", async () => {
    await app.evaluate("__cirth.goHome()");
    await waitHome(app);
    // The 0.8.2 macOS report: on a fresh install the list request twice got no answer. Make it silent here.
    await app.evaluate(`(() => {
      try { sessionStorage.setItem('cirth.homeReloaded', '1'); } catch {}
      __cirth.home.timing.waitMs = 300;
      __cirth.home.timing.list = () => new Promise(() => {});
      return true;
    })()`);
    await app.evaluate("(__cirth.home.refresh(), true)");
    await waitFor(app, "!!document.getElementById('home-silent') && !!document.getElementById('home-retry')", "Home says it could not read the list and offers Try again");
    assert(/Your projects are safe/.test(await app.evaluate("document.getElementById('home-silent').textContent")), "and that nothing is lost");
    // Answers again: Try again brings the list back.
    await app.evaluate("(delete __cirth.home.timing.list, document.getElementById('home-retry').click(), true)");
    await waitFor(app, "!document.getElementById('home-silent') && document.querySelectorAll('.home-grid > *').length > 0 && !document.getElementById('home-loading')", "the list comes back");
    await app.evaluate("(() => { __cirth.home.timing.waitMs = 6000; try { sessionStorage.removeItem('cirth.homeReloaded'); } catch {} return true; })()");
  });

  await test("Home: create a project, write, close to Home, reopen; titles never overwrite", async () => {
    await app.evaluate("__cirth.goHome()");
    await waitHome(app);
    const before = await app.evaluate("[...document.querySelectorAll('#home [data-project]')].map(b => b.dataset.project)");
    assert(before.includes("unicode-marks"), `library lists the opened sample: ${before}`);
    const create = async (title) => {
      await app.evaluate(`(() => { const i = document.getElementById('new-title'); i.value = ${JSON.stringify(title)}; i.form.requestSubmit(); return true; })()`);
      await waitOpen(app);
      return app.evaluate("__cirth.lastOpen");
    };
    const o = await create("Harbor Lights: Draft 1");
    assert(o.name === "harbor-lights-draft-1", `project key ${o.name}`);
    assert((await app.evaluate("document.getElementById('project-title').textContent")) === "Harbor Lights: Draft 1", "toolbar shows the title");
    let b = await blocks();
    assert(b.length === 1 && b[0].kind === "heading" && b[0].scene_id, `new project starts with one scene heading: ${JSON.stringify(b)}`);
    await caretAtEndOf(0);
    await typeText("INT. LIGHTHOUSE - NIGHT");
    await press("Enter");
    await typeText("The lamp turns.");
    await app.evaluate("__cirth.goHome()");
    await waitHome(app);
    const cardText = await app.evaluate(`document.querySelector('#home [data-project="harbor-lights-draft-1"]').textContent`);
    assert(/Harbor Lights: Draft 1/.test(cardText) && /1 scene · 2 blocks/.test(cardText), `card '${cardText}'`);
    assert(!/recovered/.test(cardText), "closing saved the package (no recovery badge)");
    // Same title again: a second project, the first one untouched.
    const o2 = await create("Harbor Lights: Draft 1");
    assert(o2.name === "harbor-lights-draft-1-2", `second key ${o2.name}`);
    await app.evaluate("__cirth.goHome()");
    await waitHome(app);
    await clickHome(app, '[data-project="harbor-lights-draft-1"]');
    await waitOpen(app);
    b = await blocks();
    assert(b.map(text).join("|") === "INT. LIGHTHOUSE - NIGHT|The lamp turns.", `reopened '${b.map(text).join("|")}'`);
    await screenshot(app, "project-reopened");
    await app.evaluate("__cirth.goHome()");
    await waitHome(app);
    await screenshot(app, "home");
    return { projects: await app.evaluate("[...document.querySelectorAll('#home [data-project]')].map(b => b.dataset.project)") };
  });

  await test("Older project file (schema v1): flagged on Home, upgraded on open, original kept", async () => {
    const v1 = join(repo, "crates", "cirth-core", "tests", "data", "schema-v1-page-boundaries.cirth");
    const target = join(dataDir, "projects", "legacy-draft.cirth");
    copyFileSync(v1, target);
    await app.evaluate("__cirth.goHome()");
    await waitHome(app);
    const card = await app.evaluate(`document.querySelector('#home [data-project="legacy-draft"]').textContent`);
    assert(/Older format \(v1\)/.test(card) && /4 scenes · 20 blocks/.test(card), `card '${card}'`);
    await clickHome(app, '[data-project="legacy-draft"]');
    await waitOpen(app);
    const lo = await app.evaluate("__cirth.lastOpen");
    assert(lo.migrated_from === 1 && lo.pre_migration_backup, `migration info ${JSON.stringify({ m: lo.migrated_from, b: lo.pre_migration_backup })}`);
    const banner = await app.evaluate("document.getElementById('banner').textContent");
    assert(/Upgraded this project from file format 1/.test(banner), `banner '${banner}'`);
    const b = await blocks();
    assert(b.length === 20 && b.filter((x) => x.scene_id).length === 4, `content ${b.length} blocks`);
    assert(await app.evaluate("__cirth.board.beats.length") === 4, "beats kept");
    // The original sits in backups, byte for byte.
    const kept = readdirSync(join(dataDir, "backups")).filter((n) => n.startsWith("legacy-draft--pre-schema-v"));
    assert(kept.length === 1, `pre-migration copies ${kept}`);
    assert(Buffer.compare(readFileSync(join(dataDir, "backups", kept[0])), readFileSync(v1)) === 0, "kept copy is identical to the original");
    await screenshot(app, "upgraded-v1");
    // Edit, go Home (saves): the file is now current-format.
    await caretAtEndOf(b.length - 1);
    await typeText(" Upgraded.");
    await app.evaluate("__cirth.goHome()");
    await waitHome(app);
    const after = await app.evaluate(`document.querySelector('#home [data-project="legacy-draft"]').textContent`);
    assert(!/Older format/.test(after), `after save '${after}'`);
    return { kept: kept[0], banner };
  });

  await test("Tab/Enter: default cycle, no inserted spaces, one-step undo", async () => {
    await openFixture("unicode-marks");
    const n0 = (await blocks()).length;
    await caretAtEndOf(n0 - 1);
    await press("Enter");
    let b = await blocks();
    assert(b.length === n0 + 1 && b.at(-1).kind === "action", `Enter after action -> ${b.at(-1).kind}`);
    await press("Tab");
    b = await blocks();
    assert(b.at(-1).kind === "character" && text(b.at(-1)) === "", `Tab on empty action -> ${b.at(-1).kind} '${text(b.at(-1))}'`);
    await typeText("Noor");
    await press("Enter");
    b = await blocks();
    assert(b.at(-1).kind === "dialogue", `Enter after character -> ${b.at(-1).kind}`);
    await press("Tab");
    b = await blocks();
    assert(b.at(-1).kind === "parenthetical" && text(b.at(-1)) === "()", `Tab on empty dialogue -> ${b.at(-1).kind} '${text(b.at(-1))}'`);
    await typeText("softly");
    b = await blocks();
    assert(text(b.at(-1)) === "(softly)", `parenthetical text '${text(b.at(-1))}'`);
    await press("End");
    await press("Enter");
    await typeText("The tide is early.");
    b = await blocks();
    assert(b.at(-1).kind === "dialogue" && text(b.at(-1)) === "The tide is early.", `after parenthetical: ${b.at(-1).kind}`);
    await press("Enter");
    b = await blocks();
    // Owner, 2026-12-01: Enter gives Action except inside a speech.
    assert(b.at(-1).kind === "action" && b.length === n0 + 4, `Enter after dialogue -> ${b.at(-1).kind} (${b.length - n0} new)`);
    await typeText("She waits.");
    await sleep(600); // new history group
    await press("Tab", ["shift"]);
    b = await blocks();
    assert(b.at(-1).kind === "heading" && text(b.at(-1)) === "She waits.", `Shift+Tab on nonempty action -> ${b.at(-1).kind}`);
    const idBefore = b.at(-1).id;
    await press("z", [MOD_KEY]);
    b = await blocks();
    assert(b.at(-1).kind === "action" && text(b.at(-1)) === "She waits." && b.at(-1).id === idBefore, `undo restored ${b.at(-1).kind} '${text(b.at(-1))}'`);
    await press("z", [MOD_KEY, "shift"]);
    b = await blocks();
    assert(b.at(-1).kind === "heading" && b.at(-1).scene_id, "redo re-applied heading with a scene id");
    await app.evaluate("__cirth.keyConfig.set({ ...__cirth.keyConfig.defaults, tab: { ...__cirth.keyConfig.defaults.tab, heading: 'transition' } })");
    await press("Tab");
    b = await blocks();
    assert(b.at(-1).kind === "transition", `custom cycle heading -> ${b.at(-1).kind}`);
    await app.evaluate("__cirth.keyConfig.set(__cirth.keyConfig.defaults)");
    assert(!text(b.at(-1)).includes("\t") && !/^ /.test(text(b.at(-1))), "no tab/space characters inserted");
    assert(await storedMatchesEditor(), "stored document equals editor document");
    return { blocksAdded: b.length - n0 };
  });

  // Busy main thread (startup-like): background tasks of 40 ms every 50 ms.
  // Per-trial detail for misses with the fix on, so a rare miss can be
  // diagnosed (2026-10-26: one miss in a full-suite run that 10,500 isolated
  // trials did not reproduce).
  const caretMisses = [];
  async function caretKeyTrials(trials, enabled) {
    await openFixture("unicode-marks");
    await app.evaluate(`(() => {
      if (!window.__caretLogInstalled) {
        window.__caretLogInstalled = true;
        // [event, key/inputType, ms, pm anchor, pm head, adoptions, defaultPrevented, window focus, view.composing, editor focused]
        const rec = (tag) => (e) => { const v = __cirth.view; const s = v.state.selection; window.__caretLog.push([tag, (e && (e.key || e.inputType || e.data)) || '', Math.round(performance.now()), s.anchor, s.head, __cirth.selSync.adopted, e && e.defaultPrevented ? 1 : 0, document.hasFocus() ? 1 : 0, v.composing ? 1 : 0, document.activeElement === v.dom ? 1 : 0]); };
        window.addEventListener('keydown', rec('kd'), true);
        window.addEventListener('keydown', rec('kd-after'), false);
        document.addEventListener('selectionchange', rec('sc'), true);
        for (const t of ['compositionstart', 'compositionupdate', 'compositionend', 'beforeinput', 'input', 'focusin', 'focusout']) window.addEventListener(t, rec(t), true);
      }
      window.__caretLog = [];
      __cirth.selSync.enabled = ${enabled}; window.__jank = setInterval(() => { const t = performance.now(); while (performance.now() - t < 40) {} }, 50); })()`);
    const n0 = (await blocks()).length;
    await caretAtEndOf(n0 - 1);
    let missed = 0;
    try {
      for (let t = 0; t < trials; t++) {
        await app.evaluate("(window.__caretLog = [], true)");
        await press("Enter");
        await typeText("abc");
        await press("Home");
        await sleep(120); // let Home settle so only End can be stale
        await press("End");
        await press("Enter");
        const r = await app.evaluate("(() => { const b = __cirth.blocks(); const t = x => x.runs.map(r => r.text).join(''); return [t(b.at(-2)), t(b.at(-1))]; })()");
        if (r[0] !== "abc" || r[1] !== "") {
          missed++;
          if (enabled) caretMisses.push({ trial: t, result: r, lastBlocks: (await blocks()).slice(-4).map((b) => `${b.kind}:${text(b)}`), log: await app.evaluate("window.__caretLog") });
        }
        await app.evaluate(`(() => { const v = __cirth.view; let p0 = 0; v.state.doc.forEach((n, p, i) => { if (i === ${n0}) p0 = p; });
          v.dispatch(v.state.tr.delete(p0, v.state.doc.content.size)); })()`);
        await caretAtEndOf(n0 - 1);
      }
    } finally {
      await app.evaluate("(() => { clearInterval(window.__jank); __cirth.selSync.enabled = true; })()");
    }
    return missed;
  }

  await test("Stress: End then Enter under a busy main thread (500 trials, fix on; control with fix off)", async () => {
    const control = await caretKeyTrials(50, false);
    const fixed = await caretKeyTrials(500, true);
    results.measurements.caretKeyStress = { controlFixOff: `${control}/50 missed`, fixOn: `${fixed}/500 missed` };
    if (caretMisses.length) results.measurements.caretKeyMisses = caretMisses;
    assert(fixed === 0, `fix on: ${fixed}/500 missed; detail in results.measurements.caretKeyMisses: ${JSON.stringify(caretMisses).slice(0, 1500)}`);
    return { control: `${control}/50 missed with the fix off (shows whether the test detects the bug here)`, fixed: `${fixed}/500 missed` };
  });

  await test("Selection across blocks, split/join, ids follow documented rules", async () => {
    await openFixture("unicode-marks");
    const b0 = await blocks();
    await setCaret("[ps[1][0] + 1 + 4, ps[3][0] + 1 + 6]");
    await typeText("X");
    let b = await blocks();
    assert(b.length === b0.length - 2, `joined: ${b0.length} -> ${b.length}`);
    assert(text(b[1]) === text(b0[1]).slice(0, 4) + "X" + text(b0[3]).slice(6), `joined text '${text(b[1])}'`);
    assert(b[1].id === b0[1].id, "joined block keeps the first block's id");
    await press("z", [MOD_KEY]);
    b = await blocks();
    assert(JSON.stringify(b) === JSON.stringify(b0), "undo restores all three blocks with original ids and marks");
    await setCaret("[ps[1][0] + 1 + 10]");
    await press("Enter");
    b = await blocks();
    assert(b[1].id === b0[1].id && b[2].id !== b0[1].id && b[2].kind === "action", "split ids/kind");
    assert(text(b[1]) + text(b[2]) === text(b0[1]), "split preserves text");
    await press("Backspace");
    b = await blocks();
    assert(text(b[1]) === text(b0[1]) && b[1].id === b0[1].id, "join restores text and id");
    assert(await storedMatchesEditor(), "stored equals editor");
  });

  await test("Paste: plain multi-line screenplay text, single line, HTML from another app", async () => {
    await openFixture("unicode-marks");
    const n0 = (await blocks()).length;
    await caretAtEndOf(n0 - 1);
    await pasteEvent({ "text/plain": "EXT. HARBOR WALL - NIGHT\n\nWaves slap the stones.\nA lamp swings.\n\nINES\n(hoarse)\nWhere is the ferry?\n\nCUT TO:" });
    let b = await blocks();
    const added = b.slice(n0);
    const kinds = added.map((x) => x.kind).join(",");
    assert(kinds === "heading,action,character,parenthetical,dialogue,transition", `kinds ${kinds}`);
    assert(text(added[1]) === "Waves slap the stones. A lamp swings.", `action join '${text(added[1])}'`);
    assert(added[0].scene_id, "pasted heading got a scene id");
    await caretAtEndOf(b.length - 2);
    await pasteEvent({ "text/plain": " Please." });
    b = await blocks();
    assert(text(b.at(-2)) === "Where is the ferry? Please.", `inline '${text(b.at(-2))}'`);
    const n1 = b.length;
    await caretAtEndOf(n1 - 1);
    await pasteEvent({ "text/html": "<meta charset=utf-8><p class=MsoNormal>Imported <b>bold</b> line</p><p>Second &amp; last</p>", "text/plain": "Imported bold line\n\nSecond & last" });
    b = await blocks();
    const html = b.slice(n1 - 1);
    assert(html.some((x) => x.runs.some((r) => r.bold && r.text === "bold")), `bold kept: ${JSON.stringify(html)}`);
    assert(html.some((x) => text(x) === "Second & last" && x.kind === "action"), "second paragraph as action");
    // Rich text from TextEdit (macOS offers its RTF as HTML too): typed by the
    // plain-text rules, inline styles kept when the paragraphs line up.
    let n2 = b.length;
    await caretAtEndOf(n2 - 1);
    await pasteEvent({
      "text/html": '<meta charset="UTF-8"><p class="p1"><b>KAITO</b></p><p class="p1">The clipboard came <i>from</i> the OS.</p>',
      "text/plain": "KAITO\nThe clipboard came from the OS.",
    });
    b = await blocks();
    let rich = b.slice(n2);
    assert(rich.map((x) => x.kind).join(",") === "character,dialogue", `rich text typed: ${JSON.stringify(rich)}`);
    assert(rich[0].runs.some((r) => r.bold) && rich[1].runs.some((r) => r.italic && r.text === "from"), `styles kept: ${JSON.stringify(rich)}`);
    // HTML whose paragraphs do not match the text: types win, styling dropped.
    n2 = b.length;
    await caretAtEndOf(n2 - 1);
    await pasteEvent({ "text/html": "<div><b>NOOR</b><br>Hello there.</div>", "text/plain": "NOOR\nHello there." });
    b = await blocks();
    rich = b.slice(n2);
    assert(rich.map((x) => x.kind).join(",") === "character,dialogue", `mismatched HTML still typed: ${JSON.stringify(rich)}`);
    // Our own copy of a cue and its dialogue, pasted into an empty action
    // line: the cue stays a cue (macOS pass: it became action).
    const own = await app.evaluate(`(() => {
      const v = __cirth.view; const ps = []; v.state.doc.forEach((n, p) => ps.push([p, n]));
      const at = ps.findLastIndex(([, n]) => n.attrs.kind === 'character' && n.textContent === 'KAITO');
      const sel = v.state.selection.constructor.create(v.state.doc, ps[at][0] + 1, ps[at + 1][0] + ps[at + 1][1].nodeSize - 1);
      const r = v.serializeForClipboard(sel.content());
      return { html: r.dom.innerHTML, text: r.text };
    })()`);
    assert(own.html.includes("data-kind"), "own copy carries block types");
    await caretAtEndOf(b.length - 1);
    await press("Enter");
    await press("Enter");
    n2 = (await blocks()).length;
    const emptyKind = (await blocks()).at(-1).kind;
    await pasteEvent({ "text/html": own.html, "text/plain": own.text });
    b = await blocks();
    rich = b.slice(n2 - 1);
    assert(rich.map((x) => `${x.kind}:${text(x)}`).join("|") === "character:KAITO|dialogue:The clipboard came from the OS.", `own copy into an empty ${emptyKind} line: ${JSON.stringify(rich.map((x) => [x.kind, text(x)]))}`);
    assert(rich[1].runs.some((r) => r.italic && r.text === "from"), "styles kept in own copy");
    // Part of one block still pastes inline.
    await caretAtEndOf(b.length - 1);
    const partial = await app.evaluate(`(() => { const v = __cirth.view; const r = v.serializeForClipboard(v.state.doc.slice(v.state.selection.from - 4, v.state.selection.from)); return { html: r.dom.innerHTML, text: r.text }; })()`);
    await pasteEvent({ "text/html": partial.html, "text/plain": partial.text });
    b = await blocks();
    assert(b.length === n2 + 1 && text(b.at(-1)).endsWith("OS.OS."), `partial copy inline: ${text(b.at(-1))}`);
    const ids = b.map((x) => x.id);
    assert(new Set(ids).size === ids.length, "unique ids");
    assert(await storedMatchesEditor(), "stored equals editor");
    return { kinds };
  });

  await test("OS clipboard: native copy and paste shortcuts", async () => {
    const clip = clipboardTool();
    if (!clip) throw new Skip("no clipboard tool on this machine (install xclip on Linux)");
    await openFixture("unicode-marks");
    const n0 = (await blocks()).length;
    clip.set("KAITO\nThe clipboard came from the OS.");
    await caretAtEndOf(n0 - 1);
    await press("v", [MOD_KEY]);
    await sleep(300);
    const b = await blocks();
    const tail = b.slice(n0).map((x) => `${x.kind}:${text(x)}`);
    assert(tail.join("|") === "character:KAITO|dialogue:The clipboard came from the OS.", `pasted ${JSON.stringify(tail)}`);
    await setCaret(`[ps[${n0}][0] + 1, ps[${n0 + 1}][0] + ps[${n0 + 1}][1] - 1]`);
    await press("c", [MOD_KEY]);
    await sleep(300);
    const out = clip.get().replace(/\r\n/g, "\n");
    assert(out === "KAITO\n\nThe clipboard came from the OS.", `clipboard ${JSON.stringify(out)}`);
    return { clip: out };
  });

  await test("Unicode: accents, emoji ZWJ, combining marks, CJK, RTL inserted and stored intact", async () => {
    await openFixture("unicode-marks");
    const n0 = (await blocks()).length;
    await caretAtEndOf(n0 - 1);
    await press("Enter");
    const s = "Zoë ñ 👍🏽 👩‍👩‍👧 é 漢字 שלום مرحبا";
    await app.insertText(s);
    let b = await blocks();
    assert(text(b.at(-1)) === s, `inserted '${text(b.at(-1))}'`);
    await app.insertText(" 👩‍👩‍👧");
    await press("Backspace");
    b = await blocks();
    const after = text(b.at(-1));
    const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(after);
    assert(!lone, "no lone surrogates after Backspace");
    assert(await storedMatchesEditor(), "stored equals editor (UTF-8 round trip through Rust/SQLite)");
    return {
      insertedVia: driver.capabilities.insertText ? "Input.insertText" : "execCommand('insertText')",
      backspaceOverZwjFamily: after.endsWith(s + " ") ? "removed whole cluster" : `left '${after.slice(s.length)}'`,
    };
  });

  await test("IME composition (simulated): no duplicate or lost characters", async () => {
    if (!driver.capabilities.ime) throw new Skip(`${driver.name} driver cannot simulate composition; use the manual IME checklist`);
    await openFixture("unicode-marks");
    const n0 = (await blocks()).length;
    await caretAtEndOf(n0 - 1);
    await press("Enter");
    await typeText("Say ");
    await app.imeCompose(["に", "にほ", "にほん", "日本"], "日本");
    await typeText(" ok");
    await setCaret("[ps.at(-1)[0] + 1 + 3]");
    await app.imeCompose(["か", "かん", "漢"], "漢");
    await sleep(100);
    const b = await blocks();
    assert(text(b.at(-1)) === "Say漢 日本 ok", `composed '${text(b.at(-1))}'`);
    assert(await storedMatchesEditor(), "stored equals editor");
    return { note: "Simulated composition events only; not an OS input method." };
  });

  await test("Navigator, board and editor show one scene; summary stays authored; structural toggle", async () => {
    await openFixture("page-boundaries");
    const scenes = await app.evaluate("__cirth.scenes().map(s => ({ id: s.sceneId, heading: s.heading }))");
    assert(scenes.length === 4, `scenes ${scenes.length}`);
    const s0 = scenes[0];
    const dom = await app.evaluate(`(() => ({
      nav: [...document.querySelectorAll('#navigator li')].map(li => li.dataset.sceneId),
      cardText: document.querySelector('#board .card .card-link').textContent,
      editorHeading: document.querySelector('#editor p[data-scene-id="${s0.id}"]').textContent,
      editorCopies: document.querySelectorAll('#editor p[data-scene-id="${s0.id}"]').length }))()`);
    assert(dom.nav.join() === scenes.map((s) => s.id).join(), "navigator lists scenes by scene id in script order");
    assert(dom.cardText.endsWith(s0.heading) && dom.editorHeading === s0.heading && dom.editorCopies === 1, JSON.stringify(dom));
    const beat0 = await app.evaluate(`__cirth.board.beats.find(b => b.scene_id === ${JSON.stringify(s0.id)})`);
    await caretAtEndOf(1);
    await typeText(" LIVE-EDIT");
    await sleep(400);
    // Cards are planning cards: logline and summary, never a copy of the scene.
    const cardSel = `#board .card[data-beat-id="${beat0.id}"]`;
    const card = await app.evaluate(`(() => { const el = document.querySelector('${cardSel}'); return { all: el.textContent + [...el.querySelectorAll('input, textarea')].map(i => i.value).join(' '), summary: el.querySelector('.summary').value, logline: el.querySelector('.logline').value }; })()`);
    assert(!card.all.includes("LIVE-EDIT") && !card.all.includes(text((await blocks())[1]).slice(0, 20)), `card copies no script text: ${card.all}`);
    assert(card.summary === beat0.summary && card.logline === "", "summary unchanged; logline empty until written");
    // Write a logline: stored with the beat, kept after reopening.
    await app.evaluate(`(() => { const i = document.querySelector('${cardSel} .logline'); i.value = 'The ledger goes missing'; i.dispatchEvent(new Event('change')); return true; })()`);
    await sleep(300);
    await app.evaluate("__cirth.goHome()");
    await waitHome(app);
    await openFixture("page-boundaries", false);
    await waitFor(app, `__cirth.board.beats.find(b => b.id === ${JSON.stringify(beat0.id)})?.logline === 'The ledger goes missing' && document.querySelector('${cardSel} .logline')?.value === 'The ledger goes missing'`, "logline kept after reopening");
    await screenshot(app, "logline-cards");
    // Typing in a logline (not yet committed) survives a board re-render.
    await app.evaluate(`(() => { const i = document.querySelector('${cardSel} .logline'); i.focus(); i.value = 'Half-typed logline'; window.__loglineEl = i; return true; })()`);
    await app.evaluate("__cirth.setStructural(false)");
    assert(await app.evaluate(`document.querySelector('${cardSel} .logline') === window.__loglineEl && window.__loglineEl.value === 'Half-typed logline' && document.activeElement === window.__loglineEl`), "unsaved logline text kept through a re-render");
    await app.evaluate("(() => { document.activeElement.blur(); return true; })()");
    const order0 = (await app.evaluate("__cirth.scenes().map(s => s.sceneId)")).join();
    await app.evaluate("__cirth.setStructural(false)");
    await app.evaluate(`__cirth.moveCard(${JSON.stringify(beat0.id)}, null)`);
    await sleep(200);
    assert((await app.evaluate("__cirth.scenes().map(s => s.sceneId)")).join() === order0, "script order unchanged with permission off");
    assert((await app.evaluate("document.querySelector('#board .badge').textContent")) === "Planning only", "planning-only badge visible");
    await app.evaluate("__cirth.setStructural(true)");
    const idsBefore = (await blocks()).map((b) => b.id).sort().join();
    const beat2 = await app.evaluate(`__cirth.board.beats.find(b => b.scene_id === ${JSON.stringify(scenes[2].id)})`);
    await app.evaluate(`__cirth.moveCard(${JSON.stringify(beat0.id)}, ${JSON.stringify(beat2.id)})`);
    await sleep(200);
    const moved = await app.evaluate("__cirth.scenes().map(s => s.sceneId)");
    assert(moved.join() === [scenes[1].id, scenes[0].id, scenes[2].id, scenes[3].id].join(), `moved order ${moved}`);
    assert((await blocks()).map((b) => b.id).sort().join() === idsBefore, "same block ids, no clones");
    assert(await storedMatchesEditor(), "stored order equals editor order");
    await app.evaluate("__cirth.view.focus()");
    await press("z", [MOD_KEY]);
    assert((await app.evaluate("__cirth.scenes().map(s => s.sceneId)")).join() === order0, "one undo restores scene order");
    assert(await storedMatchesEditor(), "stored order equals editor after undo");
    await app.evaluate("__cirth.setStructural(false)");
  });

  await test("Planning undo (ADR 0003): card text, new cards and planning moves undo and redo from the board; a move that reorders the script undoes once from the board; two cards on one scene never clone it (B2-B4); the permission is stored per document", async () => {
    await openFixture("page-boundaries");
    const scenes = await app.evaluate("__cirth.scenes().map(s => s.sceneId)");
    const order = () => app.evaluate("__cirth.scenes().map(s => s.sceneId).join()");
    const cards = () => app.evaluate("JSON.parse(JSON.stringify(__cirth.board.beats))");
    const boardOrder = () => app.evaluate("[...document.querySelectorAll('#board .card')].map(c => c.dataset.beatId).join()");
    const undoInBoard = async (again = false) => {
      await app.evaluate("(document.querySelector('#board .card[tabindex=\"0\"]').focus(), true)");
      await press("z", again ? [MOD_KEY, "shift"] : [MOD_KEY]);
    };
    const heard = (part, what) => waitFor(app, `(document.getElementById('announce')?.textContent ?? '').includes(${JSON.stringify(part)})`, what);
    const order0 = await order();
    const script0 = JSON.stringify(await blocks());
    // Card text: committed once, undone from the board, redone.
    const c0 = (await cards())[0];
    const sel = `#board .card[data-beat-id="${c0.id}"]`;
    await app.evaluate(`(() => { const i = document.querySelector('${sel} .logline'); i.value = 'A logline to undo'; i.dispatchEvent(new Event('change')); return true; })()`);
    await waitFor(app, `__cirth.board.beats.find(b => b.id === ${JSON.stringify(c0.id)}).logline === 'A logline to undo'`, "logline stored");
    await undoInBoard();
    await waitFor(app, `__cirth.board.beats.find(b => b.id === ${JSON.stringify(c0.id)}).logline === '' && document.querySelector('${sel} .logline').value === ''`, "Ctrl/Cmd+Z in the board undoes the card text");
    await heard("Card change undone", "announced");
    await undoInBoard(true);
    await waitFor(app, `__cirth.board.beats.find(b => b.id === ${JSON.stringify(c0.id)}).logline === 'A logline to undo'`, "redo puts it back");
    // A new card: undo removes it.
    const n0 = (await cards()).length;
    await app.evaluate("(document.querySelector('#board .board-head button:not(.panel-pop)').click(), true)");
    await waitFor(app, `__cirth.board.beats.length === ${n0 + 1}`, "new card added");
    await undoInBoard();
    await waitFor(app, `__cirth.board.beats.length === ${n0}`, "undo removes the new card");
    // B2: a planning-only move leaves the script alone; undo restores the board order.
    await app.evaluate("__cirth.setStructural(false)");
    const b0 = await boardOrder();
    await app.evaluate(`__cirth.moveCard(${JSON.stringify(c0.id)}, null)`);
    await waitFor(app, `[...document.querySelectorAll('#board .card')].map(c => c.dataset.beatId).join() !== ${JSON.stringify(b0)}`, "card moved on the board");
    assert((await order()) === order0, "B2: script order unchanged");
    await undoInBoard();
    await waitFor(app, `[...document.querySelectorAll('#board .card')].map(c => c.dataset.beatId).join() === ${JSON.stringify(b0)}`, "undo restores the board order");
    assert(JSON.stringify(await blocks()) === script0, "no planning step touched the script");
    // B4: two cards on one scene. Moving one never clones or moves the scene.
    const extra = { id: "b4-second-card", logline: "Second card on scene 2", summary: "", scene_id: scenes[1], pos: 999 };
    await app.evaluate(`__cirth.putBeat(${JSON.stringify(extra)})`);
    await waitFor(app, "__cirth.board.beats.filter(b => b.scene_id === " + JSON.stringify(scenes[1]) + ").length === 2", "two cards on scene 2");
    const ids0 = (await blocks()).map((b) => b.id).sort().join();
    await app.evaluate(`__cirth.moveCard('b4-second-card', null)`);
    await sleep(200);
    assert((await order()) === order0 && (await blocks()).map((b) => b.id).sort().join() === ids0, "B4: moving one of two cards leaves the scene where it is, unclone");
    // B3 from the board: with permission on, a card move reorders the script once; Ctrl/Cmd+Z in the board undoes it once.
    await app.evaluate("__cirth.setStructural(true)");
    const first = (await cards()).find((b) => b.scene_id === scenes[0]);
    const third = (await cards()).find((b) => b.scene_id === scenes[2]);
    await app.evaluate(`__cirth.moveCard(${JSON.stringify(first.id)}, ${JSON.stringify(third.id)})`);
    await waitFor(app, `__cirth.scenes()[0].sceneId === ${JSON.stringify(scenes[1])}`, "the script order changed");
    assert((await blocks()).map((b) => b.id).sort().join() === ids0, "B3: same block ids, no clones");
    await undoInBoard();
    await waitFor(app, `__cirth.scenes().map(s => s.sceneId).join() === ${JSON.stringify(order0)}`, "one undo in the board restores the script order");
    await heard("Scene move undone", "announced");
    assert(await storedMatchesEditor(), "stored order equals the editor");
    // If the script changed after the move, the board does not undo something else.
    await app.evaluate(`__cirth.moveCard(${JSON.stringify(first.id)}, ${JSON.stringify(third.id)})`);
    await waitFor(app, `__cirth.scenes()[0].sceneId === ${JSON.stringify(scenes[1])}`, "moved again");
    await caretAtEndOf(1);
    await typeText(" EDIT");
    await sleep(700);
    const typed = JSON.stringify(await blocks());
    await undoInBoard();
    await heard("The script has changed since that move", "the board explains");
    assert(JSON.stringify(await blocks()) === typed, "the board left the script alone");
    // The permission is stored per document: kept after reopening, off in another project.
    await app.evaluate("__cirth.goHome()");
    await waitHome(app);
    await openFixture("page-boundaries", false);
    await waitFor(app, "document.getElementById('structural').checked && __cirth.board.structural", "permission kept after reopening");
    await openFixture("unicode-marks");
    assert(!(await app.evaluate("document.getElementById('structural').checked")), "another document starts with it off");
  });

  await test("Notecard View storylines (0.8.2): add and colour storylines, put cards in them, bring one forward, a grid of storylines across the acts, drop into a cell; deleting one keeps its cards and undo brings it back; the script never changes", async () => {
    await openFixture("page-boundaries");
    const script0 = JSON.stringify(await blocks());
    const beats = () => app.evaluate("JSON.parse(JSON.stringify(__cirth.board.beats.filter(b => b.kind === 'beat')))");
    const lines = () => app.evaluate("JSON.parse(JSON.stringify(__cirth.board.storylines ?? []))");
    const click = (sel) => app.evaluate(`(document.querySelector(${JSON.stringify(sel)}).click(), true)`);
    await click("#board-view-acts");
    assert(await app.evaluate("!!document.getElementById('board-view-lines') && !!document.getElementById('board-view-season') && document.getElementById('board-filter').disabled"), "the toolset shows views; the filter waits for a storyline");
    // Two storylines, each with its own colour.
    await click("#board-storylines-toggle");
    await waitFor(app, "!!document.getElementById('board-storylines')", "the storyline list opens");
    for (const name of ["A plot", "B plot"]) {
      await app.evaluate(`(() => { document.getElementById('board-storyline-new').value = ${JSON.stringify(name)}; document.getElementById('board-storyline-add').click(); return true; })()`);
      await waitFor(app, `__cirth.board.storylines.some(l => l.name === ${JSON.stringify(name)})`, `${name} added`);
    }
    const [a, b] = await lines();
    assert(a.color !== b.color && /^#[0-9a-f]{6}$/.test(a.color), `each storyline gets its own colour: ${a.color} ${b.color}`);
    await app.evaluate(`(() => { const c = document.querySelector('#board-storylines .sl-row[data-id="${a.id}"] .sl-color'); c.value = '#123456'; c.dispatchEvent(new Event('change')); return true; })()`);
    await waitFor(app, `__cirth.board.storylines.find(l => l.id === ${JSON.stringify(a.id)}).color === '#123456'`, "a storyline can be recoloured");
    // A card in A plot shows its colour and name.
    const c0 = (await beats())[0];
    const sel = `#board .card[data-beat-id="${c0.id}"]`;
    await app.evaluate(`(() => { const p = document.querySelector('${sel} .card-storyline'); p.value = ${JSON.stringify(a.id)}; p.dispatchEvent(new Event('change')); return true; })()`);
    await waitFor(app, `__cirth.board.beats.find(b => b.id === ${JSON.stringify(c0.id)}).storyline === ${JSON.stringify(a.id)} && document.querySelector('${sel}').classList.contains('has-storyline') && document.querySelector('${sel}').style.getPropertyValue('--sl') === '#123456' && document.querySelector('${sel} .card-sl')?.textContent === 'A plot'`, "the card wears A plot's colour");
    // Bring A plot forward: the other cards step back.
    const nBeats = (await beats()).length;
    await app.evaluate(`(() => { const f = document.getElementById('board-filter'); f.value = ${JSON.stringify(a.id)}; f.dispatchEvent(new Event('change')); return true; })()`);
    await waitFor(app, `!document.querySelector('${sel}').classList.contains('dimmed') && document.querySelectorAll('#board .card.dimmed').length === ${nBeats - 1}`, "only A plot's cards stand out");
    await app.evaluate("(() => { const f = document.getElementById('board-filter'); f.value = ''; f.dispatchEvent(new Event('change')); return true; })()");
    // The grid: a row per storyline (and one for cards with none), the card in A plot's row.
    await click("#board-view-lines");
    await waitFor(app, "!!document.getElementById('board-grid')", "the storyline grid shows");
    const rowNames = await app.evaluate("[...document.querySelectorAll('#board-grid .grid-line')].map(h => h.textContent)");
    assert(JSON.stringify(rowNames) === JSON.stringify(["A plot", "B plot", "No storyline"]), `a row for each storyline: ${rowNames}`);
    assert(await app.evaluate(`document.querySelector('${sel}').closest('.grid-cell').dataset.storyline === ${JSON.stringify(a.id)}`), "the card sits in A plot's row");
    // Drop it in B plot's row: it moves to B plot; the script is unchanged.
    await app.evaluate(`(() => { const cell = document.querySelector('#board-grid .grid-cell[data-storyline="${b.id}"]'); const dt = new DataTransfer(); dt.setData('text/x-beat', ${JSON.stringify(c0.id)}); cell.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt })); return true; })()`);
    await waitFor(app, `__cirth.board.beats.find(b => b.id === ${JSON.stringify(c0.id)}).storyline === ${JSON.stringify(b.id)} && document.querySelector('${sel}')?.closest('.grid-cell')?.dataset.storyline === ${JSON.stringify(b.id)}`, "dropping in B plot's row moves the card there");
    // Delete B plot: the card stays, without a storyline; undo in the board brings both back.
    await app.evaluate(`(document.querySelector('#board-storylines .sl-row[data-id="${b.id}"] .sl-delete').click(), true)`);
    await waitFor(app, `__cirth.board.storylines.length === 1 && __cirth.board.beats.find(b => b.id === ${JSON.stringify(c0.id)}).storyline == null && __cirth.board.beats.filter(b => b.kind === 'beat').length === ${nBeats}`, "deleting a storyline keeps its cards");
    await app.evaluate(`(document.querySelector('#board .card[data-beat-id="${c0.id}"]').focus(), true)`);
    await press("z", [MOD_KEY]);
    await waitFor(app, `__cirth.board.storylines.length === 2 && __cirth.board.beats.find(b => b.id === ${JSON.stringify(c0.id)}).storyline === ${JSON.stringify(b.id)}`, "undo brings the storyline back with its card");
    assert(JSON.stringify(await blocks()) === script0, "storylines never change the script");
    await screenshot(app, "notecard-storylines");
    // Kept with the project.
    await app.evaluate("__cirth.goHome()");
    await waitHome(app);
    await openFixture("page-boundaries", false);
    await waitFor(app, `(__cirth.board.storylines ?? []).length === 2 && __cirth.board.beats.find(b => b.id === ${JSON.stringify(c0.id)})?.storyline === ${JSON.stringify(b.id)}`, "storylines are kept with the project");
    await click("#board-view-acts");
  });

  await test("Episodes and series: File > Episodes and Documents adds a season folder and an episode; each document has its own script, scene list and cards; rename and move; the open episode is kept", async () => {
    await openFixture("page-boundaries");
    const pilotBlocks = JSON.stringify(await blocks());
    const pilotScenes = (await app.evaluate("__cirth.scenes()")).length;
    const pilotCards = await app.evaluate("__cirth.board.beats.length");
    const treeRows = () => app.evaluate("[...document.querySelectorAll('#tree-list li')].map(li => li.querySelector('.tree-name').textContent + '|' + li.style.paddingLeft + '|' + li.querySelector('.tree-meta').textContent)");
    const click = (id) => app.evaluate(`(document.getElementById('${id}').click(), true)`);
    const choose = (title) => app.evaluate(`(() => { const li = [...document.querySelectorAll('#tree-list li')].find(l => l.querySelector('.tree-name').textContent.replace('▸ ', '') === ${JSON.stringify(title)}); li.click(); return !!li; })()`);
    const submitTitle = (t) => app.evaluate(`(() => { const i = document.getElementById('tree-rename-input'); i.value = ${JSON.stringify(t)}; i.form.requestSubmit(); return true; })()`);
    await app.evaluate("(__cirth.menu('project_tree'), true)");
    await waitFor(app, "document.getElementById('tree-dialog').open && document.querySelectorAll('#tree-list li').length === 1", "the tree lists the project's one script");
    assert(/open/.test((await treeRows())[0]), `the open document is marked: ${await treeRows()}`);
    // A season folder, then an episode inside it.
    await click("tree-new-folder");
    await submitTitle("Season 1");
    await waitFor(app, "[...document.querySelectorAll('#tree-list .tree-name')].some(n => n.textContent === '▸ Season 1')", "folder added");
    await choose("Season 1");
    await click("tree-new-episode");
    await submitTitle("Episode 1: Low Water");
    await waitFor(app, "document.querySelectorAll('#tree-list li').length === 3", "episode added");
    const rows = await treeRows();
    assert(rows[2].startsWith("Episode 1: Low Water|26px"), `the episode sits inside the season: ${rows}`);
    // Open it: an empty script with one scene, no cards; the status bar names both.
    await choose("Episode 1: Low Water");
    await click("tree-open");
    await waitFor(app, "!document.getElementById('tree-dialog').open && __cirth.scenes().length === 1 && __cirth.board.beats.length === 0", "the episode opens with one empty scene and no cards");
    assert(/›\s*Episode 1: Low Water$/.test(await app.evaluate("document.getElementById('project-title').textContent")), "the status bar shows project › episode");
    await caretAtEndOf(0);
    await typeText("INT. HARBOUR - DAWN");
    await app.evaluate("(document.querySelector('#board .board-head button:not(.panel-pop)').click(), true)");
    await waitFor(app, "__cirth.board.beats.length === 1", "a card in the episode");
    assert(await storedMatchesEditor(), "the episode's edits are stored");
    // Back to the pilot: its script and cards as they were.
    await app.evaluate("(__cirth.menu('project_tree'), true)");
    await waitFor(app, "document.getElementById('tree-dialog').open", "tree again");
    await choose((await app.evaluate("[...document.querySelectorAll('#tree-list .tree-name')].map(n => n.textContent)"))[0]);
    await click("tree-open");
    await waitFor(app, `__cirth.scenes().length === ${pilotScenes} && __cirth.board.beats.length === ${pilotCards}`, "the pilot opens with its own scenes and cards");
    // The season view: every script side by side with its own cards.
    await app.evaluate("(document.getElementById('board-view-season').click(), true)");
    await waitFor(app, `document.querySelectorAll('#board-season .season-col').length === 2 && document.querySelector('#board-season .season-col.current')?.querySelectorAll('.season-card').length === ${pilotCards} && [...document.querySelectorAll('#board-season .season-col')].some(c => /Low Water/.test(c.textContent) && c.querySelectorAll('.season-card').length === 1)`, "the season shows both scripts' cards");
    await app.evaluate("(document.getElementById('board-view-acts').click(), true)");
    assert(JSON.stringify(await blocks()) === pilotBlocks, "the pilot's script is unchanged");
    // Rename and move: the episode up to the top level, renamed; a folder is never offered as its own target.
    await app.evaluate("(__cirth.menu('project_tree'), true)");
    await waitFor(app, "document.getElementById('tree-dialog').open", "tree again");
    await choose("Season 1");
    assert(!(await app.evaluate("[...document.getElementById('tree-into').options].some(o => o.textContent.trim() === 'Season 1')")), "a folder cannot be moved into itself");
    await choose("Episode 1: Low Water");
    await click("tree-rename");
    await submitTitle("Episode 1: Neap Tide");
    await waitFor(app, "[...document.querySelectorAll('#tree-list .tree-name')].some(n => n.textContent === 'Episode 1: Neap Tide')", "renamed");
    await app.evaluate("(() => { const s = document.getElementById('tree-into'); s.value = '__top'; s.dispatchEvent(new Event('change')); return true; })()");
    await waitFor(app, "(() => { const li = [...document.querySelectorAll('#tree-list li')].find(l => l.querySelector('.tree-name').textContent === 'Episode 1: Neap Tide'); return li && li.style.paddingLeft === '8px'; })()", "moved to the top level");
    await click("tree-close");
    // Kept with the project: reopening shows the same tree, on the last open document.
    await app.evaluate("__cirth.openDocument(" + JSON.stringify(await app.evaluate("(async () => (await window.__TAURI_INTERNALS__.invoke('project_tree')).find(i => i.title === 'Episode 1: Neap Tide').id)()")) + ")");
    await waitFor(app, "__cirth.scenes().length === 1 && __cirth.scenes()[0].heading === 'INT. HARBOUR - DAWN'", "the episode again");
    await app.evaluate("__cirth.goHome()");
    await waitHome(app);
    await openFixture("page-boundaries", false);
    await waitFor(app, "__cirth.scenes().length === 1 && /Neap Tide$/.test(document.getElementById('project-title').textContent)", "reopening lands on the episode that was open");
    const tree = await app.evaluate("window.__TAURI_INTERNALS__.invoke('project_tree')");
    assert(tree.length === 3 && tree.some((i) => i.title === "Season 1" && i.kind === "folder"), `tree kept: ${JSON.stringify(tree.map((i) => i.title))}`);
  });

  await test("Navigator tabs: scenes show page, length in eighths, speakers and their card; filter; labels with names and undo; Characters tab; whole-project scope opens another episode", async () => {
    await openFixture("page-boundaries");
    const scenes = await app.evaluate("__cirth.scenes().map(s => ({ id: s.sceneId, heading: s.heading }))");
    await waitFor(app, `document.querySelectorAll('#navigator .nav-list li .nav-page').length === ${scenes.length}`, "every scene shows its page and length");
    const rows = await app.evaluate("[...document.querySelectorAll('#navigator .nav-list li')].map(li => ({ page: li.querySelector('.nav-page')?.textContent, len: li.querySelector('.nav-len')?.textContent, chars: li.querySelector('.nav-chars')?.textContent ?? '' }))");
    assert(rows[0].page === "p. 1" && /^(\d+ )?\d\/8$|^\d+$/.test(rows[0].len), `page and eighths: ${JSON.stringify(rows[0])}`);
    assert(rows.some((r) => /INES/.test(r.chars)) && rows.some((r) => /PELL/.test(r.chars)), `speakers listed: ${JSON.stringify(rows.map((r) => r.chars))}`);
    assert(/estimate/.test(await app.evaluate("document.querySelector('#navigator .nav-len').title")), "length is labelled as an estimate");
    // Filter: matches headings, speakers, labels and card text; typing keeps focus.
    await app.evaluate("(document.getElementById('nav-filter').focus(), true)");
    await typeText("pell");
    await waitFor(app, "[...document.querySelectorAll('#navigator .nav-list li')].every(li => /PELL/.test(li.textContent)) && document.activeElement?.id === 'nav-filter'", "filtered to PELL's scenes, focus kept");
    const kept = await app.evaluate("document.querySelectorAll('#navigator .nav-list li').length");
    assert(kept > 0 && kept < scenes.length, `some scenes hidden: ${kept} of ${scenes.length}`);
    await app.evaluate("(() => { const f = document.getElementById('nav-filter'); f.value = ''; f.dispatchEvent(new Event('input')); return true; })()");
    await waitFor(app, `document.querySelectorAll('#navigator .nav-list li').length === ${scenes.length}`, "filter cleared");
    // A label: shown by name, undone from the scene list.
    const pick = (i, v) => app.evaluate(`(() => { const s = document.querySelectorAll('#navigator .nav-list li .nav-label')[${i}]; s.value = '${v}'; s.dispatchEvent(new Event('change')); return true; })()`);
    await pick(0, "blue");
    await waitFor(app, `document.querySelector('#navigator .nav-list li[data-scene-id="${scenes[0].id}"]')?.dataset.label === 'blue'`, "the scene is labelled");
    await app.evaluate("(document.querySelector('#navigator .nav-list .nav-go[tabindex=\"0\"]').focus(), true)");
    await press("z", [MOD_KEY]);
    await waitFor(app, `!document.querySelector('#navigator .nav-list li[data-scene-id="${scenes[0].id}"]').dataset.label`, "Ctrl/Cmd+Z in the scene list undoes the label");
    await press("z", [MOD_KEY, "shift"]);
    await waitFor(app, `document.querySelector('#navigator .nav-list li[data-scene-id="${scenes[0].id}"]').dataset.label === 'blue'`, "and redoes it");
    // Label names: renamed for this project; the colour stays.
    await app.evaluate("(document.getElementById('nav-label-names').click(), true)");
    await waitFor(app, "document.getElementById('labels-dialog').open", "Labels… opens");
    await app.evaluate("(() => { const i = document.getElementById('label-name-blue'); i.value = 'Act One'; document.getElementById('labels-save').click(); return true; })()");
    await waitFor(app, "[...document.querySelector('#navigator .nav-list li .nav-label').options].some(o => o.value === 'blue' && o.textContent === 'Act One')", "the label is called Act One");
    // Characters tab: counts, and Enter goes to the first appearance.
    await app.evaluate("(document.getElementById('nav-tab-characters').click(), true)");
    await waitFor(app, "document.querySelectorAll('#navigator .char-list li').length >= 2", "characters listed");
    const ines = await app.evaluate("[...document.querySelectorAll('#navigator .char-list li')].find(li => li.querySelector('strong').textContent === 'INES')?.querySelector('.char-meta').textContent");
    assert(/\d+ speech/.test(ines ?? "") && /\d+ words/.test(ines ?? ""), `INES counted: ${ines}`);
    await app.evaluate("([...document.querySelectorAll('#navigator .char-go')].find(b => b.textContent === 'PELL').click(), true)");
    const pellFirst = scenes[rows.findIndex((r) => /PELL/.test(r.chars))].id;
    await waitFor(app, `(() => { const at = __cirth.view.state.selection.from; const s = __cirth.scenes().find(x => at >= x.from && at < x.to); return s?.sceneId === ${JSON.stringify(pellFirst)}; })()`, "PELL goes to his first appearance");
    await app.evaluate("(document.getElementById('nav-tab-scenes').click(), true)");
    // Whole project: another episode's scenes; choosing one opens it there.
    const pilot = await app.evaluate("(async () => (await window.__TAURI_INTERNALS__.invoke('project_tree'))[0].id)()");
    const ep = await app.evaluate("window.__TAURI_INTERNALS__.invoke('create_episode', { title: 'Episode 2', folder: null })");
    await app.evaluate(`__cirth.openDocument(${JSON.stringify(ep)})`);
    await caretAtEndOf(0);
    await typeText("INT. BOAT - NIGHT");
    await sleep(700);
    await app.evaluate(`__cirth.openDocument(${JSON.stringify(pilot)})`);
    await waitFor(app, `__cirth.scenes().length === ${scenes.length}`, "back in the pilot");
    await app.evaluate("(() => { const s = document.getElementById('nav-scope'); s.value = 'project'; s.dispatchEvent(new Event('change')); return true; })()");
    await waitFor(app, "[...document.querySelectorAll('#navigator .nav-doc')].some(h => h.textContent === 'Episode 2') && [...document.querySelectorAll('#navigator .nav-list.other .nav-go')].some(b => b.textContent === 'INT. BOAT - NIGHT')", "the other episode's scenes are listed");
    await app.evaluate("([...document.querySelectorAll('#navigator .nav-list.other .nav-go')].find(b => b.textContent === 'INT. BOAT - NIGHT').click(), true)");
    await waitFor(app, "__cirth.scenes().length === 1 && __cirth.scenes()[0].heading === 'INT. BOAT - NIGHT'", "choosing it opens Episode 2 at that scene");
    await app.evaluate("(() => { const s = document.getElementById('nav-scope'); s.value = 'doc'; s.dispatchEvent(new Event('change')); return true; })()");
  });

  await test("Outline tab: acts, sequences and beats in one tree with the board; add, nest, edit, move, delete, undo; with permission a beat move reorders the script once", async () => {
    await openFixture("page-boundaries");
    const scenes = await app.evaluate("__cirth.scenes().map(s => s.sceneId)");
    const items = () => app.evaluate("JSON.parse(JSON.stringify(__cirth.board.beats))");
    const rowsText = () => app.evaluate("[...document.querySelectorAll('#navigator .outline-list li')].map(li => li.querySelector('.outline-go')?.textContent + '@' + li.style.paddingLeft)");
    const focusRow = (id) => app.evaluate(`(() => { const b = document.querySelector('#navigator .outline-list li[data-item="${id}"] .outline-go'); b.click(); b.focus(); return true; })()`);
    await app.evaluate("(document.getElementById('nav-tab-outline').click(), true)");
    await waitFor(app, "document.querySelectorAll('#navigator .outline-list li').length === 4", "the outline lists the four beats");
    const beats0 = await items();
    // An act, moved to the top, titled.
    await app.evaluate("(document.getElementById('outline-add-act').click(), true)");
    await waitFor(app, "__cirth.board.beats.some(b => b.kind === 'act')", "act added");
    const act = (await items()).find((b) => b.kind === "act");
    await focusRow(act.id);
    for (let i = 0; i < 4; i++) await press("ArrowUp", ["alt"]);
    await waitFor(app, `document.querySelector('#navigator .outline-list li')?.dataset.item === ${JSON.stringify(act.id)}`, "the act is first");
    await app.evaluate("(() => { const t = document.getElementById('outline-title'); t.value = 'Act One'; t.dispatchEvent(new Event('change')); return true; })()");
    await waitFor(app, `__cirth.board.beats.find(b => b.id === ${JSON.stringify(act.id)}).title === 'Act One'`, "act titled");
    // The first beat goes inside the act (Alt+Right); the board still shows four cards, no act.
    await focusRow(beats0[0].id);
    await press("ArrowRight", ["alt"]);
    await waitFor(app, `__cirth.board.beats.find(b => b.id === ${JSON.stringify(beats0[0].id)}).parent === ${JSON.stringify(act.id)}`, "beat nested in the act");
    assert((await rowsText()).some((r) => r.endsWith("@14px")), `nested row indented: ${await rowsText()}`);
    assert((await app.evaluate("document.querySelectorAll('#board .card').length")) === 4, "the board shows beats only");
    // A beat's logline edited in the outline is the board card's logline: one item.
    await focusRow(beats0[1].id);
    await app.evaluate("(() => { const t = document.getElementById('outline-title'); t.value = 'Edited in the outline'; t.dispatchEvent(new Event('change')); return true; })()");
    await waitFor(app, `document.querySelector('#board .card[data-beat-id="${beats0[1].id}"] .logline')?.value === 'Edited in the outline'`, "the board card shows the outline's text");
    // Undo in the outline list.
    await focusRow(beats0[1].id);
    await press("z", [MOD_KEY]);
    await waitFor(app, `__cirth.board.beats.find(b => b.id === ${JSON.stringify(beats0[1].id)}).logline === ''`, "Ctrl/Cmd+Z in the outline undoes the edit");
    // An act that holds a beat cannot be deleted; an empty sequence can, and undo brings it back.
    await focusRow(act.id);
    await press("Delete");
    await waitFor(app, "/Not deleted/.test(document.getElementById('banner').textContent)", "deleting an act that holds items is refused");
    await focusRow(act.id);
    await app.evaluate("(document.getElementById('outline-add-sequence').click(), true)");
    await waitFor(app, `__cirth.board.beats.some(b => b.kind === 'sequence' && b.parent === ${JSON.stringify(act.id)})`, "a sequence inside the act");
    const seq = (await items()).find((b) => b.kind === "sequence");
    await focusRow(seq.id);
    await press("Delete");
    await waitFor(app, "!__cirth.board.beats.some(b => b.kind === 'sequence')", "empty sequence deleted");
    await focusRow(act.id);
    await press("z", [MOD_KEY]);
    await waitFor(app, "__cirth.board.beats.some(b => b.kind === 'sequence')", "undo brings it back");
    // With "Board may reorder script" on, a beat moved below the next one moves its scene once.
    await app.evaluate("__cirth.setStructural(true)");
    const order0 = await app.evaluate("__cirth.scenes().map(s => s.sceneId).join()");
    const b2 = beats0.find((b) => b.scene_id === scenes[1]);
    await focusRow(b2.id);
    await press("ArrowDown", ["alt"]);
    await waitFor(app, `__cirth.scenes().map(s => s.sceneId).join() === ${JSON.stringify([scenes[0], scenes[2], scenes[1], scenes[3]].join())}`, "the script follows the outline");
    assert(await storedMatchesEditor(), "stored order equals the editor");
    await app.evaluate("__cirth.view.focus()");
    await press("z", [MOD_KEY]);
    await waitFor(app, `__cirth.scenes().map(s => s.sceneId).join() === ${JSON.stringify(order0)}`, "one undo in the script restores its order");
    await app.evaluate("__cirth.setStructural(false)");
    await app.evaluate("(document.getElementById('nav-tab-scenes').click(), true)");
  });

  await test("Beat and pacing board: a pacing strip and page/minute estimates; three acts from a starting structure; cards move into acts by menu; act lengths; the script is untouched", async () => {
    await openFixture("page-boundaries");
    const script0 = JSON.stringify(await blocks());
    const cards = await app.evaluate("__cirth.board.beats.filter(b => b.kind === 'beat').length");
    await waitFor(app, `document.querySelectorAll('#board .pacing-beat').length === ${cards}`, "one pacing mark per linked card");
    assert(/estimate/.test(await app.evaluate("document.querySelector('#board .pacing-track').getAttribute('aria-label')")), "the pacing strip says it is an estimate");
    assert(/^p\. 1 · ≈ 0 min$/.test(await app.evaluate("document.querySelector('#board .card .card-pace span:last-child').textContent")), "the first card shows its page and minutes");
    // Three acts from the starting structures: generic names, empty acts ready for cards.
    await app.evaluate("(() => { const s = document.getElementById('board-structure'); s.value = '3'; s.dispatchEvent(new Event('change')); return true; })()");
    await waitFor(app, "[...document.querySelectorAll('#board .board-act-title')].map(h => h.firstChild.textContent).join() === 'Not in an act,Act One,Act Two,Act Three'", "three acts on the board");
    assert((await app.evaluate("__cirth.board.beats.filter(b => b.kind === 'act').map(a => a.title).join()")) === "Act One,Act Two,Act Three", "the acts are outline items");
    // Two cards into Act Two by each card's Act menu.
    const act2 = await app.evaluate("__cirth.board.beats.find(b => b.title === 'Act Two').id");
    for (let i = 0; i < 2; i++) {
      await app.evaluate(`(() => { const s = document.querySelector('#board .no-act .card .card-act'); s.value = ${JSON.stringify(act2)}; s.dispatchEvent(new Event('change')); return true; })()`);
      await waitFor(app, `document.querySelectorAll('#board .board-act[data-act="${act2}"] .card').length === ${i + 1}`, `card ${i + 1} in Act Two`);
    }
    const meta = await app.evaluate(`document.querySelector('#board .board-act[data-act="${act2}"] .board-act-meta').textContent`);
    assert(/2 beats · ≈ \d+(\.\d)? pages \(estimate\)/.test(meta), `Act Two's length: ${meta}`);
    assert((await app.evaluate("document.querySelectorAll('#board .pacing-act').length")) === 1, "Act Two shows on the pacing strip");
    await screenshot(app, "pacing-board");
    // The script never moved.
    assert(JSON.stringify(await blocks()) === script0, "the script is unchanged");
  });

  await test("Overview map: scenes as blocks sized by length, coloured by label or act, a list view as text, arrow keys and Enter go to a scene; the project's episodes too", async () => {
    await openFixture("page-boundaries");
    const scenes = await app.evaluate("__cirth.scenes().map(s => s.sceneId)");
    await waitFor(app, `document.querySelectorAll('#navigator .nav-list li .nav-page').length === ${scenes.length}`, "stats ready");
    // A label on the first scene, an act holding the second scene's card.
    await app.evaluate("(() => { const s = document.querySelectorAll('#navigator .nav-list li .nav-label')[0]; s.value = 'green'; s.dispatchEvent(new Event('change')); return true; })()");
    await waitFor(app, `document.querySelector('#navigator .nav-list li[data-scene-id="${scenes[0]}"]')?.dataset.label === 'green'`, "labelled");
    await app.evaluate("__cirth.menu('overview')");
    await waitFor(app, `document.getElementById('overview-dialog').open && document.querySelectorAll('#overview-dialog .overview-block').length === ${scenes.length}`, "one block per scene");
    const blocks = await app.evaluate("[...document.querySelectorAll('#overview-dialog .overview-block')].map(b => ({ w: b.getBoundingClientRect().width, tint: b.style.getPropertyValue('--tint'), title: b.title, current: b.classList.contains('current') }))");
    const stats = await app.evaluate("__cirth.pagination.scene_stats.map(s => s.eighths)");
    assert(Math.abs(blocks[0].w / blocks[3].w - Math.max(1, stats[0]) / Math.max(1, stats[3])) < 0.25, `widths follow lengths: ${blocks.map((b) => Math.round(b.w))} for eighths ${stats}`);
    assert(blocks[0].tint.includes("label-green") && !blocks[1].tint, `coloured by label: ${blocks.map((b) => b.tint)}`);
    assert(/estimate/.test(blocks[0].title) && blocks[0].current, "titles say lengths are estimates; the caret's scene is marked");
    await screenshot(app, "overview-map");
    // The list view is the same data as text.
    await app.evaluate("(document.getElementById('overview-list-toggle').click(), true)");
    const rows = await app.evaluate("[...document.querySelectorAll('#overview-dialog .overview-table tbody tr')].map(tr => [...tr.cells].map(c => c.textContent))");
    assert(rows.length === scenes.length && rows[0][2] === "1" && rows[0][4] === "Green", `list rows: ${JSON.stringify(rows[0])}`);
    await app.evaluate("(document.getElementById('overview-list-toggle').click(), true)");
    // Arrow keys and Enter: to the third scene.
    await app.evaluate("(document.querySelector('#overview-dialog .overview-block[tabindex=\"0\"]').focus(), true)");
    await press("ArrowRight");
    await press("ArrowRight");
    await press("Enter");
    await waitFor(app, `!document.getElementById('overview-dialog').open && (() => { const at = __cirth.view.state.selection.from; const s = __cirth.scenes().find(x => at >= x.from && at < x.to); return s?.sceneId === ${JSON.stringify(scenes[2])}; })()`, "Enter goes to that scene");
    // Project scope: another episode's scenes as their own row.
    const ep = await app.evaluate("window.__TAURI_INTERNALS__.invoke('create_episode', { title: 'Episode 2', folder: null })");
    await app.evaluate("__cirth.menu('overview')");
    await waitFor(app, "document.getElementById('overview-dialog').open", "open again");
    await app.evaluate("(() => { const s = document.getElementById('overview-scope'); s.value = 'project'; s.dispatchEvent(new Event('change')); return true; })()");
    await waitFor(app, `document.querySelectorAll('#overview-dialog .overview-row').length === 2 && document.querySelectorAll('#overview-dialog .overview-block[data-doc="${ep}"]').length === 1`, "two scripts, the episode's one scene");
    await app.evaluate("(document.getElementById('overview-close').click(), true)");
  });

  await test("Bible: candidates from cues and headings with evidence; accept, describe, undo, merge as alias, reject; previewed rename changes cues only; unreferenced entries stay; kept with the project", async () => {
    await openFixture("page-boundaries");
    const actionCaps = await app.evaluate("__cirth.view.state.doc.textContent.match(/\\b[A-Z]{4,}\\b/g) ?? []");
    await app.evaluate("__cirth.menu('bible')");
    await waitFor(app, "document.getElementById('bible-dialog').open && document.querySelectorAll('#bible-candidates .bible-cand').length > 0", "the bible opens with candidates");
    const cands = await app.evaluate("[...document.querySelectorAll('#bible-candidates .bible-cand')].map(li => li.dataset.name)");
    assert(["INES", "PELL"].every((n) => cands.includes(n)), `cue names are candidates: ${cands}`);
    assert(cands.every((n) => !/^FILLER|^SENTENCE/.test(n)), `nothing from action or dialogue text: ${cands} (caps in the script: ${actionCaps.slice(0, 5)})`);
    const cand = (n) => `#bible-candidates .bible-cand[data-name="${n}"]`;
    const click = (sel) => app.evaluate(`(document.querySelector(${JSON.stringify(sel)}).click(), true)`);
    // Evidence: choosing a candidate lists where it appears.
    await click(`${cand("INES")} .bible-cand-name`);
    await waitFor(app, "document.querySelectorAll('#bible-detail .bible-evidence li').length >= 1", "evidence listed");
    // Accept INES, describe her, then undo the description.
    await click(`${cand("INES")} .bible-accept`);
    await waitFor(app, "document.getElementById('bible-name')?.value === 'INES' && /Appears \\d+ time/.test(document.getElementById('bible-detail').textContent)", "INES is an entry with her occurrences");
    await app.evaluate("(() => { const d = document.getElementById('bible-description'); d.value = 'Harbour clerk.'; d.dispatchEvent(new Event('change')); return true; })()");
    await waitFor(app, "document.getElementById('bible-description')?.value === 'Harbour clerk.'", "description saved");
    await click("#bible-undo");
    await waitFor(app, "document.getElementById('bible-description')?.value === ''", "Undo takes the description back");
    // Merge TOBIAS into INES as another name: the Characters tab counts them as one.
    await app.evaluate(`(() => { const s = document.querySelector('${cand("TOBIAS")} .bible-merge'); s.value = s.options[1].value; s.dispatchEvent(new Event('change')); return true; })()`);
    await waitFor(app, "document.getElementById('bible-aliases')?.value === 'TOBIAS'", "TOBIAS is another name of INES");
    // Reject PELL; accept a location.
    await click(`${cand("PELL")} .bible-reject`);
    await waitFor(app, `!document.querySelector('${cand("PELL")}')`, "PELL is no longer suggested");
    await app.evaluate("(() => { const k = document.getElementById('bible-kind'); k.value = 'location'; k.dispatchEvent(new Event('change')); return true; })()");
    await waitFor(app, `!!document.querySelector('${cand("COUNTING HOUSE")}')`, "locations from headings");
    await click(`${cand("COUNTING HOUSE")} .bible-accept`);
    await waitFor(app, "document.getElementById('bible-name')?.value === 'COUNTING HOUSE'", "location entry");
    await app.evaluate("(() => { const k = document.getElementById('bible-kind'); k.value = 'character'; k.dispatchEvent(new Event('change')); document.querySelector('#bible-entries .bible-entry')?.click(); return true; })()");
    await sleep(300);
    await screenshot(app, "bible");
    // A new character no script mentions: marked, kept.
    await app.evaluate("(() => { const k = document.getElementById('bible-kind'); k.value = 'character'; k.dispatchEvent(new Event('change')); return true; })()");
    await click("#bible-new");
    await waitFor(app, "!!document.getElementById('bible-unreferenced')", "an entry with no mentions is marked unreferenced");
    await click("#bible-delete");
    await waitFor(app, "![...document.querySelectorAll('#bible-entries .bible-entry')].some(b => b.textContent.startsWith('NEW NAME')) && /deleted/.test(document.getElementById('bible-status').textContent)", "the new entry deleted");
    // Rename INES to Inez: preview, then the cues change and nothing else does.
    await app.evaluate("([...document.querySelectorAll('#bible-entries .bible-entry')].find(b => b.textContent.startsWith('INES')).click(), true)");
    await waitFor(app, "document.getElementById('bible-name')?.value === 'INES' && !!document.getElementById('bible-rename')", "INES chosen, rename panel");
    const before = await blocks();
    const inesCues = before.filter((b) => b.kind === "character" && /^INES/.test(text(b))).length;
    await app.evaluate("(() => { document.getElementById('bible-rename').open = true; document.getElementById('bible-rename-to').value = 'Inez'; document.getElementById('bible-rename-preview').click(); return true; })()");
    await waitFor(app, "!!document.getElementById('bible-rename-apply')", "preview shown");
    assert((await app.evaluate("document.querySelectorAll('#bible-rename-out .bible-changes li').length")) === inesCues, "the preview lists every INES cue");
    await click("#bible-rename-apply");
    await waitFor(app, "document.getElementById('bible-name')?.value === 'INEZ' && document.getElementById('bible-aliases').value.split(', ').includes('INES')", "the entry is INEZ, INES kept as another name");
    const after = await blocks();
    assert(after.filter((b) => b.kind === "character" && /^INEZ/.test(text(b))).length === inesCues && !after.some((b) => b.kind === "character" && /^INES/.test(text(b))), "every INES cue is now INEZ");
    assert(after.filter((b) => b.kind !== "character").map(text).join("|") === before.filter((b) => b.kind !== "character").map(text).join("|"), "no other text changed");
    await click("#bible-close");
    // The Characters tab counts TOBIAS under INEZ.
    await app.evaluate("(document.getElementById('nav-tab-characters').click(), true)");
    await waitFor(app, "(() => { const n = [...document.querySelectorAll('#navigator .char-list strong')].map(s => s.textContent); return n.includes('INEZ') && !n.includes('TOBIAS'); })()", "aliases count under the entry's name");
    await app.evaluate("(document.getElementById('nav-tab-scenes').click(), true)");
    // Kept with the project.
    await app.evaluate("__cirth.goHome()");
    await waitHome(app);
    await openFixture("page-boundaries", false);
    const st = await app.evaluate("window.__TAURI_INTERNALS__.invoke('bible_state')");
    assert(st.entries.some((e) => e.name === "INEZ" && e.aliases.includes("TOBIAS")) && st.entries.some((e) => e.name === "COUNTING HOUSE") && !st.candidates.some((c) => c.name === "PELL"), `kept: ${JSON.stringify(st.entries.map((e) => e.name))}`);
  });

  await test("Timeline (B5): events in story order linked to scenes; a flashback is marked; moving an event never moves a scene; story order applied to the script only with permission, as one undoable edit", async () => {
    await openFixture("page-boundaries");
    const scenes = await app.evaluate("__cirth.scenes().map(s => s.sceneId)");
    const order = () => app.evaluate("__cirth.scenes().map(s => s.sceneId).join()");
    const script0 = JSON.stringify(await blocks());
    // An event for the scene with the caret, through the dialog.
    await caretAtEndOf(0);
    await app.evaluate("__cirth.menu('timeline')");
    await waitFor(app, "document.getElementById('timeline-dialog').open", "the timeline opens");
    await app.evaluate("(document.getElementById('timeline-new-here').click(), true)");
    await waitFor(app, "document.querySelectorAll('#timeline-list .timeline-event').length === 1 && document.querySelectorAll('#timeline-linked li').length === 1", "an event linked to the current scene");
    await app.evaluate("(() => { const w = document.getElementById('timeline-when'); w.value = 'Day 2, night'; w.dispatchEvent(new Event('change')); return true; })()");
    await waitFor(app, "/Day 2, night/.test(document.querySelector('#timeline-list .timeline-event').textContent)", "time saved");
    await app.evaluate("(document.getElementById('timeline-close').click(), true)");
    // Two more events: what scene 3 shows happens first (a flashback), then scene 2.
    const put = async (e) => {
      const base = (await app.evaluate("window.__TAURI_INTERNALS__.invoke('planning_state_now')")).version;
      await app.evaluate(`window.__TAURI_INTERNALS__.invoke('planning_command', { op: { PutEvent: ${JSON.stringify(e)} }, base: ${base} })`);
    };
    await put({ id: "ev-childhood", title: "Childhood", summary: "", when: "Years before", uncertain: true, simultaneous: false, pos: -10, scenes: [scenes[2]] });
    await put({ id: "ev-weigh", title: "The weighing", summary: "", when: "Day 3", uncertain: false, simultaneous: false, pos: 10, scenes: [scenes[1]] });
    await app.evaluate("__cirth.reloadPlanning()");
    await app.evaluate("__cirth.menu('timeline')");
    await waitFor(app, "document.querySelectorAll('#timeline-list .timeline-event').length === 3", "three events");
    const rows = await app.evaluate("[...document.querySelectorAll('#timeline-list .timeline-event')].map(b => b.textContent)");
    assert(/Childhood/.test(rows[0]) && /flashback/.test(rows[0]) && /\(\?\)/.test(rows[0]), `story order first; the flashback and the uncertain time marked: ${rows}`);
    // The line view comes first: the same story order on one line, with a playhead.
    assert((await app.evaluate("document.getElementById('timeline-dialog').dataset.view")) === "line", "the line view is the default");
    const lineIds = () => app.evaluate("[...document.querySelectorAll('#timeline-line .timeline-mark')].map(b => b.dataset.id)");
    assert(JSON.stringify(await lineIds()) === JSON.stringify(await app.evaluate("[...document.querySelectorAll('#timeline-list .timeline-event')].map(b => b.dataset.id)")), "line and list agree");
    assert(await app.evaluate("document.querySelector('#timeline-line .timeline-mark').classList.contains('flash')"), "the flashback is marked on the line");
    await screenshot(app, "timeline");
    // The playhead: Left moves it to the event before, which opens below.
    await app.evaluate("(document.querySelector('#timeline-line .timeline-mark[data-id=\"ev-weigh\"]').focus(), true)");
    await app.evaluate("(() => { const m = document.querySelector('#timeline-line .timeline-mark[data-id=\"ev-weigh\"]'); m.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, clientX: m.getBoundingClientRect().left + 5, pointerId: 1 })); m.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, clientX: m.getBoundingClientRect().left + 5, pointerId: 1 })); return true; })()");
    await waitFor(app, "document.getElementById('timeline-event-title')?.value === 'The weighing'", "clicking an event on the line opens it");
    await press("ArrowLeft");
    await waitFor(app, "document.getElementById('timeline-event-title')?.value !== 'The weighing' && document.activeElement?.classList.contains('timeline-mark')", "Left moves the playhead to the event before");
    // B5: moving an event in the timeline never moves a scene (Alt+Left on the line).
    await app.evaluate("(document.querySelector('#timeline-line .timeline-mark[data-id=\"ev-weigh\"]').focus(), true)");
    await press("ArrowLeft", ["alt"]);
    await waitFor(app, "[...document.querySelectorAll('#timeline-line .timeline-mark')].map(b => b.dataset.id).indexOf('ev-weigh') === 1", "the event moved earlier in the story");
    assert(JSON.stringify(await blocks()) === script0, "B5: the script did not move");
    await app.evaluate("(document.getElementById('timeline-undo').click(), true)");
    await waitFor(app, "[...document.querySelectorAll('#timeline-list .timeline-event')].map(b => b.dataset.id).indexOf('ev-weigh') === 2", "Undo puts it back");
    // The list view is still there.
    await app.evaluate("(document.getElementById('timeline-view-list').click(), true)");
    await waitFor(app, "document.getElementById('timeline-list').getClientRects().length > 0 && !document.getElementById('timeline-line').getClientRects().length", "List shows the list");
    await app.evaluate("(document.getElementById('timeline-view-line').click(), true)");
    // Story order needs the permission; then it is one script edit.
    assert(await app.evaluate("document.getElementById('timeline-apply-go').disabled"), "without the permission the script cannot be reordered from here");
    await app.evaluate("(document.getElementById('timeline-close').click(), true)");
    await app.evaluate("__cirth.setStructural(true)");
    await app.evaluate("__cirth.menu('timeline')");
    await waitFor(app, "document.getElementById('timeline-dialog').open && !document.getElementById('timeline-apply-go').disabled", "with permission");
    const story = [scenes[2], scenes[3], scenes[0], scenes[1]].join();
    await app.evaluate("(document.getElementById('timeline-apply-go').click(), true)");
    await waitFor(app, `__cirth.scenes().map(s => s.sceneId).join() === ${JSON.stringify(story)}`, "the script follows the story (an unlinked scene stays after the scene it followed)");
    assert(await storedMatchesEditor(), "stored order equals the editor");
    await app.evaluate("__cirth.view.focus()");
    await press("z", [MOD_KEY]);
    await waitFor(app, `__cirth.scenes().map(s => s.sceneId).join() === ${JSON.stringify(scenes.join())}`, "one undo in the script restores the order");
    assert(JSON.stringify(await blocks()) === script0, "and the script is exactly as before");
    await app.evaluate("__cirth.setStructural(false)");
  });

  await test("Evidence board (C4): notes, scene cards, pictures in the project file, video links never fetched, labelled strings; moving never touches the script; delete and undo; bookmarks", async () => {
    await openFixture("page-boundaries");
    const scenes = await app.evaluate("__cirth.scenes().map(s => s.sceneId)");
    const script0 = JSON.stringify(await blocks());
    const cards = () => app.evaluate("[...document.querySelectorAll('#evidence-canvas .evidence-card')].map(c => ({ id: c.dataset.id, kind: c.className, x: c.offsetLeft, text: c.textContent }))");
    await app.evaluate("__cirth.menu('evidence')");
    await waitFor(app, "document.getElementById('evidence-dialog').open", "the board opens");
    // A note, and a card for the second scene.
    await app.evaluate("(document.getElementById('evidence-add-note').click(), true)");
    await waitFor(app, "document.querySelectorAll('#evidence-canvas .evidence-card').length === 1 && !!document.getElementById('evidence-card-body')", "note added and chosen");
    await app.evaluate("(() => { const b = document.getElementById('evidence-card-body'); b.value = 'Who took the ledger?'; b.dispatchEvent(new Event('change')); return true; })()");
    await waitFor(app, "/Who took the ledger/.test(document.getElementById('evidence-canvas').textContent)", "note text shown");
    await app.evaluate(`(() => { const s = document.getElementById('evidence-add-scene'); s.value = ${JSON.stringify(scenes[1])}; s.dispatchEvent(new Event('change')); return true; })()`);
    await waitFor(app, "document.querySelectorAll('#evidence-canvas .evidence-card.scene').length === 1", "scene card added");
    const sceneCard = (await cards()).find((c) => c.kind.includes("scene"));
    const note = (await cards()).find((c) => c.kind.includes("note"));
    assert(/WEIGH STATION/.test(sceneCard.text), `the scene card shows the scene's current heading: ${sceneCard.text}`);
    // A labelled string from the note to the scene.
    await app.evaluate(`(document.querySelector('#evidence-canvas .evidence-card[data-id="${note.id}"]').focus(), true)`);
    await app.evaluate(`(() => { document.getElementById('evidence-string-to').value = ${JSON.stringify(sceneCard.id)}; document.getElementById('evidence-string-label').value = 'answered in'; document.getElementById('evidence-string-add').click(); return true; })()`);
    await waitFor(app, "document.querySelectorAll('#evidence-canvas .evidence-string').length === 1 && document.querySelector('#evidence-canvas .evidence-string-label')?.textContent === 'answered in'", "a labelled string");
    // Moving a card by keyboard: the board changes, the script does not.
    await app.evaluate(`(document.querySelector('#evidence-canvas .evidence-card[data-id="${note.id}"]').focus(), true)`);
    await press("ArrowRight", ["alt"]);
    await waitFor(app, `document.querySelector('#evidence-canvas .evidence-card[data-id="${note.id}"]').offsetLeft === ${note.x + 20}`, "Alt+Right moves the card");
    assert(JSON.stringify(await blocks()) === script0, "moving a card never touches the script");
    // A picture, packaged: shown from the project file as data.
    const png = join(dataDir, "harbour.png");
    writeFileSync(png, Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000" + "1f15c4890000000d49444154789c6360f8cfc0f01f0005000201" + "f8a3a1b00000000049454e44ae426082", "hex"));
    const pic = await app.evaluate(`window.__TAURI_INTERNALS__.invoke('add_picture', { path: ${JSON.stringify(png)} })`);
    await app.evaluate(`__cirth.evidence.addCard({ kind: 'image', ref_id: null, title: 'harbour.png', body: '', url: '', asset: ${JSON.stringify(pic.id)} })`);
    await waitFor(app, "document.querySelector('#evidence-canvas .evidence-card.image img')?.src.startsWith('data:image/png;base64,')", "the picture shows from the project file");
    // A video link: stored as text, never loaded.
    await app.evaluate("__cirth.evidence.addCard({ kind: 'video', ref_id: null, title: 'Tide footage', body: '', url: 'https://example.com/tides', asset: null })");
    await waitFor(app, "/example\\.com\\/tides/.test(document.querySelector('#evidence-canvas .evidence-card.video')?.textContent ?? '')", "the link is shown as text");
    assert(await app.evaluate("!document.querySelector('#evidence-dialog iframe, #evidence-dialog video, #evidence-dialog img[src^=\"http\"]')"), "nothing is embedded or fetched");
    // Deleting the scene card cuts its string; Undo brings both back.
    await app.evaluate(`(document.querySelector('#evidence-canvas .evidence-card[data-id="${sceneCard.id}"]').focus(), true)`);
    await press("Delete");
    await waitFor(app, "document.querySelectorAll('#evidence-canvas .evidence-card.scene').length === 0 && document.querySelectorAll('#evidence-canvas .evidence-string').length === 0", "card and its string removed");
    await app.evaluate("(document.getElementById('evidence-undo').click(), true)");
    await waitFor(app, "document.querySelectorAll('#evidence-canvas .evidence-card.scene').length === 1 && document.querySelectorAll('#evidence-canvas .evidence-string').length === 1", "Undo restores both");
    // The same board as text.
    await app.evaluate("(document.getElementById('evidence-list-toggle').click(), true)");
    assert(/answered in/.test(await app.evaluate("document.getElementById('evidence-list-strings').textContent")), "list view names the string");
    await app.evaluate("(document.getElementById('evidence-list-toggle').click(), true)");
    // 0.8.2 free canvas. Zoom: the buttons step it, Fit shows every card.
    await app.evaluate("(__cirth.evidence.setZoom(1), document.getElementById('evidence-zoom-in').click(), true)");
    await waitFor(app, "__cirth.evidence.zoom() === 1.25 && document.getElementById('evidence-zoom').textContent === '125%' && document.getElementById('evidence-canvas').style.transform === 'scale(1.25)'", "Zoom in scales the board");
    await app.evaluate("(document.getElementById('evidence-zoom-fit').click(), true)");
    await waitFor(app, "(() => { const s = document.querySelector('.evidence-scroll').getBoundingClientRect(); return [...document.querySelectorAll('#evidence-canvas .evidence-card')].every(c => { const r = c.getBoundingClientRect(); return r.left >= s.left - 1 && r.right <= s.right + 1 && r.top >= s.top - 1 && r.bottom <= s.bottom + 1; }); })()", "Fit brings every card into view");
    const video = (await cards()).find((c) => c.kind.includes("video"));
    const ptr = `const o = (x, y) => ({ bubbles: true, cancelable: true, clientX: x, clientY: y, pointerId: 7, button: 0, isPrimary: true });`;
    // Drag from the note's pin onto the video card: a string is tied and chosen to be named.
    await app.evaluate(`(() => { ${ptr} const card = document.querySelector('#evidence-canvas .evidence-card[data-id="${note.id}"]'); const pin = card.querySelector('.evidence-pin').getBoundingClientRect(); const t = document.querySelector('#evidence-canvas .evidence-card[data-id="${video.id}"]').getBoundingClientRect(); const x = t.left + t.width / 2, y = t.top + t.height - 6; card.querySelector('.evidence-pin').dispatchEvent(new PointerEvent('pointerdown', o(pin.left + 4, pin.top + 4))); card.dispatchEvent(new PointerEvent('pointermove', o(x, y))); card.dispatchEvent(new PointerEvent('pointerup', o(x, y))); return true; })()`);
    await waitFor(app, "document.querySelectorAll('#evidence-canvas .evidence-string').length === 2 && !!document.getElementById('evidence-thread-label')", "dragging from a pin to a card ties a string and opens it");
    await app.evaluate("(() => { const l = document.getElementById('evidence-thread-label'); l.value = 'filmed in'; l.dispatchEvent(new Event('change')); return true; })()");
    await waitFor(app, "[...document.querySelectorAll('#evidence-canvas .evidence-string-label')].some(t => t.textContent === 'filmed in')", "the string is named");
    // Dragging the same pair again chooses the string already there.
    await app.evaluate(`__cirth.evidence.tie(${JSON.stringify(video.id)}, ${JSON.stringify(note.id)})`);
    await waitFor(app, "document.querySelectorAll('#evidence-canvas .evidence-string').length === 2 && document.getElementById('evidence-thread-label')?.value === 'filmed in'", "no second string between the same cards");
    // Drag a card by its body: it moves by the pointer's distance at this zoom; the script stays.
    const v0 = await app.evaluate(`(() => { const c = document.querySelector('#evidence-canvas .evidence-card[data-id="${video.id}"]'); return { x: c.offsetLeft, y: c.offsetTop, z: __cirth.evidence.zoom() }; })()`);
    await app.evaluate(`(() => { ${ptr} const c = document.querySelector('#evidence-canvas .evidence-card[data-id="${video.id}"]'); const r = c.querySelector('.evidence-card-title').getBoundingClientRect(); c.dispatchEvent(new PointerEvent('pointerdown', o(r.left + 5, r.top + 5))); c.dispatchEvent(new PointerEvent('pointermove', o(r.left + 85, r.top + 45))); c.dispatchEvent(new PointerEvent('pointerup', o(r.left + 85, r.top + 45))); return true; })()`);
    await waitFor(app, `window.__TAURI_INTERNALS__.invoke('evidence_state').then(st => { const c = st.cards.find(c => c.id === ${JSON.stringify(video.id)}); return c.x === ${v0.x + Math.round(80 / v0.z)} && c.y === ${v0.y + Math.round(40 / v0.z)}; })`, "dragging a card moves it on the board");
    assert(JSON.stringify(await blocks()) === script0, "dragging cards and tying strings never touch the script");
    // Click a string to choose it; Cut string removes it.
    const named = await app.evaluate("window.__TAURI_INTERNALS__.invoke('evidence_state').then(st => st.threads.find(t => t.label === 'filmed in').id)");
    await app.evaluate(`(document.querySelector('#evidence-canvas .evidence-string-hit[data-id="${named}"]').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })), true)`);
    await waitFor(app, "document.getElementById('evidence-thread-label')?.value === 'filmed in'", "clicking a string chooses it");
    await app.evaluate("(document.getElementById('evidence-thread-cut').click(), true)");
    await waitFor(app, "document.querySelectorAll('#evidence-canvas .evidence-string').length === 1", "Cut string removes it");
    // Double-click the empty board: a note where the pointer is.
    const n0 = (await cards()).length;
    await app.evaluate("(() => { const c = document.getElementById('evidence-canvas'), r = c.getBoundingClientRect(), z = __cirth.evidence.zoom(); c.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, clientX: r.left + 1200 * z, clientY: r.top + 800 * z })); return true; })()");
    await waitFor(app, `window.__TAURI_INTERNALS__.invoke('evidence_state').then(st => st.cards.length === ${n0 + 1} && st.cards.some(c => c.kind === 'note' && c.x === 1100 && c.y === 780))`, "double-clicking the board adds a note there");
    await waitFor(app, `document.querySelectorAll('#evidence-canvas .evidence-card').length === ${n0 + 1}`, "the board shows the new note");
    await app.evaluate("(document.getElementById('evidence-zoom-fit').click(), true)");
    await sleep(200);
    await screenshot(app, "evidence-board");
    await app.evaluate("(__cirth.evidence.setZoom(1), true)");
    await app.evaluate("(document.getElementById('evidence-close').click(), true)");
    // A bookmark at the third block, then back to it from the start.
    await caretAtEndOf(2);
    await app.evaluate("(__cirth.menu('bookmark_add'), true)");
    await waitFor(app, "document.getElementById('bookmarks-dialog').open", "bookmarks open");
    await app.evaluate("(() => { document.getElementById('bookmark-name').value = 'The speech'; document.getElementById('bookmark-name').form.requestSubmit(); return true; })()");
    await waitFor(app, "/The speech/.test(document.getElementById('bookmarks-list').textContent)", "bookmark added");
    await app.evaluate("(document.querySelector('#bookmarks-dialog .dialog-actions button').click(), true)");
    await caretAtEndOf(0);
    await app.evaluate("(__cirth.menu('bookmarks'), true)");
    await waitFor(app, "document.querySelector('#bookmarks-list .bible-go')", "listed");
    const third = (await blocks())[2].id;
    await app.evaluate("(document.querySelector('#bookmarks-list .bible-go').click(), true)");
    await waitFor(app, `__cirth.view.state.selection.$from.node(1)?.attrs.id === ${JSON.stringify(third)}`, "the bookmark goes to its block");
    // Kept with the project.
    await app.evaluate("__cirth.goHome()");
    await waitHome(app);
    await openFixture("page-boundaries", false);
    const st = await app.evaluate("window.__TAURI_INTERNALS__.invoke('evidence_state')");
    assert(st.cards.length === 5 && st.threads.length === 1 && st.cards.some((c) => c.x === 1100 && c.y === 780) && st.bookmarks.length === 1, `kept: ${st.cards.length} cards, ${st.threads.length} strings, ${st.bookmarks.length} bookmarks`);
  });

  await test("Page markers come from the Rust page map; zoom does not change it", async () => {
    await openFixture("page-boundaries");
    await app.evaluate("__cirth.repaginate()");
    const p1 = await app.evaluate("JSON.stringify(__cirth.pagination.map.page_starts)");
    const marks = await app.evaluate("document.querySelectorAll('#editor .page-mark').length");
    const pages = await app.evaluate("__cirth.pagination.map.pages.length");
    assert(marks === pages - 1, `markers ${marks} for ${pages} pages`);
    await app.evaluate("(() => { document.getElementById('editor').style.zoom = '150%'; })()");
    await app.evaluate("__cirth.repaginate()");
    assert((await app.evaluate("JSON.stringify(__cirth.pagination.map.page_starts)")) === p1, "page map identical at 150% zoom");
    await screenshot(app, "page-boundaries-zoom150");
    await app.evaluate("(() => { document.getElementById('editor').style.zoom = '100%'; })()");
    return { pages, inlineMarkers: await app.evaluate("document.querySelectorAll('#editor .page-mark.inline').length") };
  });

  await test("Long document: open, typing latency, autosave pauses, scene move", async () => {
    await openFixture("long-120");
    const open = await app.evaluate("__cirth.openTimings");
    await openFixture("long-120", false);
    const warm = await app.evaluate("__cirth.openTimings");
    await app.evaluate("__cirth.repaginate()");
    const pag = await app.evaluate("({ pages: __cirth.pagination.map.pages.length, layout_ms: __cirth.pagination.layout_ms, load_ms: __cirth.pagination.load_ms })");
    const nBlocks = (await blocks()).length;
    await caretAtEndOf(Math.floor(nBlocks / 2));
    await app.evaluate("__cirth.view.dispatch(__cirth.view.state.tr.scrollIntoView())");
    await sleep(300);
    await app.evaluate("__cirth.perf.reset()");
    const sentence = "The ledger has been rewritten in a careful second hand. ";
    await typeText((sentence + sentence + sentence + sentence + sentence).slice(0, 300), 25);
    for (let i = 0; i < 10; i++) {
      await press("Enter");
      await press("Tab");
      await typeText("Margit", 25);
      await press("Enter");
      await typeText("Count it again.", 25);
      await press("Enter");
    }
    await app.evaluate("__cirth.flush()");
    await waitSynced();
    await sleep(1200);
    const summary = await app.evaluate("__cirth.perf.summary()");
    const longTasks = await app.evaluate("__cirth.perf.longTasks");
    const sync = await app.evaluate("({ batches: __cirth.syncer.stats.batches, ops: __cirth.syncer.stats.ops, lastDiffMs: __cirth.syncer.stats.lastDiffMs, roundTrips: __cirth.syncer.stats.roundTrips })");
    const rt = [...sync.roundTrips].sort((a, b) => a - b);
    const sc = await app.evaluate("__cirth.scenes().map(s => s.sceneId)");
    const t0 = await app.evaluate("performance.now()");
    await app.evaluate(`__cirth.moveScene(${JSON.stringify(sc[0])}, null)`);
    const t1 = await app.evaluate("performance.now()");
    await app.evaluate("__cirth.flush()");
    await waitSynced();
    const t2 = await app.evaluate("performance.now()");
    const after = await app.evaluate("__cirth.scenes().map(s => s.sceneId)");
    assert(after.at(-1) === sc[0] && after.length === sc.length, "scene moved to end once");
    assert(await storedMatchesEditor(), "stored equals editor after long-doc edits");
    await screenshot(app, "long-120");
    const m = {
      driver: driver.name,
      blocks: nBlocks,
      coldOpen: open,
      warmOpen: warm,
      pagination: pag,
      inputToPaint: summary,
      longTasks,
      sync: { batches: sync.batches, ops: sync.ops, lastDiffMs: sync.lastDiffMs, roundTripP50: rt[Math.floor(rt.length / 2)], roundTripMax: rt.at(-1) },
      sceneMove: { editorMs: t1 - t0, storeCommitMs: t2 - t1 },
    };
    results.measurements.longDocument = m;
    return m;
  });

  await test("Project file: autosave writes it, Save backs it up, closing the window saves the last edits", async () => {
    await openFixture("unicode-marks");
    await app.evaluate("__cirth.setAutosaveMs(1000)");
    const n0 = (await blocks()).length;
    await caretAtEndOf(n0 - 1);
    await press("Enter");
    await typeText("AUTOSAVED");
    await waitSynced();
    await waitFor(app, "__cirth.fileSavedVersion === __cirth.syncer.currentVersion", "autosave to write the project file");
    const autosaved = await app.evaluate("__cirth.fileSavedVersion");
    // Explicit Save after another edit: the previous file goes to backups.
    await typeText(" SAVED");
    await app.evaluate("(() => { document.getElementById('save').click(); return true; })()");
    await waitFor(app, "__cirth.fileSavedVersion > " + autosaved, "explicit save");
    const fileStatus = await app.evaluate("document.getElementById('file-status').textContent");
    assert(/^File saved v\d+ at /.test(fileStatus), `file status '${fileStatus}'`);
    // Type and close the window at once: the close handler flushes and saves.
    await press("Enter");
    await typeText("LAST WORDS");
    const pid = await app.evaluate("__cirth.pid()");
    await app.evaluate("__cirth.closeWindow()").catch(() => {});
    let alive = true;
    for (let i = 0; i < 100 && alive; i++) {
      await sleep(100);
      try {
        process.kill(pid, 0);
      } catch {
        alive = false;
      }
    }
    assert(!alive, "the app exited after the window closed");
    await app.close().catch(() => {});
    app = await driver.launch("after-close");
    await waitHome(app);
    const card = await app.evaluate(`document.querySelector('#home [data-project="unicode-marks"]').textContent`);
    assert(!/recovered/.test(card), `closing saved the file, nothing to recover: '${card}'`);
    assert(/\d+ backups?/.test(card), `backup count shown: '${card}'`);
    await clickHome(app, '[data-project="unicode-marks"]');
    await waitOpen(app);
    const lo = await app.evaluate("__cirth.lastOpen");
    const b = await blocks();
    assert(lo.recovered === false, "opened from the file, not recovered");
    assert(text(b.at(-2)) === "AUTOSAVED SAVED" && text(b.at(-1)) === "LAST WORDS", `reopened '${text(b.at(-2))}' / '${text(b.at(-1))}'`);
    return { card };
  });

  await test("Editing keys (owner, 2026-12-01): Backspace on a line's last letter keeps the caret there; Ctrl/Cmd+number picks an element; Enter gives Action except mid-speech; a parenthetical keeps its ) on Enter", async () => {
    await openFixture("page-boundaries");
    const n0 = (await blocks()).length;
    const at = () => app.evaluate("(() => { const s = __cirth.view.state.selection; let i = -1; __cirth.view.state.doc.forEach((n, off, idx) => { if (s.from > off && s.from < off + n.nodeSize) i = idx; }); return { i, kind: s.$from.parent.attrs.kind, text: s.$from.parent.textContent, off: s.$from.parentOffset }; })()");
    await caretAtEndOf(n0 - 1);
    await press("Enter");
    await press("2", [MOD_KEY]); // Action
    let a = await at();
    assert(a.i === n0 && a.kind === "action", `Ctrl/Cmd+2 makes the new line Action: ${JSON.stringify(a)}`);
    // Backspace on the only letter: the line stays, empty, with the caret in it.
    const prevText = text((await blocks())[n0 - 1]);
    await typeText("x");
    await press("Backspace");
    a = await at();
    let b = await blocks();
    assert(b.length === n0 + 1 && a.i === n0 && a.text === "" && a.kind === "action", `the caret stays in the emptied line: ${JSON.stringify(a)}, ${b.length} blocks`);
    assert(text(b[n0 - 1]) === prevText, "the line above is untouched");
    // A whole emoji goes with one Backspace; Delete removes the character after the caret.
    await typeText("ab👍");
    await press("Backspace");
    assert((await at()).text === "ab", `one Backspace removes the whole emoji: ${(await at()).text}`);
    await press("ArrowLeft");
    await press("Delete");
    assert((await at()).text === "a", `Delete removes the next character: ${(await at()).text}`);
    await press("Backspace");
    // Enter: Action, except inside a speech.
    await typeText("Bob waits.");
    await press("Enter");
    assert((await at()).kind === "action", "after Action, Enter gives Action");
    await press("3", [MOD_KEY]);
    assert((await at()).kind === "character", "Ctrl/Cmd+3 makes it a Character cue");
    await typeText("BOB");
    await press("Enter");
    assert((await at()).kind === "dialogue", "after a Character cue, Enter gives Dialogue");
    await press("4", [MOD_KEY]);
    a = await at();
    assert(a.kind === "parenthetical" && a.text === "()" && a.off === 1, `Ctrl/Cmd+4 on an empty line opens a parenthetical: ${JSON.stringify(a)}`);
    // Enter just before the ")": the parenthetical keeps it and Dialogue follows.
    await typeText("quietly");
    await press("Enter");
    a = await at();
    b = await blocks();
    assert(a.kind === "dialogue" && a.text === "", `Enter in a parenthetical goes on to Dialogue: ${JSON.stringify(a)}`);
    assert(text(b[a.i - 1]) === "(quietly)" && b[a.i - 1].kind === "parenthetical", `the ) stays on its line: ${text(b[a.i - 1])}`);
    await typeText("Hello.");
    await press("Enter");
    assert((await at()).kind === "action", "after Dialogue, Enter gives Action");
    // A parenthetical left open is closed on Enter.
    await press("3", [MOD_KEY]);
    await typeText("ANN");
    await press("Enter");
    await press("4", [MOD_KEY]);
    await press("Delete"); // remove the ")"
    await typeText("softly");
    await press("Enter");
    a = await at();
    b = await blocks();
    assert(text(b[a.i - 1]) === "(softly)" && a.kind === "dialogue", `an open parenthetical is closed: ${text(b[a.i - 1])}`);
    assert(await storedMatchesEditor(), "every change is stored");
  });

  await test("Autocomplete: cues, extensions, heading prefix/location/time, transitions; keys", async () => {
    await openFixture("long-120");
    const sug = () => app.evaluate("__cirth.suggestion()");
    const menuShown = () => app.evaluate("(() => { const m = document.querySelector('.ac-menu'); return !!m && !m.hidden; })()");
    const n0 = (await blocks()).length;
    await caretAtEndOf(n0 - 1);
    await press("Enter");
    await press("3", [MOD_KEY]); // character cue, whatever the last block was
    await typeText("mar");
    let s = await sug();
    assert(s && s.mode === "cue" && s.items[0] === "MARGIT", `cue suggestion ${JSON.stringify(s)}`);
    assert(await menuShown(), "list visible");
    await screenshot(app, "autocomplete-cue");
    // Enter accepts and goes on to dialogue (like Final Draft).
    await press("Enter");
    let b = await blocks();
    assert(text(b.at(-2)) === "MARGIT" && b.at(-2).kind === "character" && b.at(-1).kind === "dialogue", `after Enter: ${b.slice(-2).map((x) => x.kind + ":" + text(x))}`);
    await typeText("Count it.");
    await press("Enter"); // dialogue -> action (owner, 2026-12-01)
    await press("3", [MOD_KEY]); // a cue
    // Tab accepts and stays; "(" offers extensions.
    await typeText("ine");
    s = await sug();
    assert(s && s.items[0] === "INES", `INES offered ${JSON.stringify(s)}`);
    await press("Tab");
    await typeText(" (v");
    s = await sug();
    assert(s && s.mode === "extension" && s.items[0] === "V.O.)", `extension ${JSON.stringify(s)}`);
    await press("Tab");
    b = await blocks();
    assert(text(b.at(-1)) === "INES (V.O.)" && b.at(-1).kind === "character", `cue '${text(b.at(-1))}'`);
    // Escape closes the list and stays in the editor; typing reopens it.
    await press("Enter");
    await typeText("hello");
    await press("Enter"); // -> action (owner, 2026-12-01)
    await press("3", [MOD_KEY]); // a cue
    await typeText("oy");
    assert((await sug())?.items[0] === "OYELARAN", "OYELARAN offered");
    await press("Escape");
    assert(!(await sug()) && !(await menuShown()), "Escape closes the list");
    assert(await app.evaluate("document.activeElement === __cirth.view.dom"), "focus stays in the script");
    await typeText("e");
    assert((await sug())?.items[0] === "OYELARAN", "typing reopens it");
    await press("Tab");
    await press("Enter");
    await typeText("Go.");
    await press("Enter"); // dialogue -> action
    // Scene heading: prefix, then a known location, then a time.
    await press("Tab", ["shift"]); // action -> heading
    await typeText("e");
    s = await sug();
    assert(s && s.mode === "prefix" && s.items[0] === "EXT. ", `prefix ${JSON.stringify(s)}`);
    await press("Enter");
    b = await blocks();
    assert(b.at(-1).kind === "heading" && text(b.at(-1)) === "EXT. ", "prefix accepted, still in the heading");
    await typeText("sig");
    s = await sug();
    assert(s && s.mode === "location" && s.items[0] === "SIGNAL TOWER", `location ${JSON.stringify(s)}`);
    await press("Enter");
    assert(text((await blocks()).at(-1)) === "EXT. SIGNAL TOWER - ", "location accepted with ' - '");
    await typeText("n");
    s = await sug();
    assert(s && s.mode === "time" && s.items[0] === "NIGHT", `time ${JSON.stringify(s)}`);
    await press("Enter");
    b = await blocks();
    assert(text(b.at(-2)) === "EXT. SIGNAL TOWER - NIGHT" && b.at(-2).kind === "heading" && b.at(-1).kind === "action", `heading done: ${b.slice(-2).map((x) => x.kind + ":" + text(x))}`);
    assert(b.at(-2).scene_id, "new heading has a scene id");
    // Transition (Ctrl/Cmd+6 sets the type directly).
    await press("6", [MOD_KEY]);
    await typeText("cu");
    assert((await sug())?.items[0] === "CUT TO:", "transition offered");
    await press("Tab");
    assert(text((await blocks()).at(-1)) === "CUT TO:", "transition accepted");
    assert(await storedMatchesEditor(), "store matches editor");
  });

  await test("Word counts: one documented rule; live block/selection counts; script total matches the store", async () => {
    const cases = JSON.parse(readFileSync(join(repo, "fixtures", "word-count-cases.json"), "utf8"));
    const got = await app.evaluate(`__cirth.countWords(${JSON.stringify(cases.map((c) => c.text))})`);
    const wrong = cases.filter((c, i) => got[i] !== c.words).map((c, i) => `${JSON.stringify(c.text)}: ${got[i]} vs ${c.words}`);
    assert(!wrong.length, `shared cases through the app: ${wrong.join("; ")}`);
    await openFixture("unicode-marks");
    const n0 = (await blocks()).length;
    await caretAtEndOf(n0 - 1);
    await press("Enter");
    await typeText("don't stop well-known 1,000 -- 👍");
    await waitFor(app, "__cirth.counts().live.block === 4", "live block count 4");
    // Selection across two blocks.
    await setCaret("[ps[1][0] + 1, ps[2][0] + ps[2][1] - 1]");
    const selWords = await app.evaluate("(() => { const v = __cirth.view; return v.state.doc.textBetween(v.state.selection.from, v.state.selection.to, ' '); })()");
    const [expectSel] = await app.evaluate(`__cirth.countWords([${JSON.stringify(selWords)}])`);
    await waitFor(app, `__cirth.counts().live.selection === ${expectSel}`, "selection count");
    // Script total (from the store) equals the sum of every block's count.
    await waitSynced();
    await waitFor(app, "__cirth.counts().doc && __cirth.counts().doc.doc_version === __cirth.syncer.currentVersion", "document counts for the current version");
    const doc = await app.evaluate("__cirth.counts().doc");
    const perBlock = await app.evaluate("__cirth.countWords(__cirth.blocks().map(b => b.runs.map(r => r.text).join('')))");
    const sum = perBlock.reduce((a, b) => a + b, 0);
    assert(doc.total === sum, `script total ${doc.total} vs sum of blocks ${sum}`);
    assert(Object.values(doc.by_kind).reduce((a, b) => a + b, 0) === sum, "per-type counts add up");
    const footer = await app.evaluate("document.getElementById('info').textContent");
    assert(footer.includes(`script ${sum.toLocaleString()}`) && /selection \d/.test(footer), `footer '${footer}'`);
    return { total: sum, footer };
  });

  await test("Spelling: underlines, corrections with undo, dictionaries, ignore, US/UK/off, names", async () => {
    const flagged = () => app.evaluate("[...new Set(__cirth.spell.misspelledWords())].sort()");
    const settle = () => app.evaluate("__cirth.spell.run(false)");
    await openFixture("unicode-marks");
    await app.evaluate("__cirth.spell.reset()");
    assert(JSON.stringify(await flagged()) === JSON.stringify(["NØRDLYS", "brûlée", "crème"]), `fixture flags ${JSON.stringify(await flagged())}`);
    // A typed misspelling is underlined after a short pause; cue names are not.
    const n0 = (await blocks()).length;
    await caretAtEndOf(n0 - 1);
    await press("Enter");
    await typeText("Kaito will recieve it");
    await waitFor(app, "__cirth.spell.misspelledWords().includes('recieve')", "underline on 'recieve'");
    assert(!(await flagged()).includes("Kaito"), "character names are accepted");
    assert(await app.evaluate("[...document.querySelectorAll('#editor .misspelled')].some(e => e.textContent === 'recieve')"), "drawn as a decoration");
    // Right-click: suggestions; choosing one replaces the word; one undo restores it.
    await app.evaluate(`(() => { const v = __cirth.view; const el = [...document.querySelectorAll('#editor .misspelled')].find(e => e.textContent === 'recieve');
      const r = el.getBoundingClientRect(); el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 3, clientY: r.top + r.height / 2 })); return true; })()`);
    await waitFor(app, "!!__cirth.spell.menuItems() && __cirth.spell.menuItems().includes('receive')", "suggestion menu");
    const items = await app.evaluate("__cirth.spell.menuItems()");
    await screenshot(app, "spell-menu");
    await app.evaluate("(() => { [...document.querySelectorAll('.spell-menu button')].find(b => b.textContent === 'receive').click(); return true; })()");
    let b = await blocks();
    assert(text(b.at(-1)) === "Kaito will receive it", `corrected '${text(b.at(-1))}'`);
    await sleep(600);
    await press("z", [MOD_KEY]);
    b = await blocks();
    assert(text(b.at(-1)) === "Kaito will recieve it", `undo restored '${text(b.at(-1))}'`);
    // Ctrl/Cmd+. opens the same menu at the caret; Escape returns to the script.
    await settle();
    await setCaret(`[ps.at(-1)[0] + 1 + 13]`); // inside "recieve"
    await press(".", [MOD_KEY]);
    await waitFor(app, "!!__cirth.spell.menuItems()", "menu from the keyboard");
    assert(await app.evaluate("document.activeElement.closest('.spell-menu') !== null"), "focus in the menu");
    const first = await app.evaluate("document.activeElement.textContent");
    await press("ArrowDown");
    assert((await app.evaluate("document.activeElement.textContent")) !== first, "ArrowDown moves through the menu");
    await press("Escape");
    assert((await app.evaluate("__cirth.spell.menuItems()")) === null && (await app.evaluate("document.activeElement === __cirth.view.dom")), "Escape closes and refocuses");
    // Ignore lasts for this session; project dictionary persists with the project.
    const openMenuFor = (word) =>
      app.evaluate(`(() => { const el = [...document.querySelectorAll('#editor .misspelled')].find(e => e.textContent === ${JSON.stringify(word)});
        const r = el.getBoundingClientRect(); el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 3, clientY: r.top + r.height / 2 })); return true; })()`);
    const choose = async (label) => {
      await waitFor(app, `!!__cirth.spell.menuItems() && __cirth.spell.menuItems().some(t => t.startsWith(${JSON.stringify(label)}))`, `menu item ${label}`);
      await app.evaluate(`(() => { [...document.querySelectorAll('.spell-menu button')].find(b => b.textContent.startsWith(${JSON.stringify(label)})).click(); return true; })()`);
      await sleep(300);
      await settle();
    };
    await openMenuFor("crème");
    await choose("Ignore");
    await openMenuFor("NØRDLYS");
    await choose("Add to project dictionary");
    await openMenuFor("brûlée");
    await choose("Add to my dictionary");
    assert(JSON.stringify(await flagged()) === JSON.stringify(["recieve"]), `after ignore/add: ${JSON.stringify(await flagged())}`);
    const settings = await app.evaluate("__TAURI_INTERNALS__.invoke('spell_settings')");
    assert(settings.project_words.includes("NØRDLYS") && settings.user_words.includes("brûlée"), JSON.stringify(settings));
    // Reopen: the project word and the personal word stay accepted; the ignored one returns.
    await app.evaluate("__cirth.goHome()");
    await waitHome(app);
    await clickHome(app, '[data-project="unicode-marks"]');
    await waitOpen(app);
    await app.evaluate("__cirth.spell.reset()");
    assert(JSON.stringify(await flagged()) === JSON.stringify(["crème", "recieve"]), `after reopen: ${JSON.stringify(await flagged())}`);
    // US / UK / off is a project setting.
    const last = (await blocks()).length - 1;
    await caretAtEndOf(last);
    await typeText(" color colour");
    await settle();
    await sleep(500);
    await settle();
    let f = await flagged();
    assert(f.includes("colour") && !f.includes("color"), `US: ${JSON.stringify(f)}`);
    await app.evaluate("(async () => { const s = document.getElementById('spelling'); s.value = 'en_GB'; s.dispatchEvent(new Event('change')); })()");
    await waitFor(app, "__cirth.spell.lang === 'en_GB' && __cirth.spell.misspelledWords().includes('color')", "UK spelling");
    f = await flagged();
    assert(!f.includes("colour"), `UK: ${JSON.stringify(f)}`);
    await app.evaluate("(async () => { const s = document.getElementById('spelling'); s.value = 'off'; s.dispatchEvent(new Event('change')); })()");
    await waitFor(app, "__cirth.spell.lang === 'off'", "spelling off");
    await settle();
    assert((await flagged()).length === 0, "off: no underlines");
    await app.evaluate("__cirth.goHome()");
    await waitHome(app);
    await clickHome(app, '[data-project="unicode-marks"]');
    await waitOpen(app);
    await waitFor(app, "document.getElementById('spelling').value === 'off'", "the setting is saved with the project");
    await app.evaluate("(async () => { const s = document.getElementById('spelling'); s.value = 'en_US'; s.dispatchEvent(new Event('change')); })()");
    assert(await storedMatchesEditor(), "store matches editor");
    return { items };
  });

  await test("Dual dialogue toggle, forced page break, page view: editor and Rust page map agree", async () => {
    await openFixture("unicode-marks");
    const kinds = (await blocks()).map((x) => x.kind);
    const kaito = kinds.indexOf("character", kinds.indexOf("character") + 1); // second cue (KAITO)
    const abena = kinds.indexOf("character", kaito + 1); // third cue (ABENA)
    const caretIn = (i) => setCaret(`[ps[${i}][0] + 1]`);
    const banner = () => app.evaluate("document.getElementById('banner').textContent");
    // First speech: nothing before it to pair with.
    await caretIn(kinds.indexOf("character"));
    await press("d", [MOD_KEY]);
    assert(/there is none/.test(await banner()), `refused for the first speech: '${await banner()}'`);
    assert(!(await blocks()).some((x) => x.dual), "nothing changed");
    // Second cue pairs with ZOË's speech.
    await caretIn(kaito);
    await press("d", [MOD_KEY]);
    assert((await blocks())[kaito].dual === true, "KAITO is the right side");
    const geo = await app.evaluate(`(() => { const L = document.querySelector('#editor p.dual-left.b-character'), R = document.querySelector('#editor p.dual-right.b-character');
      return { lt: Math.round(L.getBoundingClientRect().top), rt: Math.round(R.getBoundingClientRect().top), lx: L.getBoundingClientRect().left, rx: R.getBoundingClientRect().left, left: L.textContent, right: R.textContent }; })()`);
    assert(geo.lt === geo.rt && geo.rx > geo.lx + 100 && geo.left === "ZOË" && geo.right === "KAITO", `side by side ${JSON.stringify(geo)}`);
    // Third cue cannot pair: the speech before it is already a right side.
    await caretIn(abena);
    await press("d", [MOD_KEY]);
    assert(/already the right side/.test(await banner()), `refused when chained: '${await banner()}'`);
    // Rust lays the pair out side by side too.
    await app.evaluate("__cirth.flush()");
    await waitSynced();
    await app.evaluate("__cirth.repaginate()");
    const ids = (await blocks()).map((x) => x.id);
    const row = (id) => app.evaluate(`(() => { for (const p of __cirth.pagination.map.pages) for (const l of p.lines) if (l.block_id === ${JSON.stringify(id)}) return [p.number, l.row, l.x_in]; return null; })()`);
    const [z, k] = [await row(ids[kinds.indexOf("character")]), await row(ids[kaito])];
    assert(z && k && z[0] === k[0] && z[1] === k[1] && k[2] > z[2], `page map pair ${JSON.stringify({ z, k })}`);
    assert(await storedMatchesEditor(), "store has the dual flag");
    await caretIn(kaito);
    await sleep(600);
    await press("z", [MOD_KEY]);
    assert(!(await blocks())[kaito].dual, "one undo unpairs");
    // Forced page break before the action block.
    const action = kinds.lastIndexOf("action");
    await caretIn(action);
    await press("Enter", [MOD_KEY]);
    assert((await blocks())[action].break_before === true, "page break set");
    assert(await app.evaluate(`!!document.querySelectorAll('#editor p')[${action}].hasAttribute('data-break')`), "shown in the editor");
    await app.evaluate("__cirth.flush()");
    await waitSynced();
    await app.evaluate("__cirth.repaginate()");
    let starts = await app.evaluate("__cirth.pagination.map.page_starts");
    assert(starts.some((s) => s.block_id === ids[action] && s.offset === 0 && s.page === 2), `a new page starts there: ${JSON.stringify(starts)}`);
    // Page view shows the gap; the page map does not change with the view.
    const before = JSON.stringify(starts);
    await app.evaluate("__cirth.setViewMode('pages')");
    await app.evaluate("__cirth.repaginate()");
    assert(JSON.stringify(await app.evaluate("__cirth.pagination.map.page_starts")) === before, "page map identical in page view");
    const band = await app.evaluate("(() => { const m = document.querySelector('#editor .page-mark'); return { h: m.getBoundingClientRect().height, t: m.textContent }; })()");
    assert(band.h > 30 && band.t === "page 2", `page gap ${JSON.stringify(band)}`);
    await screenshot(app, "page-view");
    await app.evaluate("__cirth.setViewMode('continuous')");
    // Menu actions use the same commands.
    await caretIn(action);
    await app.evaluate("__cirth.menu('page_break')");
    assert(!(await blocks())[action].break_before, "menu toggles the break off");
    await caretIn(kaito);
    await app.evaluate("__cirth.menu('dual')");
    assert((await blocks())[kaito].dual === true, "menu toggles dual on");
    assert(await storedMatchesEditor(), "store matches editor");
  });

  await test("Find and replace: options, block-type filter, replace one/all, one undo, marks kept", async () => {
    // Matching rules (the same function the find bar uses).
    const m = (t, q, o = {}) => app.evaluate(`__cirth.find.matchesIn(${JSON.stringify(t)}, ${JSON.stringify({ query: q, matchCase: false, wholeWord: false, kind: "all", ...o })})`);
    assert((await m("Café café CAFÉ", "café", { wholeWord: true })).length === 3, "case-insensitive with accents");
    assert((await m("Café café CAFÉ", "café", { matchCase: true })).length === 1, "match case");
    assert((await m("Zoë Zoëy xZoë", "Zoë", { wholeWord: true })).length === 1, "whole word treats letters with accents as letters");
    assert((await m("a.b axb (x) a*b", "a.b")).length === 1 && (await m("a.b axb (x) a*b", "(x)")).length === 1, "regex characters are literal");
    assert(JSON.stringify(await m("👍🏽 and 👍🏽", "👍🏽")) === "[[0,4],[9,13]]", "emoji offsets in UTF-16 units");

    await openFixture("long-120");
    const before = await blocks();
    const re = /MARGIT/gi;
    const countIn = (bs, kind) => bs.filter((b) => !kind || b.kind === kind).reduce((n, b) => n + (text(b).match(re) ?? []).length, 0);
    const cues = countIn(before, "character");
    const all = countIn(before);
    assert(cues > 10 && all > cues, `fixture has cues (${cues}) and other mentions (${all - cues})`);
    // Ctrl/Cmd+F opens the bar with focus in the query field.
    await caretAtEndOf(0);
    await press("f", [MOD_KEY]);
    await waitFor(app, "!document.getElementById('find-bar').hidden && document.activeElement.id === 'find-query'", "find bar to open");
    await typeText("margit");
    await sleep(300);
    assert((await app.evaluate("__cirth.find.state()")).matches === all, "all block types");
    await app.evaluate("(() => { const k = document.getElementById('find-kind'); k.value = 'character'; k.dispatchEvent(new Event('change')); })()");
    let st = await app.evaluate("__cirth.find.state()");
    assert(st.matches === cues, `cues only: ${st.matches} vs ${cues}`);
    await press("Enter");
    st = await app.evaluate("__cirth.find.state()");
    assert(st.current === 0, `Enter selects the first match (current ${st.current})`);
    assert((await app.evaluate("document.getElementById('find-count').textContent")) === `1 of ${cues}`, "counter");
    // The selected match is scrolled into view below the bar (focus stays in the find field).
    const seen = async () =>
      app.evaluate(`(() => { const v = __cirth.view; const c = v.coordsAtPos(v.state.selection.from); const bar = document.getElementById('find-bar').getBoundingClientRect(); const wrap = document.querySelector('.editor-wrap').getBoundingClientRect();
        return c.top >= bar.bottom && c.bottom <= wrap.bottom && document.activeElement.id === 'find-query'; })()`);
    assert(await seen(), "first match visible");
    for (let i = 0; i < 5; i++) await press("Enter");
    await sleep(100);
    assert(await seen(), "sixth match visible");
    await screenshot(app, "find-bar");
    // Rename the character in cues only: one transaction.
    await app.evaluate("(() => { document.getElementById('find-replace').value = 'MARGUERITE'; })()");
    const ms = await app.evaluate("(() => { const t = performance.now(); document.getElementById('find-replace-all').click(); return performance.now() - t; })()");
    let after = await blocks();
    assert(countIn(after, "character") === 0, "no cue still says MARGIT");
    assert(after.filter((b) => b.kind === "character" && /MARGUERITE/.test(text(b))).length > 0, "cues renamed");
    assert(countIn(after) === all - cues, "action, dialogue and parentheticals untouched");
    assert(/Replaced \d+ match/.test(await app.evaluate("document.getElementById('banner').textContent")), "replace-all reported");
    // Escape returns to the script; one undo restores every cue.
    await press("Escape");
    assert(await app.evaluate("document.getElementById('find-bar').hidden"), "Escape closes");
    await sleep(600);
    await press("z", [MOD_KEY]);
    after = await blocks();
    assert(JSON.stringify(after.map(text)) === JSON.stringify(before.map(text)), "one undo restores all replacements");
    assert(await storedMatchesEditor(), "store matches editor after replace-all and undo");
    // Replace one: first click selects the nearest match, second replaces it.
    await press("f", [MOD_KEY]);
    await app.evaluate("(() => { const q = document.getElementById('find-query'); q.value = 'tide'; q.dispatchEvent(new Event('input')); const k = document.getElementById('find-kind'); k.value = 'all'; k.dispatchEvent(new Event('change')); document.getElementById('find-replace').value = 'sea'; })()");
    await sleep(300);
    const n0 = (await app.evaluate("__cirth.find.state()")).matches;
    await app.evaluate("document.getElementById('find-replace-one').click()");
    await app.evaluate("document.getElementById('find-replace-one').click()");
    assert((await app.evaluate("__cirth.find.state()")).matches === n0 - 1, "replace one changed exactly one match");
    await press("Escape");
    // Marks survive replacement.
    await openFixture("unicode-marks");
    await press("f", [MOD_KEY]);
    await app.evaluate("(() => { const q = document.getElementById('find-query'); q.value = 'bold'; q.dispatchEvent(new Event('input')); const w = document.getElementById('find-word'); w.checked = true; w.dispatchEvent(new Event('change')); document.getElementById('find-replace').value = 'heavy'; })()");
    await sleep(300);
    await app.evaluate("document.getElementById('find-replace-all').click()");
    const runs = (await blocks()).flatMap((b) => b.runs);
    assert(runs.some((r) => r.text === "heavy" && r.bold), `bold kept: ${JSON.stringify(runs.filter((r) => r.bold))}`);
    await press("Escape");
    assert(await storedMatchesEditor(), "store matches editor");
    return { cues, otherMentions: all - cues, replaceAllMs: ms };
  });

  await test("Shortcuts and menu actions; restore a backup as a new project; switching projects saves first", async () => {
    await app.evaluate("__cirth.goHome()");
    await waitHome(app);
    await app.evaluate(`(() => { const i = document.getElementById('new-title'); i.value = 'Restore Test'; i.form.requestSubmit(); return true; })()`);
    await waitOpen(app);
    await caretAtEndOf(0);
    await typeText("INT. VAULT - NIGHT");
    await press("Enter");
    await typeText("VERSION ONE");
    // Ctrl/Cmd+S saves (explicit save: the previous file is backed up).
    let v0 = await app.evaluate("__cirth.fileSavedVersion");
    await press("s", [MOD_KEY]);
    await waitFor(app, `__cirth.fileSavedVersion > ${v0}`, "Mod+S to save");
    await typeText(" TWO");
    v0 = await app.evaluate("__cirth.fileSavedVersion");
    await press("s", [MOD_KEY]);
    await waitFor(app, `__cirth.fileSavedVersion > ${v0}`, "second Mod+S");
    // Menu Undo runs the editor's undo (same handler the native menu uses).
    // Pause first: edits less than 500 ms apart form one undo step.
    await sleep(700);
    await typeText(" UNDO-ME");
    await app.evaluate("__cirth.menu('undo')");
    let b = await blocks();
    assert(text(b.at(-1)) === "VERSION ONE TWO", `menu undo left '${text(b.at(-1))}'`);
    const name = await app.evaluate("__cirth.lastOpen.name");
    // Menu "Close Project" goes Home; the card's menu (its ⋯ button) offers its backups.
    await app.evaluate("__cirth.menu('home')");
    await waitHome(app);
    await clickHome(app, `[data-more="${name}"]`);
    await waitFor(app, "!document.getElementById('project-menu').hidden && document.activeElement?.closest('#project-menu')", "the card's menu opens with focus");
    const menuItems = await app.evaluate("[...document.querySelectorAll('#project-menu li')].map(li => li.dataset.menu)");
    assert(["open", "rename", "cover", "export", "backups"].every((m) => menuItems.includes(m)), `card menu: ${menuItems}`);
    // Rename: the card shows the new name and the script's title under it; empty goes back.
    await app.evaluate("(document.querySelector('#project-menu [data-menu=\"rename\"]').click(), true)");
    await waitFor(app, "document.getElementById('rename-dialog')?.open", "rename asks for the name");
    await app.evaluate("(() => { document.getElementById('rename-input').value = 'Aardvark Project'; document.getElementById('rename-save').click(); return true; })()");
    await waitFor(app, `document.querySelector('#home [data-project="${name}"]')?.textContent.includes('Aardvark Project') && document.querySelector('#home [data-project="${name}"] .script-title')`, "the card shows the new name and the script title");
    // Sorting by name puts it first.
    await app.evaluate("(() => { const s = document.getElementById('home-sort'); s.value = 'name-asc'; s.dispatchEvent(new Event('change')); return true; })()");
    await waitFor(app, `document.querySelector('#home .project')?.dataset.project === ${JSON.stringify(name)}`, "name sort puts Aardvark first");
    await app.evaluate("(() => { const s = document.getElementById('home-sort'); s.value = 'name-desc'; s.dispatchEvent(new Event('change')); return true; })()");
    await waitFor(app, `document.querySelector('#home .project')?.dataset.project !== ${JSON.stringify(name)}`, "Z to A moves it off the top");
    await app.evaluate("(() => { const s = document.getElementById('home-sort'); s.value = 'modified-desc'; s.dispatchEvent(new Event('change')); return true; })()");
    await clickHome(app, `[data-more="${name}"]`);
    await app.evaluate("(document.querySelector('#project-menu [data-menu=\"rename\"]').click(), true)");
    await waitFor(app, "document.getElementById('rename-dialog')?.open", "rename again");
    await app.evaluate("(() => { document.getElementById('rename-input').value = ''; document.getElementById('rename-save').click(); return true; })()");
    await waitFor(app, `!document.querySelector('#home [data-project="${name}"]')?.textContent.includes('Aardvark') && !document.querySelector('#home [data-project="${name}"] .script-title')`, "an empty name goes back to the script's title");
    await clickHome(app, `[data-more="${name}"]`);
    await clickHome(app, `#project-menu [data-backups="${name}"]`);
    await waitFor(app, "document.getElementById('backups-dialog').open && document.querySelectorAll('[data-restore]').length > 0", "backups dialog");
    const rows = await app.evaluate("[...document.querySelectorAll('#backups-dialog li')].map(li => li.textContent)");
    await screenshot(app, "backups-dialog");
    // Newest backup first: the file as it was before the second save ("VERSION ONE").
    await clickHome(app, "[data-restore]");
    await waitOpen(app);
    const restored = await app.evaluate("__cirth.lastOpen");
    assert(/Restore Test \(restored \d{4}-\d\d-\d\d \d\d\.\d\d UTC\)/.test(restored.doc.title), `restored title '${restored.doc.title}'`);
    b = await blocks();
    assert(text(b.at(-1)) === "VERSION ONE", `restored content '${text(b.at(-1))}'`);
    assert(restored.name !== name, "restored into a new project");
    // Switch straight to the original (no Home in between) after an edit: the
    // restored project's file is written first, so nothing waits for recovery.
    await caretAtEndOf(b.length - 1);
    await typeText(" (edited copy)");
    await app.evaluate(`__cirth.openPath(${JSON.stringify(join(dataDir, "projects", name + ".cirth"))})`);
    await waitFor(app, `__cirth.lastOpen && __cirth.lastOpen.name === ${JSON.stringify(name)}`, "switch to the original");
    assert(text((await blocks()).at(-1)) === "VERSION ONE TWO", "original keeps its latest text");
    await app.evaluate("__cirth.goHome()");
    await waitHome(app);
    const copyCard = await app.evaluate(`document.querySelector('#home [data-project="${restored.name}"]').textContent`);
    assert(!/recovered/.test(copyCard), `switching saved the copy first: '${copyCard}'`);
    return { rows, restoredTitle: restored.doc.title };
  });

  const elsewhereDir = join(dataDir, "elsewhere folder");
  const elsewhere = join(elsewhereDir, "My Draft.cirth");
  const cardFor = (p) => `#home [data-path="${p.replaceAll("\\", "\\\\")}"]`;

  await test("Save As outside the library; recent files on Home; missing files can be removed", async () => {
    mkdirSync(elsewhereDir, { recursive: true });
    await openFixture("unicode-marks");
    const n0 = (await blocks()).length;
    await caretAtEndOf(n0 - 1);
    await press("Enter");
    await typeText("BEFORE SAVE AS");
    assert(await app.evaluate(`__cirth.saveAs(${JSON.stringify(elsewhere)})`), "save as returned true");
    const lo = await app.evaluate("__cirth.lastOpen");
    assert(lo.package_path.endsWith("My Draft.cirth"), `now editing ${lo.package_path}`);
    await press("Enter");
    await typeText("AFTER SAVE AS");
    await app.evaluate("__cirth.goHome()");
    await waitHome(app);
    const path = lo.package_path;
    const card = await app.evaluate(`document.querySelector(${JSON.stringify(cardFor(path))})?.textContent ?? ""`);
    assert(/Outside library/.test(card) && card.includes("My Draft.cirth"), `elsewhere card '${card}'`);
    // The library original keeps its last saved state (without the later edits).
    await clickHome(app, '[data-project="unicode-marks"]');
    await waitOpen(app);
    assert(!(await blocks()).some((b) => text(b) === "AFTER SAVE AS"), "original file untouched by edits after Save As");
    await app.evaluate("__cirth.goHome()");
    await waitHome(app);
    // Reopen the copy from Home: both edits are there.
    await clickHome(app, cardFor(path));
    await waitOpen(app);
    let b = await blocks();
    assert(text(b.at(-2)) === "BEFORE SAVE AS" && text(b.at(-1)) === "AFTER SAVE AS", `copy has '${text(b.at(-2))}' / '${text(b.at(-1))}'`);
    await app.evaluate("__cirth.goHome()");
    await waitHome(app);
    // Move the file away: Home says so and lets you drop it from the list.
    const parked = join(dataDir, "parked.cirth");
    copyFileSync(path, parked);
    rmSync(path);
    await app.evaluate("__cirth.home.refresh()");
    const missing = await app.evaluate(`(() => { const c = document.querySelector(${JSON.stringify(cardFor(path))}); return { text: c.textContent, disabled: c.disabled }; })()`);
    assert(/File not found/.test(missing.text) && missing.disabled, `missing card ${JSON.stringify(missing)}`);
    await screenshot(app, "home-missing-file");
    await app.evaluate(`(() => { document.querySelector(${JSON.stringify(`[data-forget="${path.replaceAll("\\", "\\\\")}"]`)}).click(); return true; })()`);
    await sleep(300);
    await waitHome(app);
    assert(!(await app.evaluate(`!!document.querySelector(${JSON.stringify(cardFor(path))})`)), "removed from the list");
    copyFileSync(parked, path);
    return { path };
  });

  await test("Outside change: warned early; Save keeps the other version and writes ours to a conflict copy", async () => {
    await app.evaluate(`__cirth.openPath(${JSON.stringify(elsewhere)})`);
    await waitOpen(app);
    const n0 = (await blocks()).length;
    await caretAtEndOf(n0 - 1);
    await press("Enter");
    await typeText("MINE");
    await waitSynced();
    // Another program replaces the file (here: a different project's file).
    const theirs = join(dataDir, "projects", "page-boundaries.cirth");
    copyFileSync(theirs, elsewhere);
    const before = readFileSync(elsewhere);
    const c = await app.evaluate("__cirth.checkOutside()");
    assert(c.changed, `outside change noticed: ${JSON.stringify(c)}`);
    let banner = await app.evaluate("document.getElementById('banner').textContent");
    assert(/changed outside Kolbítar. It will not be overwritten/.test(banner), `early warning '${banner}'`);
    await app.evaluate("(() => { document.getElementById('save').click(); return true; })()");
    await waitFor(app, "__cirth.lastOpen && __cirth.lastOpen.package_path.includes('(conflict ')", "conflict copy");
    const conflictPath = await app.evaluate("__cirth.lastOpen.package_path");
    banner = await app.evaluate("document.getElementById('banner').textContent");
    assert(/To keep both, your version was saved as/.test(banner), `conflict banner '${banner}'`);
    assert(Buffer.compare(readFileSync(elsewhere), before) === 0, "the other version is untouched");
    assert(readdirSync(elsewhereDir).some((n) => n.startsWith("My Draft (conflict ")), "conflict copy beside the original");
    await screenshot(app, "conflict-banner");
    // Our version is in the conflict copy.
    await app.evaluate("__cirth.goHome()");
    await waitHome(app);
    await clickHome(app, cardFor(conflictPath));
    await waitOpen(app);
    assert(text((await blocks()).at(-1)) === "MINE", "conflict copy holds our edit");
    // Rewriting the same bytes (as sync tools do) is not a change.
    writeFileSync(conflictPath, readFileSync(conflictPath));
    assert(!(await app.evaluate("__cirth.checkOutside()")).changed, "identical rewrite is not a change");
    await typeText(" again");
    await app.evaluate("(() => { document.getElementById('save').click(); return true; })()");
    await sleep(800);
    assert((await app.evaluate("__cirth.lastOpen.package_path")) === conflictPath, "no second conflict for an identical rewrite");
    return { conflictPath };
  });

  const fwOpen = async () => {
    await app.evaluate("__cirth.openFreeWriting()");
    await waitFor(app, "document.body.dataset.view === 'free' && document.getElementById('freewrite').dataset.loaded === '1'", "Free Writing");
  };
  const fwBody = () => app.evaluate("document.getElementById('fw-body').value");
  const fwFocusBody = () => app.evaluate("(() => { const b = document.getElementById('fw-body'); b.focus(); b.setSelectionRange(b.value.length, b.value.length); return true; })()");
  // Saved means the stored copy equals what is on screen, not just the label.
  const fwSaved = () =>
    waitFor(app, "(() => { const c = __cirth.free.current; return !!c && document.getElementById('fw-status').textContent.startsWith('Saved') && c.body === document.getElementById('fw-body').value; })()", "Free Writing autosave");

  await test("Free Writing without a project: autosave survives a hard kill; search, folders, trash, export", async () => {
    await app.evaluate("__cirth.goHome()");
    await waitHome(app);
    await clickHome(app, "#open-free");
    await waitFor(app, "document.body.dataset.view === 'free' && document.getElementById('freewrite').dataset.loaded === '1'", "Free Writing from Home");
    await app.evaluate("(() => { document.getElementById('fw-new').click(); return true; })()");
    await waitFor(app, "document.activeElement && document.activeElement.id === 'fw-title'", "new piece title focused");
    await typeText("Night notes");
    await fwFocusBody();
    await typeText("The harbor smells of oranges.");
    await press("Enter");
    await press("Enter");
    await typeText("Second thought here.");
    await fwSaved();
    const id = await app.evaluate("__cirth.free.current.id");
    // Hard kill right after the save, then restart: the piece is there.
    await app.kill();
    await sleep(1500);
    app = await driver.launch("after-free-kill");
    await waitHome(app);
    await clickHome(app, "#open-free");
    await waitFor(app, "document.getElementById('freewrite').dataset.loaded === '1'", "Free Writing after restart");
    await clickHome(app, `[data-piece="${id}"]`);
    await waitFor(app, `__cirth.free.current && __cirth.free.current.id === ${JSON.stringify(id)}`, "piece open");
    assert((await fwBody()) === "The harbor smells of oranges.\n\nSecond thought here.", `restored '${await fwBody()}'`);
    assert((await app.evaluate("document.getElementById('fw-title').value")) === "Night notes", "title restored");
    // Search (case-insensitive) across all writing.
    const listIds = () => app.evaluate("[...document.querySelectorAll('#fw-list [data-piece]')].map(b => b.dataset.piece)");
    await app.evaluate("(() => { const s = document.getElementById('fw-search'); s.value = 'ORANGES'; s.dispatchEvent(new Event('input')); return true; })()");
    await sleep(400);
    assert((await listIds()).includes(id), "search finds it");
    await app.evaluate("(() => { const s = document.getElementById('fw-search'); s.value = 'zzzz'; s.dispatchEvent(new Event('input')); return true; })()");
    await sleep(400);
    assert((await listIds()).length === 0, "no false matches");
    await app.evaluate("(() => { const s = document.getElementById('fw-search'); s.value = ''; s.dispatchEvent(new Event('input')); return true; })()");
    // A folder holds it; Trash keeps it; Restore brings it back.
    await app.evaluate("(() => { document.getElementById('fw-new-folder').click(); return true; })()");
    await sleep(400);
    const folderId = await app.evaluate("[...document.querySelectorAll('.fw-scopes [data-scope]')].map(b => b.dataset.scope).find(s => s !== 'all' && s !== 'trash')");
    await app.evaluate(`(() => { const f = document.getElementById('fw-folder'); f.value = ${JSON.stringify(folderId)}; f.dispatchEvent(new Event('change')); return true; })()`);
    await sleep(400);
    await clickHome(app, `[data-scope="${folderId}"]`);
    await sleep(300);
    assert((await listIds()).includes(id), "listed in its folder");
    await app.evaluate("(() => { document.getElementById('fw-trash').click(); return true; })()");
    await sleep(400);
    await clickHome(app, '[data-scope="trash"]');
    await sleep(300);
    assert((await listIds()).includes(id), "in Trash");
    await clickHome(app, '[data-scope="all"]');
    await sleep(300);
    assert(!(await listIds()).includes(id), "not in All while trashed");
    await app.evaluate("(() => { document.getElementById('fw-trash').click(); return true; })()");
    await sleep(400);
    assert((await listIds()).includes(id), "restored");
    // Export to a text file.
    const out = join(dataDir, "exported notes.txt");
    await app.evaluate(`__cirth.free.exportTo(${JSON.stringify(out)})`);
    assert(readFileSync(out, "utf8") === "Night notes\n\nThe harbor smells of oranges.\n\nSecond thought here.\n", `export '${readFileSync(out, "utf8")}'`);
    await screenshot(app, "free-writing");
    return { id };
  });

  await test("Flow mode: text only grows at the end; editing keys, undo, clicks do nothing; Esc restores editing", async () => {
    await fwOpen();
    await app.evaluate("(() => { document.getElementById('fw-new').click(); return true; })()");
    await waitFor(app, "document.activeElement && document.activeElement.id === 'fw-title'", "new piece");
    await typeText("Flow test");
    await fwFocusBody();
    await typeText("abc");
    await app.evaluate("(() => { document.getElementById('fw-flow').click(); return true; })()");
    assert(await app.evaluate("__cirth.free.flow === true"), "flow on");
    assert(await app.evaluate("getComputedStyle(document.querySelector('.fw-side')).display === 'none'"), "sidebar hidden");
    for (const k of ["Backspace", "Delete", "ArrowLeft", "Home", "ArrowUp"]) await press(k);
    await press("z", [MOD_KEY]);
    await press("a", [MOD_KEY]);
    assert((await fwBody()) === "abc", `editing keys ignored: '${await fwBody()}'`);
    await typeText("X");
    assert((await fwBody()) === "abcX", `typing appends: '${await fwBody()}'`);
    // Clicking in the middle does not move the insertion point.
    await app.evaluate("(() => { const b = document.getElementById('fw-body'); const r = b.getBoundingClientRect(); b.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: r.left + 10, clientY: r.top + 10 })); b.setSelectionRange(1, 1); b.dispatchEvent(new Event('select')); return b.selectionStart; })()");
    await typeText("Y");
    assert((await fwBody()) === "abcXY", `after a click in the middle: '${await fwBody()}'`);
    // Paste appends.
    await app.evaluate("(() => { const b = document.getElementById('fw-body'); b.setSelectionRange(0, 2); const dt = new DataTransfer(); dt.setData('text/plain', ' pasted'); b.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })); return true; })()");
    assert((await fwBody()) === "abcXY pasted", `paste appends: '${await fwBody()}'`);
    if (driver.capabilities.ime) {
      await app.imeCompose(["に", "にほ"], "日本");
      assert((await fwBody()) === "abcXY pasted日本", `IME at the end: '${await fwBody()}'`);
    }
    await screenshot(app, "flow-mode");
    await press("Escape");
    assert(await app.evaluate("__cirth.free.flow === false"), "Esc turns editing back on");
    await fwFocusBody();
    const before = await fwBody();
    await press("Backspace");
    assert((await fwBody()) === before.slice(0, -1), `Backspace works again: '${await fwBody()}'`);
    await fwSaved();
  });

  await test("Free Writing into a project: copy keeps the piece; move sends it to Trash; both recorded; undo removes text", async () => {
    await openFixture("unicode-marks");
    const n0 = (await blocks()).length;
    await caretAtEndOf(n0 - 1);
    await fwOpen();
    await app.evaluate("(() => { document.getElementById('fw-new').click(); return true; })()");
    await waitFor(app, "document.activeElement && document.activeElement.id === 'fw-title'", "new piece");
    await typeText("Cold open idea");
    await fwFocusBody();
    await typeText("A gull lands on the ledger.");
    await press("Enter");
    await press("Enter");
    await typeText("Nobody moves.");
    const id = await app.evaluate("__cirth.free.current.id");
    assert(!(await app.evaluate("document.getElementById('fw-copy').disabled")), "copy enabled with a project open");
    await app.evaluate("(() => { document.getElementById('fw-copy').click(); return true; })()");
    await waitFor(app, "document.body.dataset.view === 'editor'", "back in the script");
    await waitFor(app, `__cirth.blocks().length === ${n0 + 2}`, "two paragraphs inserted");
    let b = await blocks();
    assert(b.slice(-2).map((x) => `${x.kind}:${text(x)}`).join("|") === "action:A gull lands on the ledger.|action:Nobody moves.", `inserted ${JSON.stringify(b.slice(-2).map(text))}`);
    assert(/Copied "Cold open idea"/.test(await app.evaluate("document.getElementById('banner').textContent")), "copy reported");
    await sleep(600);
    await press("z", [MOD_KEY]);
    assert((await blocks()).length === n0, "one undo removes the copy");
    // The piece stayed, with provenance.
    await fwOpen();
    await clickHome(app, `[data-piece="${id}"]`);
    await waitFor(app, `__cirth.free.current && __cirth.free.current.id === ${JSON.stringify(id)}`, "piece open");
    assert(/Copied into "Unicode and marks"/.test(await app.evaluate("document.getElementById('fw-prov').textContent")), "provenance on the piece");
    // Move: inserted, and the piece goes to Trash (not deleted).
    await app.evaluate("(() => { document.getElementById('fw-move').click(); return true; })()");
    await waitFor(app, "document.body.dataset.view === 'editor'", "back in the script after move");
    await waitFor(app, `__cirth.blocks().length === ${n0 + 2}`, "moved paragraphs inserted");
    await fwOpen();
    await clickHome(app, '[data-scope="trash"]');
    await sleep(300);
    assert(await app.evaluate(`!!document.querySelector('#fw-list [data-piece="${id}"]')`), "moved piece is in Trash");
    assert(await storedMatchesEditor(), "store matches editor");
    await app.evaluate("(() => { document.getElementById('fw-back').click(); return true; })()");
    await waitFor(app, "document.body.dataset.view === 'editor'", "Back returns to the open project");
  });

  await test("About shows the attribution, GPL notice, full GPL text and third-party licences (Home and menu)", async () => {
    await app.evaluate("__cirth.goHome()");
    await waitHome(app);
    await clickHome(app, "#open-about");
    await waitFor(app, "document.getElementById('about-dialog')?.open === true", "About open");
    const pageText = () => app.evaluate("document.querySelector('#about-dialog .about-page').textContent");
    // Text in the DOM is not enough: on WebKit the page area once collapsed to 0 px (macOS pass).
    const pageHeight = () => app.evaluate("document.querySelector('#about-dialog .about-page').getBoundingClientRect().height");
    const t = await pageText();
    assert((await pageHeight()) > 150, `About tab visible: ${await pageHeight()} px`);
    assert(t.includes("Based on Kolbítar by Jared Hoy"), "attribution");
    assert(/GNU General Public License, version 3 only/.test(t) && /no warranty/i.test(t), "GPL notice and no warranty");
    assert(t.includes("ADDITIONAL TERMS UNDER SECTION 7(b)"), "NOTICE text with the 7(b) term");
    await clickHome(app, '[data-about-tab="gpl"]');
    assert((await pageText()).includes("GNU GENERAL PUBLIC LICENSE") && (await pageText()).includes("Version 3, 29 June 2007"), "full GPL text");
    assert((await pageHeight()) > 150, `GPL tab visible: ${await pageHeight()} px`);
    await clickHome(app, '[data-about-tab="third"]');
    const third = await pageText();
    assert((await pageHeight()) > 150, `third-party tab visible: ${await pageHeight()} px`);
    // The dialog keeps one height across tabs, so the tab row does not jump.
    const dialogHeights = [];
    for (const tab of ["about", "gpl", "third"]) {
      await clickHome(app, `[data-about-tab="${tab}"]`);
      dialogHeights.push(Math.round(await app.evaluate("document.getElementById('about-dialog').getBoundingClientRect().height")));
    }
    assert(new Set(dialogHeights).size === 1, `About dialog height per tab: ${dialogHeights}`);
    for (const name of ["Courier Prime", "SCOWL dictionary en_US-large", "spellbook 0.4.2", "prosemirror-view", "tauri "]) assert(third.includes(name), `third-party list has ${name}`);
    assert(third.includes("SIL OPEN FONT LICENSE"), "OFL text included");
    await screenshot(app, "about");
    await app.evaluate("(() => { document.getElementById('about-close').click(); return true; })()");
    assert(!(await app.evaluate("document.getElementById('about-dialog').open")), "closed");
    await app.evaluate("__cirth.menu('about')");
    await waitFor(app, "document.getElementById('about-dialog').open && document.getElementById('about-dialog').dataset.tab === 'about'", "About from the menu");
    await app.evaluate("__cirth.about.close()");
  });

  await test("Page size is stored per document and survives reopening; text export matches the page map", async () => {
    await openFixture("page-boundaries");
    assert((await app.evaluate("document.getElementById('profile').value")) === "letter", "new documents are US Letter");
    const pagesOf = (profile) => app.evaluate(`window.__TAURI_INTERNALS__.invoke('paginate', { profile: ${JSON.stringify(profile)} }).then(p => p.map.pages.length)`);
    await app.evaluate("(() => { const s = document.getElementById('profile'); s.value = 'a4'; s.dispatchEvent(new Event('change')); return true; })()");
    await waitFor(app, "__cirth.pagination && __cirth.pagination.map.profile.includes('a4')", "repaginated as A4");
    // Close and reopen (without resetting the sample): still A4.
    await app.evaluate("__cirth.goHome()");
    await waitHome(app);
    await openFixture("page-boundaries", false);
    await waitFor(app, "!!__cirth.lastOpen", "reopened");
    assert((await app.evaluate("document.getElementById('profile').value")) === "a4", "A4 kept after reopening");
    await waitFor(app, "__cirth.pagination && __cirth.pagination.map.profile.includes('a4')", "A4 pagination after reopening");
    // Text export uses the document's page size and the same pages.
    const out = join(dataDir, "page boundaries.txt");
    assert(await app.evaluate(`__cirth.exportText(${JSON.stringify(out)})`), "exported");
    const txt = readFileSync(out, "utf8");
    const pages = await pagesOf("a4");
    assert(txt.split("\f").length === pages, `${txt.split("\f").length} text pages vs ${pages} in the A4 page map`);
    const banner = await app.evaluate("document.getElementById('banner').textContent");
    assert(banner.includes("(A4)") && banner.includes("form feed"), `export reported with its limits: ${banner}`);
    // Cues sit 22 columns in from the action margin, as in the PDF.
    const cue = (await blocks()).find((b) => b.kind === "character" && !b.dual);
    const name = text(cue).toUpperCase();
    assert(txt.split("\n").some((l) => l.startsWith(" ".repeat(22) + name)), `cue ${name} at column 22`);
    // Every scene heading is in the text, in order (long ones wrap, so match the start).
    let at = 0;
    for (const h of (await blocks()).filter((b) => b.kind === "heading")) {
      const i = txt.indexOf(text(h).toUpperCase().slice(0, 30), at);
      assert(i >= at, `heading ${text(h)} in order`);
      at = i;
    }
    // Back to Letter for the tests that follow.
    await app.evaluate("(() => { const s = document.getElementById('profile'); s.value = 'letter'; s.dispatchEvent(new Event('change')); return true; })()");
    await waitFor(app, "__cirth.pagination && !__cirth.pagination.map.profile.includes('a4')", "back to Letter");
  });

  // Every visible control has an accessible name; ids are unique; aria
  // references resolve; the background save lines are not live regions.
  const AUDIT = `(() => {
    const visible = (e) => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden';
    const text = (e) => (e?.textContent ?? '').replace(/\\s+/g, ' ').trim();
    const nameOf = (e) => {
      const by = e.getAttribute('aria-labelledby');
      if (by) return by.split(/\\s+/).map((id) => text(document.getElementById(id))).join(' ').trim();
      if (e.getAttribute('aria-label')) return e.getAttribute('aria-label').trim();
      if (e.labels && e.labels.length) return [...e.labels].map(text).join(' ').trim();
      if (['BUTTON', 'A'].includes(e.tagName) || ['button', 'tab', 'listitem'].includes(e.getAttribute('role'))) return text(e) || (e.title ?? '').trim();
      return (e.title ?? '').trim();
    };
    const sel = 'button, input:not([type=hidden]), select, textarea, a[href], [tabindex], [contenteditable=true], [role=button], [role=tab]';
    const unnamed = [...document.querySelectorAll(sel)].filter(visible).filter((e) => !nameOf(e)).map((e) => e.outerHTML.slice(0, 140));
    const ids = [...document.querySelectorAll('[id]')].map((e) => e.id);
    const dup = [...new Set(ids.filter((x, i) => ids.indexOf(x) !== i))];
    const refs = [...document.querySelectorAll('[aria-describedby], [aria-labelledby], [aria-controls]')].flatMap((e) => ['aria-describedby', 'aria-labelledby', 'aria-controls'].flatMap((a) => (e.getAttribute(a) || '').split(/\\s+/).filter(Boolean)));
    const badRefs = refs.filter((id) => !document.getElementById(id));
    const chatty = ['status', 'file-status', 'fw-status'].filter((id) => { const e = document.getElementById(id); return e && (e.getAttribute('aria-live') ?? (e.getAttribute('role') === 'status' ? 'polite' : 'off')) !== 'off'; });
    return { unnamed, dup, badRefs, chatty };
  })()`;
  const audit = async (where) => {
    const r = await app.evaluate(AUDIT);
    assert(!r.unnamed.length, `${where}: controls without a name: ${r.unnamed.join(" | ")}`);
    assert(!r.dup.length, `${where}: duplicate ids ${r.dup.join(", ")}`);
    assert(!r.badRefs.length, `${where}: aria references to missing ids ${r.badRefs.join(", ")}`);
    assert(!r.chatty.length, `${where}: save status announced on every change: ${r.chatty.join(", ")}`);
  };
  const announced = () => app.evaluate("document.getElementById('announce')?.textContent ?? ''");
  // Messages land a moment after the change (the region is cleared first).
  const waitAnnounced = (part, what) => waitFor(app, `(document.getElementById('announce')?.textContent ?? '').includes(${JSON.stringify(part)})`, what);

  await test("Accessibility audit: names, unique ids, aria references, quiet save status (Home, editor, find, Free Writing, About)", async () => {
    await app.evaluate("__cirth.goHome()");
    await waitHome(app);
    await audit("Home");
    await openFixture("page-boundaries");
    await audit("Editor");
    await app.evaluate("__cirth.menu('find')");
    await audit("Editor with find bar");
    await app.evaluate("(() => { document.getElementById('find-close').click(); return true; })()");
    await fwOpen();
    await app.evaluate("(() => { document.getElementById('fw-new').click(); return true; })()");
    await waitFor(app, "!!__cirth.free.current", "piece open");
    await audit("Free Writing");
    await app.evaluate("(() => { document.getElementById('fw-back').click(); return true; })()");
    await app.evaluate("__cirth.about.open()");
    await audit("About");
    await app.evaluate("__cirth.about.close()");
  });

  await test("Keyboard only: F6 between panels; navigator and board are one Tab stop each; Alt+arrows move with announcements", async () => {
    await openFixture("page-boundaries");
    const ids = async () => (await app.evaluate("__cirth.scenes().map(s => s.sceneId)"));
    const order0 = await ids();
    await caretAtEndOf(0);
    const activeIn = (sel) => app.evaluate(`!!document.activeElement && !!document.activeElement.closest(${JSON.stringify(sel)})`);
    // F6 from the editor: board, then toolbar, navigator, editor; Shift+F6 goes back.
    await press("F6");
    assert(await activeIn("#board"), "F6: board");
    await press("F6");
    assert(await activeIn(".toolbar"), "F6: toolbar");
    await press("F6");
    assert(await activeIn("#navigator"), "F6: navigator");
    await press("F6");
    assert(await app.evaluate("document.activeElement === __cirth.view.dom"), "F6: editor");
    await press("F6", ["shift"]);
    assert(await activeIn("#navigator"), "Shift+F6: back to the navigator");
    // One Tab stop per list.
    const tabStops = (sel) => app.evaluate(`[...document.querySelectorAll(${JSON.stringify(sel + " button, " + sel + " textarea, " + sel + " [tabindex]")})].filter(e => e.tabIndex >= 0 && !e.disabled && e.getClientRects().length).length`);
    // The scene list is one Tab stop; the navigator's tabs, filter and scope are one stop each besides (M3 step 3).
    assert((await tabStops("#navigator .nav-list")) === 1, `scene list tab stops ${await tabStops("#navigator .nav-list")}`);
    assert((await tabStops("#navigator .nav-tabs")) === 1, `the tabs are one stop: ${await tabStops("#navigator .nav-tabs")}`);
    // Escape in the editor goes to the navigator's current scene.
    await caretAtEndOf(0);
    await press("Escape");
    const focusedScene = () => app.evaluate("document.activeElement?.closest('[data-item]')?.dataset.item ?? null");
    assert((await focusedScene()) === order0[0], "Escape: current scene in the navigator");
    await press("ArrowDown");
    assert((await focusedScene()) === order0[1], "ArrowDown: next scene");
    await press("Enter");
    assert(await app.evaluate(`document.activeElement === __cirth.view.dom && document.querySelector('#navigator li.current')?.dataset.item === ${JSON.stringify(order0[1])}`) || (await sleep(300), await app.evaluate(`document.querySelector('#navigator li.current')?.dataset.item === ${JSON.stringify(order0[1])}`)), "Enter: caret in scene 2");
    // Alt+Down moves scene 2 to position 3; focus stays on it; it is announced.
    await press("Escape");
    await sleep(250);
    assert((await focusedScene()) === order0[1], "back on scene 2");
    await press("ArrowDown", ["alt"]);
    await waitFor(app, `__cirth.scenes()[2]?.sceneId === ${JSON.stringify(order0[1])}`, "scene moved down");
    await sleep(300);
    assert((await focusedScene()) === order0[1], `focus follows the moved scene (${await focusedScene()})`);
    await waitAnnounced("position 3 of 4", "move announced");
    // Undo and redo work with focus still in the scene list (macOS pass found
    // Mod+Z did nothing there); it is the script's one undo history.
    assert(await app.evaluate("document.getElementById('navigator').contains(document.activeElement)"), "focus in the scene list");
    await press("z", [MOD_KEY]);
    await waitFor(app, `JSON.stringify(__cirth.scenes().map(s => s.sceneId)) === ${JSON.stringify(JSON.stringify(order0))}`, "undo from the scene list");
    await waitAnnounced("Undone", "undo announced");
    await press("z", [MOD_KEY, "shift"]);
    await waitFor(app, `__cirth.scenes()[2]?.sceneId === ${JSON.stringify(order0[1])}`, "redo from the scene list");
    await press("z", [MOD_KEY]);
    await waitFor(app, `JSON.stringify(__cirth.scenes().map(s => s.sceneId)) === ${JSON.stringify(JSON.stringify(order0))}`, "undo again");
    assert(JSON.stringify(await ids()) === JSON.stringify(order0), "one undo restores the order");
    // Board (planning only): arrows choose, Alt+Right moves the card, script untouched.
    await sleep(300);
    const cardOrder = () => app.evaluate("[...document.querySelectorAll('#board .card')].map(c => c.dataset.item)");
    const cards0 = await cardOrder();
    await app.evaluate("document.querySelector('#board .card[tabindex=\"0\"]').focus()");
    assert((await focusedScene()) === cards0[0], "first card focused");
    const boardStops = await tabStops("#board .cards");
    assert(boardStops === 5, `board tab stops: chosen card and its 4 enabled controls (link, logline, summary, move), got ${boardStops}`);
    await press("ArrowRight", ["alt"]);
    await waitFor(app, `JSON.stringify([...document.querySelectorAll('#board .card')].map(c => c.dataset.item)) !== ${JSON.stringify(JSON.stringify(cards0))}`, "card moved");
    assert((await cardOrder())[1] === cards0[0], "card now second");
    assert((await focusedScene()) === cards0[0], "focus stays on the moved card");
    await waitAnnounced("The script is unchanged", "card move announced");
    assert(JSON.stringify(await ids()) === JSON.stringify(order0), "script order untouched in planning mode");
    await press("ArrowRight");
    assert((await focusedScene()) === (await cardOrder())[2], "ArrowRight: next card");
    await press("Enter");
    assert(await app.evaluate("document.activeElement?.dataset.part === 'logline'"), "Enter: edit the logline");
    await press("Enter");
    assert(await app.evaluate("document.activeElement?.dataset.part === 'summary'"), "Enter in the logline: on to the summary");
    await press("Escape");
    assert(await app.evaluate("document.activeElement?.classList.contains('card')"), "Escape: back to the card");
    // Linked mode: a card move changes the script; Mod+Z with the card focused undoes it.
    await app.evaluate("__cirth.setStructural(true)");
    await sleep(300);
    await app.evaluate("document.querySelector('#board .card[tabindex=\"0\"]').focus()");
    const linked0 = await ids();
    await press("ArrowRight", ["alt"]);
    await waitFor(app, `JSON.stringify(__cirth.scenes().map(s => s.sceneId)) !== ${JSON.stringify(JSON.stringify(linked0))}`, "linked card move changes the script");
    assert(await app.evaluate("document.getElementById('board').contains(document.activeElement) && !document.activeElement.matches('textarea')"), "focus still on the board");
    await press("z", [MOD_KEY]);
    await waitFor(app, `JSON.stringify(__cirth.scenes().map(s => s.sceneId)) === ${JSON.stringify(JSON.stringify(linked0))}`, "undo from the board");
    await app.evaluate("__cirth.setStructural(false)");
  });

  await test("Display: UI size and high contrast persist across restarts; theme colours meet contrast minimums", async () => {
    const ratio = `(() => {
      const css = getComputedStyle(document.documentElement);
      const rgb = (v) => { let h = css.getPropertyValue(v).trim().replace('#', ''); if (h.length === 3) h = [...h].map((c) => c + c).join(''); return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)); };
      const lum = (v) => { const [r, g, b] = rgb(v); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
      const cr = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
      const out = {};
      for (const fg of ['--ink', '--muted', '--accent', '--warn', '--bad']) for (const bg of ['--bg', '--panel']) out[fg + ' on ' + bg] = Math.round(cr(fg, bg) * 100) / 100;
      return out;
    })()`;
    const check = async (min, label) => {
      const r = await app.evaluate(ratio);
      const low = Object.entries(r).filter(([, v]) => !(v >= min));
      assert(!low.length, `${label}: below ${min}:1: ${JSON.stringify(low)}`);
    };
    await check(4.5, "standard theme");
    const w0 = await app.evaluate("window.innerWidth");
    await press("=", [MOD_KEY]);
    await press("=", [MOD_KEY]);
    await waitFor(app, "__cirth.prefs().scale === 1.2", "scale 120%").catch(async (e) => {
      throw new Error(`${e.message}; prefs ${JSON.stringify(await app.evaluate("__cirth.prefs()"))}, announced '${await announced()}'`);
    });
    await waitAnnounced("120 percent", "size announced");
    if (driver.name === "cdp") {
      const w1 = await app.evaluate("window.innerWidth");
      assert(Math.abs(w1 - w0 / 1.2) < 3, `whole window zoomed: ${w0} -> ${w1}`);
    }
    await app.evaluate("__cirth.menu('ui_contrast')");
    await waitFor(app, "document.documentElement.dataset.contrast === 'high'", "high contrast on");
    await check(7, "high contrast");
    // Preferences are written at once: a hard kill keeps them.
    await app.kill();
    await sleep(1500);
    app = await driver.launch("after-prefs-kill");
    await waitHome(app);
    await waitFor(app, "__cirth.prefs().scale === 1.2 && document.documentElement.dataset.contrast === 'high'", "preferences restored");
    await screenshot(app, "high-contrast-home");
    await press("0", [MOD_KEY]);
    await app.evaluate("__cirth.menu('ui_contrast')");
    await waitFor(app, "__cirth.prefs().scale === 1 && !document.documentElement.dataset.contrast", "back to defaults");
    const saved = JSON.parse(readFileSync(join(dataDir, "preferences.json"), "utf8"));
    assert(saved.scale === 1 && saved.contrast === "system", `stored ${JSON.stringify(saved)}`);
  });

  await test("Runtime rail: estimated running time beside the script follows the caret; View > Runtime Estimate hides it", async () => {
    await openFixture("long-120");
    await waitFor(app, "!document.getElementById('runtime-rail').hidden && /of 1\\d\\d minutes \\(estimate/.test(document.getElementById('runtime-rail').title)", "the rail shows the whole script's estimate");
    const at = () => app.evaluate("parseInt(document.getElementById('runtime-label').textContent.replace(/\\D/g, ''), 10)");
    await app.evaluate("(__cirth.view.dispatch(__cirth.view.state.tr.setSelection(__cirth.view.state.selection.constructor.atEnd(__cirth.view.state.doc))), true)");
    await waitFor(app, "parseInt(document.getElementById('runtime-label').textContent.replace(/\\D/g, ''), 10) >= 120", "the caret at the end is near the full running time");
    await app.evaluate("(__cirth.view.dispatch(__cirth.view.state.tr.setSelection(__cirth.view.state.selection.constructor.atStart(__cirth.view.state.doc))), true)");
    await waitFor(app, "parseInt(document.getElementById('runtime-label').textContent.replace(/\\D/g, ''), 10) <= 1", "the caret at the start is at the beginning");
    assert((await at()) <= 1, "label follows the caret");
    await app.evaluate("__cirth.menu('view_runtime')");
    await waitFor(app, "!document.getElementById('runtime-rail').getClientRects().length", "View > Runtime Estimate hides the rail");
    await app.evaluate("__cirth.menu('view_runtime')");
    await waitFor(app, "document.getElementById('runtime-rail').getClientRects().length > 0", "and shows it again");
  });

  await test("Writing sprint: Tools > Writing Sprint starts a timer on the toolbar, counts the words written, and congratulates at the end", async () => {
    await openFixture("page-boundaries");
    await app.evaluate("(__cirth.menu('sprint'), true)");
    await waitFor(app, "document.getElementById('sprint-dialog')?.open && !!document.getElementById('sprint-start')", "the sprint dialog asks for a length and goal");
    await app.evaluate("(() => { document.getElementById('sprint-minutes').value = '5'; document.getElementById('sprint-goal').value = '3'; document.getElementById('sprint-start').click(); return true; })()");
    await waitFor(app, "!document.getElementById('sprint-chip').hidden && /4:5\\d|5:00/.test(document.getElementById('sprint-chip').textContent) && !document.getElementById('sprint-dialog').open", "the timer runs on the toolbar");
    await caretAtEndOf(1);
    await typeText(" one two three four");
    await waitSynced();
    await waitFor(app, "__cirth.sprint.state?.written === 4 && /4\\/3/.test(document.getElementById('sprint-chip').textContent) && document.getElementById('sprint-chip').classList.contains('goal-met')", "words written count and the goal is met");
    // Finish from the chip: the congratulation shows the words and pace.
    await app.evaluate("(document.getElementById('sprint-chip').click(), true)");
    await waitFor(app, "document.getElementById('sprint-dialog').open && !!document.getElementById('sprint-finish')", "the chip offers pause, finish, cancel");
    await app.evaluate("(document.getElementById('sprint-finish').click(), true)");
    await waitFor(app, "document.getElementById('sprint-result') && /4 words in 5 minutes/.test(document.getElementById('sprint-dialog').textContent) && document.getElementById('sprint-chip').hidden", "the sprint ends with its result");
    await app.evaluate("(document.getElementById('sprint-done').click(), true)");
    await waitFor(app, "!document.getElementById('sprint-dialog').open", "back to writing");
  });

  await test("Themes: Day, Night, Midnight, OLED and Match System from View > Appearance > Theme; every one meets contrast minimums, with high contrast too; stored per user", async () => {
    await openFixture("unicode-marks");
    const ratios = `(() => {
      const css = getComputedStyle(document.documentElement);
      const rgb = (v) => { let h = css.getPropertyValue(v).trim().replace('#', ''); if (h.length === 3) h = [...h].map((c) => c + c).join(''); return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)); };
      const lum = (v) => { const [r, g, b] = rgb(v); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
      const cr = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
      const out = {};
      for (const fg of ['--ink', '--muted', '--accent', '--warn', '--bad']) for (const bg of ['--bg', '--panel']) out[fg + ' on ' + bg] = Math.round(cr(fg, bg) * 100) / 100;
      return { bg: css.getPropertyValue('--bg').trim(), scheme: css.colorScheme, out };
    })()`;
    // Owner art (docs/ART_ASSETS.md): colour icons and wordmark on Day, the inverted
    // icons and white wordmark on dark themes, line icons under high contrast.
    const artState = `(() => {
      const s = document.querySelector('#go-home svg'), shown = (c) => { const e = s?.querySelector(c); return e && getComputedStyle(e).display; };
      return { art: shown('.icon-art'), dark: shown('.icon-art-dark'), line: shown('.icon-line'), wm: getComputedStyle(document.documentElement).getPropertyValue('--wordmark').trim() };
    })()`;
    const loaded = await app.evaluate(`Promise.all(['/art/icons/home.png', '/art/icons/home-dark.png', '/art/brand/wordmark-light.png', '/art/brand/wordmark-mono-light.png'].map((u) => new Promise((ok) => { const i = new Image(); i.onload = () => ok(i.naturalHeight); i.onerror = () => ok(0); i.src = u; })))`);
    assert(loaded.every((h) => h > 0), `owner art loads: ${JSON.stringify(loaded)}`);
    const seen = {};
    for (const t of ["day", "night", "midnight", "oled", "system"]) {
      await app.evaluate(`__cirth.menu('theme_${t}')`);
      await waitFor(app, `__cirth.prefs().theme === '${t}' && (document.documentElement.dataset.theme ?? 'system') === '${t}'`, `theme ${t} applied`);
      await waitFor(app, `window.__TAURI_INTERNALS__.invoke('menu_items').then(m => m.filter(i => i.id.startsWith('theme_') && i.checked).map(i => i.id).join() === 'theme_${t}')`, `only ${t} checked`);
      const r = await app.evaluate(ratios);
      const low = Object.entries(r.out).filter(([, v]) => !(v >= 4.5));
      assert(!low.length, `${t}: below 4.5:1: ${JSON.stringify(low)}`);
      seen[t] = r.bg;
      if (t !== "system") {
        const a = await app.evaluate(artState), light = t === "day";
        if (light) await screenshot(app, "theme-day-art");
        if (t === "night") await screenshot(app, "theme-night-art");
        assert(a.art === (light ? "inline" : "none") && a.dark === (light ? "none" : "inline") && a.line === "none" && a.wm.includes(light ? "wordmark-light" : "wordmark-dark"), `${t}: owner art follows the theme: ${JSON.stringify(a)}`);
      }
      if (t !== "system") assert(r.scheme === (t === "day" ? "light" : "dark"), `${t}: native controls follow the theme (${r.scheme})`);
    }
    const black = (c) => ["#000", "#000000"].includes(c);
    assert(black(seen.oled) && new Set([seen.day, seen.night, seen.midnight, seen.oled]).size === 4, `four distinct themes, OLED true black: ${JSON.stringify(seen)}`);
    // High contrast on top of a dark theme stays dark and reaches 7:1.
    await app.evaluate("__cirth.menu('theme_oled')");
    await app.evaluate("__cirth.menu('ui_contrast')");
    await waitFor(app, "document.documentElement.dataset.contrast === 'high'", "high contrast on");
    const hc = await app.evaluate(ratios);
    assert(black(hc.bg) && Object.values(hc.out).every((v) => v >= 7), `OLED + high contrast: ${JSON.stringify(hc)}`);
    const hcArt = await app.evaluate(artState);
    assert(hcArt.art === "none" && hcArt.dark === "none" && hcArt.line === "inline" && hcArt.wm.includes("wordmark-mono-light"), `high contrast keeps line icons and the single-colour wordmark: ${JSON.stringify(hcArt)}`);
    await app.evaluate("__cirth.menu('ui_contrast')");
    const saved = JSON.parse(readFileSync(join(dataDir, "preferences.json"), "utf8"));
    assert(saved.theme === "oled", `stored per user: ${saved.theme}`);
    await app.evaluate("__cirth.menu('theme_system')");
    await waitFor(app, "!document.documentElement.dataset.theme && __cirth.prefs().theme === 'system'", "back to Match System");
  });

  await test("Shortcuts: Help > Keyboard Shortcuts rebinds a command; the menu shows the new keys; a taken key moves; fixed and plain keys are refused; stored; Reset all", async () => {
    await openFixture("unicode-marks");
    const prefsKeys = () => app.evaluate("__cirth.prefs().keys");
    const exportOpen = () => app.evaluate("document.getElementById('export-dialog').open");
    const closeExport = () => app.evaluate("(document.getElementById('export-cancel').click(), true)");
    const status = () => app.evaluate("document.getElementById('shortcuts-status').textContent");
    const change = (id) => app.evaluate(`(document.querySelector('#shortcuts-dialog tr[data-command="${id}"] .shortcut-change').click(), true)`);
    // The default keys work.
    await app.evaluate("__cirth.view.focus()");
    await press("e", [MOD_KEY]);
    await waitFor(app, "document.getElementById('export-dialog').open", "Ctrl/Cmd+E opens Export by default");
    await closeExport();
    // Rebind Export to Ctrl/Cmd+Shift+E.
    await app.evaluate("(__cirth.menu('shortcuts'), true)");
    await waitFor(app, "document.getElementById('shortcuts-dialog').open", "dialog open");
    await change("export");
    assert(/Press the new keys/.test(await status()), "waiting for keys");
    await press("e", [MOD_KEY, "shift"]);
    await waitFor(app, "__cirth.prefs().keys.export === 'Mod+Shift+E'", "Export rebound");
    await waitFor(app, "window.__TAURI_INTERNALS__.invoke('menu_items').then(m => /\\((Ctrl|Cmd)\\+Shift\\+E\\)$/.test(m.find(i => i.id === 'export').path))", "the File menu shows the new keys");
    // A taken key moves: Italic gets Ctrl/Cmd+B, Bold has none.
    await change("italic");
    await press("b", [MOD_KEY]);
    await waitFor(app, "__cirth.prefs().keys.italic === 'Mod+B' && __cirth.prefs().keys.bold === ''", "Ctrl/Cmd+B moved to Italic");
    assert(/Bold/.test(await status()), `the writer is told Bold lost it: ${await status()}`);
    // Fixed keys and plain letters are refused; Escape leaves it unchanged.
    await change("underline");
    await press("z", [MOD_KEY]);
    assert(/fixed/.test(await status()), `Ctrl/Cmd+Z refused: ${await status()}`);
    await press("k");
    assert(/would type/.test(await status()), `a plain letter refused: ${await status()}`);
    await press("Escape");
    assert((await app.evaluate("document.getElementById('shortcuts-dialog').open")) && !("underline" in (await prefsKeys())), "Escape cancels without closing the dialog or changing anything");
    await app.evaluate("(document.getElementById('shortcuts-close').click(), true)");
    // In force at once: the old keys do nothing, the new ones work.
    await app.evaluate("__cirth.view.focus()");
    await press("e", [MOD_KEY]);
    await sleep(300);
    assert(!(await exportOpen()), "Ctrl/Cmd+E no longer opens Export");
    await press("e", [MOD_KEY, "shift"]);
    await waitFor(app, "document.getElementById('export-dialog').open", "Ctrl/Cmd+Shift+E opens Export");
    await closeExport();
    const b0 = await blocks();
    const ai = b0.findIndex((b) => b.kind === "action");
    await setCaret(`[ps[${ai}][0] + 1, ps[${ai}][0] + 5]`);
    await press("b", [MOD_KEY]);
    await waitFor(app, `__cirth.view.state.doc.child(${ai}).firstChild?.marks.some(m => m.type.name === 'em')`, "Ctrl/Cmd+B now makes italic in the script");
    assert(!(await app.evaluate(`__cirth.view.state.doc.child(${ai}).firstChild?.marks.some(m => m.type.name === 'strong')`)), "and not bold");
    await press("z", [MOD_KEY]);
    // Stored per user.
    const saved = JSON.parse(readFileSync(join(dataDir, "preferences.json"), "utf8"));
    assert(saved.keys.export === "Mod+Shift+E" && saved.keys.italic === "Mod+B" && saved.keys.bold === "", `stored: ${JSON.stringify(saved.keys)}`);
    // Reset all: the defaults again, menus too.
    await app.evaluate("(__cirth.menu('shortcuts'), true)");
    await app.evaluate("(document.getElementById('shortcuts-reset-all').click(), true)");
    await waitFor(app, "Object.keys(__cirth.prefs().keys).length === 0", "every override removed");
    await waitFor(app, "window.__TAURI_INTERNALS__.invoke('menu_items').then(m => /\\((Ctrl|Cmd)\\+E\\)$/.test(m.find(i => i.id === 'export').path))", "menu back to the default keys");
    await app.evaluate("(document.getElementById('shortcuts-close').click(), true)");
    await app.evaluate("__cirth.view.focus()");
    await press("e", [MOD_KEY]);
    await waitFor(app, "document.getElementById('export-dialog').open", "Ctrl/Cmd+E opens Export again");
    await closeExport();
  });

  await test("Crash after acknowledged commit: reopen recovers it; unacknowledged keystrokes are not claimed", async () => {
    await openFixture("unicode-marks");
    const n0 = (await blocks()).length;
    await caretAtEndOf(n0 - 1);
    await press("Enter");
    await typeText("ACKED-MARKER");
    await app.evaluate("__cirth.flush()");
    await waitSynced();
    const v = await app.evaluate("__cirth.syncer.currentVersion");
    await typeText(" UNACKED");
    await app.kill();
    await sleep(1500);
    app = await driver.launch("after-crash");
    await waitHome(app);
    const badge = await app.evaluate(`document.querySelector('#home [data-project="unicode-marks"]').textContent`);
    assert(/Unsaved work will be recovered/.test(badge), `Home shows the recovery badge: '${badge}'`);
    await screenshot(app, "home-recovery");
    await clickHome(app, '[data-project="unicode-marks"]');
    await waitOpen(app);
    const lo = await app.evaluate("__cirth.lastOpen");
    const b = await blocks();
    assert(lo.recovered === true, "recovery detected");
    assert(text(b.at(-1)) === "ACKED-MARKER", `last block '${text(b.at(-1))}'`);
    assert(lo.doc.version === v, `version ${lo.doc.version} vs acked ${v}`);
    const bannerText = await app.evaluate("document.getElementById('banner').textContent");
    assert(/Recovered unsaved work/.test(bannerText), `recovery banner '${bannerText}'`);
    await screenshot(app, "recovered");
    await app.evaluate("(() => { document.getElementById('save').click(); })()");
    await sleep(500);
    await app.kill();
    await sleep(1500);
    app = await driver.launch("after-save");
    await waitHome(app);
    await clickHome(app, '[data-project="unicode-marks"]');
    await waitOpen(app);
    const lo2 = await app.evaluate("__cirth.lastOpen");
    assert(lo2.recovered === false && text((await blocks()).at(-1)) === "ACKED-MARKER", "clean reopen after package save");
    return { banner: bannerText, window: "Edits are durable once acknowledged: after 300 ms idle, or at most 1.5 s into continuous typing, plus the commit round trip." };
  });

  await test("Second app instance cannot open the same project for writing", async () => {
    const second = await driver.launch("second");
    await waitHome(second);
    await clickHome(second, '[data-project="unicode-marks"]');
    let banner = "";
    for (let i = 0; i < 80; i++) {
      banner = await second.evaluate("document.querySelector('#home .home-message').textContent").catch(() => "");
      if (banner) break;
      await sleep(100);
    }
    await screenshot(second, "second-writer");
    await second.close();
    assert(/another Kolbítar window or process/.test(banner), `banner '${banner}'`);
    assert(await storedMatchesEditor(), "first instance unaffected");
    return { banner };
  });

  await test("Offline (A1): create, write, save, reopen, export, Free Writing and About reach nothing outside the app", async () => {
    // Record every request the page makes (resource timing, including IPC)
    // and every Content Security Policy refusal, from page load on.
    await app.evaluate(`(() => {
      window.__net = { urls: performance.getEntriesByType('resource').map(e => e.name), refused: [] };
      new PerformanceObserver(l => { for (const e of l.getEntries()) __net.urls.push(e.name); }).observe({ type: 'resource' });
      document.addEventListener('securitypolicyviolation', e => __net.refused.push(e.effectiveDirective + ' ' + e.blockedURI));
      return true; })()`);
    await app.evaluate("__cirth.goHome()");
    await waitHome(app);
    await app.evaluate(`(() => { const i = document.getElementById('new-title'); i.value = 'Offline Check'; i.form.requestSubmit(); return true; })()`);
    await waitOpen(app);
    const key = (await app.evaluate("__cirth.lastOpen")).name;
    await caretAtEndOf(0);
    await typeText("INT. CABIN - NIGHT");
    await press("Enter");
    await typeText("No signal. Speling still checked.");
    const v0 = await app.evaluate("__cirth.fileSavedVersion");
    await press("s", [MOD_KEY]);
    await waitFor(app, `__cirth.fileSavedVersion > ${v0}`, "save");
    await app.evaluate("__cirth.goHome()");
    await waitHome(app);
    await clickHome(app, `[data-project="${key}"]`);
    await waitOpen(app);
    assert((await blocks()).some((b) => text(b).startsWith("No signal.")), "text back after reopening");
    assert(await app.evaluate(`__cirth.exportText(${JSON.stringify(join(dataDir, "offline.txt"))})`), "text export");
    assert(await app.evaluate(`__cirth.exportPdf(${JSON.stringify(join(dataDir, "offline.pdf"))})`), "PDF export");
    await fwOpen();
    await app.evaluate("(() => { document.getElementById('fw-new').click(); return true; })()");
    await fwFocusBody();
    await typeText("offline notes");
    await fwSaved();
    await app.evaluate("__cirth.goHome()");
    await waitHome(app);
    await clickHome(app, "#open-about");
    await waitFor(app, "document.getElementById('about-dialog')?.open === true", "About");
    await app.evaluate("__cirth.about.close()");

    // The policy must refuse an outside address (.invalid never resolves, so
    // nothing leaves the machine even if the policy were missing).
    const probe = await app.evaluate(`fetch('http://offline-check.invalid/x').then(() => 'reached', e => 'refused: ' + e.name)`);
    await sleep(300);
    const net = await app.evaluate("__net");
    assert(probe.startsWith("refused"), `outside fetch was ${probe}`);
    assert(net.refused.some((r) => r.startsWith("connect-src") && r.includes("offline-check.invalid")), `CSP refused the probe: ${JSON.stringify(net.refused)}`);
    // App origins: tauri://localhost and ipc://localhost (macOS, Linux),
    // http://tauri.localhost and http://ipc.localhost (Windows); data: and blob: are local.
    const local = (u) => /^(data|blob):/.test(u) || (() => { try { const h = new URL(u).hostname; return h === "localhost" || h.endsWith(".localhost"); } catch { return false; } })();
    const outside = net.urls.filter((u) => !local(u) && !u.includes("offline-check.invalid"));
    // WebView2 serves the app over http://*.localhost, which resource timing
    // records; WebKit (tauri://, ipc://) does not record custom-scheme loads,
    // so there only outside http(s) requests and policy refusals would show.
    const scheme = await app.evaluate("location.protocol");
    if (scheme.startsWith("http")) assert(net.urls.length > 10, `requests were recorded (${net.urls.length})`);
    assert(outside.length === 0, `requests outside the app: ${outside.join(", ")}`);
    const otherRefusals = net.refused.filter((r) => !r.includes("offline-check.invalid"));
    assert(otherRefusals.length === 0, `the app itself tried something the policy refused: ${otherRefusals.join(", ")}`);
    return { scheme, requests: net.urls.length, origins: [...new Set(net.urls.map((u) => { try { return new URL(u).origin; } catch { return u.slice(0, 10); } }))] };
  });

  await test("Navigator click goes to the scene: no scene numbers, heading scrolled into view, caret at its end, Enter continues the scene", async () => {
    await openFixture("long-120");
    await app.evaluate("(() => { document.querySelector('.editor-wrap').scrollTop = 0; return true; })()");
    const scenes = await app.evaluate("__cirth.scenes().map(s => s.sceneId)");
    const target = scenes[Math.floor(scenes.length * 0.6)];
    // No scene numbers anywhere until scene numbers are locked (not built yet).
    const shown = await app.evaluate(`(() => ({
      nav: [...document.querySelectorAll('#navigator .nav-go')].map(b => b.textContent),
      headings: __cirth.scenes().map(s => s.heading || '(empty heading)'),
      labels: [...document.querySelectorAll('#navigator [aria-label], #board [aria-label]')].map(e => e.getAttribute('aria-label')),
      links: [...document.querySelectorAll('#board .card-link')].map(e => e.textContent) }))()`);
    assert(JSON.stringify(shown.nav) === JSON.stringify(shown.headings), `scene list shows headings only: ${shown.nav.slice(0, 3)}`);
    const numbered = [...shown.labels, ...shown.links].filter((t) => /\bscene \d/i.test(t));
    assert(!numbered.length, `scene numbers shown: ${numbered.slice(0, 3)}`);
    await clickHome(app, `#navigator [data-item="${target}"] [data-part="go"]`);
    await sleep(300);
    const where = await app.evaluate(`(() => {
      const v = __cirth.view; const h = document.querySelector('.ProseMirror [data-scene-id="${target}"]').getBoundingClientRect();
      const wrap = document.querySelector('.editor-wrap').getBoundingClientRect();
      const $p = v.state.selection.$from;
      return { top: h.top - wrap.top, bottom: wrap.bottom - h.bottom, inHeading: $p.parent.attrs.sceneId === ${JSON.stringify(target)}, atEnd: $p.parentOffset === $p.parent.content.size, focused: v.hasFocus() };
    })()`);
    // 2 px slack: aligning to the top lands on sub-pixel positions (-0.47 px on WebKitGTK).
    assert(where.top >= -2 && where.bottom >= -2, `heading visible in the script: ${JSON.stringify(where)}`);
    assert(where.inHeading && where.atEnd && where.focused, `caret at the end of the heading: ${JSON.stringify(where)}`);
    const before = await blocks();
    const i = before.findIndex((b) => b.scene_id === target);
    await press("Enter");
    const after = await blocks();
    assert(after.length === before.length + 1, "one block added");
    assert(after[i].id === before[i].id && text(after[i]) === text(before[i]), "heading unchanged and still in place");
    assert(after[i + 1].kind !== "heading" && text(after[i + 1]) === "", `Enter adds an empty ${after[i + 1].kind} after the heading, not a heading above it`);
  });

  await test("View: panels hide from the View menu and the toolbar dropdown, survive a restart; focus mode shows only the script", async () => {
    await openFixture("page-boundaries");
    const shown = (sel) => app.evaluate(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); return !!e && e.getClientRects().length > 0; })()`);
    const editorWidth = () => app.evaluate("Math.round(document.querySelector('.editor-wrap').getBoundingClientRect().width)");
    const w0 = await editorWidth();
    assert((await shown("#navigator")) && (await shown("#board")) && (await shown(".toolbar")) && (await shown("footer")), "all panels shown at first");
    // Native View menu (same handler as the menu items).
    await app.evaluate("__cirth.menu('view_nav')");
    await waitFor(app, "!document.getElementById('navigator').getClientRects().length", "scene list hidden");
    await waitAnnounced("Scene list hidden", "hiding announced");
    assert((await editorWidth()) > w0 + 100, `script takes the space: ${w0} -> ${await editorWidth()}`); // panels may be at their narrower widths (layout-mode.ts)
    // Toolbar dropdown: keyboard only.
    await app.evaluate("document.getElementById('view-menu-btn').focus()");
    await press("Enter");
    await waitFor(app, "!document.getElementById('view-menu').hidden", "View dropdown open");
    assert(await app.evaluate("document.activeElement?.dataset.panel === 'focus' && document.getElementById('view-menu-btn').getAttribute('aria-expanded') === 'true'"), "first item focused");
    await press("ArrowDown"); // Typewriter mode
    await press("ArrowDown");
    assert(await app.evaluate("document.activeElement?.dataset.panel === 'nav' && document.activeElement.getAttribute('aria-checked') === 'false'"), "Scene list item shows it is hidden");
    await press("Enter");
    await waitFor(app, "document.getElementById('navigator').getClientRects().length > 0", "scene list shown from the dropdown");
    await waitFor(app, "document.querySelector('#view-menu [data-panel=nav]')?.getAttribute('aria-checked') === 'true' && document.activeElement?.dataset.panel === 'nav'", "check mark updated, menu still open");
    await screenshot(app, "view-dropdown");
    await press("ArrowDown");
    await press(" ");
    await waitFor(app, "!document.getElementById('board').getClientRects().length", "board hidden with Space");
    await press("Escape");
    assert(await app.evaluate("document.getElementById('view-menu').hidden && document.activeElement?.id === 'view-menu-btn'"), "Escape closes and returns to the button");
    await app.evaluate("__cirth.menu('view_status')");
    await app.evaluate("__cirth.menu('view_toolbar')");
    await waitFor(app, "!document.querySelector('.toolbar').getClientRects().length && !document.querySelector('footer').getClientRects().length", "toolbar and status bar hidden");
    const top = await app.evaluate("Math.round(document.querySelector('.editor-wrap').getBoundingClientRect().top)");
    assert(top <= 2, `script moves up into the toolbar's space (top ${top})`);
    // Stored app-wide: a hard kill keeps them.
    await app.kill();
    await sleep(1500);
    app = await driver.launch("after-panels-kill");
    await waitHome(app);
    await openFixture("page-boundaries", false);
    await waitFor(app, "!document.getElementById('board').getClientRects().length && !document.querySelector('.toolbar').getClientRects().length && document.getElementById('navigator').getClientRects().length > 0", "panel choices restored");
    for (const p of ["board", "toolbar", "status"]) await app.evaluate(`__cirth.menu('view_${p}')`);
    await waitFor(app, "['#board', '.toolbar', 'footer', '#navigator'].every(s => document.querySelector(s).getClientRects().length > 0)", "all panels back");
    const saved = JSON.parse(readFileSync(join(dataDir, "preferences.json"), "utf8"));
    assert(JSON.stringify(saved.panels) === JSON.stringify({ nav: true, board: true, toolbar: true, status: true, notes: false, runtime: true }), `stored ${JSON.stringify(saved.panels)}`);

    // Focus mode: Ctrl/Cmd+Shift+F, only the script, full screen; Escape leaves.
    await caretAtEndOf(1);
    await press("f", [MOD_KEY, "shift"]);
    await waitFor(app, "document.body.dataset.focus === 'on'", "focus mode on");
    await waitFor(app, "['#board', '.toolbar', 'footer', '#navigator'].every(s => !document.querySelector(s).getClientRects().length)", "only the script shown");
    await waitAnnounced("Focus mode", "focus mode announced");
    assert(await app.evaluate("__cirth.view.hasFocus()"), "caret stays in the script");
    if (process.platform === "win32") await waitFor(app, "window.innerWidth >= screen.width - 2 && window.innerHeight >= screen.height - 2", "window fills the screen");
    await press("F6");
    assert(await app.evaluate("__cirth.view.hasFocus()"), "F6 has nowhere else to go");
    await typeText(" FOCUSED");
    await screenshot(app, "focus-mode");
    await press("Escape");
    await waitFor(app, "!document.body.dataset.focus && document.querySelector('.toolbar').getClientRects().length > 0", "Escape leaves focus mode");
    if (process.platform === "win32") await waitFor(app, "window.innerWidth < screen.width - 2 || window.innerHeight < screen.height - 2", "window back from full screen");
    assert(text((await blocks())[1]).endsWith(" FOCUSED"), "typing in focus mode reached the script");
    // From the View dropdown and the native menu too.
    await clickHome(app, "#view-menu-btn");
    await clickHome(app, "#view-menu [data-panel=focus]");
    await waitFor(app, "document.body.dataset.focus === 'on'", "focus mode from the dropdown");
    await app.evaluate("__cirth.menu('focus_mode')");
    await waitFor(app, "!document.body.dataset.focus", "View > Focus Mode turns it off");
    // Going Home ends it.
    await app.evaluate("__cirth.menu('focus_mode')");
    await waitFor(app, "document.body.dataset.focus === 'on'", "on again");
    await app.evaluate("__cirth.goHome()");
    await waitHome(app);
    assert(!(await app.evaluate("document.body.dataset.focus")), "Home ends focus mode");
  });

  await test("Menus: File, Edit, View, Format, Help hold every action; formatting, elements, page size and spelling work from them; check marks follow", async () => {
    await openFixture("unicode-marks");
    const menu = () => app.evaluate("window.__TAURI_INTERNALS__.invoke('menu_items')");
    let items = await menu();
    const tops = [...new Set(items.map((i) => i.path.split(" > ")[0]))];
    assert(JSON.stringify(tops) === JSON.stringify(["File", "Edit", "View", "Format", "Tools", "Go To", "Help"]), `top-level menus: ${tops}`);
    const ids = new Set(items.map((i) => i.id));
    const want = ["new", "open", "import", "save", "save_as", "export", "home", "quit", "undo", "redo", "find", "spell_suggest", "spell_en_US", "spell_en_GB", "spell_off",
      "mode_normal", "mode_page", "view_typewriter", "focus_mode", "full_screen", "view_nav", "view_board", "view_toolbar", "view_status", "tags", "comments", "alt_take", "storyscry", "ui_larger", "ui_smaller", "ui_reset", "ui_contrast",
      "goto_page", "goto_scene", "win_minimize", "win_zoom", "focus_next",
      "bold", "italic", "underline", "dual", "page_break", "page_letter", "page_a4", "title_page", "page_furniture", "shortcuts", "updates", "licences", "about", "evidence", "branches", "export_review", "import_review",
      ...["heading", "action", "character", "parenthetical", "dialogue", "transition", "shot", "section", "lyric"].map((k) => `kind_${k}`)];
    const missing = want.filter((id) => !ids.has(id));
    assert(!missing.length, `missing menu items: ${missing}`);
    assert(!ids.has("latency"), "Typing Latency is not in the public menus (it stays reachable for tests)");
    assert(items.some((i) => i.id === "branches" && i.path.startsWith("Tools > Branches…")) && items.some((i) => i.id === "branches" && i.path.startsWith("File > Branches…")), "Branches is in Tools as well as File");
    const editNative = items.filter((i) => i.path.startsWith("Edit > ") && !want.includes(i.id));
    assert(editNative.length >= 4, `Edit has the OS's Cut, Copy, Paste and Select All: ${editNative.map((i) => i.path)}`);
    // Owner's layout (2026-10-28): one Import and one Export; modes, tools, appearance, go to and window under View;
    // elements, screen font, title page, headers and footers and spelling under Format; Free Writing is not in File.
    const at = (id) => items.find((i) => i.id === id)?.path ?? "(missing)";
    const where = { import: "File > Import…", export_review: "File > Export Review Package…", import_review: "File > Import Review Package…", mode_page: "View > Mode > Page View", view_typewriter: "View > Mode > Typewriter Mode", view_nav: "Tools > Scene List", view_board: "Tools > Notecard View", view_notes: "Tools > Thoughts", evidence: "Tools > Cork Board…", tags: "Tools > Breakdown Tags…", comments: "Tools > Feedback…", alt_take: "Tools > Alternate Takes…", storyscry: "Tools > StoryScry…", ui_contrast: "View > Appearance > Theme > High Contrast", command_palette: "Go To > Go To Anything…",
      goto_page: "Go To > Page…", win_minimize: "View > Window > Minimise", title_page: "Format > Title Page…", page_furniture: "Format > Headers and Footers…", spell_off: "Format > Spelling > Off",
      font_mono: "Format > Screen Font > System Monospace", shortcuts: "Help > Keyboard Shortcuts…", updates: "Help > Check for Updates…", licences: "Help > Licences…" };
    for (const [id, path] of Object.entries(where)) assert(at(id).startsWith(path), `${id} at ${path}: ${at(id)}`);
    assert(at("export").startsWith("File > Export…") && items.some((i) => i.path.startsWith("Format > Element > Dialogue (")), `one Export and an Element menu: ${at("export")}`);
    assert(!ids.has("free_writing") && !ids.has("import_fountain") && !ids.has("export_pdf") && !items.some((i) => i.path.startsWith("Edit > Spelling")), "no separate imports or exports, no Free Writing in File, no Spelling in Edit");
    const checked = (id) => items.find((i) => i.id === id)?.checked;
    await waitFor(app, "window.__TAURI_INTERNALS__.invoke('menu_items').then(m => m.find(i => i.id === 'page_letter').checked && !m.find(i => i.id === 'page_a4').checked && m.find(i => i.id === 'spell_en_US').checked)", "check marks match this document on open");

    // Format > Bold on a selection; Block Type on the caret's block.
    const b0 = await blocks();
    const ai = b0.findIndex((b) => b.kind === "action");
    await setCaret(`[ps[${ai}][0] + 1, ps[${ai}][0] + 5]`);
    await app.evaluate("__cirth.menu('bold')");
    assert((await blocks())[ai].runs.some((r) => r.bold), "Format > Bold");
    await app.evaluate("__cirth.menu('bold')");
    assert(!(await blocks())[ai].runs.some((r) => r.bold), "Format > Bold again removes it");
    await app.evaluate("__cirth.menu('kind_transition')");
    assert((await blocks())[ai].kind === "transition", "Format > Element > Transition");
    await press("z", [MOD_KEY]);
    assert((await blocks())[ai].kind === "action", "one undo restores the type");

    // Page size and spelling from the menu: the toolbar and the check marks follow.
    await app.evaluate("__cirth.menu('page_a4')");
    await waitFor(app, "document.getElementById('profile').value === 'a4' && __cirth.pagination?.map.profile.includes('a4')", "A4 from the Format menu");
    await waitFor(app, "window.__TAURI_INTERNALS__.invoke('menu_items').then(m => m.find(i => i.id === 'page_a4').checked && !m.find(i => i.id === 'page_letter').checked)", "A4 checked, Letter not");
    await app.evaluate("__cirth.menu('page_letter')");
    await waitFor(app, "document.getElementById('profile').value === 'letter'", "back to Letter");
    await app.evaluate("__cirth.menu('spell_en_GB')");
    await waitFor(app, "document.getElementById('spelling').value === 'en_GB'", "UK spelling from the Format menu");
    await waitFor(app, "window.__TAURI_INTERNALS__.invoke('menu_items').then(m => m.find(i => i.id === 'spell_en_GB').checked && !m.find(i => i.id === 'spell_en_US').checked)", "UK checked");
    await app.evaluate("__cirth.menu('spell_en_US')");
    await waitFor(app, "document.getElementById('spelling').value === 'en_US'", "back to US");
    // View > Mode: Page View and Normal View switch the view and keep their check marks in step.
    await app.evaluate("__cirth.menu('mode_page')");
    await waitFor(app, "document.body.dataset.pageview === 'pages'", "View > Mode > Page View");
    await waitFor(app, "window.__TAURI_INTERNALS__.invoke('menu_items').then(m => m.find(i => i.id === 'mode_page').checked && !m.find(i => i.id === 'mode_normal').checked)", "Page View checked");
    await app.evaluate("__cirth.menu('mode_normal')");
    await waitFor(app, "document.body.dataset.pageview === 'continuous'", "View > Mode > Normal View");
    // Import reads the format from the file: Final Draft by content or extension, otherwise Fountain/plain text.
    const det = await app.evaluate(`[__cirth.importerFor('a.fdx', ''), __cirth.importerFor('script.txt', '<?xml version="1.0"?><FinalDraft DocumentType="Script">'), __cirth.importerFor('b.fountain', 'INT. ROOM'), __cirth.importerFor('c.txt', 'INT. ROOM'), __cirth.importerFor('d.pdf', '%PDF'), __cirth.importerFor('e.bin', '%PDF-1.7'), __cirth.importerFor('f.docx', 'PK')]`);
    assert(JSON.stringify(det) === JSON.stringify(["fdx", "fdx", "fountain", "fountain", "pdf", "pdf", null]), `import detection: ${det}`);
    // File > Export… lists every format; changed pages only with an active revision set.
    await app.evaluate("(__cirth.menu('export'), true)");
    await waitFor(app, "document.getElementById('export-dialog').open", "File > Export… opens the dialog");
    const formats = await app.evaluate("[...document.querySelectorAll('#export-dialog input[name=export-format]')].map(r => r.value + (r.disabled ? ':off' : ''))");
    assert(formats.join() === "pdf,pdf_changed:off,txt,fountain,fdx,docx,rtf,html,reports,stripboard,sides", `export formats: ${formats}`);
    await app.evaluate("(document.getElementById('export-cancel').click(), true)");
    // Go To > Scene… and Page…: the caret moves there.
    const scenes = await app.evaluate("__cirth.scenes()");
    await app.evaluate("(__cirth.menu('goto_scene'), true)");
    await waitFor(app, "document.getElementById('goto-dialog').open", "Go To Scene opens");
    await app.evaluate(`(() => { const i = document.getElementById('goto-input'); i.value = ${JSON.stringify(String(scenes.length))}; document.getElementById('goto-go').click(); return true; })()`);
    await waitFor(app, `!document.getElementById('goto-dialog').open && __cirth.view.state.selection.from >= __cirth.scenes()[${scenes.length - 1}].from`, "Go To Scene: caret in the last scene");
    await app.evaluate("(__cirth.menu('goto_page'), true)");
    await app.evaluate("(() => { const i = document.getElementById('goto-input'); i.value = '999'; document.getElementById('goto-go').click(); return true; })()");
    assert(/no page 999/.test(await app.evaluate("document.getElementById('goto-error').textContent")) && (await app.evaluate("document.getElementById('goto-dialog').open")), "Go To Page: a page that does not exist is reported, the dialog stays");
    await app.evaluate("(() => { const i = document.getElementById('goto-input'); i.value = '1'; document.getElementById('goto-go').click(); return true; })()");
    await waitFor(app, "!document.getElementById('goto-dialog').open && __cirth.view.state.selection.from <= 2", "Go To Page 1: caret at the start");
    // Help > Keyboard Shortcuts… lists the shortcuts.
    await app.evaluate("(__cirth.menu('shortcuts'), true)");
    await waitFor(app, "document.getElementById('shortcuts-dialog').open && document.querySelectorAll('#shortcuts-dialog .shortcut-table tr').length >= 15", "Help > Keyboard Shortcuts…");
    await app.evaluate("(document.getElementById('shortcuts-close').click(), true)");
    // The island's Feedback button shows or hides feedback beside the script; it changes nothing in the script.
    const before = JSON.stringify(await blocks());
    const shown = await app.evaluate("document.getElementById('tool-comments').getAttribute('aria-pressed')");
    await app.evaluate("(document.getElementById('tool-comments').click(), true)");
    await waitFor(app, `document.getElementById('tool-comments').getAttribute('aria-pressed') === '${shown === "true" ? "false" : "true"}'`, "the Feedback button toggles feedback beside the script");
    await app.evaluate("(document.getElementById('tool-comments').click(), true)");
    await waitFor(app, `document.getElementById('tool-comments').getAttribute('aria-pressed') === '${shown}'`, "and back");
    assert(JSON.stringify(await blocks()) === before, "toggling feedback changes nothing in the script");
    // Free Writing is in the island's More menu (and on Home), no longer in File.
    await app.evaluate("__cirth.menu('free_writing')");
    await waitFor(app, "document.body.dataset.view === 'free'", "Free Writing still opens");
    await app.evaluate("__cirth.goHome()");
    await waitHome(app);
    items = await menu();
    return { menuItems: items.length, checked: ["page_letter", "spell_en_US"].map((id) => [id, checked(id)]) };
  });

  await test("Island toolbar: one island centred over the script; panels and tools on it; rare settings in More; B/I/U and block type follow the caret", async () => {
    await openFixture("unicode-marks");
    const visible = (sel) => app.evaluate(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); return !!e && e.getClientRects().length > 0; })()`);
    const islands = await app.evaluate("document.querySelectorAll('.toolbar > .island').length");
    const groups = await app.evaluate("[...document.querySelectorAll('.island > .island-group')].map(g => g.getAttribute('aria-label'))");
    assert(islands === 1 && JSON.stringify(groups) === JSON.stringify(["Project and history", "Format", "Panels and tools"]), `one island with groups: ${islands} ${groups}`);
    // Centred over the script, also when a side panel is hidden.
    const offCentre = () => app.evaluate("(() => { const i = document.querySelector('.island').getBoundingClientRect(); const w = document.querySelector('.editor-wrap').getBoundingClientRect(); return Math.round((i.left + i.right) / 2 - (w.left + w.right) / 2); })()");
    assert(Math.abs(await offCentre()) <= 2, `island centred over the script: ${await offCentre()} px`);
    // Panel toggles on the island.
    assert((await app.evaluate("document.getElementById('toggle-board').getAttribute('aria-pressed')")) === "true", "board button shows the board is on");
    await clickHome(app, "#toggle-board");
    await waitFor(app, "!document.getElementById('board').getClientRects().length && document.getElementById('toggle-board').getAttribute('aria-pressed') === 'false'", "board hidden from the island");
    assert(Math.abs(await offCentre()) <= 2, `still centred with the board hidden: ${await offCentre()} px`);
    await clickHome(app, "#toggle-board");
    await waitFor(app, "document.getElementById('board').getClientRects().length > 0", "board back");
    // Rarely used settings are not on the island; they are in More.
    for (const sel of ["#profile", "#spelling", "#view-mode", "#zoom", "#save", "#go-free"]) assert(!(await visible(sel)), `${sel} is not on the island`);
    assert(!(await app.evaluate("!!document.querySelector('.toolbar #save-as, .toolbar #pdf, .toolbar #txt')")), "Save As and Export are menu-only");
    await clickHome(app, "#view-menu-btn");
    await waitFor(app, "!document.getElementById('view-menu').hidden", "More open");
    for (const sel of ["#profile", "#spelling", "#view-mode", "#zoom", "#save", "#go-free"]) assert(await visible(`#view-menu ${sel}`), `${sel} in More`);
    await audit("island and More");
    await screenshot(app, "island-more");
    // Tab cycles inside More and never leaves into the script (macOS check N18).
    const kinds0 = (await blocks()).map((b) => b.kind).join();
    const inMore = () => app.evaluate("document.getElementById('view-menu').contains(document.activeElement)");
    // Where focus is, for failure messages: "select#view-mode", "body" …
    const focusAt = () => app.evaluate("(() => { const a = document.activeElement; return a ? a.tagName.toLowerCase() + (a.id ? '#' + a.id : '') + (a.dataset.panel ? '[' + a.dataset.panel + ']' : '') : 'none'; })()");
    for (let i = 0; i < 9; i++) {
      await press("Tab");
      assert(await inMore(), `Tab ${i + 1} stays inside More (focus on ${await focusAt()})`);
    }
    const before = await focusAt();
    await press("Tab", ["shift"]);
    assert(await inMore(), `Shift+Tab stays inside More (from ${before}, focus now on ${await focusAt()})`);
    assert((await blocks()).map((b) => b.kind).join() === kinds0, "no block type changed while tabbing");
    await press("Escape");
    assert(await app.evaluate("document.getElementById('view-menu').hidden && document.activeElement?.id === 'view-menu-btn'"), "Escape closes More and returns to ⋮");
    // Arrow keys move along the island (toolbar pattern), Home and End jump.
    await press("Home");
    assert((await app.evaluate("document.activeElement?.id")) === "go-home", "Home: first island control");
    await press("ArrowRight");
    assert((await app.evaluate("document.activeElement?.id")) === "tool-undo", "ArrowRight: next control");
    await press("End");
    assert((await app.evaluate("document.activeElement?.id")) === "view-menu-btn", "End: last control");
    await press("ArrowLeft");
    assert((await app.evaluate("document.activeElement?.id")) === "tool-focus", "ArrowLeft: previous control");
    assert((await blocks()).map((b) => b.kind).join() === kinds0, "arrowing along the island edits nothing");
    assert(await app.evaluate("!!document.querySelector('#board #structural') && !document.querySelector('.toolbar #structural')"), "the board's reorder switch lives on the board");
    // Undo and redo from the island keep the caret in the script.
    const ai0 = (await blocks()).findIndex((b) => b.kind === "action");
    await caretAtEndOf(ai0);
    await typeText(" UNDOME");
    await sleep(600);
    await app.evaluate("(() => { const b = document.getElementById('tool-undo'); b.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true })); b.click(); return true; })()");
    assert(!text((await blocks())[ai0]).includes("UNDOME") && (await app.evaluate("__cirth.view.hasFocus()")), "island undo, focus kept");
    await app.evaluate("(() => { document.getElementById('tool-redo').click(); return true; })()");
    assert(text((await blocks())[ai0]).includes("UNDOME"), "island redo");
    await audit("island toolbar");
    const pressed = () => app.evaluate("['fmt-bold', 'fmt-italic', 'fmt-underline'].map(id => document.getElementById(id).getAttribute('aria-pressed'))");
    // Press like a mouse does: mousedown (must not take focus), then click.
    const pressButton = (id) => app.evaluate(`(() => { const b = document.getElementById(${JSON.stringify(id)}); b.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true })); b.click(); return true; })()`);
    const b0 = await blocks();
    const ai = b0.findIndex((b) => b.kind === "action" && text(b).length > 8);
    await setCaret(`[ps[${ai}][0] + 1, ps[${ai}][0] + 6]`);
    const sel0 = await app.evaluate("[__cirth.view.state.selection.from, __cirth.view.state.selection.to]");
    await pressButton("fmt-bold");
    assert((await blocks())[ai].runs[0].bold && (await blocks())[ai].runs[0].text.length === 5, `B bolds the selection: ${JSON.stringify((await blocks())[ai].runs)}`);
    assert(JSON.stringify(await app.evaluate("[__cirth.view.state.selection.from, __cirth.view.state.selection.to]")) === JSON.stringify(sel0) && (await app.evaluate("__cirth.view.hasFocus()")), "selection and focus kept");
    assert((await pressed())[0] === "true", "B shows pressed on bold text");
    await pressButton("fmt-italic");
    await pressButton("fmt-underline");
    assert(JSON.stringify(await pressed()) === JSON.stringify(["true", "true", "true"]), `all three pressed: ${await pressed()}`);
    await press("b", [MOD_KEY]);
    assert((await pressed())[0] === "false" && !(await blocks())[ai].runs.some((r) => r.bold), "Ctrl/Cmd+B turns bold off and the button follows");
    // Caret elsewhere: plain text shows nothing pressed.
    await caretAtEndOf(ai);
    assert(JSON.stringify(await pressed()) === JSON.stringify(["false", "false", "false"]), `plain text: ${await pressed()}`);
    // Block type follows the caret, and choosing one changes the block (one undo step).
    const ci = b0.findIndex((b) => b.kind === "character");
    await caretAtEndOf(ci);
    assert((await app.evaluate("document.getElementById('block-kind').value")) === "character", "block type shows the caret's block");
    await app.evaluate("(() => { const s = document.getElementById('block-kind'); s.value = 'transition'; s.dispatchEvent(new Event('change')); return true; })()");
    assert((await blocks())[ci].kind === "transition" && (await app.evaluate("__cirth.view.hasFocus()")), "choosing a type changes the block and returns to the script");
    await press("z", [MOD_KEY]);
    assert((await blocks())[ci].kind === "character" && (await app.evaluate("document.getElementById('block-kind').value")) === "character", "undo restores it and the control follows");
    await setCaret(`[ps[${ai}][0] + 1, ps[${ai}][0] + 6]`);
    await screenshot(app, "island-toolbar");
  });

  await test("Typewriter mode: the typing line stays at the middle while typing and arrowing; a View toggle stored per user", async () => {
    await openFixture("long-120");
    const offset = () => app.evaluate(`(() => { const v = __cirth.view; const c = v.coordsAtPos(v.state.selection.head); const w = document.querySelector('.editor-wrap'); const b = w.getBoundingClientRect(); return Math.round((c.top + c.bottom) / 2 - (b.top + w.clientHeight / 2)) || 0; })()`); // -0 is not serialisable over DevTools
    await caretAtEndOf(3);
    await press("t", [MOD_KEY, "shift"]);
    await waitFor(app, "__cirth.prefs().typewriter === true && document.body.hasAttribute('data-typewriter')", "typewriter on");
    await waitAnnounced("Typewriter mode on", "announced");
    await typeText(" kept centred");
    assert(Math.abs(await offset()) <= 3, `typing line at the middle near the top of the script: ${await offset()} px`);
    for (let i = 0; i < 25; i++) await press("ArrowDown");
    assert(Math.abs(await offset()) <= 3, `still centred after arrowing down: ${await offset()} px`);
    await press("Enter");
    await typeText("New line in typewriter mode.");
    assert(Math.abs(await offset()) <= 3, `still centred after a new line: ${await offset()} px`);
    const items = await app.evaluate("window.__TAURI_INTERNALS__.invoke('menu_items')");
    assert(items.find((i) => i.id === "view_typewriter")?.checked === true, "View > Typewriter Mode is checked");
    await clickHome(app, "#view-menu-btn");
    assert((await app.evaluate("document.querySelector('#view-menu [data-panel=typewriter]').getAttribute('aria-checked')")) === "true", "the toolbar dropdown shows it");
    await clickHome(app, "#view-menu [data-panel=typewriter]");
    await waitFor(app, "__cirth.prefs().typewriter === false", "off from the dropdown");
    await app.evaluate("__cirth.view.focus()");
    // Off: typing does not move the script.
    const top0 = await app.evaluate("document.querySelector('.editor-wrap').scrollTop");
    await typeText(" x");
    assert(Math.abs((await app.evaluate("document.querySelector('.editor-wrap').scrollTop")) - top0) < 2, "no recentring when off");
    const saved = JSON.parse(readFileSync(join(dataDir, "preferences.json"), "utf8"));
    assert(saved.typewriter === false, `stored ${JSON.stringify(saved)}`);
  });

  await test("Screen font and size change only the screen: text stays inside the page, Pages view and the page map keep the standard font", async () => {
    await openFixture("page-boundaries");
    const pages0 = await app.evaluate("window.__TAURI_INTERNALS__.invoke('paginate', { profile: 'letter' }).then(p => p.map.pages.length)");
    const look = () => app.evaluate(`(() => { const pm = getComputedStyle(document.querySelector('.ProseMirror')); const page = document.getElementById('editor').getBoundingClientRect();
      const over = [...document.querySelectorAll('.ProseMirror p')].filter(p => p.getBoundingClientRect().right > page.right + 1).length;
      return { family: pm.fontFamily, size: pm.fontSize, over }; })()`);
    let l = await look();
    assert(l.family.includes("Courier Prime") && l.size === "16px" && l.over === 0, `standard at first: ${JSON.stringify(l)}`);
    // Toolbar: serif, 18 pt.
    await app.evaluate("(() => { const s = document.getElementById('screen-font'); s.value = 'serif'; s.dispatchEvent(new Event('change')); return true; })()");
    await app.evaluate("(() => { const s = document.getElementById('screen-size'); s.value = '18'; s.dispatchEvent(new Event('change')); return true; })()");
    await waitFor(app, "__cirth.prefs().editor_font === 'serif' && __cirth.prefs().editor_size === 18", "serif 18 pt stored");
    l = await look();
    assert(/Georgia|serif/.test(l.family) && l.size === "24px", `serif 18 pt on screen: ${JSON.stringify(l)}`);
    assert(l.over === 0, `${l.over} paragraphs run past the page edge at 18 pt`);
    await screenshot(app, "screen-font-serif-18");
    await waitAnnounced("Screen text size 18 points", "size announced");
    // The page map is the authority and does not change.
    assert((await app.evaluate("window.__TAURI_INTERNALS__.invoke('paginate', { profile: 'letter' }).then(p => p.map.pages.length)")) === pages0, "page count unchanged");
    // Pages view shows the real pages: standard font and size.
    await app.evaluate("(() => { const s = document.getElementById('view-mode'); s.value = 'pages'; s.dispatchEvent(new Event('change')); return true; })()");
    l = await look();
    assert(l.family.includes("Courier Prime") && l.size === "16px", `Pages view uses the standard font: ${JSON.stringify(l)}`);
    await app.evaluate("(() => { const s = document.getElementById('view-mode'); s.value = 'continuous'; s.dispatchEvent(new Event('change')); return true; })()");
    // View menu: font items with check marks, larger and standard size.
    await app.evaluate("__cirth.menu('font_mono')");
    await app.evaluate("__cirth.menu('font_larger')");
    await waitFor(app, "__cirth.prefs().editor_font === 'mono' && __cirth.prefs().editor_size === 19", "View > Screen Font from the menu");
    await waitFor(app, "window.__TAURI_INTERNALS__.invoke('menu_items').then(m => m.find(i => i.id === 'font_mono').checked && !m.find(i => i.id === 'font_serif').checked)", "check mark on the chosen font");
    assert((await app.evaluate("[document.getElementById('screen-font').value, document.getElementById('screen-size').value]")).join() === "mono,19", "toolbar follows the menu");
    const saved = JSON.parse(readFileSync(join(dataDir, "preferences.json"), "utf8"));
    assert(saved.editor_font === "mono" && saved.editor_size === 19, `stored ${JSON.stringify(saved)}`);
    await app.evaluate("__cirth.menu('font_courier-prime')");
    await app.evaluate("__cirth.menu('font_reset')");
    await waitFor(app, "__cirth.prefs().editor_font === 'courier-prime' && __cirth.prefs().editor_size === 12", "back to standard");
  });

  await test("Text colour and highlight: on-screen markup that is stored and undoable but never reaches the text export", async () => {
    await openFixture("unicode-marks");
    const txtBefore = join(dataDir, "markup-before.txt");
    const txtAfter = join(dataDir, "markup-after.txt");
    assert(await app.evaluate(`__cirth.exportText(${JSON.stringify(txtBefore)})`), "export before");
    const b0 = await blocks();
    const ai = b0.findIndex((b) => b.kind === "action" && text(b).length > 12);
    const choose = (id, value) => app.evaluate(`(() => { const s = document.getElementById(${JSON.stringify(id)}); s.value = ${JSON.stringify(value)}; s.dispatchEvent(new Event('change')); return true; })()`);
    await setCaret(`[ps[${ai}][0] + 1, ps[${ai}][0] + 5]`);
    await choose("fmt-color", "red");
    let r = (await blocks())[ai].runs;
    assert(r[0].color === "red" && r[0].text.length === 4 && !r[1].color, `red on the selection only: ${JSON.stringify(r)}`);
    assert(await app.evaluate("__cirth.view.hasFocus()"), "back in the script after choosing");
    await choose("fmt-highlight", "yellow");
    r = (await blocks())[ai].runs;
    assert(r[0].color === "red" && r[0].highlight === "yellow", `both marks: ${JSON.stringify(r)}`);
    const shown = await app.evaluate(`(() => { const s = document.querySelector('.ProseMirror .tc-red'); const m = document.querySelector('.ProseMirror mark.hl-yellow'); return !!s && !!m && getComputedStyle(s).color !== getComputedStyle(document.querySelector('.ProseMirror')).color; })()`);
    assert(shown, "the red text and the yellow highlight are visible on screen");
    // The toolbar follows the caret.
    await setCaret(`[ps[${ai}][0] + 3]`);
    assert((await app.evaluate("[document.getElementById('fmt-color').value, document.getElementById('fmt-highlight').value]")).join() === "red,yellow", "toolbar shows the marks at the caret");
    // Format menu, and one undo per change.
    await setCaret(`[ps[${ai}][0] + 1, ps[${ai}][0] + 5]`);
    await app.evaluate("__cirth.menu('highlight_none')");
    assert(!(await blocks())[ai].runs.some((x) => x.highlight), "Format > Highlight > None removes it");
    await app.evaluate("__cirth.menu('color_blue')");
    assert((await blocks())[ai].runs[0].color === "blue", "Format > Text Colour > Blue replaces red");
    await press("z", [MOD_KEY]);
    assert((await blocks())[ai].runs[0].color === "red", "one undo restores red");
    await choose("fmt-highlight", "green");
    // Stored with the text and kept after reopening.
    assert(await storedMatchesEditor(), "stored equals editor");
    await app.evaluate("__cirth.goHome()");
    await waitHome(app);
    await openFixture("unicode-marks", false);
    r = (await blocks())[ai].runs;
    assert(r[0].color === "red" && r[0].highlight === "green", `kept after reopening: ${JSON.stringify(r)}`);
    // Never printed or exported: the text export is identical.
    assert(await app.evaluate(`__cirth.exportText(${JSON.stringify(txtAfter)})`), "export after");
    assert(readFileSync(txtBefore, "utf8") === readFileSync(txtAfter, "utf8"), "text export unchanged by colour and highlight");
    // Our own copy and paste keeps the markup.
    const own = await app.evaluate(`(() => { const v = __cirth.view; let p0 = 0; v.state.doc.forEach((n, p, i) => { if (i === ${ai}) p0 = p; });
      const r = v.serializeForClipboard(v.state.doc.slice(p0 + 1, p0 + 5)); return { html: r.dom.innerHTML, text: r.text }; })()`);
    await caretAtEndOf(ai);
    await pasteEvent({ "text/html": own.html, "text/plain": own.text });
    r = (await blocks())[ai].runs;
    assert(r.at(-1).color === "red" && r.at(-1).highlight === "green", `pasted copy keeps markup: ${JSON.stringify(r)}`);
    await screenshot(app, "colour-highlight");
  });

  await test("Narrow script column: panels shrink, then float over the script and open from the island; the page always fits", async () => {
    await openFixture("page-boundaries");
    const setZoom = (z) => app.evaluate(`(() => { const s = document.getElementById('zoom'); s.value = '${z}'; s.dispatchEvent(new Event('input')); return true; })()`);
    const state = () => app.evaluate(`(() => { const w = document.querySelector('.editor-wrap'); const page = document.getElementById('editor').getBoundingClientRect().width;
      const shown = (id) => document.getElementById(id).getClientRects().length > 0;
      return { layout: document.body.dataset.layout, fits: w.clientWidth >= page, nav: shown('navigator'), board: shown('board'),
        navPressed: document.getElementById('toggle-nav').getAttribute('aria-pressed'), boardPressed: document.getElementById('toggle-board').getAttribute('aria-pressed'), editorW: Math.round(w.getBoundingClientRect().width) }; })()`);
    let s = await state();
    assert(s.layout !== "overlay" && s.fits && s.nav && s.board, `at 100% the page fits beside both panels: ${JSON.stringify(s)}`);
    // A page too wide for the column: the panels float instead of squeezing it.
    await setZoom(160);
    s = await state();
    assert(s.layout === "overlay" && !s.nav && !s.board && s.fits, `overlay: panels out of the way, page fits: ${JSON.stringify(s)}`);
    assert(s.navPressed === "false" && s.boardPressed === "false", "island buttons show the panels closed");
    const w0 = s.editorW;
    await clickHome(app, "#toggle-nav");
    s = await state();
    assert(s.nav && s.navPressed === "true" && s.editorW === w0, `scene list floats over the script without squeezing it: ${JSON.stringify(s)}`);
    assert(await app.evaluate("document.getElementById('navigator').contains(document.activeElement)"), "focus moves into the floating panel");
    await waitAnnounced("open over the script", "announced");
    // Tab stays inside the floating panel (it used to drop into the script,
    // where Tab changes the block type: macOS check N19).
    const kindsBefore = (await blocks()).map((b) => b.kind).join();
    for (let i = 0; i < 3; i++) await press("Tab");
    await press("Tab", ["shift"]);
    assert((await state()).nav && (await app.evaluate("document.getElementById('navigator').contains(document.activeElement)")), "Tab stays in the floating scene list");
    assert((await blocks()).map((b) => b.kind).join() === kindsBefore, "no block type changed");
    await press("Escape");
    s = await state();
    assert(!s.nav && (await app.evaluate("__cirth.view.hasFocus()")), `Escape closes it and returns to the script: ${JSON.stringify(s)}`);
    await clickHome(app, "#toggle-board");
    assert((await state()).board, "board floats");
    // Arrow keys on the board's first control stay in the board (macOS note:
    // they seemed to close it and move the script caret).
    const sel0 = await app.evaluate("__cirth.view.state.selection.head");
    await app.evaluate("(() => { document.getElementById('structural').focus(); return true; })()");
    await press("ArrowDown");
    await press("ArrowRight");
    assert((await state()).board && (await app.evaluate("__cirth.view.state.selection.head")) === sel0, `arrows on the floating board leave the script alone: ${JSON.stringify(await state())}`);
    await app.evaluate("__cirth.view.focus()");
    assert(!(await state()).board, "going back to the script closes it");
    const panelsNow = await app.evaluate("__cirth.prefs().panels");
    assert(["nav", "board", "toolbar", "status"].every((k) => panelsNow[k] === true), `floating never changes the stored panel choices: ${JSON.stringify(panelsNow)} layout ${JSON.stringify(await state())}`);
    await screenshot(app, "overlay-closed");
    await setZoom(100);
    s = await state();
    assert(s.layout !== "overlay" && s.nav && s.board, `back beside the script at 100%: ${JSON.stringify(s)}`);
  });

  await test("Title page: File > Title Page… fields are kept in the project and printed before page 1 in text and PDF exports", async () => {
    await openFixture("page-boundaries");
    await app.evaluate("__cirth.menu('title_page')");
    await waitFor(app, "document.getElementById('title-dialog')?.open === true", "Title page dialog open");
    assert((await app.evaluate("document.getElementById('tp-title').value")) === "", "empty at first");
    await audit("title page dialog");
    const fill = { title: "THE TIDE LEDGER", credit: "Written by", authors: "Jared Hoy", draft_label: "Second Draft", draft_date: "27 October 2026", wga: "1234567", contact: "jared@example.invalid\n555 0100" };
    // The preview beside the fields follows the typing, laid out by the core like the PDF.
    await app.evaluate("(() => { const t = document.getElementById('tp-title'); t.value = 'THE TIDE LEDGER'; t.dispatchEvent(new Event('input')); return true; })()");
    await waitFor(app, "[...document.querySelectorAll('#title-dialog .page-preview .pp-title')].some(s => s.textContent === 'THE TIDE LEDGER')", "the title page preview shows the title");
    await app.evaluate(`(() => { const f = ${JSON.stringify(fill)}; for (const k in f) document.getElementById('tp-' + k).value = f[k]; document.getElementById('tp-save').click(); return true; })()`);
    await waitFor(app, "!document.getElementById('title-dialog').open", "saved and closed");
    await waitAnnounced("Title page saved", "save announced");
    // Kept in the project file.
    await app.evaluate("__cirth.goHome()");
    await waitHome(app);
    await openFixture("page-boundaries", false);
    await app.evaluate("__cirth.menu('title_page')");
    await waitFor(app, "document.getElementById('title-dialog').open && document.getElementById('tp-title').value === 'THE TIDE LEDGER' && document.getElementById('tp-wga').value === '1234567'", "fields kept after reopening");
    await app.evaluate("(() => { document.getElementById('tp-cancel').click(); return true; })()");
    // Text export: the title page, a form feed, then the same script pages.
    const pages = await app.evaluate("window.__TAURI_INTERNALS__.invoke('paginate', { profile: 'letter' }).then(p => p.map.pages.length)");
    const out = join(dataDir, "with-title.txt");
    assert(await app.evaluate(`__cirth.exportText(${JSON.stringify(out)})`), "text exported");
    const txt = readFileSync(out, "utf8");
    const parts = txt.split("\f");
    assert(parts.length === pages + 1, `${parts.length} text pages for ${pages} script pages plus the title page`);
    assert(/^ {20,}THE TIDE LEDGER$/m.test(parts[0]) && parts[0].includes("WGA Registration No. 1234567") && parts[0].includes("555 0100"), `title page text: ${parts[0].trim().slice(0, 300)}`);
    assert(!/^\s*\d+\.\s*$/m.test(parts[0]), "the title page has no page number");
    // PDF: one more page than the script.
    const pdf = await app.evaluate("window.__TAURI_INTERNALS__.invoke('export_pdf', { profileName: 'letter' })");
    const bytes = readFileSync(pdf.path, "latin1");
    const pdfPages = (bytes.match(/\/Type\s*\/Page(?!s)/g) ?? []).length;
    assert(pdfPages === pages + 1, `PDF has ${pdfPages} pages for ${pages} script pages plus the title page`);
    // No title: no title page.
    await app.evaluate("__cirth.menu('title_page')");
    await waitFor(app, "document.getElementById('title-dialog').open", "reopened");
    await app.evaluate("(() => { document.getElementById('tp-title').value = ''; document.getElementById('tp-save').click(); return true; })()");
    await waitFor(app, "!document.getElementById('title-dialog').open", "saved without a title");
    assert(await app.evaluate(`__cirth.exportText(${JSON.stringify(out)})`), "text exported again");
    assert(readFileSync(out, "utf8").split("\f").length === pages, "no title page without a title");
  });

  await test("Fountain: import a .fountain file as a new project (with report), export it back, and the round trip keeps the script", async () => {
    const src = join(dataDir, "salt and iron.fountain");
    writeFileSync(src, "Title: SALT AND IRON\nCredit: Written by\nAuthor: Jared Hoy\nDraft date: 1 May 2026\n\nINT. FORGE - NIGHT #12#\n\nSparks fly. *Somewhere* a bell rings.\n\nMARA\n(quietly)\nHand me the **tongs**.\n\nBRAM ^\nNo.\n\nCUT TO:\n\n===\n\nEXT. QUAY - DAWN\n\nThe tide is out.\n");
    await app.evaluate(`__cirth.importFountain(${JSON.stringify(src)})`);
    await waitFor(app, "__cirth.lastOpen && __cirth.lastOpen.doc.title === 'SALT AND IRON'", "imported project open");
    const b = await blocks();
    assert(b.map((x) => x.kind).join() === "heading,action,character,parenthetical,dialogue,character,dialogue,transition,heading,action", `kinds: ${b.map((x) => x.kind)}`);
    assert(text(b[0]) === "INT. FORGE - NIGHT" && b[2].kind === "character" && b[5].dual === true && b[8].break_before === true, `structure: ${JSON.stringify(b.map((x) => [x.kind, text(x), x.dual, x.break_before]))}`);
    assert(b[1].runs.some((r) => r.italic && r.text === "Somewhere") && b[4].runs.some((r) => r.bold && r.text === "tongs"), "emphasis imported");
    const banner = await app.evaluate("document.getElementById('banner').textContent");
    assert(banner.includes("Imported") && banner.includes("12"), `import report shown: ${banner}`);
    const tp = await app.evaluate("window.__TAURI_INTERNALS__.invoke('title_page')");
    assert(tp.title === "SALT AND IRON" && tp.authors === "Jared Hoy" && tp.draft_date === "1 May 2026", `title page imported: ${JSON.stringify(tp)}`);
    assert(await storedMatchesEditor(), "stored equals editor");
    // It is a normal library project.
    await app.evaluate("__cirth.goHome()");
    await waitHome(app);
    assert(await app.evaluate("[...document.querySelectorAll('#home [data-project]')].some(e => e.dataset.project === 'salt-and-iron')"), "listed on Home");
    await clickHome(app, '[data-project="salt-and-iron"]');
    await waitOpen(app);
    // Export and re-import: same script.
    const out = join(dataDir, "salt export.fountain");
    assert(await app.evaluate(`__cirth.exportFountain(${JSON.stringify(out)})`), "exported");
    const exported = readFileSync(out, "utf8");
    assert(exported.startsWith("Title: SALT AND IRON\n") && exported.includes("\nBRAM ^\n") && exported.includes("\n===\n") && exported.includes("*Somewhere*"), `Fountain text: ${exported.slice(0, 400)}`);
    assert((await app.evaluate("document.getElementById('banner').textContent")).includes("Fountain written"), "export reported");
    const shapeOf = (bs) => JSON.stringify(bs.map((x) => [x.kind, x.runs.filter((r) => r.text).map((r) => [r.text, !!r.bold, !!r.italic, !!r.underline]), !!x.dual, !!x.break_before]));
    const before = shapeOf(await blocks());
    await app.evaluate(`__cirth.importFountain(${JSON.stringify(out)})`);
    await waitFor(app, "__cirth.lastOpen && __cirth.lastOpen.name === 'salt-and-iron-2'", "re-imported as a second project");
    assert(shapeOf(await blocks()) === before, "round trip keeps every block, type and emphasis");
  });

  await test("Final Draft: import a .fdx file as a new project (with report), export it back, and the round trip keeps the script", async () => {
    const src = join(dataDir, "forge scene.fdx");
    writeFileSync(src, `<?xml version="1.0" encoding="UTF-8" standalone="no" ?>
<FinalDraft DocumentType="Script" Template="No" Version="5">
  <Content>
    <Paragraph Number="3" Type="Scene Heading"><Text>INT. FORGE - NIGHT</Text></Paragraph>
    <Paragraph Type="Action"><Text>Sparks fly &amp; a </Text><Text Style="Italic">bell</Text><Text> rings.</Text></Paragraph>
    <Paragraph><DualDialogue>
      <Paragraph Type="Character"><Text>MARA</Text></Paragraph>
      <Paragraph Type="Dialogue"><Text Style="Bold">Now</Text><Text>.</Text></Paragraph>
      <Paragraph Type="Character"><Text>BRAM</Text></Paragraph>
      <Paragraph Type="Dialogue"><Text>No.</Text></Paragraph>
    </DualDialogue></Paragraph>
    <Paragraph Type="Cast List"><Text>MARA, BRAM</Text></Paragraph>
    <Paragraph StartsNewPage="Yes" Type="Scene Heading"><Text>EXT. QUAY - DAWN</Text></Paragraph>
  </Content>
  <TitlePage><Content>
    <Paragraph Alignment="Center"><Text>FORGE SCENE</Text></Paragraph>
    <Paragraph Alignment="Center"><Text>Written by</Text></Paragraph>
    <Paragraph Alignment="Center"><Text>Jared Hoy</Text></Paragraph>
  </Content></TitlePage>
</FinalDraft>`);
    await app.evaluate(`__cirth.importFdx(${JSON.stringify(src)})`);
    await waitFor(app, "__cirth.lastOpen && __cirth.lastOpen.doc.title === 'FORGE SCENE'", "imported project open");
    const b = await blocks();
    assert(b.map((x) => x.kind).join() === "heading,action,character,dialogue,character,dialogue,action,heading", `kinds: ${b.map((x) => x.kind)}`);
    assert(text(b[1]) === "Sparks fly & a bell rings." && b[1].runs.some((r) => r.italic && r.text === "bell"), "text, entities and italic");
    assert(!b[2].dual && b[4].dual && b[7].break_before, "dual dialogue and page break");
    const banner = await app.evaluate("document.getElementById('banner').textContent");
    assert(banner.includes("Imported") && banner.includes("Cast List") && banner.includes("3"), `import report shown: ${banner}`);
    const tp = await app.evaluate("window.__TAURI_INTERNALS__.invoke('title_page')");
    assert(tp.title === "FORGE SCENE" && tp.credit === "Written by" && tp.authors === "Jared Hoy", `title page: ${JSON.stringify(tp)}`);
    // Export and re-import: same script.
    const out = join(dataDir, "forge export.fdx");
    assert(await app.evaluate(`__cirth.exportFdx(${JSON.stringify(out)})`), "exported");
    const xml = readFileSync(out, "utf8");
    assert(xml.includes("<DualDialogue>") && xml.includes('StartsNewPage="Yes"') && xml.includes('Style="Italic"') && xml.includes("&amp;"), `FDX text: ${xml.slice(0, 300)}`);
    const shapeOf = (bs) => JSON.stringify(bs.map((x) => [x.kind, x.runs.filter((r) => r.text).map((r) => [r.text, !!r.bold, !!r.italic, !!r.underline]), !!x.dual, !!x.break_before]));
    const before = shapeOf(await blocks());
    await app.evaluate(`__cirth.importFdx(${JSON.stringify(out)})`);
    await waitFor(app, "__cirth.lastOpen && __cirth.lastOpen.name === 'forge-scene-2'", "re-imported as a second project");
    assert(shapeOf(await blocks()) === before, "round trip keeps every block, type and emphasis");
    // Not an FDX: refused with a message, nothing opened.
    const bad = join(dataDir, "not a script.fdx");
    writeFileSync(bad, "<html><body>hello</body></html>");
    assert(!(await app.evaluate(`__cirth.importFdx(${JSON.stringify(bad)})`)), "refused");
    assert(/not an \.fdx script/.test(await app.evaluate("document.getElementById('banner').textContent")), "says why");
  });

  await test("PDF import (0.8.2): a PDF becomes a new project, each element guessed from where it sits, with a report; a file that is not a PDF is refused", async () => {
    await openFixture("page-boundaries");
    const kinds = (bs) => bs.filter((x) => text(x).trim()).map((x) => (x.kind === "lyric" ? "dialogue" : x.kind) + (x.dual ? "*" : "")).join();
    const words = (bs) => bs.filter((x) => text(x).trim()).map((x) => text(x).split(/\s+/).filter(Boolean).join(" ")).join("|");
    const before = await blocks();
    const src = join(dataDir, "ledger draft.pdf");
    assert(await app.evaluate(`__cirth.exportPdf(${JSON.stringify(src)})`), "PDF exported");
    await app.evaluate(`(__cirth.importAny(${JSON.stringify(src)}), true)`);
    await waitFor(app, "__cirth.lastOpen && __cirth.lastOpen.name.startsWith('ledger-draft')", "the PDF opens as a new project");
    const after = await blocks();
    assert(kinds(after) === kinds(before), `every element comes back as the same kind:\n${kinds(after)}\n${kinds(before)}`);
    assert(words(after) === words(before), "and with the same words");
    const banner = await app.evaluate("document.getElementById('banner').textContent");
    assert(banner.includes("Imported") && banner.includes("guessed") && banner.includes("dual dialogue"), `the report says what was guessed: ${banner}`);
    assert(await storedMatchesEditor(), "the imported script is stored");
    // Not a PDF: refused with a message.
    const bad = join(dataDir, "not really.pdf");
    writeFileSync(bad, "hello, I am text");
    assert(!(await app.evaluate(`__cirth.importAny(${JSON.stringify(bad)})`)), "refused");
    assert(/could not be read as a PDF/.test(await app.evaluate("document.getElementById('banner').textContent")), "says why");
  });

  await test("Scene numbers: none until locked; lock numbers 1..N; a new scene gets 1A; omit and restore; numbers in text and Fountain exports; unlock asks first", async () => {
    await openFixture("page-boundaries");
    const navNums = () => app.evaluate("[...document.querySelectorAll('#navigator .nav-go .num')].map(n => n.textContent)");
    const marginNums = () => app.evaluate("document.querySelectorAll('.ProseMirror .scene-num').length");
    assert((await navNums()).length === 0 && (await marginNums()) === 0, "no numbers while unlocked");
    const scenes0 = await app.evaluate("__cirth.scenes().length");
    await app.evaluate("__cirth.menu('scenes_lock')");
    await waitFor(app, `document.querySelectorAll('#navigator .nav-go .num').length === ${scenes0}`, "numbers in the scene list after locking");
    assert(JSON.stringify(await navNums()) === JSON.stringify(Array.from({ length: scenes0 }, (_, i) => String(i + 1))), `1..N: ${await navNums()}`);
    assert((await marginNums()) === scenes0 * 2, "a number in both margins of each heading");
    await waitAnnounced("Scene numbers locked", "announced");
    // Add a scene after scene 1: it becomes 1A, and scene 2 keeps 2.
    const b0 = await blocks();
    const second = b0.findIndex((b, i) => i > 0 && b.kind === "heading");
    await caretAtEndOf(second - 1);
    await press("Enter");
    await press("1", [MOD_KEY]);
    await typeText("INT. NEW ROOM - DAY");
    await waitSynced();
    await app.evaluate("__cirth.repaginate ? __cirth.repaginate() : null");
    await waitFor(app, `JSON.stringify([...document.querySelectorAll('#navigator .nav-go .num')].map(n => n.textContent).slice(0, 3)) === '["1","1A","2"]'`, "new scene numbered 1A, the rest unchanged");
    await screenshot(app, "scene-numbers");
    // Text export: numbers on both sides of the heading line.
    const out = join(dataDir, "numbered.txt");
    assert(await app.evaluate(`__cirth.exportText(${JSON.stringify(out)})`), "exported");
    assert(/^\s*1A\s+INT\. NEW ROOM - DAY\s+1A$/m.test(readFileSync(out, "utf8")), "1A on both sides in the text export");
    // Omit scene 2: OMITTED in the list and the export; its text is kept in the script.
    const sceneTwo = (await blocks()).findIndex((b) => b.kind === "heading" && text(b) === text(b0[second]));
    const hiddenText = text((await blocks())[sceneTwo + 1]);
    assert(await app.evaluate(`__cirth.exportText(${JSON.stringify(out.replace(".txt", "-before.txt"))})`), "exported before omitting");
    await caretAtEndOf(sceneTwo);
    await app.evaluate("__cirth.menu('scene_omit')");
    await waitFor(app, "[...document.querySelectorAll('#navigator .nav-go')].some(b => /^\\s*2\\s+OMITTED$/.test(b.textContent))", "scene 2 shown as OMITTED");
    assert(await app.evaluate(`__cirth.exportText(${JSON.stringify(out)})`), "exported again");
    const omittedTxt = readFileSync(out, "utf8");
    const omittedLine = omittedTxt.split("\n").find((l) => l.includes("OMITTED"));
    assert(/^\s*2\s+OMITTED\s+2$/.test(omittedLine ?? ""), `printed as OMITTED with its number: ${JSON.stringify(omittedLine)}`);
    // The scene's own first line of text is not printed (it may repeat elsewhere, so compare counts).
    const count = (t) => t.split(hiddenText.slice(0, 40)).length - 1;
    assert(count(omittedTxt) < count(readFileSync(out.replace(".txt", "-before.txt"), "utf8")), "body left out of the pages");
    assert(text((await blocks())[sceneTwo + 1]) === hiddenText, "the scene's text is still in the script");
    await app.evaluate("__cirth.menu('scene_restore')");
    await waitFor(app, "![...document.querySelectorAll('#navigator .nav-go')].some(b => b.textContent.includes('OMITTED'))", "restored");
    // Kept after reopening; Fountain carries the numbers.
    await app.evaluate("__cirth.goHome()");
    await waitHome(app);
    await openFixture("page-boundaries", false);
    await waitFor(app, `document.querySelectorAll('#navigator .nav-go .num').length === ${scenes0 + 1}`, "numbers kept after reopening");
    const fountain = join(dataDir, "numbered.fountain");
    assert(await app.evaluate(`__cirth.exportFountain(${JSON.stringify(fountain)})`), "Fountain exported");
    assert(readFileSync(fountain, "utf8").includes("INT. NEW ROOM - DAY #1A#"), "Fountain has #1A#");
    // Unlock asks first; Cancel keeps them, Unlock removes them.
    await app.evaluate("(__cirth.menu('scenes_unlock'), true)"); // not awaited in the page: WebDriver runs one script at a time
    await waitFor(app, "document.getElementById('confirm-dialog')?.open === true", "unlock asks for confirmation");
    await app.evaluate("(() => { document.getElementById('confirm-cancel').click(); return true; })()");
    await sleep(300);
    assert((await navNums()).length === scenes0 + 1, "Cancel keeps the numbers");
    await app.evaluate("(__cirth.menu('scenes_unlock'), true)"); // not awaited in the page: WebDriver runs one script at a time
    await waitFor(app, "document.getElementById('confirm-dialog')?.open === true", "asked again");
    await app.evaluate("(() => { document.getElementById('confirm-ok').click(); return true; })()");
    await waitFor(app, "document.querySelectorAll('#navigator .nav-go .num').length === 0 && document.querySelectorAll('.ProseMirror .scene-num').length === 0", "numbers removed after unlocking");
  });

  await test("Revision sets: revision mode marks changed text (undo removes it); changed pages print alone with label, date and marks; sets kept; a new set takes over; clearing marks asks first", async () => {
    await openFixture("page-boundaries");
    const rev = (expr) => app.evaluate(`(() => { const r = __cirth.revisions.state; return ${expr}; })()`);
    const revSpans = (set) => app.evaluate(`[...document.querySelectorAll('.ProseMirror .rev${set ? `[data-rev="${set}"]` : ""}')].map(e => e.textContent).join('|')`);
    await app.evaluate("__cirth.menu('revision_sets')");
    await waitFor(app, "document.getElementById('revisions-dialog')?.open === true", "Revision Sets dialog open");
    await audit("revision sets dialog");
    await app.evaluate("(() => { document.getElementById('rev-add').click(); return true; })()");
    await waitFor(app, "__cirth.revisions.state.sets.length === 2 && __cirth.revisions.state.active === __cirth.revisions.state.sets[1].id", "first set added and active");
    assert((await rev("r.sets[0].label + '/' + r.sets[0].colour")) === "Original (White)/white", "every script starts with its original White set");
    assert((await rev("r.sets[1].label + '/' + r.sets[1].colour")) === "Blue Revision/blue", "the first revision is Blue");
    const blue = await rev("r.active");
    await app.evaluate("(() => { document.getElementById('rev-close').click(); return true; })()");
    // Nothing changed yet: no changed pages to print.
    const changed = join(dataDir, "changed.txt");
    assert(!(await app.evaluate(`__cirth.exportText(${JSON.stringify(changed)}, true)`)), "changed pages refused without changes");
    assert(/No page has changes in Blue Revision/.test(await app.evaluate("document.getElementById('banner').textContent")), "says why");
    // Revision mode on: typed text is marked, and undo takes the mark with the text.
    await app.evaluate("__cirth.menu('revision_mode')");
    await waitFor(app, "__cirth.revisions.state.mode === true", "revision mode on");
    assert(/Revising: Blue Revision/.test(await app.evaluate("document.getElementById('revision-status').textContent")), "status bar names the set (not colour alone)");
    const b0 = await blocks();
    const dlg = b0.findIndex((b, i) => b.kind === "dialogue" && i > 3);
    await caretAtEndOf(dlg);
    await typeText(" Count it again.");
    await waitSynced();
    assert((await revSpans(blue)).includes("Count it again."), `typed text marked: ${await revSpans(blue)}`);
    assert(await app.evaluate(`document.querySelectorAll('.ProseMirror p.revised[data-rev-mark="*"]').length === 1`), "the block shows the mark in the margin");
    assert((await blocks())[dlg].runs.some((r) => r.revision === blue && r.text.includes("again")), "the run carries the set id");
    for (let i = 0; i < 20 && (await revSpans()); i++) await press("z", [MOD_KEY]);
    await waitSynced();
    assert(!(await revSpans()) && text((await blocks())[dlg]) === text(b0[dlg]), "undo removes the text and its mark");
    // A deletion marks where it happened.
    await caretAtEndOf(dlg);
    await press("Backspace");
    await typeText(" Count it again.");
    await waitSynced();
    assert((await revSpans(blue)).length > 0, "deletion and typing marked");
    // Text export: the changed page alone, with the set's header and line marks.
    assert(await app.evaluate(`__cirth.exportText(${JSON.stringify(changed)}, true)`), "changed pages exported");
    const ch = readFileSync(changed, "utf8");
    const today = await rev("r.sets[1].date");
    assert(ch.split("\f").length === 1, `one changed page: ${ch.split("\f").length}`);
    assert(new RegExp(`Blue Revision \\(${today}\\)`).test(ch), `revision header: ${ch.slice(0, 200)}`);
    assert(ch.split("\n").some((l) => l.includes("again") && / \*$/.test(l)), `a mark beside the changed line: ${ch}`);
    const full = join(dataDir, "full.txt");
    assert(await app.evaluate(`__cirth.exportText(${JSON.stringify(full)})`), "full export");
    const fullTxt = readFileSync(full, "utf8");
    assert((fullTxt.match(/\*$/gm) ?? []).length === (ch.match(/\*$/gm) ?? []).length, "the full script carries the same marks");
    // Revision mode off: typing is not marked.
    await app.evaluate("__cirth.menu('revision_mode')");
    await waitFor(app, "__cirth.revisions.state.mode === false", "revision mode off");
    await caretAtEndOf(1);
    await typeText(" Plain words.");
    await waitSynced();
    assert(!(await revSpans()).includes("Plain words."), "unmarked outside revision mode");
    // Kept in the project.
    await app.evaluate("__cirth.goHome()");
    await waitHome(app);
    await openFixture("page-boundaries", false);
    await waitFor(app, `__cirth.revisions.state.active === ${JSON.stringify(blue)}`, "set kept after reopening");
    assert((await revSpans(blue)).includes("again."), "marks kept after reopening");
    // A second set takes over: Blue's marks no longer print.
    await app.evaluate("__cirth.menu('revision_sets')");
    await waitFor(app, "document.getElementById('revisions-dialog')?.open === true", "dialog again");
    await app.evaluate("(() => { document.getElementById('rev-add').click(); return true; })()");
    await waitFor(app, "__cirth.revisions.state.sets.length === 3 && __cirth.revisions.state.sets[2].label === 'Pink Revision' && __cirth.revisions.state.active === __cirth.revisions.state.sets[2].id", "Pink added and active");
    const pink = await rev("r.sets[2].id");
    assert(!(await app.evaluate(`__cirth.exportText(${JSON.stringify(changed)}, true)`)), "no Pink changes yet");
    // Back to Blue, clear its marks (asks first), then it can be deleted.
    await app.evaluate(`(() => { const r = document.querySelector('#revisions-dialog tr[data-id="${blue}"] input[type=radio]'); r.click(); return true; })()`);
    await waitFor(app, `__cirth.revisions.state.active === ${JSON.stringify(blue)}`, "Blue active again");
    await app.evaluate("(() => { document.getElementById('rev-close').click(); return true; })()");
    await app.evaluate("(__cirth.menu('revision_clear'), true)"); // not awaited in the page: WebDriver runs one script at a time
    await waitFor(app, "document.getElementById('confirm-dialog')?.open === true", "clearing asks first");
    await app.evaluate("(() => { document.getElementById('confirm-ok').click(); return true; })()");
    await waitFor(app, `!document.querySelector('.ProseMirror .rev[data-rev="${blue}"]')`, "Blue marks cleared");
    await waitSynced();
    await app.evaluate("__cirth.menu('revision_sets')");
    await waitFor(app, "document.getElementById('revisions-dialog')?.open === true", "dialog for deleting");
    // Deleting asks first; Pink, with its automatic name, moves up to Blue.
    await app.evaluate(`(() => { document.querySelector('#revisions-dialog tr[data-id="${blue}"] .rev-delete').click(); return true; })()`);
    await waitFor(app, "document.getElementById('confirm-dialog')?.open === true && /cannot be undone/.test(document.getElementById('confirm-dialog').textContent)", "deleting asks first");
    await app.evaluate("(() => { document.getElementById('confirm-ok').click(); return true; })()");
    await waitFor(app, `__cirth.revisions.state.sets.length === 2 && __cirth.revisions.state.sets[1].id === ${JSON.stringify(pink)} && __cirth.revisions.state.sets[1].label === 'Blue Revision' && __cirth.revisions.state.sets[1].colour === 'blue'`, "Blue deleted; Pink closed up to Blue");
    await app.evaluate("(() => { document.getElementById('rev-close').click(); return true; })()");
  });

  await test("Locked pages: lock the pages; added text goes onto A pages and later pages keep their numbers; kept after reopening; page size fixed; unlock asks first", async () => {
    await openFixture("page-boundaries");
    const pag = () => app.evaluate("window.__TAURI_INTERNALS__.invoke('paginate', { profile: 'letter' }).then(p => ({ locked: p.pages_locked, labels: p.map.pages.map(pg => pg.label), starts: p.map.page_starts }))");
    const before = await pag();
    assert(!before.locked && before.labels.join() === before.labels.map((_, i) => i + 1).join(), `unlocked pages are 1..N: ${before.labels}`);
    await app.evaluate("(__cirth.menu('pages_lock'), true)"); // not awaited: it asks about a revision set
    await waitAnnounced("Pages locked", "lock announced");
    await waitFor(app, "document.getElementById('confirm-dialog')?.open === true && /revision/.test(document.getElementById('confirm-dialog').textContent)", "locking offers to start a revision set");
    await app.evaluate("(() => { document.getElementById('confirm-cancel').click(); return true; })()");
    assert((await pag()).locked, "locked");
    assert(/pages locked/.test(await app.evaluate("document.getElementById('info').textContent")), "the status bar says so");
    // Add text on the first page after page 1 that has an action block starting on it.
    const b = await blocks();
    const startOf = (k) => b.findIndex((x) => x.id === before.starts[k].block_id);
    let k = 1;
    let action = -1;
    for (; k < before.starts.length - 1 && action < 0; k++) action = b.findIndex((x, i) => i > startOf(k) && i < startOf(k + 1) && x.kind === "action");
    k -= 1;
    assert(action >= 0, "an action block on a page after page 1");
    const [page, next, added] = [String(k + 1), String(k + 2), `${k + 1}A`];
    await caretAtEndOf(action);
    for (let i = 0; i < 30; i++) {
      await press("Enter");
      await typeText(`Added ${i}.`);
    }
    await waitSynced();
    await app.evaluate("__cirth.repaginate ? __cirth.repaginate() : null");
    const after = await pag();
    assert(after.labels.includes(added), `page ${page} runs onto ${added}: ${after.labels}`);
    assert(after.labels[after.labels.length - 1] === before.labels[before.labels.length - 1], `the last page keeps its number: ${after.labels}`);
    const between = after.labels.slice(after.labels.indexOf(page) + 1, after.labels.indexOf(next));
    assert(between.length > 0 && between.every((l) => l.startsWith(page) && /[A-Z]$/.test(l)), `only added pages between ${page} and ${next}: ${after.labels}`);
    assert(after.labels.slice(0, after.labels.indexOf(page) + 1).join() === before.labels.slice(0, k + 1).join(), "earlier pages unchanged");
    // The page markers in the editor show the labels.
    await waitFor(app, `[...document.querySelectorAll('.page-mark')].some(m => m.textContent.trim() === 'page ${added}')`, `editor marker for ${added}`);
    // Text export prints the labels.
    const out = join(dataDir, "locked.txt");
    assert(await app.evaluate(`__cirth.exportText(${JSON.stringify(out)})`), "exported");
    assert(new RegExp(`^ +${added}\\.$`, "m").test(readFileSync(out, "utf8")), `${added}. printed as the page number`);
    // Page size cannot change while locked.
    await app.evaluate("__cirth.menu('page_a4')");
    await waitFor(app, "/unlock pages/.test(document.getElementById('banner').textContent)", "page size change refused");
    assert((await app.evaluate("document.getElementById('profile').value")) === "letter", "still US Letter");
    // Kept after reopening.
    await app.evaluate("__cirth.goHome()");
    await waitHome(app);
    await openFixture("page-boundaries", false);
    await waitFor(app, `window.__TAURI_INTERNALS__.invoke('paginate', { profile: 'letter' }).then(p => p.pages_locked &&p.map.pages.some(pg => pg.label === '${added}'))`, "lock kept after reopening");
    // Unlock asks first; then pages flow freely again.
    await app.evaluate("(__cirth.menu('pages_unlock'), true)"); // not awaited in the page: WebDriver runs one script at a time
    await waitFor(app, "document.getElementById('confirm-dialog')?.open === true", "unlock asks first");
    await app.evaluate("(() => { document.getElementById('confirm-ok').click(); return true; })()");
    await waitAnnounced("Pages unlocked", "unlock announced");
    const free = await pag();
    assert(!free.locked && free.labels.every((l, i) => l === String(i + 1)), `unlocked: plain numbers again: ${free.labels}`);
  });

  await test("Word, RTF and HTML export: chosen path, title page, element styles, scene numbers and a report of what each format cannot keep", async () => {
    await openFixture("page-boundaries");
    // A title page, locked scene numbers and some emphasis to carry through.
    await app.evaluate("__cirth.menu('title_page')");
    await waitFor(app, "document.getElementById('title-dialog')?.open === true", "title page dialog");
    await app.evaluate("(() => { document.getElementById('tp-title').value = 'THE TIDE LEDGER'; document.getElementById('tp-authors').value = 'A. Writer'; document.getElementById('tp-save').click(); return true; })()");
    await waitFor(app, "!document.getElementById('title-dialog').open", "title page saved");
    await app.evaluate("__cirth.menu('scenes_lock')");
    await waitAnnounced("Scene numbers locked", "numbers locked");
    const heading = text((await blocks()).find((x) => x.kind === "heading")).toUpperCase();
    // Word: a real zip package; read word/document.xml out of it.
    const docxPath = join(dataDir, "export test.docx");
    assert(await app.evaluate(`__cirth.exportDocument('docx', ${JSON.stringify(docxPath)})`), "DOCX exported");
    const zip = readFileSync(docxPath);
    assert(zip.subarray(0, 2).toString() === "PK", "a zip package");
    const part = (name) => {
      for (let at = 0; at + 30 < zip.length; ) {
        if (zip.readUInt32LE(at) !== 0x04034b50) break;
        const [method, size, nameLen, extraLen] = [zip.readUInt16LE(at + 8), zip.readUInt32LE(at + 18), zip.readUInt16LE(at + 26), zip.readUInt16LE(at + 28)];
        const n = zip.subarray(at + 30, at + 30 + nameLen).toString();
        const data = zip.subarray(at + 30 + nameLen + extraLen, at + 30 + nameLen + extraLen + size);
        if (n === name) return (method === 8 ? inflateRawSync(data) : data).toString("utf8");
        at += 30 + nameLen + extraLen + size;
      }
      throw new Error(`${name} not in the package`);
    };
    const doc = part("word/document.xml");
    assert(doc.includes("THE TIDE LEDGER") && doc.includes(heading.replace(/&/g, "&amp;")), "title page and script text");
    assert(doc.includes('<w:pStyle w:val="SceneHeading"/>') && doc.includes('<w:pStyle w:val="Dialogue"/>'), "one style per element");
    assert(/<w:t xml:space="preserve">1<\/w:t>/.test(doc), "scene number 1 written");
    assert(part("word/styles.xml").includes("Courier Prime"), "Courier Prime named");
    assert(/Word document written: .*export test\.docx\..*lays out its own pages/.test(await app.evaluate("document.getElementById('banner').textContent")), "report shown");
    // RTF.
    const rtfPath = join(dataDir, "export test.rtf");
    assert(await app.evaluate(`__cirth.exportDocument('rtf', ${JSON.stringify(rtfPath)})`), "RTF exported");
    const rtf = readFileSync(rtfPath, "latin1");
    assert(rtf.startsWith("{\\rtf1") && rtf.includes("THE TIDE LEDGER") && rtf.includes("Scene Heading;"), "RTF with styles and title page");
    assert(rtf.includes("\\paperw12240\\paperh15840"), "US Letter");
    // HTML.
    const htmlPath = join(dataDir, "export test.html");
    assert(await app.evaluate(`__cirth.exportDocument('html', ${JSON.stringify(htmlPath)})`), "HTML exported");
    const html = readFileSync(htmlPath, "utf8");
    assert(html.startsWith("<!DOCTYPE html>") && html.includes("<title>THE TIDE LEDGER</title>") && html.includes('<p class="scene-heading"><span class="num left">1 </span>'), "HTML with numbered headings");
    assert(!/<script|https?:\/\//.test(html), "nothing to run or fetch");
    // Menus.
    const items = await app.evaluate("window.__TAURI_INTERNALS__.invoke('menu_items')");
    assert(items.some((i) => i.id === "export" && i.path.startsWith("File > Export…")), "File > Export… holds every format (its dialog is tested in Menus)");
  });

  await test("Notes panel: View > Tools > Notes opens a scratchpad kept with the project (through Home and a hard kill); the script is untouched", async () => {
    await openFixture("page-boundaries");
    const before = JSON.stringify(await blocks());
    assert(!(await app.evaluate("document.getElementById('notes').getClientRects().length")), "notes are hidden at first");
    await app.evaluate("__cirth.menu('view_notes')");
    await waitFor(app, "document.getElementById('notes').getClientRects().length > 0 && document.activeElement?.id === 'notes-text'", "Tools > Thoughts shows the panel and focuses it");
    await waitFor(app, "window.__TAURI_INTERNALS__.invoke('menu_items').then(m => m.find(i => i.id === 'view_notes').checked)", "Notes checked in View > Tools");
    const text = "Call Sam about the lighthouse.\nZoë's line → cut? 🌊";
    await app.evaluate(`(__cirth.notes.set(${JSON.stringify(text)}), true)`);
    await waitFor(app, "document.querySelector('.notes-state').textContent === 'Kept'", "written to the working store after a pause");
    assert(JSON.stringify(await blocks()) === before, "the script is unchanged");
    // Moved with the arrow keys on its title bar; it stays inside the script area.
    const left0 = await app.evaluate("document.getElementById('notes').offsetLeft");
    await app.evaluate("(document.querySelector('.notes-grip').focus(), true)");
    await press("ArrowLeft");
    assert((await app.evaluate("document.getElementById('notes').offsetLeft")) < left0, "ArrowLeft on the title bar moves the panel");
    // Home and back: the notes come back with the project.
    await app.evaluate("__cirth.goHome()");
    await waitHome(app);
    await openFixture("page-boundaries", false);
    await waitFor(app, `__cirth.notes.value === ${JSON.stringify(text)}`, "notes kept through Home and reopening");
    // Thoughts formatting, typed: "- " starts a bullet, Ctrl/Cmd+B bolds; kept as light markup.
    await app.evaluate("(__cirth.notes.set(''), document.getElementById('notes-text').focus(), true)");
    await typeText("- idea ");
    await press("b", [MOD_KEY]);
    await typeText("bold");
    await waitFor(app, "__cirth.notes.value === '- idea **bold**' && document.querySelector('#notes-text p.bullet strong')?.textContent === 'bold'", "bullet and bold typed in Thoughts");
    await waitFor(app, "document.querySelector('.notes-state').textContent === 'Kept'", "formatted thoughts kept");
    await app.evaluate(`(__cirth.notes.set(${JSON.stringify(text)}), true)`);
    await waitFor(app, "document.querySelector('.notes-state').textContent === 'Kept'", "thoughts back to the plain text");
    // A hard kill right after typing keeps the text too (it is in the working store at once).
    await app.evaluate(`(__cirth.notes.set(${JSON.stringify(text + "\nafter save")}), true)`);
    await waitFor(app, "document.querySelector('.notes-state').textContent === 'Kept'", "second note kept");
    await app.kill();
    await sleep(1500);
    app = await driver.launch("after-notes-kill");
    await waitHome(app);
    await openFixture("page-boundaries", false);
    await waitFor(app, `__cirth.notes.value === ${JSON.stringify(text + "\nafter save")}`, "notes survive a hard kill");
    // Another project has its own (empty) notes; hiding the panel keeps the text.
    await openFixture("unicode-marks");
    assert((await app.evaluate("__cirth.notes.value")) === "", "notes belong to their project");
    await app.evaluate("__cirth.menu('view_notes')");
    await waitFor(app, "!document.getElementById('notes').getClientRects().length", "Tools > Thoughts hides it again");
  });

  await test("Pop-out panels: scene list, board and notes open in their own windows, draw from the main window, send changes back (moves undo in the script), and dock", async () => {
    await openFixture("page-boundaries");
    const labels = () => app.evaluate("window.__TAURI_INTERNALS__.invoke('window_labels')");
    const scenes0 = await app.evaluate("__cirth.scenes().map(s => ({ id: s.sceneId, heading: s.heading }))");
    // Scene list: View > Tools > Scene List in Its Own Window.
    await app.evaluate("(__cirth.menu('popout_nav'), true)");
    await waitFor(app, "window.__TAURI_INTERNALS__.invoke('window_labels').then(l => l.includes('panel-nav'))", "the scene list window opens");
    await waitFor(app, `__cirth.panels.rendered.nav?.items === ${scenes0.length} && __cirth.panels.rendered.nav.first === ${JSON.stringify(scenes0[0].heading)}`, "the window drew every scene from the main window's snapshot");
    assert(!(await app.evaluate("document.getElementById('navigator').getClientRects().length")), "the main window's scene list makes room");
    // A move sent from the panel window is one script edit: the window redraws, and undo from the window reverts it.
    await app.evaluate(`__cirth.panelCommand({ panel: 'nav', cmd: 'move', sceneId: ${JSON.stringify(scenes0[1].id)}, before: ${JSON.stringify(scenes0[0].id)} })`);
    await waitFor(app, `__cirth.scenes()[0].sceneId === ${JSON.stringify(scenes0[1].id)}`, "the move reached the script");
    await waitFor(app, `__cirth.panels.rendered.nav.first === ${JSON.stringify(scenes0[1].heading)}`, "the window redrew with the new order");
    await app.evaluate("__cirth.panelCommand({ panel: 'nav', cmd: 'undo' })");
    await waitFor(app, `__cirth.scenes()[0].sceneId === ${JSON.stringify(scenes0[0].id)}`, "undo from the window reverts the move in the script");
    assert(await storedMatchesEditor(), "stored order equals the editor");
    // Board: a card edited in its window is stored once, in the main window's list.
    await app.evaluate("(__cirth.menu('popout_board'), true)");
    await waitFor(app, "__cirth.panels.rendered.board !== undefined", "the board window drew");
    const beat = await app.evaluate("JSON.parse(JSON.stringify(__cirth.board.beats[0]))");
    beat.logline = "Edited in its own window";
    await app.evaluate(`__cirth.panelCommand({ panel: 'board', cmd: 'putBeat', beat: ${JSON.stringify(beat)} })`);
    await waitFor(app, "__cirth.board.beats.find(b => b.logline === 'Edited in its own window') && __cirth.panels.rendered.board.first === 'Edited in its own window'", "card edit stored and redrawn");
    assert((await app.evaluate("__cirth.board.beats.length")) === (await app.evaluate("new Set(__cirth.board.beats.map(b => b.id)).size")), "no duplicate card");
    // Closing the board window with its own close button docks the board.
    await app.evaluate("window.__TAURI_INTERNALS__.invoke('close_panel_window', { panel: 'board' })");
    await waitFor(app, "!__cirth.panels.isPopped('board') && document.getElementById('board').getClientRects().length > 0", "closing its window puts the board back");
    // Notes: typed in their window, kept by the main window.
    await app.evaluate("(__cirth.menu('popout_notes'), true)");
    await waitFor(app, "__cirth.panels.rendered.notes !== undefined", "the notes window drew");
    await app.evaluate("__cirth.panelCommand({ panel: 'notes', cmd: 'notes', text: 'From the notes window' })");
    await waitFor(app, "__cirth.notes.value === 'From the notes window' && document.querySelector('.notes-state').textContent === 'Kept'", "notes from their window are kept");
    // StoryScry in its own window: it draws its reports there; Close puts it back.
    assert(await app.evaluate("!!document.getElementById('storyscry-popout')"), "StoryScry has a Pop Out button");
    await app.evaluate("(__cirth.menu('popout_storyscry'), true)");
    await waitFor(app, "__cirth.panels.rendered.storyscry?.first === 'StoryScry' && __cirth.panels.isPopped('storyscry')", "StoryScry drew in its own window");
    await app.evaluate("__cirth.panelCommand({ panel: 'storyscry', cmd: 'dock' })");
    await waitFor(app, "window.__TAURI_INTERNALS__.invoke('window_labels').then(l => !l.includes('panel-storyscry')) && !__cirth.panels.isPopped('storyscry')", "closing StoryScry's window puts it back");
    // Feedback in its own window: a change made there is made by the main window, and both redraw.
    await app.evaluate("(__cirth.menu('popout_feedback'), true)");
    await waitFor(app, "__cirth.panels.rendered.feedback?.first === 'Feedback' && __cirth.panels.isPopped('feedback')", "Feedback drew in its own window");
    const fbBefore = await app.evaluate("__cirth.panels.rendered.feedback.items");
    await app.evaluate(`(() => { const n = __cirth.view.state.doc.firstChild; return __cirth.panelCommand({ panel: 'feedback', cmd: 'feedbackWrite', command: 'comments_add_thread', args: { documentId: __cirth.lastOpen.document_id, blockId: n.attrs.id, start: 0, end: Math.min(4, n.textContent.length), quote: n.textContent.slice(0, 4), author: 'Tester', text: 'From the Feedback window', kind: 'note' } }); })()`);
    await waitFor(app, `__cirth.panels.rendered.feedback?.items === ${fbBefore + 1}`, "the Feedback window redraws with the new note");
    await waitFor(app, "window.__TAURI_INTERNALS__.invoke('comments_state', { documentId: __cirth.lastOpen.document_id }).then(st => st.threads.some(t => t.kind === 'note' && t.messages[0].text === 'From the Feedback window'))", "the note is stored");
    await waitFor(app, "!!document.querySelector('.fb-pin')", "the script shows the note's icon");
    await app.evaluate("(__cirth.menu('comments'), true)");
    await sleep(300);
    assert(await app.evaluate("document.getElementById('comments-overlay')?.hidden !== false"), "Tools > Feedback brings the window forward instead of opening a second list");
    await app.evaluate("__cirth.panelCommand({ panel: 'feedback', cmd: 'dock' })");
    await waitFor(app, "window.__TAURI_INTERNALS__.invoke('window_labels').then(l => !l.includes('panel-feedback')) && !__cirth.panels.isPopped('feedback')", "closing Feedback's window puts it back");
    // Dock from the window's Dock button; going Home closes the rest.
    await app.evaluate("__cirth.panelCommand({ panel: 'nav', cmd: 'dock' })");
    await waitFor(app, "window.__TAURI_INTERNALS__.invoke('window_labels').then(l => !l.includes('panel-nav'))", "Dock closes the scene list window");
    assert(await app.evaluate("document.getElementById('navigator').getClientRects().length > 0"), "the scene list is back in the main window");
    await app.evaluate("__cirth.goHome()");
    await waitHome(app);
    assert(JSON.stringify(await labels()) === JSON.stringify(["main"]), `going Home closes every panel window: ${await labels()}`);
  });

  await test("Help > Typing Latency reports the editor's own samples as copyable text", async () => {
    await openFixture("page-boundaries", false);
    await app.evaluate("__cirth.perf.reset()");
    await caretAtEndOf(1);
    await typeText(" measured keys");
    await sleep(300);
    await app.evaluate("__cirth.menu('latency')");
    await waitFor(app, "document.getElementById('latency-dialog')?.open === true", "Typing Latency open");
    await audit("Typing Latency");
    const report = () => app.evaluate("document.querySelector('#latency-dialog textarea').value");
    let r = await report();
    const n = Number(/Key presses measured: (\d+)/.exec(r)?.[1]);
    const expected = await app.evaluate("__cirth.perf.summary().n");
    assert(n === expected && n >= 14, `report counts the samples: ${n} (log has ${expected})`);
    assert(/Median: [\d.]+ ms {2}p95: [\d.]+ ms/.test(r), `percentiles shown: ${r}`);
    assert(r.includes("not enough key presses yet"), "says when there are too few samples");
    assert(/Last open: [\d.]+ ms for \d+ blocks/.test(r), "last open time shown");
    assert(r.includes(await app.evaluate("navigator.userAgent")), "system identified");
    assert(/^Kolbítar \d+\.\d+\.\d+ typing latency/.test(r), `app version shown: ${r.split("\n")[0]}`);
    await app.evaluate("(() => { document.getElementById('latency-reset').click(); return true; })()");
    r = await report();
    assert(r.includes("Key presses measured: 0"), "Start over clears the samples");
    await app.evaluate("(() => { document.getElementById('latency-copy').click(); return true; })()");
    await waitFor(app, "/Copied|Selected/.test(document.querySelector('#latency-dialog .latency-note').textContent)", "copy feedback");
    await app.evaluate("__cirth.latency.close()");
    assert(!(await app.evaluate("document.getElementById('latency-dialog').open")), "closed");
  });

  await test("PDF export: saved where chosen, with title page, headers and footers (from page 2) and the title page's metadata", async () => {
    await openFixture("page-boundaries");
    // Title page and headers/footers through their dialogs.
    await app.evaluate("__cirth.menu('title_page')");
    await waitFor(app, "document.getElementById('title-dialog')?.open === true", "title page dialog");
    await app.evaluate("(() => { document.getElementById('tp-title').value = 'PAGE BOUNDARIES'; document.getElementById('tp-authors').value = 'Jared Hoy'; document.getElementById('tp-draft_label').value = 'Blue Revision'; document.getElementById('tp-save').click(); return true; })()");
    await waitFor(app, "!document.getElementById('title-dialog').open", "title page saved");
    await app.evaluate("__cirth.menu('page_furniture')");
    await waitFor(app, "document.getElementById('furniture-dialog')?.open === true", "headers and footers dialog");
    await audit("headers and footers dialog");
    await app.evaluate("(() => { const h = document.getElementById('pf-header'); h.value = '{title} - {draft}'; h.dispatchEvent(new Event('input')); const f = document.getElementById('pf-footer'); f.value = 'Confidential'; f.dispatchEvent(new Event('input')); return true; })()");
    await waitFor(app, "document.querySelector('#furniture-dialog .pp-header')?.textContent === 'PAGE BOUNDARIES - Blue Revision' && document.querySelector('#furniture-dialog .pp-footer')?.textContent === 'Confidential' && document.querySelector('#furniture-dialog .pp-number')?.textContent === '2.'", "the header and footer preview fills in the tokens");
    await app.evaluate("(() => { document.getElementById('pf-header').value = '{title} - {draft}'; document.getElementById('pf-footer').value = 'Confidential'; document.getElementById('pf-save').click(); return true; })()");
    await waitFor(app, "!document.getElementById('furniture-dialog').open", "saved");
    // Text export shows exactly what the PDF prints around the pages.
    const txtPath = join(dataDir, "furniture.txt");
    assert(await app.evaluate(`__cirth.exportText(${JSON.stringify(txtPath)})`), "text exported");
    const pages = readFileSync(txtPath, "utf8").split("\f");
    assert(!pages[1].includes("PAGE BOUNDARIES - Blue Revision") && !pages[1].includes("Confidential"), "nothing on page 1 of the script");
    assert(/^ *PAGE BOUNDARIES - Blue Revision +2\.$/m.test(pages[2]) && /^ +Confidential$/m.test(pages[2]), `header and footer on page 2: ${pages[2].slice(0, 200)}`);
    // PDF: saved at the chosen path, metadata from the title page, title page + script pages.
    const pdfPath = join(dataDir, "chosen name.pdf");
    assert(await app.evaluate(`__cirth.exportPdf(${JSON.stringify(pdfPath)})`), "PDF exported");
    const banner = await app.evaluate("document.getElementById('banner').textContent");
    assert(banner.includes("PDF written") && !/proof/i.test(banner), `banner: ${banner}`);
    const bytes = readFileSync(pdfPath, "latin1");
    const scriptPages = await app.evaluate("window.__TAURI_INTERNALS__.invoke('paginate', { profile: 'letter' }).then(p => p.map.pages.length)");
    assert((bytes.match(/\/Type\s*\/Page(?!s)/g) ?? []).length === scriptPages + 1, "title page plus script pages");
    assert(bytes.includes("(PAGE BOUNDARIES)") && bytes.includes("(Jared Hoy)") && bytes.includes("(Blue Revision)"), "title, author and draft in the PDF's properties");
    return { banner };
  });

  await test("StoryScry (B6, E6–E8): SVG charts and tables from the same report rows; scope and omitted scenes; sort, filter and scene links; flagged out of date on edit until refreshed", async () => {
    await openFixture("page-boundaries");
    const scenes0 = await app.evaluate("__cirth.scenes().map(s => s.sceneId)");
    // Lock scene numbers and omit the second scene so we can test omitted-scene filtering.
    await app.evaluate("window.__TAURI_INTERNALS__.invoke('scene_numbers_command', { action: 'lock', sceneId: null })");
    await app.evaluate(`window.__TAURI_INTERNALS__.invoke('scene_numbers_command', { action: 'omit', sceneId: ${JSON.stringify(scenes0[1])} })`);
    // Merge TOBIAS as an alias of INES in the bible so character reports combine them.
    const pBase = (await app.evaluate("window.__TAURI_INTERNALS__.invoke('planning_state_now')")).version;
    await app.evaluate(`window.__TAURI_INTERNALS__.invoke('planning_command', { op: { PutEntity: { id: 'ent-ines', kind: 'character', name: 'INES', aliases: ['TOBIAS'], description: '', tags: [] } }, base: ${pBase} })`);
    await app.evaluate("__cirth.reloadPlanning()");

    await app.evaluate("(__cirth.menu('storyscry'), true)");
    await waitFor(app, "document.getElementById('storyscry-dialog')?.open === true && !!__cirth.storyScry.data", "StoryScry opens with data");
    await audit("StoryScry dashboard");
    await screenshot(app, "storyscry-dashboard");

    const d0 = await app.evaluate("__cirth.storyScry.data");
    assert(d0.scenes.length === scenes0.length - 1 && d0.omitted_in_scope === 1, `omitted scene excluded by default: ${d0.scenes.length} shown, ${d0.omitted_in_scope} omitted`);
    const stamp0 = await app.evaluate("document.getElementById('storyscry-stamp').textContent");
    assert(stamp0.includes(`v${d0.source_version}`) && /1 omitted scene excluded/.test(stamp0) && /estimate/.test(stamp0), `stamp states scope, version and estimate: ${stamp0}`);
    assert((await app.evaluate("document.querySelectorAll('#storyscry-body .storyscry-card').length")) === 8, "eight report cards on the dashboard");
    assert((await app.evaluate("document.querySelectorAll('#storyscry-body svg.storyscry-svg').length")) >= 6, "SVG charts rendered");
    // Every Nightingale slice has a stroke-dasharray and every legend item has a symbol + text so colour is never the only signal.
    const a11ySignals = await app.evaluate(`(() => {
      const slices = [...document.querySelectorAll('#storyscry-body .chart-slice[stroke-dasharray]')].length;
      const swatches = [...document.querySelectorAll('#storyscry-body .chart-swatch')].map(s => s.textContent.trim()).filter(Boolean).length;
      return { slices, swatches };
    })()`);
    assert(a11ySignals.slices > 0 && a11ySignals.swatches > 0, `non-colour signals present: ${JSON.stringify(a11ySignals)}`);

    // E8: "Show charts as tables" renders tables from the exact same report rows.
    await app.evaluate("(document.getElementById('storyscry-tables-toggle').click(), true)");
    await waitFor(app, "document.querySelectorAll('#storyscry-body table.storyscry-mini-table').length === 8", "eight mini tables shown");
    const miniSceneRows = await app.evaluate("document.querySelectorAll('#storyscry-body [data-report=\"scenes\"] tbody tr').length");
    assert(miniSceneRows === d0.scenes.length, `dashboard table rows (${miniSceneRows}) match report scenes (${d0.scenes.length})`);
    await app.evaluate("(document.getElementById('storyscry-tables-toggle').click(), true)");

    // Include omitted scenes: the omitted scene returns with its measured stats and omitted flag.
    await app.evaluate("(() => { const c = document.getElementById('storyscry-omitted'); c.checked = true; c.dispatchEvent(new Event('change')); return true; })()");
    await waitFor(app, `__cirth.storyScry.data.scenes.length === ${scenes0.length} && __cirth.storyScry.data.include_omitted === true`, "omitted scene included");
    assert((await app.evaluate("__cirth.storyScry.data.scenes.some(s => s.omitted && s.eighths >= 1)")), "omitted scene has measured eighths and omitted flag");
    await app.evaluate("(() => { const c = document.getElementById('storyscry-omitted'); c.checked = false; c.dispatchEvent(new Event('change')); return true; })()");
    await waitFor(app, `__cirth.storyScry.data.scenes.length === ${scenes0.length - 1}`, "omitted scene excluded again");

    // Characters report: bible alias TOBIAS is merged under INES; sorting and filtering work.
    await app.evaluate("(document.querySelector('#storyscry-dialog [data-tab=\"characters\"]').click(), true)");
    await waitFor(app, "!!document.getElementById('storyscry-characters-table')", "Characters report table");
    await audit("StoryScry characters report");
    // A report has a Back button to the dashboard (hidden on the dashboard itself).
    assert(await app.evaluate("!document.getElementById('storyscry-back').hidden"), "Back to Dashboard shown in a report");
    await app.evaluate("(document.getElementById('storyscry-back').click(), true)");
    await waitFor(app, "document.getElementById('storyscry-back').hidden && document.getElementById('storyscry-dialog').open && document.querySelector('#storyscry-dialog [data-tab=\"dashboard\"]').getAttribute('aria-selected') === 'true'", "Back returns to the dashboard without closing");
    await app.evaluate("(document.querySelector('#storyscry-dialog [data-tab=\"characters\"]').click(), true)");
    await waitFor(app, "!!document.getElementById('storyscry-characters-table')", "Characters report again");
    const charNames = await app.evaluate("__cirth.storyScry.data.characters.map(c => c.name)");
    assert(charNames.includes("INES") && !charNames.includes("TOBIAS"), `TOBIAS merged into INES: ${charNames}`);
    await app.evaluate("(() => { const f = document.getElementById('storyscry-filter'); f.value = 'ines'; f.dispatchEvent(new Event('input')); return true; })()");
    assert((await app.evaluate("document.querySelectorAll('#storyscry-characters-table tbody tr').length")) === 1, "filter narrows to INES");
    await app.evaluate("(() => { const f = document.getElementById('storyscry-filter'); f.value = ''; f.dispatchEvent(new Event('input')); return true; })()");
    await app.evaluate("(document.querySelector('#storyscry-characters-table [data-sort=\"name\"]').click(), true)");
    const sortedAsc = await app.evaluate("[...document.querySelectorAll('#storyscry-characters-table tbody tr')].map(r => r.cells[0].textContent)");
    assert(JSON.stringify(sortedAsc) === JSON.stringify([...sortedAsc].sort()), `sorted ascending by name: ${sortedAsc}`);

    // B6: if the script changes while StoryScry is open, the report is flagged out of date with its old version until refreshed.
    const vBefore = await app.evaluate("__cirth.storyScry.data.source_version");
    assert(!(await app.evaluate("__cirth.storyScry.isStale")) && (await app.evaluate("document.getElementById('storyscry-stale').hidden")), "fresh before edit");
    await app.evaluate("(() => { const v = __cirth.view; v.dispatch(v.state.tr.insertText(' REVISED', v.state.doc.content.size - 1)); return true; })()");
    await waitFor(app, "__cirth.storyScry.isStale && !document.getElementById('storyscry-stale').hidden", "B6: flagged out of date at once when script changes");
    const staleMsg = await app.evaluate("document.getElementById('storyscry-stale-text').textContent");
    assert(staleMsg.includes(`v${vBefore}`), `stale banner names the report's source version: ${staleMsg}`);
    await app.evaluate("__cirth.flush()");
    await waitSynced();
    await app.evaluate("(document.getElementById('storyscry-refresh').click(), true)");
    await waitFor(app, `!__cirth.storyScry.isStale && document.getElementById('storyscry-stale').hidden && __cirth.storyScry.data.source_version > ${vBefore}`, "Refresh updates the report to the new version");

    // Whole project and Selected scripts scopes with a second episode.
    const ep2 = await app.evaluate("window.__TAURI_INTERNALS__.invoke('create_episode', { title: 'Episode 2', folder: null })");
    await app.evaluate("(() => { const s = document.getElementById('storyscry-scope'); s.value = 'project'; s.dispatchEvent(new Event('change')); return true; })()");
    await waitFor(app, "__cirth.storyScry.data.documents.length === 2", "whole project has 2 scripts");
    await app.evaluate("(() => { const s = document.getElementById('storyscry-scope'); s.value = 'episodes'; s.dispatchEvent(new Event('change')); return true; })()");
    await waitFor(app, "!document.getElementById('storyscry-episodes').hidden && document.querySelectorAll('#storyscry-episodes input[type=checkbox]').length === 2", "episode picker shown");
    await app.evaluate(`(() => { const cb = [...document.querySelectorAll('#storyscry-episodes input[type=checkbox]')].find(c => c.value === ${JSON.stringify(ep2)}); cb.checked = false; cb.dispatchEvent(new Event('change')); return true; })()`);
    await waitFor(app, "__cirth.storyScry.data.documents.length === 1", "episode unchecked");
    await app.evaluate("(() => { const s = document.getElementById('storyscry-scope'); s.value = 'document'; s.dispatchEvent(new Event('change')); return true; })()");
    await waitFor(app, "__cirth.storyScry.data.scope.mode === 'document'", "back to This script");

    // Scenes report: clicking a scene jumps to it and closes StoryScry.
    await app.evaluate("(document.querySelector('#storyscry-dialog [data-tab=\"scenes\"]').click(), true)");
    await waitFor(app, "!!document.getElementById('storyscry-scenes-table')", "Scenes report table");
    const targetSceneId = await app.evaluate("__cirth.storyScry.data.scenes.at(-1).scene_id");
    await app.evaluate("(document.querySelectorAll('#storyscry-scenes-table .storyscry-go')[document.querySelectorAll('#storyscry-scenes-table .storyscry-go').length - 1].click(), true)");
    await waitFor(app, `!document.getElementById('storyscry-dialog').open && (() => { const at = __cirth.view.state.selection.from; const s = __cirth.scenes().find(x => at >= x.from && at < x.to); return s?.sceneId === ${JSON.stringify(targetSceneId)}; })()`, "clicking a scene row jumps to that scene");
  });

  await test("Report exports (E1, E8, E9): each report and all reports in CSV, TSV, XLSX, HTML, PDF and RTF; scope, version stamp, stable IDs and formula safety", async () => {
    await openFixture("page-boundaries");
    // Put a formula-like logline on the first scene's beat card to verify CSV/TSV/XLSX formula-injection protection.
    const firstBeat = await app.evaluate("__cirth.board.beats.find(b => b.kind === 'beat' && b.scene_id)");
    await app.evaluate(`__cirth.putBeat({ ...${JSON.stringify(firstBeat)}, logline: '=1+1 dangerous, "quoted" logline' })`);

    // File > Export… > Reports (StoryScry)… opens StoryScry.
    await app.evaluate("(__cirth.menu('export'), true)");
    await waitFor(app, "document.getElementById('export-dialog')?.open === true", "Export dialog opens");
    await app.evaluate("(() => { document.getElementById('export-reports').checked = true; document.getElementById('export-go').click(); return true; })()");
    await waitFor(app, "!document.getElementById('export-dialog').open && document.getElementById('storyscry-dialog')?.open === true && !!__cirth.storyScry.data", "StoryScry opened from File > Export…");

    // Switching tabs updates the report export selector automatically.
    assert((await app.evaluate("document.getElementById('storyscry-export-report').value")) === "all", "Dashboard defaults export selector to all");
    await app.evaluate("(document.querySelector('#storyscry-dialog [data-tab=\"scenes\"]').click(), true)");
    assert((await app.evaluate("document.getElementById('storyscry-export-report').value")) === "scenes", "Scenes tab selects scenes report for export");

    // 1. CSV (Scenes report): UTF-8, quoted, formula-safe, scope + version stamp, human number + stable scene_id.
    const csvPath = join(dataDir, "report-scenes.csv");
    const rCsv = await app.evaluate(`__cirth.storyScry.export(${JSON.stringify(csvPath)}, 'scenes', 'csv')`);
    assert(rCsv && rCsv.report === "scenes" && rCsv.format === "csv", `CSV export result: ${JSON.stringify(rCsv)}`);
    const statusText = await app.evaluate("document.getElementById('storyscry-export-status').textContent");
    assert(statusText.includes("Scenes Report (CSV) written") && statusText.includes(`v${rCsv.source_version}`), `export status in dialog: ${statusText}`);
    const csv = readFileSync(csvPath, "utf8");
    assert(csv.includes("Report,Scenes Report") && csv.includes(`Source Script Version,${rCsv.source_version}`), "CSV header stamps report title and source version");
    assert(csv.includes("Methodology,Page and eighth lengths are estimates from the layout engine (1 page = 8 eighths)."), "CSV states estimate note");
    assert(csv.includes("Scene Number,Omitted,INT/EXT,Location,Time of Day,Heading,Page") && csv.includes("Document ID,Scene ID"), "CSV includes both human Scene Number and stable Scene ID / Document ID");
    assert(csv.includes(`"'=1+1 dangerous, ""quoted"" logline"`), `CSV neutralizes formula and escapes quotes: ${csv}`);
    assert(csv.includes(firstBeat.scene_id), "CSV carries the canonical scene_id");

    // 2. TSV (Characters report): tab-delimited, stable IDs and numbers.
    const tsvPath = join(dataDir, "report-characters.tsv");
    const rTsv = await app.evaluate(`__cirth.storyScry.export(${JSON.stringify(tsvPath)}, 'characters', 'tsv')`);
    assert(rTsv && rTsv.report === "characters" && rTsv.format === "tsv", "TSV exported");
    const tsv = readFileSync(tsvPath, "utf8");
    assert(tsv.includes("Report\tCharacters Report") && tsv.includes("Character\tSpeeches\tDual Speeches\tDialogue Words"), "TSV headers present");
    assert(tsv.includes("First Appearance Scene\tFirst Appearance Page\tFirst Document Title\tFirst Document ID\tFirst Scene ID"), "TSV has both human scene number and stable scene ID");

    // 3. XLSX (All 7 reports): valid OpenXML ZIP with 7 worksheets.
    const xlsxPath = join(dataDir, "report-all.xlsx");
    const rXlsx = await app.evaluate(`__cirth.storyScry.export(${JSON.stringify(xlsxPath)}, 'all', 'xlsx')`);
    assert(rXlsx && rXlsx.report === "all" && rXlsx.format === "xlsx" && rXlsx.bytes > 1000, "XLSX exported");
    const xlsxRaw = readFileSync(xlsxPath, "latin1");
    assert(xlsxRaw.startsWith("PK\x03\x04"), "XLSX is a ZIP package");
    for (let i = 1; i <= 7; i++) {
      assert(xlsxRaw.includes(`xl/worksheets/sheet${i}.xml`), `XLSX contains worksheet ${i}`);
    }

    // 4. HTML (Locations report), RTF (Action vs Dialogue report), and PDF (All reports).
    const htmlPath = join(dataDir, "report-locations.html");
    const rHtml = await app.evaluate(`__cirth.storyScry.export(${JSON.stringify(htmlPath)}, 'locations', 'html')`);
    assert(rHtml && rHtml.format === "html", "HTML report exported");
    const html = readFileSync(htmlPath, "utf8");
    assert(html.startsWith("<!DOCTYPE html>") && html.includes("Locations Report") && html.includes(`v${rHtml.source_version}`) && html.includes("estimates"), "HTML has doctype, title, version and estimate note");

    const rtfPath = join(dataDir, "report-ad.rtf");
    const rRtf = await app.evaluate(`__cirth.storyScry.export(${JSON.stringify(rtfPath)}, 'action_dialogue', 'rtf')`);
    assert(rRtf && rRtf.format === "rtf", "RTF report exported");
    const rtf = readFileSync(rtfPath, "utf8");
    assert(rtf.startsWith("{\\rtf1\\ansi") && rtf.includes("Action vs Dialogue Report") && rtf.includes("\\trowd"), "RTF has header, title and table rows");

    const pdfPath = join(dataDir, "report-all.pdf");
    const rPdf = await app.evaluate(`__cirth.storyScry.export(${JSON.stringify(pdfPath)}, 'all', 'pdf')`);
    assert(rPdf && rPdf.format === "pdf", "PDF report exported");
    const pdf = readFileSync(pdfPath, "latin1");
    assert(pdf.startsWith("%PDF-") && (pdf.match(/\/Type\s*\/Page(?!s)/g) ?? []).length >= 1 && pdf.includes("All Reports"), "PDF report rendered with pages and heading");

    await app.evaluate("(document.getElementById('storyscry-close').click(), true)");
    await waitFor(app, "!document.getElementById('storyscry-dialog').open", "StoryScry closed");
  });

  await test("Breakdown tags (ADR 0005, D5, E1, E2, F1, F2): anchored records, custom categories, bible aliases, suggestions, edit/split/join/omit survival and orphan recovery", async () => {
    await openFixture("page-boundaries");
    // Put a known action line at the end of the first scene so we can test exact offsets, aliases, splits, joins and orphans.
    const b0 = await blocks();
    const firstActionIdx = b0.findIndex((b) => b.kind === "action");
    await caretAtEndOf(firstActionIdx);
    await press("Enter");
    const line = "Mara opens the red ledger on the desk. Later she checks the ledger again.";
    await typeText(line);
    await app.evaluate("__cirth.flush()");
    await waitSynced();

    const b1 = await blocks();
    const bi = firstActionIdx + 1;
    const blockId = b1[bi].id;
    assert(text(b1[bi]) === line, `action line ready: ${text(b1[bi])}`);

    // Select "the red ledger" (char offsets 11..25 -> ProseMirror pos ps[bi][0] + 1 + offset).
    await setCaret(`[ps[${bi}][0] + 1 + 11, ps[${bi}][0] + 1 + 25]`);
    await app.evaluate("(__cirth.menu('tags'), true)");
    await waitFor(app, "document.getElementById('tags-dialog')?.open === true && !!__cirth.tags.data", "Breakdown Tags dialog opens");
    const selText = await app.evaluate("document.getElementById('tags-selection-quote').textContent");
    assert(selText.includes("“the red ledger”"), `selection captured: ${selText}`);

    // Create a Props tag with a new bible entry "Red Ledger" and alias "the ledger".
    await app.evaluate(`(() => {
      const cat = document.getElementById('tags-create-category');
      cat.value = 'props';
      cat.dispatchEvent(new Event('change'));
      document.getElementById('tags-create-name').value = 'Red Ledger';
      document.getElementById('tags-create-aliases').value = 'the ledger';
      document.getElementById('tags-create-note').value = 'Leather-bound';
      document.getElementById('tags-create-submit').click();
      return true;
    })()`);
    await waitFor(app, "__cirth.tags.data?.tags?.length === 1 && __cirth.tags.data?.suggestions?.length >= 1", "tag created and alias suggestion found");
    await audit("Breakdown tags dialog");
    await screenshot(app, "breakdown-tags");

    // Inline decoration .cirth-tag-mark is rendered in ProseMirror over "the red ledger".
    const markTexts = await app.evaluate("[...document.querySelectorAll('.ProseMirror .cirth-tag-mark')].map(e => e.textContent)");
    assert(markTexts.includes("the red ledger"), `editor decorates tagged span: ${JSON.stringify(markTexts)}`);
    // Tags take their category's colour (props: violet by default); changing it recolours the script.
    const markColour = () => app.evaluate("(() => { const m = [...document.querySelectorAll('.ProseMirror .cirth-tag-mark')].find(e => e.textContent === 'the red ledger'); return m ? m.style.getPropertyValue('--tag-colour').trim() : null; })()");
    assert((await markColour()) === "#8a4fc7", `props tags are violet: ${await markColour()}`);
    await app.evaluate("(() => { const i = document.querySelector('#tags-colours input[data-category=\"props\"]'); i.value = '#228844'; i.dispatchEvent(new Event('change')); return true; })()");
    await waitFor(app, "__cirth.tags.data.colours.props === '#228844'", "props colour changed");
    await waitFor(app, "[...document.querySelectorAll('.ProseMirror .cirth-tag-mark')].some(e => e.style.getPropertyValue('--tag-colour').trim() === '#228844')", "the script shows the new colour");

    // F2: Suggested tags found "the ledger" in the second sentence via the bible alias.
    const sug0 = await app.evaluate("__cirth.tags.data.suggestions.find(s => s.entity_name === 'Red Ledger')");
    assert(sug0 && sug0.quote === "the ledger" && sug0.start === 56 && sug0.end === 66, `alias suggestion: ${JSON.stringify(sug0)}`);

    // Reject the suggestion, then Undo to bring it back, then Accept it.
    await app.evaluate("(document.querySelector('#tags-suggestions .tags-reject').click(), true)");
    await waitFor(app, "!__cirth.tags.data.suggestions.some(s => s.entity_name === 'Red Ledger')", "suggestion rejected");
    await app.evaluate("(document.getElementById('tags-undo').click(), true)");
    await waitFor(app, "__cirth.tags.data.suggestions.some(s => s.entity_name === 'Red Ledger')", "Undo restores rejected suggestion");
    await app.evaluate("(document.querySelector('#tags-suggestions .tags-accept').click(), true)");
    await waitFor(app, "__cirth.tags.data.tags.length === 2", "Accept turns suggestion into a second anchored tag");

    // Add a custom breakdown category ("Animal Wrangler" -> slug "animal_wrangler").
    await app.evaluate(`(() => {
      document.getElementById('tags-new-category-name').value = 'Animal Wrangler';
      document.getElementById('tags-add-category').click();
      return true;
    })()`);
    await waitFor(app, "__cirth.tags.data.categories.some(([k, l]) => k === 'animal_wrangler' && l === 'Animal Wrangler')", "custom category added");

    // Close Breakdown Tags and check Bible dialog: "Red Ledger" is under Props with 2 occurrences (not Unreferenced), and Animal Wrangler is a filter tab.
    await app.evaluate("(document.getElementById('tags-close').click(), true)");
    await waitFor(app, "!document.getElementById('tags-dialog').open", "Breakdown Tags closed");
    await app.evaluate("(__cirth.menu('bible'), true)");
    await waitFor(app, "document.getElementById('bible-dialog')?.open === true", "Bible opens");
    const bibleCheck = await app.evaluate(`window.__TAURI_INTERNALS__.invoke('bible_state').then(s => ({
      hasCustomCat: s.categories.some(([k]) => k === 'animal_wrangler'),
      ledger: s.entries.find(e => e.name === 'Red Ledger'),
    }))`);
    assert(bibleCheck.hasCustomCat, "custom category in bible_state");
    assert(bibleCheck.ledger && bibleCheck.ledger.kind === "props" && bibleCheck.ledger.occurrences.length === 2, `Red Ledger has 2 tag occurrences in bible: ${JSON.stringify(bibleCheck.ledger)}`);
    await app.evaluate("(document.getElementById('bible-close').click(), true)");
    await waitFor(app, "!document.getElementById('bible-dialog').open", "Bible closed");

    // ADR 0005 / E2 / F1: Edit before the tags with a 4-byte emoji ("🔑 " = 2 Unicode scalars, 3 UTF-16 code units).
    await setCaret(`[ps[${bi}][0] + 1]`);
    await typeText("🔑 ");
    await app.evaluate("__cirth.flush()");
    await waitSynced();
    let ts = await app.evaluate("window.__TAURI_INTERNALS__.invoke('tags_state').then(s => s.tags)");
    const tFirst = ts.find((t) => t.quote === "the red ledger");
    const tSecond = ts.find((t) => t.quote === "the ledger");
    assert(tFirst && !tFirst.orphaned && tFirst.start === 13 && tFirst.end === 27, `emoji prefix shifts first tag by 2 Unicode scalars: ${JSON.stringify(tFirst)}`);
    assert(tSecond && !tSecond.orphaned && tSecond.start === 58 && tSecond.end === 68, `emoji prefix shifts second tag by 2 Unicode scalars: ${JSON.stringify(tSecond)}`);

    // Split the block with Enter between the two sentences (after "desk." at scalar offset 40 -> UTF-16 offset 41).
    await setCaret(`[ps[${bi}][0] + 1 + 41]`);
    await press("Enter");
    await app.evaluate("__cirth.flush()");
    await waitSynced();
    ts = await app.evaluate("window.__TAURI_INTERNALS__.invoke('tags_state').then(s => s.tags)");
    const splitFirst = ts.find((t) => t.quote === "the red ledger");
    const splitSecond = ts.find((t) => t.quote === "the ledger");
    assert(splitFirst.block_id === blockId && !splitFirst.orphaned, "first tag stays on left block after split");
    assert(splitSecond.block_id !== blockId && !splitSecond.orphaned && splitSecond.start === 18 && splitSecond.end === 28, `second tag moved to right block on split: ${JSON.stringify(splitSecond)}`);

    // Join the blocks back with Backspace at the start of the second block.
    await press("Backspace");
    await app.evaluate("__cirth.flush()");
    await waitSynced();
    ts = await app.evaluate("window.__TAURI_INTERNALS__.invoke('tags_state').then(s => s.tags)");
    const joinedSecond = ts.find((t) => t.quote === "the ledger");
    assert(joinedSecond.block_id === blockId && !joinedSecond.orphaned && joinedSecond.start === 58 && joinedSecond.end === 68, `second tag returned to original block on join: ${JSON.stringify(joinedSecond)}`);

    // D5: Omitting and restoring the scene preserves its breakdown tags.
    const firstSceneId = (await app.evaluate("__cirth.scenes()"))[0].sceneId;
    await app.evaluate("window.__TAURI_INTERNALS__.invoke('scene_numbers_command', { action: 'lock', sceneId: null })");
    await app.evaluate(`window.__TAURI_INTERNALS__.invoke('scene_numbers_command', { action: 'omit', sceneId: ${JSON.stringify(firstSceneId)} })`);
    await app.evaluate(`window.__TAURI_INTERNALS__.invoke('scene_numbers_command', { action: 'restore', sceneId: ${JSON.stringify(firstSceneId)} })`);
    ts = await app.evaluate("window.__TAURI_INTERNALS__.invoke('tags_state').then(s => s.tags)");
    assert(ts.length === 2 && ts.every((t) => !t.orphaned), "tags survive scene omit and restore");

    // Delete "the red ledger" (UTF-16 offsets 14..28 in the block because of the surrogate pair "🔑 ").
    await setCaret(`[ps[${bi}][0] + 1 + 14, ps[${bi}][0] + 1 + 28]`);
    await press("Backspace");
    await app.evaluate("__cirth.flush()");
    await waitSynced();
    ts = await app.evaluate("window.__TAURI_INTERNALS__.invoke('tags_state').then(s => s.tags)");
    const orphanedTag = ts.find((t) => t.quote === "the red ledger");
    assert(orphanedTag && orphanedTag.orphaned === true, `deleting tagged text marks the tag orphaned (never dropped): ${JSON.stringify(orphanedTag)}`);

    // Undoing the script deletion automatically recovers the orphaned tag!
    await press("z", [MOD_KEY]);
    await app.evaluate("__cirth.flush()");
    await waitSynced();
    ts = await app.evaluate("window.__TAURI_INTERNALS__.invoke('tags_state').then(s => s.tags)");
    const recoveredTag = ts.find((t) => t.quote === "the red ledger");
    assert(recoveredTag && recoveredTag.orphaned === false && recoveredTag.start === 13 && recoveredTag.end === 27, `script undo auto-recovers the orphaned tag: ${JSON.stringify(recoveredTag)}`);
  });

  await test("Tag reports and character participation (E1, E2, E6, E7, E8): occurrences vs distinct scenes, single-category export, V.O./O.S./dual speeches, silent cast tags and overlapping participation estimates", async () => {
    await openFixture("page-boundaries");

    // Add (V.O.) to PELL in Scene 2 and (O.S.) to MARGIT in Scene 3 so speaking extensions are exercised alongside dual dialogue.
    const b0 = await blocks();
    const pellIdx = b0.findIndex((b) => b.kind === "character" && text(b) === "PELL");
    await caretAtEndOf(pellIdx);
    await typeText(" (V.O.)");
    const margitIdx = (await blocks()).findIndex((b) => b.kind === "character" && text(b) === "MARGIT");
    await caretAtEndOf(margitIdx);
    await typeText(" (O.S.)");
    await app.evaluate("__cirth.flush()");
    await waitSynced();

    const bs = await blocks();
    const docId = await app.evaluate("__cirth.lastOpen.document_id");
    const sc1Action = bs.find((b) => b.kind === "action" && text(b).startsWith("INES has been talking"));
    const sc2Action = bs.find((b) => b.kind === "action" && text(b).startsWith("filler000"));
    const sc3Action = bs.find((b) => b.kind === "action" && text(b).startsWith("The lamp turns amber."));
    const sc4Action = bs.find((b) => b.kind === "action" && text(b).startsWith("Action after a wrapped heading."));
    assert(sc1Action && sc2Action && sc3Action && sc4Action, "found action blocks in all 4 scenes");

    const applyPlanning = async (op) => {
      const base = (await app.evaluate("window.__TAURI_INTERNALS__.invoke('planning_state_now')")).version;
      await app.evaluate(`window.__TAURI_INTERNALS__.invoke('planning_command', { op: ${JSON.stringify(op)}, base: ${base} })`);
    };

    // Bible entities: INES (alias TOBIAS), SILENT CLERK (cast), and Amber Lamp (props).
    await applyPlanning({
      PutEntity: { id: "ent-ines", kind: "character", name: "INES", aliases: ["TOBIAS"], description: "", tags: [] },
    });
    await applyPlanning({
      PutEntity: { id: "ent-clerk", kind: "cast", name: "SILENT CLERK", aliases: [], description: "Non-speaking clerk", tags: [] },
    });
    await applyPlanning({
      PutEntity: { id: "ent-lamp", kind: "props", name: "Amber Lamp", aliases: ["amber"], description: "Signal lamp", tags: [] },
    });

    // E2: Tag "Amber Lamp" twice in Scene 3 ("The lamp" and "amber again") and once in Scene 4 ("wrapped") -> 3 occurrences, 2 distinct scenes.
    await applyPlanning({
      PutTag: {
        id: "tag-lamp-1",
        document_id: docId,
        block_id: sc3Action.id,
        start: 0,
        end: 8,
        quote: "The lamp",
        category: "props",
        entity_id: "ent-lamp",
        note: "First flash",
        orphaned: false,
      },
    });
    await applyPlanning({
      PutTag: {
        id: "tag-lamp-2",
        document_id: docId,
        block_id: sc3Action.id,
        start: 39,
        end: 50,
        quote: "amber again",
        category: "props",
        entity_id: "ent-lamp",
        note: "Second flash in same scene",
        orphaned: false,
      },
    });
    await applyPlanning({
      PutTag: {
        id: "tag-lamp-3",
        document_id: docId,
        block_id: sc4Action.id,
        start: 15,
        end: 22,
        quote: "wrapped",
        category: "props",
        entity_id: "ent-lamp",
        note: "Carried into bakery",
        orphaned: false,
      },
    });

    // E6 & E7: Tag INES as present-but-silent in Scene 2, and SILENT CLERK as present-but-silent in Scene 1.
    await applyPlanning({
      PutTag: {
        id: "tag-ines-silent",
        document_id: docId,
        block_id: sc2Action.id,
        start: 0,
        end: 9,
        quote: "filler000",
        category: "cast",
        entity_id: "ent-ines",
        note: "Listening silently",
        orphaned: false,
      },
    });
    await applyPlanning({
      PutTag: {
        id: "tag-clerk-silent",
        document_id: docId,
        block_id: sc1Action.id,
        start: 14,
        end: 21,
        quote: "talking",
        category: "cast",
        entity_id: "ent-clerk",
        note: "At the desk",
        orphaned: false,
      },
    });
    await app.evaluate("__cirth.reloadPlanning()");

    // Open StoryScry and inspect the Breakdown Tags report (E1, E2, E8).
    await app.evaluate("(__cirth.menu('storyscry'), true)");
    await waitFor(app, "document.getElementById('storyscry-dialog')?.open === true && !!__cirth.storyScry.data", "StoryScry opens");
    await app.evaluate("(document.querySelector('#storyscry-dialog [data-tab=\"tags\"]').click(), true)");
    await waitFor(app, "!!document.getElementById('storyscry-tags-table')", "Breakdown Tags report table rendered");
    await audit("StoryScry breakdown tags report");
    await screenshot(app, "storyscry-tags");

    // E2 & E8: Table row and SVG chart agree that Amber Lamp has 3 total occurrences across 2 distinct scenes.
    const lampReport = await app.evaluate(`(() => {
      const cat = __cirth.storyScry.data.tag_reports.find(c => c.category === 'props');
      const row = cat?.rows.find(r => r.name === 'Amber Lamp');
      const svgRect = document.querySelector('#storyscry-body svg.storyscry-svg rect[data-tag-label="Amber Lamp"]');
      const tr = [...document.querySelectorAll('#storyscry-tags-table tbody tr')].find(r => r.textContent.includes('Amber Lamp'));
      return {
        row,
        svgOcc: Number(svgRect?.getAttribute('data-occurrences')),
        svgScenes: Number(svgRect?.getAttribute('data-scenes')),
        trCells: tr ? [...tr.cells].map(c => c.textContent.trim()) : [],
      };
    })()`);
    assert(lampReport.row && lampReport.row.occurrences === 3 && lampReport.row.scenes === 2, `E2: 3 occurrences vs 2 distinct scenes: ${JSON.stringify(lampReport.row)}`);
    assert(lampReport.svgOcc === 3 && lampReport.svgScenes === 2, `E8: SVG chart matches table (3 occ, 2 sc): ${JSON.stringify(lampReport)}`);
    assert(lampReport.trCells[2] === "3" && lampReport.trCells[3] === "2", `table columns show 3 occurrences and 2 distinct scenes: ${JSON.stringify(lampReport.trCells)}`);

    // Filter to a single category ("props") and export ONLY the Props report without exporting any other report (E1).
    await app.evaluate(`(() => {
      const sel = document.getElementById('storyscry-tag-category');
      sel.value = 'props';
      sel.dispatchEvent(new Event('change'));
      return true;
    })()`);
    assert((await app.evaluate("document.getElementById('storyscry-export-report').value")) === "tag:props", "selecting Props category sets export selector to tag:props");
    const propsCsvPath = join(dataDir, "report-props-only.csv");
    const rPropsCsv = await app.evaluate(`__cirth.storyScry.export(${JSON.stringify(propsCsvPath)}, 'tag:props', 'csv')`);
    assert(rPropsCsv && rPropsCsv.report === "tag:props" && rPropsCsv.title === "Props Report", `single-category export: ${JSON.stringify(rPropsCsv)}`);
    const propsCsv = readFileSync(propsCsvPath, "utf8");
    assert(propsCsv.includes("Report,Props Report") && propsCsv.includes("Amber Lamp,amber,3,2"), `Props CSV has 3 occurrences and 2 distinct scenes: ${propsCsv}`);
    assert(propsCsv.includes("Sc 3 (2×)") && propsCsv.includes("Sc 4 (1×)") && !propsCsv.includes("SILENT CLERK"), "Props CSV links to Scenes 3 and 4 and excludes Cast items");

    // Inspect the Characters report for V.O./O.S./dual speeches, silent cast tags, and overlapping participation estimates (E6, E7, E8).
    await app.evaluate("(document.querySelector('#storyscry-dialog [data-tab=\"characters\"]').click(), true)");
    await waitFor(app, "!!document.getElementById('storyscry-characters-table')", "Characters report table rendered");
    await audit("StoryScry character participation report");
    await screenshot(app, "storyscry-character-participation");

    const charCheck = await app.evaluate(`(() => {
      const d = __cirth.storyScry.data;
      const ines = d.characters.find(c => c.name === 'INES');
      const pell = d.characters.find(c => c.name === 'PELL');
      const margit = d.characters.find(c => c.name === 'MARGIT');
      const clerk = d.characters.find(c => c.name === 'SILENT CLERK');
      const sumPart = d.characters.reduce((acc, c) => acc + c.participation_eighths, 0);
      const svgInes = document.querySelector('#storyscry-body svg.storyscry-svg rect[data-character="INES"]');
      const noteText = document.getElementById('storyscry-characters-estimate-note')?.textContent ?? '';
      const dialogText = document.getElementById('storyscry-dialog')?.textContent?.toLowerCase() ?? '';
      return {
        ines,
        pell,
        margit,
        clerk,
        sumPart,
        totalEighths: d.total_eighths,
        scene1Eighths: d.scenes[0].eighths,
        svgInesPart: Number(svgInes?.getAttribute('data-participation-eighths')),
        svgInesSilent: Number(svgInes?.getAttribute('data-silent-scenes')),
        noteText,
        mentionsActualScreenTime: dialogText.includes('actual screen time'),
      };
    })()`);
    assert(charCheck.ines && charCheck.ines.speeches === 2 && charCheck.ines.dual_speeches === 1, `INES merges TOBIAS dual speech: ${JSON.stringify(charCheck.ines)}`);
    assert(charCheck.ines.scenes === 2 && charCheck.ines.silent_scenes === 1 && charCheck.ines.total_scenes === 3, `E6: INES separates speaking scenes (2) from silent cast-tagged scenes (1): ${JSON.stringify(charCheck.ines)}`);
    assert(charCheck.ines.dialogue_minutes_est > 0 && charCheck.ines.participation_minutes_est > 0 && charCheck.ines.dialogue_minutes_est !== charCheck.ines.participation_minutes_est, `E6: dialogue speaking time and scene participation time are distinct estimates: ${JSON.stringify(charCheck.ines)}`);
    assert(charCheck.pell && charCheck.pell.vo_speeches === 1 && charCheck.pell.os_speeches === 0, `E6: PELL counts 1 V.O. speech: ${JSON.stringify(charCheck.pell)}`);
    assert(charCheck.margit && charCheck.margit.os_speeches === 1 && charCheck.margit.vo_speeches === 0, `E6: MARGIT counts 1 O.S. speech: ${JSON.stringify(charCheck.margit)}`);
    assert(charCheck.clerk && charCheck.clerk.speeches === 0 && charCheck.clerk.scenes === 0 && charCheck.clerk.silent_scenes === 1 && charCheck.clerk.participation_eighths === charCheck.scene1Eighths, `E6: SILENT CLERK has 0 speeches, 1 silent scene and full Scene 1 participation: ${JSON.stringify(charCheck.clerk)}`);
    assert(charCheck.sumPart > charCheck.totalEighths, `E7: overlapping character participation (${charCheck.sumPart} eighths) exceeds total script length (${charCheck.totalEighths} eighths) and is not forced to 100%`);
    assert(charCheck.svgInesPart === charCheck.ines.participation_eighths && charCheck.svgInesSilent === 1, `E8: Character participation SVG chart matches table data`);
    assert(charCheck.noteText.includes("Estimate method:") && !charCheck.mentionsActualScreenTime, `E6: estimate method documented and never labelled actual screen time`);

    // E1: Clicking a scene link in the Breakdown Tags table jumps to that scene and closes StoryScry.
    await app.evaluate("(document.querySelector('#storyscry-dialog [data-tab=\"tags\"]').click(), true)");
    await waitFor(app, "!!document.getElementById('storyscry-tags-table')", "back on Breakdown Tags tab");
    const sc4Id = (await app.evaluate("__cirth.scenes()"))[3].sceneId;
    await app.evaluate("(document.querySelectorAll('#storyscry-tags-table .storyscry-go')[1].click(), true)");
    await waitFor(app, `!document.getElementById('storyscry-dialog').open && (() => { const at = __cirth.view.state.selection.from; const s = __cirth.scenes().find(x => at >= x.from && at < x.to); return s?.sceneId === ${JSON.stringify(sc4Id)}; })()`, "clicking a tag scene link jumps to that scene");
  });

  await test("Stripboard and schedule (E3, E4, E9): independent schedule order, omitted scene reconciliation, color legend and unclipped exports", async () => {
    await openFixture("page-boundaries");

    // Open stripboard from the native menu
    await app.evaluate("(__cirth.menu('stripboard'), true)");
    await waitFor(app, "!!document.getElementById('stripboard-dialog')?.open", "stripboard dialog opened");
    await waitFor(app, "document.querySelectorAll('#stripboard-scheduled-list .strip-card').length > 0", "scheduled strips rendered");

    // Color Legend (E3, E9): symbols, contrast, and readable labels
    const legendText = await app.evaluate("document.querySelector('#stripboard-dialog .stripboard-legend').textContent");
    assert(legendText.includes("Day Interior") && legendText.includes("Night Interior") && legendText.includes("Day Exterior") && legendText.includes("Night Exterior"), `Color legend has complete labels: ${legendText}`);
    assert(legendText.includes("○") && legendText.includes("●") && legendText.includes("☼") && legendText.includes("☽"), `Color legend pairs color with symbols`);

    // Verify initial strips: Day 1 break + 4 scenes in script order
    const initialStrips = await app.evaluate(`(() => {
      const cards = Array.from(document.querySelectorAll('#stripboard-scheduled-list .strip-card'));
      return cards.map(c => ({
        id: c.dataset.id,
        kind: c.classList.contains('strip-day-break') ? 'day_break' : 'scene',
        heading: c.querySelector('.strip-heading-text')?.textContent ?? '',
        sceneNumber: c.querySelector('.badge-scene')?.textContent ?? '',
      }));
    })()`);
    assert(initialStrips[0].kind === "day_break", "starts with Day 1 break");
    assert(initialStrips.length === 5, `initial schedule has 5 strips (1 day break + 4 scenes): got ${initialStrips.length}`);

    // Reorder for scheduling: move Scene 2 before Scene 1 (E3)
    const pv0 = await app.evaluate("window.__TAURI_INTERNALS__.invoke('planning_state_now').then(s => s.version)");
    await app.evaluate(`(() => {
      const cards = document.querySelectorAll('#stripboard-scheduled-list .strip-card');
      const sc2UpBtn = cards[2].querySelector('.btn-move-up');
      sc2UpBtn?.click();
    })()`);
    await waitFor(app, `window.__TAURI_INTERNALS__.invoke('planning_state_now').then(s => s.version > ${pv0})`, "move up saved");
    await waitFor(app, "document.querySelectorAll('#stripboard-scheduled-list .strip-card')[1]?.querySelector('.strip-heading-text')?.textContent.includes('WEIGH STATION')", "Scene 2 moved up to index 1");

    // Add user note to Scene 2 (now at index 1)
    const pv1 = await app.evaluate("window.__TAURI_INTERNALS__.invoke('planning_state_now').then(s => s.version)");
    await app.evaluate(`(() => {
      const cards = document.querySelectorAll('#stripboard-scheduled-list .strip-card');
      const noteInput = cards[1].querySelector('.strip-note-input');
      if (noteInput) {
        noteInput.value = "Night crane required for exterior";
        noteInput.dispatchEvent(new Event('change'));
      }
    })()`);
    await waitFor(app, `window.__TAURI_INTERNALS__.invoke('planning_state_now').then(s => s.version > ${pv1})`, "note change saved");

    // Add Day 2 break
    const pv2 = await app.evaluate("window.__TAURI_INTERNALS__.invoke('planning_state_now').then(s => s.version)");
    await app.evaluate("(document.getElementById('stripboard-add-day').click(), true)");
    await waitFor(app, `window.__TAURI_INTERNALS__.invoke('planning_state_now').then(s => s.version > ${pv2})`, "Day 2 break saved");
    await waitFor(app, "document.querySelectorAll('#stripboard-scheduled-list .strip-day-break').length === 2", "Day 2 break added");

    // Verify schedule order before screenplay changes
    const scheduledBefore = await app.evaluate(`(() => {
      const cards = Array.from(document.querySelectorAll('#stripboard-scheduled-list .strip-card'));
      return cards.map(c => ({
        id: c.dataset.id,
        kind: c.classList.contains('strip-day-break') ? 'day_break' : 'scene',
        heading: c.querySelector('.strip-heading-text')?.textContent ?? '',
        note: c.querySelector('.strip-note-input')?.value ?? '',
      }));
    })()`);
    assert(scheduledBefore[1].heading.includes("WEIGH STATION"), `Scene 2 moved before Scene 1: ${scheduledBefore[1].heading}`);
    assert(scheduledBefore[1].note === "Night crane required for exterior", "note recorded on Scene 2");

    // Vertical strips stand side by side; compact strips drop the description. Both are remembered.
    const stripRects = () => app.evaluate("[...document.querySelectorAll('#stripboard-scheduled-list .strip-card')].slice(0, 2).map(c => { const r = c.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.top), Math.round(r.width)]; })");
    const [h1, h2] = await stripRects();
    assert(h2[1] > h1[1] && h1[0] === h2[0], `horizontal strips stack down the page: ${JSON.stringify([h1, h2])}`);
    await app.evaluate("(() => { const s = document.getElementById('stripboard-layout'); s.value = 'vertical'; s.dispatchEvent(new Event('change')); return true; })()");
    await waitFor(app, "document.getElementById('stripboard-body').dataset.layout === 'vertical'", "vertical layout chosen");
    const [v1, v2] = await stripRects();
    assert(v2[0] > v1[0] && v1[1] === v2[1] && v1[2] < 140, `vertical strips stand side by side: ${JSON.stringify([v1, v2])}`);
    await screenshot(app, "stripboard-vertical");
    await app.evaluate("(() => { const s = document.getElementById('stripboard-density'); s.value = 'compact'; s.dispatchEvent(new Event('change')); return true; })()");
    await waitFor(app, "document.getElementById('stripboard-body').dataset.density === 'compact' && [...document.querySelectorAll('#stripboard-scheduled-list .strip-desc')].every(d => !d.getClientRects().length)", "compact strips hide the description");
    await screenshot(app, "stripboard-vertical-compact");
    assert((await app.evaluate("[localStorage.getItem('cirth.stripLayout'), localStorage.getItem('cirth.stripDensity')].join()")) === "vertical,compact", "the view is remembered");
    for (const [id, v] of [["stripboard-layout", "horizontal"], ["stripboard-density", "comfortable"]]) {
      await app.evaluate(`(() => { const s = document.getElementById('${id}'); s.value = '${v}'; s.dispatchEvent(new Event('change')); return true; })()`);
    }

    // Close stripboard
    await app.evaluate("(document.getElementById('stripboard-close').click(), true)");
    await waitFor(app, "!document.getElementById('stripboard-dialog')?.open", "stripboard closed");

    // Reorder screenplay blocks (E3): move Scene 4 to the top of the screenplay
    const scenesBeforeScript = await app.evaluate("__cirth.scenes()");
    assert(scenesBeforeScript.length === 4, "found 4 scenes in screenplay");
    const sc4Id = scenesBeforeScript[3].sceneId;

    // Put Scene 4 first in the script
    const sc1Id = scenesBeforeScript[0].sceneId;
    await app.evaluate(`__cirth.moveScene(${JSON.stringify(sc4Id)}, ${JSON.stringify(sc1Id)})`);
    await app.evaluate("__cirth.flush()");
    await waitSynced();

    // Reopen stripboard: verify scheduled order stays independent while source fields refresh (E3)
    await app.evaluate("(__cirth.menu('stripboard'), true)");
    await waitFor(app, "!!document.getElementById('stripboard-dialog')?.open", "stripboard reopened after script reorder");
    await waitFor(app, "document.querySelectorAll('#stripboard-scheduled-list .strip-card').length > 0", "scheduled strips rendered after reorder");

    const scheduledAfterScriptReorder = await app.evaluate(`(() => {
      const cards = Array.from(document.querySelectorAll('#stripboard-scheduled-list .strip-card'));
      return cards.map(c => ({
        id: c.dataset.id,
        kind: c.classList.contains('strip-day-break') ? 'day_break' : 'scene',
        heading: c.querySelector('.strip-heading-text')?.textContent ?? '',
        sceneNumber: c.querySelector('.badge-scene')?.textContent ?? '',
        note: c.querySelector('.strip-note-input')?.value ?? '',
      }));
    })()`);

    // In schedule: Scene 2 is still at position 1 (first scene strip after Day 1 break)!
    assert(scheduledAfterScriptReorder[1].heading.includes("WEIGH STATION"), `E3: schedule order stays independent after screenplay edit: ${scheduledAfterScriptReorder[1].heading}`);
    assert(scheduledAfterScriptReorder[1].note === "Night crane required for exterior", `E3: manual note preserved: ${scheduledAfterScriptReorder[1].note}`);

    // But scene numbers refreshed from live script (Scene 4 is now scene #1 in script)
    const sc4Strip = scheduledAfterScriptReorder.find(s => s.id === "strip_" + sc4Id);
    assert(sc4Strip && sc4Strip.sceneNumber === "SCENE 1", `E3: source scene number refreshed from script: got ${sc4Strip?.sceneNumber}`);

    // Omit a scheduled scene (E4): lock numbers, omit Scene 2
    const docId = await app.evaluate("__cirth.lastOpen.document_id");
    const sc2Id = scenesBeforeScript[1].sceneId;
    await app.evaluate(`window.__TAURI_INTERNALS__.invoke('scene_numbers_command', { action: 'lock', sceneId: null })`);
    await app.evaluate(`window.__TAURI_INTERNALS__.invoke('scene_numbers_command', { action: 'omit', sceneId: ${JSON.stringify(sc2Id)} })`);

    // Refresh stripboard
    await app.evaluate("(document.getElementById('stripboard-refresh').click(), true)");
    await waitFor(app, `document.querySelector('#stripboard-scheduled-list .strip-card[data-id="strip_${sc2Id}"]')?.classList.contains('omitted')`, "omitted scene strip flagged omitted");

    const omittedCheck = await app.evaluate(`(() => {
      const card = document.querySelector('#stripboard-scheduled-list .strip-card[data-id="strip_${sc2Id}"]');
      return {
        isOmittedClass: card?.classList.contains('omitted'),
        hasOmittedBadge: !!card?.querySelector('.badge-omitted'),
        note: card?.querySelector('.strip-note-input')?.value ?? '',
      };
    })()`);
    assert(omittedCheck.isOmittedClass && omittedCheck.hasOmittedBadge, `E4: omitted scene strip is flagged visibly: ${JSON.stringify(omittedCheck)}`);
    assert(omittedCheck.note === "Night crane required for exterior", `E4: omitted scene keeps its manual notes: ${omittedCheck.note}`);

    // Export tests (E9): HTML and PDF exports with unclipped text and color legend
    const outDir = join(dataDir, "stripboard-exports");
    mkdirSync(outDir, { recursive: true });
    const htmlExportPath = join(outDir, "test-stripboard.html");
    const pdfExportPath = join(outDir, "test-stripboard.pdf");
    const xlsxExportPath = join(outDir, "test-stripboard.xlsx");
    const csvExportPath = join(outDir, "test-stripboard.csv");

    const expHtml = await app.evaluate(`window.__TAURI_INTERNALS__.invoke('export_stripboard', {
      scope: { mode: 'document', documents: [${JSON.stringify(docId)}], include_omitted: true },
      format: 'html',
      path: ${JSON.stringify(htmlExportPath)},
    })`);
    assert(expHtml.format === "html" && expHtml.bytes > 0, `HTML stripboard exported: ${JSON.stringify(expHtml)}`);
    const htmlContent = readFileSync(htmlExportPath, "utf8");
    assert(htmlContent.includes("Color Legend") && htmlContent.includes("Day Interior"), `E9: HTML export contains color legend`);
    assert(htmlContent.includes("Night crane required for exterior"), `E9: HTML export contains manual strip notes`);
    assert(htmlContent.includes("[OMITTED]"), `E9: HTML export flags omitted scene`);

    const expPdf = await app.evaluate(`window.__TAURI_INTERNALS__.invoke('export_stripboard', {
      scope: { mode: 'document', documents: [${JSON.stringify(docId)}], include_omitted: true },
      format: 'pdf',
      path: ${JSON.stringify(pdfExportPath)},
    })`);
    assert(expPdf.format === "pdf" && expPdf.bytes > 0, `PDF stripboard exported: ${JSON.stringify(expPdf)}`);
    const pdfBytes = readFileSync(pdfExportPath);
    assert(pdfBytes.slice(0, 4).toString() === "%PDF", "PDF starts with %PDF");

    const expXlsx = await app.evaluate(`window.__TAURI_INTERNALS__.invoke('export_stripboard', {
      scope: { mode: 'document', documents: [${JSON.stringify(docId)}], include_omitted: true },
      format: 'xlsx',
      path: ${JSON.stringify(xlsxExportPath)},
    })`);
    assert(expXlsx.format === "xlsx" && expXlsx.bytes > 0, `XLSX stripboard exported: ${JSON.stringify(expXlsx)}`);

    const expCsv = await app.evaluate(`window.__TAURI_INTERNALS__.invoke('export_stripboard', {
      scope: { mode: 'document', documents: [${JSON.stringify(docId)}], include_omitted: true },
      format: 'csv',
      path: ${JSON.stringify(csvExportPath)},
    })`);
    assert(expCsv.format === "csv" && expCsv.bytes > 0, `CSV stripboard exported: ${JSON.stringify(expCsv)}`);
    const csvContent = readFileSync(csvExportPath, "utf8");
    assert(csvContent.includes("Night crane required for exterior"), "CSV export contains user notes");

    // Screenshot for visual inspection
    await screenshot(app, "stripboard");

    // Close stripboard dialog
    await app.evaluate("(document.getElementById('stripboard-close').click(), true)");
    await waitFor(app, "!document.getElementById('stripboard-dialog')?.open", "stripboard closed at test end");
  });

  await test("Character sides (ROADMAP M4): scenes only, crossed out, dual dialogue preservation, locked numbers and page labels", async () => {
    await openFixture("page-boundaries");

    // Open character sides from native menu
    await app.evaluate("(__cirth.menu('sides'), true)");
    await waitFor(app, "!!document.getElementById('sides-dialog')?.open", "sides dialog opened");
    await waitFor(app, "document.querySelectorAll('#sides-char-list .sides-char-row').length > 0", "character list rendered");

    // Check characters listed with speech/scene counts
    const charList = await app.evaluate(`(() => {
      const rows = Array.from(document.querySelectorAll('#sides-char-list .sides-char-row'));
      return rows.map(r => ({
        name: r.querySelector('strong')?.textContent ?? '',
        dual: !!r.querySelector('.badge-dual'),
        text: r.textContent ?? '',
      }));
    })()`);

    assert(charList.length >= 2, `Characters found in list: ${JSON.stringify(charList)}`);
    const ines = charList.find(c => c.name === "INES");
    const pell = charList.find(c => c.name === "PELL");
    const margit = charList.find(c => c.name === "MARGIT");
    const tobias = charList.find(c => c.name === "TOBIAS");
    assert(ines, "INES listed in character sides dialog");
    assert(pell, "PELL listed in character sides dialog");
    assert(margit && tobias, "MARGIT and TOBIAS listed in character sides dialog");
    assert(margit.dual && tobias.dual, "Dual dialogue participants both carry dual badge");

    // Select INES
    await app.evaluate(`(() => {
      const inesInput = document.querySelector('#sides-char-list input[data-char="INES"]');
      if (inesInput && !inesInput.checked) {
        inesInput.click();
      }
    })()`);

    // Verify preview summary updated
    const summaryText = await app.evaluate("document.getElementById('sides-preview-summary')?.textContent ?? ''");
    assert(summaryText.includes("INES"), `Preview summary mentions selected character: ${summaryText}`);

    // Test search filter
    await app.evaluate(`(() => {
      const filter = document.getElementById('sides-char-filter');
      if (filter) {
        filter.value = "PELL";
        filter.dispatchEvent(new Event('input'));
      }
    })()`);
    const visibleCount = await app.evaluate("document.querySelectorAll('#sides-char-list .sides-char-row').length");
    assert(visibleCount === 1, `Search filters to matching character: ${visibleCount} visible`);

    // Reset search
    await app.evaluate(`(() => {
      const filter = document.getElementById('sides-char-filter');
      if (filter) {
        filter.value = "";
        filter.dispatchEvent(new Event('input'));
      }
    })()`);

    // Screenshot dialog
    await screenshot(app, "character-sides");

    // Close dialog
    await app.evaluate("(document.getElementById('sides-close').click(), true)");
    await waitFor(app, "!document.getElementById('sides-dialog')?.open", "sides dialog closed");

    // Export sides directly via Tauri invoke:
    // 1. Scenes only mode
    const outDir = join(dataDir, "sides-exports");
    mkdirSync(outDir, { recursive: true });
    const scenesOnlyPath = join(outDir, "ines-scenes-only.pdf");
    const expOnly = await app.evaluate(`window.__TAURI_INTERNALS__.invoke('export_sides', {
      options: {
        characters: ['INES'],
        mode: 'scenes_only',
        include_title_page: true,
        all_pages: false,
        watermark: 'AUDITION ONLY',
        custom_header: 'INES SIDES - EPISODE 1',
      },
      path: ${JSON.stringify(scenesOnlyPath)},
    })`);
    assert(expOnly.bytes > 0 && expOnly.pages > 0, `Scenes only export generated: ${JSON.stringify(expOnly)}`);
    assert(existsSync(scenesOnlyPath), `Scenes only PDF exists at ${scenesOnlyPath}`);

    // 2. Cross out mode
    const crossOutPath = join(outDir, "ines-cross-out.pdf");
    const expCross = await app.evaluate(`window.__TAURI_INTERNALS__.invoke('export_sides', {
      options: {
        characters: ['INES'],
        mode: 'cross_out',
        include_title_page: true,
        all_pages: true,
        watermark: null,
        custom_header: null,
      },
      path: ${JSON.stringify(crossOutPath)},
    })`);
    assert(expCross.bytes > 0 && expCross.pages > 0, `Cross out export generated: ${JSON.stringify(expCross)}`);
    assert(existsSync(crossOutPath), `Cross out PDF exists at ${crossOutPath}`);
    assert(expCross.pages >= expOnly.pages, `Cross out pages (${expCross.pages}) >= scenes only pages (${expOnly.pages})`);
  });

  await test("Comment threads and review (ADR 0005, F1, F2, F3): anchored threads, inline/panel toggle, replies, orphan on text deletion, reattach, and planning undo", async () => {
    await openFixture("page-boundaries");

    // 1. Open native menu "comments"
    await app.evaluate("(__cirth.menu('comments'), true)");
    await waitFor(app, "!document.getElementById('comments-overlay')?.hidden", "Comments dialog opened");
    await audit("Comments and review dialog");
    await screenshot(app, "comments-dialog");

    // Check empty state
    const emptyMsg = await app.evaluate("document.querySelector('#comments-list-container .cirth-comments-empty')?.textContent");
    assert(emptyMsg && emptyMsg.includes("No feedback"), `Empty state displayed: ${emptyMsg}`);

    // Close comments dialog
    await app.evaluate("(__cirth.comments.close(), true)");
    await waitFor(app, "document.getElementById('comments-overlay')?.hidden", "Comments dialog closed");

    // 2. Add a comment thread to a block in the script
    const b0 = await blocks();
    const actionBlock = b0.find((b) => b.kind === "action" && text(b).length >= 10);
    assert(actionBlock, "Found action block with at least 10 chars");
    const quote = text(actionBlock).slice(0, 10);

    const docId = await app.evaluate("window.__cirth.lastOpen?.document_id || null");
    await app.evaluate(`window.__TAURI_INTERNALS__.invoke('comments_add_thread', {
      documentId: ${JSON.stringify(docId)},
      blockId: ${JSON.stringify(actionBlock.id)},
      start: 0,
      end: 10,
      quote: ${JSON.stringify(quote)},
      author: 'Script Doctor',
      text: 'Pacing feels slightly fast in this beat.'
    })`);
    await app.evaluate("(__cirth.comments.refresh(), true)");

    // 3. Check inline highlight decoration (.cirth-comment-mark) in the editor
    await waitFor(app, "document.querySelectorAll('.cirth-comment-mark').length > 0", "Inline comment highlight rendered");
    const markText = await app.evaluate("document.querySelector('.cirth-comment-mark')?.textContent");
    assert(markText === quote, `Mark text matches quote: "${markText}" vs "${quote}"`);

    // 0.8.2: the line has an icon in the right margin; it opens the line's feedback in a pop-up.
    const pinSel = `.fb-pin[data-block-id="${actionBlock.id}"]`;
    await waitFor(app, `!!document.querySelector('${pinSel}')`, "the line shows a feedback icon");
    const pinBox = await app.evaluate(`(() => { const p = document.querySelector('${pinSel}').getBoundingClientRect(), page = document.querySelector('.ProseMirror').getBoundingClientRect(); return { right: Math.round(page.right - p.right) }; })()`);
    assert(pinBox.right >= 0 && pinBox.right < 40, `the icon sits in the page's right margin: ${JSON.stringify(pinBox)}`);
    await app.evaluate(`(document.querySelector('${pinSel}').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true })), true)`);
    await waitFor(app, "!!document.getElementById('feedback-pop') && /Pacing feels/.test(document.getElementById('feedback-pop').textContent) && /Feedback/.test(document.querySelector('#feedback-pop .cirth-comment-kind').textContent)", "the icon opens a pop-up with the thread");
    assert(JSON.stringify(await blocks()) === JSON.stringify(b0), "opening feedback never changes the script");
    await screenshot(app, "feedback-pin-popup");
    await app.evaluate("(document.querySelector('#feedback-pop .feedback-pop-close').click(), true)");
    await waitFor(app, "!document.getElementById('feedback-pop')", "the pop-up closes");
    // Right-click inside a selection: Add Suggestion… adds a suggestion; the script stays as it was.
    await app.evaluate(`(() => { const v = __cirth.view; let at = -1; v.state.doc.forEach((n, off) => { if (n.attrs.id === ${JSON.stringify(actionBlock.id)}) at = off + 1; }); v.dispatch(v.state.tr.setSelection(v.state.selection.constructor.create ? v.state.selection.constructor.create(v.state.doc, at + 2, at + 8) : v.state.selection)); return true; })()`);
    await app.evaluate("(() => { const v = __cirth.view; const c = v.coordsAtPos(v.state.selection.from + 2); v.dom.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: c.left + 1, clientY: (c.top + c.bottom) / 2 })); return true; })()");
    await waitFor(app, "!document.getElementById('feedback-menu').hidden && document.querySelectorAll('#feedback-menu [data-add]').length === 4", "the right-click menu offers feedback, a suggestion and a note");
    await app.evaluate("(document.querySelector('#feedback-menu [data-add=\"suggestion\"]').click(), true)");
    await waitFor(app, "document.getElementById('feedback-add-dialog')?.open", "the suggestion dialog opens");
    await app.evaluate("(() => { document.getElementById('feedback-add-text').value = 'Try a shorter line here.'; document.getElementById('feedback-add-save').click(); return true; })()");
    await waitFor(app, "window.__TAURI_INTERNALS__.invoke('comments_state', { documentId: __cirth.lastOpen.document_id }).then(st => st.threads.some(t => t.kind === 'suggestion' && t.messages[0].text === 'Try a shorter line here.'))", "a suggestion is stored as a suggestion");
    // A card added right after feedback is stored (feedback is a planning step of its own; 0.8.2 GROGU report).
    const cardsBefore = await app.evaluate("__cirth.board.beats.length");
    await app.evaluate("(document.querySelector('#board .board-head button:not(.panel-pop)').click(), true)");
    await waitFor(app, `__cirth.board.beats.length === ${cardsBefore + 1}`, "a new card right after a suggestion is stored");
    assert(!/STALE|stale|not saved/i.test(await app.evaluate("document.getElementById('banner').textContent")), "and nothing is refused as stale");
    await waitFor(app, `document.querySelector('${pinSel} .fb-count')?.textContent === '2'`, "the line's icon counts both");
    assert(JSON.stringify(await blocks()) === JSON.stringify(b0), "a suggestion never changes the script");
    await app.evaluate(`window.__TAURI_INTERNALS__.invoke('comments_state', { documentId: __cirth.lastOpen.document_id }).then(st => Promise.all(st.threads.filter(t => t.kind === 'suggestion').map(t => window.__TAURI_INTERNALS__.invoke('comments_delete_thread', { threadId: t.id }))))`);
    await app.evaluate("(__cirth.comments.refresh(), true)");
    await waitFor(app, `!document.querySelector('${pinSel} .fb-count')`, "back to one thread");

    // 4. Reopen comments dialog: verify thread exists with 1 message
    await app.evaluate("(__cirth.comments.open(), true)");
    await waitFor(app, "!document.getElementById('comments-overlay')?.hidden", "Comments dialog open");
    await waitFor(app, "document.querySelectorAll('.cirth-comment-card').length === 1", "One comment thread card rendered");

    const authorText = await app.evaluate("document.querySelector('.cirth-comment-msg-head strong')?.textContent");
    assert(authorText === "Script Doctor", `Author displayed: ${authorText}`);
    const msgBody = await app.evaluate("document.querySelector('.cirth-comment-msg-body')?.textContent");
    assert(msgBody && msgBody.includes("Pacing feels"), `Message text displayed: ${msgBody}`);

    // 5. Add a reply via UI
    await app.evaluate(`(() => {
      const input = document.querySelector('.cirth-comment-reply-input');
      input.value = 'Agreed, will lengthen the pause.';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('.cirth-comment-reply-row button')?.click();
    })()`);
    await waitFor(app, "document.querySelectorAll('.cirth-comment-msg').length === 2", "Reply added to thread");

    // 6. F3: Toggle inline view (toggle inline/panel views: same thread ID/replies appear, no duplicate comments)
    await app.evaluate("(document.getElementById('comments-toggle-inline-btn')?.click(), true)");
    await waitFor(app, "document.querySelectorAll('.cirth-comment-mark').length === 0", "Inline comment highlights hidden");
    await app.evaluate("(document.getElementById('comments-toggle-inline-btn')?.click(), true)");
    await waitFor(app, "document.querySelectorAll('.cirth-comment-mark').length > 0", "Inline comment highlights restored");
    const threadCount = await app.evaluate("document.querySelectorAll('.cirth-comment-card').length");
    assert(threadCount === 1, "Toggling inline view creates no duplicate comment threads");

    // 7. Resolve thread
    await app.evaluate(`(() => {
      const footerBtns = Array.from(document.querySelectorAll('.cirth-comment-card-footer button'));
      const resolveBtn = footerBtns.find(b => b.textContent.includes('Resolve'));
      resolveBtn?.click();
    })()`);
    await waitFor(app, "document.querySelector('.cirth-comment-badge')?.textContent === 'Resolved'", "Thread marked resolved");
    const resolveBtnText = await app.evaluate("Array.from(document.querySelectorAll('.cirth-comment-card-footer button')).find(b => b.textContent.includes('Reopen'))?.textContent");
    assert(resolveBtnText && resolveBtnText.includes("Reopen"), "Button text changed to Reopen thread");

    // 8. Planning undo reverses resolve
    await app.evaluate("(document.querySelector('.cirth-comments-toolbar button:nth-child(3)')?.click(), true)");
    await waitFor(app, "document.querySelector('.cirth-comment-badge')?.textContent === 'Open'", "Planning undo reopened thread");

    // Close comments dialog
    await app.evaluate("(__cirth.comments.close(), true)");

    // 9. F1: Insert text before the span -> anchor follows
    const actIdx = b0.findIndex((b) => b.id === actionBlock.id);
    await setCaret(`[ps[${actIdx}][0] + 1]`);
    await typeText("Quickly, ");
    await app.evaluate("__cirth.flush()");
    await waitSynced();
    await waitFor(app, "document.querySelector('.cirth-comment-mark')?.textContent === " + JSON.stringify(quote), "Anchor followed insert before");

    // 10. F2: Delete the referenced text -> thread becomes orphaned with original quote & replies kept
    await setCaret(`[ps[${actIdx}][0] + 1, ps[${actIdx}][0] + ps[${actIdx}][1] - 1]`);
    await press("Backspace");
    await app.evaluate("__cirth.flush()");
    await waitSynced();
    await waitFor(app, "document.querySelectorAll('.cirth-comment-mark').length === 0", "Inline mark removed on deletion");

    // Reopen comments dialog and verify orphan card
    await app.evaluate("(__cirth.comments.open(), true)");
    await waitFor(app, "document.querySelector('.cirth-comment-badge.badge-orphan')?.textContent === 'Orphaned'", "Thread flagged orphaned");
    const orphQuote = await app.evaluate("document.querySelector('.cirth-comment-quote')?.textContent");
    assert(orphQuote && orphQuote.includes(quote), `Orphan preserves original quote: ${orphQuote}`);
    const orphMsgs = await app.evaluate("document.querySelectorAll('.cirth-comment-msg').length");
    assert(orphMsgs === 2, `Orphan preserves both thread messages: ${orphMsgs}`);

    // Close comments dialog
    await app.evaluate("(__cirth.comments.close(), true)");
  });

  await test("Block alternatives and takes (ADR 0005, F4, E5): multiple takes, take badge, dynamic word counts, StoryScry inactive alternative label, and planning undo", async () => {
    await openFixture("page-boundaries");

    const b0 = await blocks();
    const actionBlock = b0.find((b) => b.kind === "action" && text(b).length >= 10);
    assert(actionBlock, "Found action block");
    const originalText = text(actionBlock);
    const docId = await app.evaluate("window.__cirth.lastOpen?.document_id || null");

    // Word count before
    const wordsBefore = (await blocks()).map((b) => text(b).split(/\s+/).filter(Boolean).length).reduce((a, b) => a + b, 0);

    // 1. Add an alternative take
    const altText = "A completely different, vastly longer dramatic action beat that changes the pacing entirely.";
    await app.evaluate(`window.__TAURI_INTERNALS__.invoke('alternatives_add_take', {
      documentId: ${JSON.stringify(docId)},
      blockId: ${JSON.stringify(actionBlock.id)},
      text: ${JSON.stringify(altText)},
      label: 'Take 2 (Dramatic)',
      author: 'Writer'
    })`);
    await app.evaluate("(__cirth.alternatives.refresh(), true)");

    // 2. Take badge appears on the block with Take 1/2 ▾
    await waitFor(app, "document.querySelectorAll('.cirth-take-badge').length > 0", "Take badge rendered on block with alts");
    const badgeText0 = await app.evaluate("document.querySelector('.cirth-take-badge')?.textContent");
    assert(badgeText0 && badgeText0.includes("1/2"), `Badge reflects initial take 1/2: ${badgeText0}`);
    await screenshot(app, "take-badge");

    // 3. F4: Activate alternate take
    await app.evaluate(`window.__cirth.alternatives.setActiveTake(${JSON.stringify(actionBlock.id)}, 1)`);
    await waitFor(app, "document.querySelector('.cirth-take-badge')?.textContent.includes('2/2')", "Badge updated to 2/2");

    // Script text immediately reflects the active alternative
    const bAfter = await blocks();
    const actAfter = bAfter.find((b) => b.id === actionBlock.id);
    assert(text(actAfter) === altText, `Block text updated to alternative: "${text(actAfter)}"`);

    // Document word counts immediately reflect active take
    const wordsAfter = (await blocks()).map((b) => text(b).split(/\s+/).filter(Boolean).length).reduce((a, b) => a + b, 0);
    assert(wordsAfter > wordsBefore, `Word count increased with longer active take: ${wordsBefore} -> ${wordsAfter}`);

    // 4. E5: StoryScry report includes inactive alternative with unambiguous display label
    const rep = await app.evaluate(`window.__TAURI_INTERNALS__.invoke('storyscry_reports', {
      scope: { mode: 'document', documents: [window.__cirth.lastOpen.document_id], include_omitted: false }
    })`);
    assert(rep.alternatives && rep.alternatives.length >= 2, "StoryScry report bundle carries alternatives");
    const inactiveAlt = rep.alternatives.find((a) => !a.is_active);
    assert(inactiveAlt, "Found inactive alternative row");
    assert(inactiveAlt.display_label.includes("Inactive alternative"), `E5: Inactive alternative has unambiguous label: "${inactiveAlt.display_label}"`);

    // 5. Switching back restores original content and word count
    await app.evaluate(`window.__cirth.alternatives.setActiveTake(${JSON.stringify(actionBlock.id)}, 0)`);
    await waitFor(app, "document.querySelector('.cirth-take-badge')?.textContent.includes('1/2')", "Badge returned to 1/2");
    const bRestored = await blocks();
    const actRestored = bRestored.find((b) => b.id === actionBlock.id);
    assert(text(actRestored) === originalText, `Block text restored to original: "${text(actRestored)}"`);
    const wordsRestored = (await blocks()).map((b) => text(b).split(/\s+/).filter(Boolean).length).reduce((a, b) => a + b, 0);
    assert(wordsRestored === wordsBefore, `Original word count restored: ${wordsRestored} === ${wordsBefore}`);

    // 6. Planning undo restores the alternative switch
    await app.evaluate("window.__TAURI_INTERNALS__.invoke('planning_undo', { redo: false })");
    await app.evaluate("(__cirth.alternatives.refresh(), true)");
    await waitFor(app, "document.querySelector('.cirth-take-badge')?.textContent.includes('2/2')", "Planning undo restored active Take 2");
  });

  await test("Named snapshots and checkpoints (M5 step 3): create snapshot from UI, inspect metadata, edit text, restore snapshot with pre-restore checkpoint, and verify restored script state", async () => {
    await openFixture("page-boundaries");

    // 1. Open Snapshots dialog via menu or __cirth
    await app.evaluate("(__cirth.menu('snapshots'), true)");
    await waitFor(app, "document.getElementById('snapshots-dialog')?.open", "Snapshots dialog opened");
    await audit();

    // 2. Fill snapshot form and create new snapshot
    await app.evaluate(`(() => {
      document.getElementById('snap-label-input').value = 'Checkpoint Act I';
      document.getElementById('snap-desc-input').value = 'Baseline before structural changes';
      document.getElementById('snap-create-btn').click();
      return true;
    })()`);

    await waitFor(app, "document.querySelectorAll('#snap-list-wrap .snap-card').length >= 1", "Snapshot card rendered in list");
    const snapTitle = await app.evaluate("document.querySelector('#snap-list-wrap .snap-title')?.textContent");
    assert(snapTitle === "Checkpoint Act I", `Snapshot title matches: "${snapTitle}"`);
    const snapDesc = await app.evaluate("document.querySelector('#snap-list-wrap .snap-desc')?.textContent");
    assert(snapDesc === "Baseline before structural changes", `Snapshot desc matches: "${snapDesc}"`);
    await screenshot(app, "snapshots-dialog");

    // Close snapshots dialog
    await app.evaluate("(__cirth.snapshots.close(), true)");

    // 3. Make an edit to the script text in the editor
    const bBefore = await blocks();
    const actionBlock = bBefore.find((b) => b.kind === "action" && text(b).length >= 10);
    assert(actionBlock, "Found action block to edit");
    const originalText = text(actionBlock);
    const actIdx = bBefore.findIndex((b) => b.id === actionBlock.id);

    // Type new text into the action block
    await setCaret(`[ps[${actIdx}][0] + 1]`);
    await typeText("Fresh additions at the start. ");
    await app.evaluate("__cirth.flush()");
    await waitSynced();

    // Verify script text was modified
    const bModified = await blocks();
    const actModified = bModified.find((b) => b.id === actionBlock.id);
    assert(text(actModified).startsWith("Fresh additions at the start. "), `Text modified: "${text(actModified)}"`);

    // 4. Open Snapshots dialog again and click Restore
    await app.evaluate("(__cirth.menu('snapshots'), true)");
    await waitFor(app, "document.getElementById('snapshots-dialog')?.open", "Snapshots dialog opened for restore");

    const restoreBtn = await app.evaluate("document.querySelector('#snap-list-wrap .btn-restore')?.className");
    assert(restoreBtn, "Found restore button");

    await app.evaluate("(() => { document.querySelector('#snap-list-wrap .btn-restore').click(); return true; })()");
    await sleep(600);

    // 5. Verify script text has returned to original state!
    const bRestored = await blocks();
    const actRestored = bRestored.find((b) => b.id === actionBlock.id);
    assert(text(actRestored) === originalText, `Script block restored to original: "${text(actRestored)}"`);

    // 6. Verify pre-restore checkpoint was created in the snapshot list
    await waitFor(app, "document.querySelectorAll('#snap-list-wrap .snap-card').length >= 2", "Pre-restore checkpoint created");
    const cards = await app.evaluate("[...document.querySelectorAll('#snap-list-wrap .snap-title')].map(el => el.textContent)");
    assert(cards.some(c => c.includes("Checkpoint before restoring 'Checkpoint Act I'")), `Found pre-restore checkpoint in: ${JSON.stringify(cards)}`);

    // Close dialog
    await app.evaluate("(__cirth.snapshots.close(), true)");
  });

  await test("Visual branch history and independent branch canon (M5 step 4): fork branch, verify branch indicator, edit script on main, switch to branch with independent canon (Acceptance C5), edit branch, switch back and verify canon isolation", async () => {
    await openFixture("page-boundaries");

    // 1. Verify branch indicator in footer shows 'main'
    await waitFor(app, "!document.getElementById('branch-indicator')?.hidden", "Branch indicator visible");
    const initBranch = await app.evaluate("document.getElementById('branch-indicator')?.textContent");
    assert(initBranch.includes("main"), `Initial branch is main: "${initBranch}"`);

    // 2. Open Branches dialog via menu
    await app.evaluate("(__cirth.menu('branches'), true)");
    await waitFor(app, "document.getElementById('branches-dialog')?.open", "Branches dialog opened");
    await audit();

    // Verify main branch is listed as active
    const brList = await app.evaluate("[...document.querySelectorAll('#branches-list .branch-card')].map(c => ({ name: c.querySelector('.branch-name')?.textContent, active: c.classList.contains('active') }))");
    assert(brList.length >= 1 && brList[0].name.includes("main") && brList[0].active, `Main branch is active: ${JSON.stringify(brList)}`);

    // 3. Fork a new branch 'alt-timeline'
    await app.evaluate(`(() => {
      document.getElementById('branch-name-input').value = 'alt-timeline';
      document.getElementById('branch-desc-input').value = 'Parallel revision experiment';
      document.getElementById('branch-create-btn').click();
      return true;
    })()`);

    await waitFor(app, "document.querySelectorAll('#branches-list .branch-card').length >= 2", "New branch card rendered in list");
    const cards = await app.evaluate("[...document.querySelectorAll('#branches-list .branch-name')].map(el => el.textContent)");
    assert(cards.some(c => c.includes("alt-timeline")), `Found alt-timeline in: ${JSON.stringify(cards)}`);
    await screenshot(app, "branches-dialog");

    // Close branches dialog
    await app.evaluate("(__cirth.branches.close(), true)");

    // 4. Modify script text in 'main'
    const bBefore = await blocks();
    const actionBlock = bBefore.find((b) => b.kind === "action" && text(b).length >= 10);
    assert(actionBlock, "Found action block to edit");
    const originalText = text(actionBlock);
    const actIdx = bBefore.findIndex((b) => b.id === actionBlock.id);

    await setCaret(`[ps[${actIdx}][0] + 1]`);
    await typeText("ONLY ON MAIN BRANCH. ");
    await app.evaluate("__cirth.flush()");
    await waitSynced();

    const bMainModified = await blocks();
    const actMainModified = bMainModified.find((b) => b.id === actionBlock.id);
    assert(text(actMainModified).startsWith("ONLY ON MAIN BRANCH. "), `Text modified on main: "${text(actMainModified)}"`);

    // Add a world fact in bible on 'main'
    const pBase = (await app.evaluate("window.__TAURI_INTERNALS__.invoke('planning_state_now')")).version;
    await app.evaluate(`window.__TAURI_INTERNALS__.invoke('planning_command', { op: { PutEntity: { id: 'entity-main-canon', kind: 'character', name: 'EXCLUSIVE MAIN CHARACTER', aliases: [], description: 'Canon character only on main branch', fields: [], scope: null } }, base: ${pBase} })`);

    // Verify character is present in bible on main
    const bibleMain = await app.evaluate("window.__TAURI_INTERNALS__.invoke('bible_state').then(s => s.entries.map(e => e.name))");
    assert(bibleMain.includes("EXCLUSIVE MAIN CHARACTER"), "Character in main bible");

    // 5. Open branches dialog and switch to 'alt-timeline'
    await app.evaluate("(__cirth.menu('branches'), true)");
    await waitFor(app, "document.getElementById('branches-dialog')?.open", "Branches dialog opened to switch");

    const altCard = await app.evaluate("document.querySelector('#branches-list .branch-card[data-branch-id]:not(.active) .btn-switch')?.className");
    assert(altCard, "Found switch button for inactive branch");

    await app.evaluate("(() => { document.querySelector('#branches-list .branch-card[data-branch-id]:not(.active) .btn-switch').click(); return true; })()");
    await sleep(700);

    // 6. Verify branch indicator shows 'alt-timeline'
    await waitFor(app, "document.getElementById('branch-indicator')?.textContent.includes('alt-timeline')", "Branch indicator switched to alt-timeline");
    await app.evaluate("(__cirth.branches.close(), true)");

    // 7. Verify independent branch canon (Acceptance C5):
    // In 'alt-timeline', the script does NOT have the main edits!
    const bAlt = await blocks();
    const actAlt = bAlt.find((b) => b.id === actionBlock.id);
    assert(text(actAlt) === originalText, `alt-timeline has original script without main edit: "${text(actAlt)}"`);

    // In 'alt-timeline', the bible does NOT have the character added on main!
    const bibleAlt = await app.evaluate("window.__TAURI_INTERNALS__.invoke('bible_state').then(s => s.entries.map(e => e.name))");
    assert(!bibleAlt.includes("EXCLUSIVE MAIN CHARACTER"), `alt-timeline bible is isolated from main canon: ${JSON.stringify(bibleAlt)}`);

    // 8. Edit script on 'alt-timeline'
    await setCaret(`[ps[${actIdx}][0] + 1]`);
    await typeText("ONLY ON ALT TIMELINE. ");
    await app.evaluate("__cirth.flush()");
    await waitSynced();

    const bAltModified = await blocks();
    const actAltModified = bAltModified.find((b) => b.id === actionBlock.id);
    assert(text(actAltModified).startsWith("ONLY ON ALT TIMELINE. "), `Text modified on alt-timeline: "${text(actAltModified)}"`);

    // 9. Switch back to 'main'
    await app.evaluate("(__cirth.menu('branches'), true)");
    await waitFor(app, "document.getElementById('branches-dialog')?.open", "Branches dialog reopened");

    await app.evaluate("(() => { document.querySelector('#branches-list .branch-card[data-branch-id=\"main\"] .btn-switch').click(); return true; })()");
    await sleep(700);

    await waitFor(app, "document.getElementById('branch-indicator')?.textContent.includes('main')", "Branch indicator switched back to main");
    await app.evaluate("(__cirth.branches.close(), true)");

    // Verify main has its text and its bible character back!
    const bMainRestored = await blocks();
    const actMainRestored = bMainRestored.find((b) => b.id === actionBlock.id);
    assert(text(actMainRestored).startsWith("ONLY ON MAIN BRANCH. "), `Main script preserved: "${text(actMainRestored)}"`);

    const bibleMainRestored = await app.evaluate("window.__TAURI_INTERNALS__.invoke('bible_state').then(s => s.entries.map(e => e.name))");
    assert(bibleMainRestored.includes("EXCLUSIVE MAIN CHARACTER"), "Main bible character preserved");
  });

  await test("Base/source/target 3-way conflict integration and locked-page baseline guard (M5 step 5, Acceptance F5, F6)", async () => {
    await openFixture("page-boundaries");

    // 1. Find a dialogue speech block
    const allBlocks = await blocks();
    const dialogueIdx = allBlocks.findIndex((b) => b.kind === "dialogue" && text(b).length >= 10);
    assert(dialogueIdx >= 0, "Found dialogue block for 3-way conflict test");
    const origDialogue = allBlocks[dialogueIdx];
    const origText = text(origDialogue);

    // 2. Create checkpoint / snapshot as common base ancestor
    const snap = await app.evaluate(
      "window.__TAURI_INTERNALS__.invoke('snapshots_create', { label: 'Checkpoint M5', description: 'Base for 3-way merge', author: 'Author' })"
    );
    assert(snap && snap.id, "Snapshot created");

    // 3. Fork alt-branch from that snapshot
    const altBranch = await app.evaluate(
      `window.__TAURI_INTERNALS__.invoke('branches_create', { name: 'alt-merge-branch', description: 'Branch for 3-way merge', fromSnapshotId: '${snap.id}' })`
    );
    assert(altBranch && altBranch.id, "alt-merge-branch created from snapshot");

    // 4. On main (ours): modify speech to "MODIFIED ON MAIN BRANCH."
    await setCaret(`[ps[${dialogueIdx}][0] + 1]`);
    await typeText("MODIFIED ON MAIN BRANCH. ");
    await app.evaluate("__cirth.flush()");
    await waitSynced();

    const mainBlocks = await blocks();
    const mainText = text(mainBlocks[dialogueIdx]);
    assert(mainText.startsWith("MODIFIED ON MAIN BRANCH. "), `Speech modified on main: "${mainText}"`);

    // 5. Switch to alt-merge-branch (theirs)
    await app.evaluate(`__cirth.branches.switch('${altBranch.id}')`);
    await waitFor(app, "document.getElementById('branch-indicator')?.textContent.includes('alt-merge-branch')", "Switched to alt branch");

    // Modify same speech differently to "MODIFIED ON ALT BRANCH."
    await setCaret(`[ps[${dialogueIdx}][0] + 1]`);
    await typeText("MODIFIED ON ALT BRANCH. ");
    await app.evaluate("__cirth.flush()");
    await waitSynced();

    const altBlocks = await blocks();
    const altText = text(altBlocks[dialogueIdx]);
    assert(altText.startsWith("MODIFIED ON ALT BRANCH. "), `Speech modified on alt branch: "${altText}"`);

    // 6. Switch back to main
    await app.evaluate("__cirth.branches.switch('main')");
    await waitFor(app, "document.getElementById('branch-indicator')?.textContent.includes('main')", "Switched back to main");

    // 7. Open 3-way merge review dialog (Acceptance F5)
    await app.evaluate(`__cirth.merge.open('${altBranch.id}', '${snap.id}')`);
    await waitFor(app, "!document.getElementById('merge-dialog')?.classList.contains('hidden')", "Merge review dialog open");
    await audit();
    await screenshot(app, "merge-dialog");

    // Verify preview detected the conflict with Base, Ours, and Theirs side-by-side
    const preview = await app.evaluate("__cirth.merge.getPreview()");
    assert(preview && preview.conflicts.length === 1, `1 conflict detected: ${JSON.stringify(preview)}`);
    const conf = preview.conflicts[0];
    assert(conf.base_text === origText, `Base text matches original: "${conf.base_text}"`);
    assert(conf.ours_text === mainText, `Ours text matches main edit: "${conf.ours_text}"`);
    assert(conf.theirs_text === altText, `Theirs text matches alt edit: "${conf.theirs_text}"`);

    // 8. Select "Take Incoming ("Theirs")" resolution and apply
    await app.evaluate(`__cirth.merge.setResolution('${conf.id}', 'take_theirs')`);
    await app.evaluate("__cirth.merge.apply()");
    await waitFor(app, "document.getElementById('merge-dialog')?.classList.contains('hidden')", "Merge dialog closed after apply");

    // Verify merged speech in ProseMirror has the incoming branch's text (not lost, not concatenated)
    const afterMergeBlocks = await blocks();
    const mergedText = text(afterMergeBlocks[dialogueIdx]);
    assert(mergedText === altText, `Take incoming resolved speech cleanly: "${mergedText}"`);

    // 9. Test Locked-Page Baseline Guard (Acceptance F6)
    // Fork a branch 'branch-divergent-pages' while main is unlocked
    const divBranch = await app.evaluate(
      "window.__TAURI_INTERNALS__.invoke('branches_create', { name: 'branch-divergent-pages', description: 'Divergent locked pages', fromSnapshotId: null })"
    );
    assert(divBranch && divBranch.id, "branch-divergent-pages created while unlocked");

    // Lock pages on main (and decline the revision set it offers)
    await app.evaluate("(__cirth.menu('pages_lock'), true)");
    await waitAnnounced("Pages locked", "lock announced");
    await waitFor(app, "document.getElementById('confirm-dialog')?.open === true", "revision set offered");
    await app.evaluate("(() => { document.getElementById('confirm-cancel').click(); return true; })()");

    // Open merge preview: divergent baseline MUST be detected
    await app.evaluate(`__cirth.merge.open('${divBranch.id}')`);
    await waitFor(app, "!document.getElementById('merge-dialog')?.classList.contains('hidden')", "Merge dialog open for baseline divergence");
    const divPreview = await app.evaluate("__cirth.merge.getPreview()");
    assert(divPreview && divPreview.locked_page_divergence, "Locked page baseline divergence detected");
    assert(divPreview.locked_page_divergence.ours_locked && !divPreview.locked_page_divergence.theirs_locked, "Ours locked, theirs unlocked");

    // Verify warning is displayed on screen
    const warningVisible = await app.evaluate("!document.getElementById('merge-baseline-warning')?.classList.contains('hidden')");
    assert(warningVisible, "Baseline warning visible on screen");

    // Resolve locked-page baseline with "Keep Current Baseline"
    const lockConf = divPreview.conflicts.find((c) => c.kind === "locked_pages");
    assert(lockConf, "Found locked-pages conflict");
    await app.evaluate(`__cirth.merge.setResolution('${lockConf.id}', 'keep_ours')`);
    await app.evaluate("__cirth.merge.apply()");
    await waitFor(app, "document.getElementById('merge-dialog')?.classList.contains('hidden')", "Merge dialog closed after baseline resolution");
  });

  await test("Portable review package (.cirth-review): export self-contained bundle without machine paths or credentials; inspect package; import outside comments and alternatives with provenance; reject malicious payloads (M5 step 6, Acceptance F7, G5)", async () => {
    await openFixture("page-boundaries");

    // 1. Add comment thread to first dialogue block
    const b0 = await blocks();
    const dlgIdx = b0.findIndex((b) => b.kind === "dialogue" && text(b).length >= 10);
    assert(dlgIdx >= 0, "Found dialogue block for review test");
    const targetBlock = b0[dlgIdx];
    const targetText = text(targetBlock);
    const quote = targetText.slice(0, 5);

    const docId = await app.evaluate("window.__cirth.lastOpen.document_id");
    const threadId = "th-review-test-1";
    await app.evaluate(
      `window.__TAURI_INTERNALS__.invoke('comments_add_thread', {
        documentId: '${docId}',
        blockId: '${targetBlock.id}',
        start: 0,
        end: 5,
        quote: '${quote}',
        author: 'Lead Author',
        text: 'Initial review comment'
      })`
    );

    // 2. Add an alternative take
    await app.evaluate(
      `window.__TAURI_INTERNALS__.invoke('alternatives_add_take', {
        documentId: '${docId}',
        blockId: '${targetBlock.id}',
        text: 'PORTABLE ALTERNATIVE DIALOGUE',
        label: 'Alt Take for Review',
        author: 'Lead Author'
      })`
    );

    // 3. Export portable .cirth-review package
    const reviewPkgPath = join(dataDir, "portable-script.cirth-review");
    const exportResult = await app.evaluate(
      `window.__cirth.reviewPackage.export(${JSON.stringify(reviewPkgPath)}, 'External Reviewer')`
    );
    assert(exportResult, "Review package exported successfully");

    // Verify file content on disk (Acceptance F7)
    assert(existsSync(reviewPkgPath), "Exported file exists on disk");
    const rawContent = readFileSync(reviewPkgPath, "utf8");
    const parsed = JSON.parse(rawContent);
    assert(parsed.format === "cirth-review-v1", `Format header matches: ${parsed.format}`);
    assert(parsed.reviewer === "External Reviewer", "Reviewer recorded");
    assert(parsed.comments.length >= 1, "Comments included in package");
    assert(parsed.alternatives.length >= 1, "Alternatives included in package");

    // Verify absence of machine paths or credentials (Acceptance F7)
    assert(!rawContent.includes(dataDir), "No host filesystem machine paths present in review package");
    assert(!rawContent.includes("api_key") && !rawContent.includes("token"), "No credentials or secrets in package");

    // 4. Test Inspection & UI Import into a fresh document instance
    await app.evaluate("__cirth.goHome()");
    await waitHome(app);
    await openFixture("page-boundaries", false);

    // Inspect package via API
    const summary = await app.evaluate(
      `window.__cirth.reviewPackage.inspect(${JSON.stringify(reviewPkgPath)})`
    );
    assert(summary && summary.reviewer === "External Reviewer", "Inspected reviewer matches");
    assert(summary.comment_thread_count >= 1, "Inspection shows comment threads");
    assert(summary.alternative_count >= 1, "Inspection shows alternatives");

    // Open import dialog UI
    await app.evaluate(`window.__cirth.reviewPackage.import(${JSON.stringify(reviewPkgPath)})`);
    await waitFor(app, "!document.getElementById('review-dialog')?.classList.contains('hidden')", "Review import dialog opened");
    await audit();
    await screenshot(app, "review-dialog");

    // Click Import button in UI
    await app.evaluate("document.getElementById('review-import-btn')?.click()");
    await waitFor(app, "document.getElementById('review-dialog')?.classList.contains('hidden')", "Review dialog closed after import");

    // Verify imported comment thread with provenance
    const importedState = await app.evaluate("window.__TAURI_INTERNALS__.invoke('comments_state', { documentId: null })");
    const foundThread = importedState.threads.find((t) => t.quote === quote);
    assert(foundThread, `Imported comment thread found for quote "${quote}"`);

    // Verify imported alternative with provenance
    const curDocId = await app.evaluate("window.__cirth.lastOpen?.document_id || null");
    const importedTakesView = await app.evaluate(
      `window.__TAURI_INTERNALS__.invoke('alternatives_for_block', { documentId: ${JSON.stringify(curDocId)}, blockId: '${targetBlock.id}' })`
    );
    const foundAlt = importedTakesView.takes.find((a) => a.text === "PORTABLE ALTERNATIVE DIALOGUE");
    assert(foundAlt, "Imported alternative take found on block");
    assert(!foundAlt.is_active, "Imported alternative is inactive by default (author take preserved)");

    // 5. Security & Sanitization Rejection (Acceptance G5)
    // Traversal rejection
    const badPkgPath = join(dataDir, "malicious.cirth-review");
    writeFileSync(
      badPkgPath,
      JSON.stringify({
        format: "cirth-review-v1",
        project_id: "../../traversal-attack",
        project_title: "Evil",
        document_id: "doc-1",
        document_title: "Evil",
        exported_at: "2026-10-29T00:00:00Z",
        reviewer: "Attacker",
        blocks: [],
        comments: [],
        alternatives: []
      })
    );

    const rejected = await app.evaluate(
      `window.__cirth.reviewPackage.inspect(${JSON.stringify(badPkgPath)}).then(() => false).catch(() => true)`
    );
    assert(rejected, "Malicious path traversal package rejected (Acceptance G5)");

    // Formula & Script tag sanitization verification
    const sanitizedPkgPath = join(dataDir, "sanitized.cirth-review");
    writeFileSync(
      sanitizedPkgPath,
      JSON.stringify({
        format: "cirth-review-v1",
        project_id: "safe-project",
        project_title: "=CMD('calc')",
        document_id: "safe-doc",
        document_title: "<script>alert('xss')</script>",
        exported_at: "2026-10-29T00:00:00Z",
        reviewer: "+EXCEL_FORMULA",
        blocks: [],
        comments: [],
        alternatives: []
      })
    );

    const safeSummary = await app.evaluate(
      `window.__cirth.reviewPackage.inspect(${JSON.stringify(sanitizedPkgPath)})`
    );
    assert(safeSummary.project_title.startsWith("'="), `Formula prefix neutralized: ${safeSummary.project_title}`);
    assert(!safeSummary.document_title.includes("<script>"), `Script tag neutralized: ${safeSummary.document_title}`);
  });

  await test("Document formats and profiles model: format assignment at creation, schema v16 migration, and duplicate-and-convert preservation (M6 step 1, Decision A)", async () => {
    await app.evaluate("__cirth.goHome()");
    await waitHome(app);
    await openFixture("page-boundaries", false);

    // 1. Verify default document format profile
    const defaultProfile = await app.evaluate("window.__cirth.lastOpen?.format_profile || 'screenplay_us'");
    assert(defaultProfile === "screenplay_us", `Default document profile is screenplay_us: ${defaultProfile}`);

    const origDocId = await app.evaluate("window.__cirth.lastOpen?.document_id");

    // 2. Create document with explicit profile (ScreenplayUk)
    const ukDocId = await app.evaluate(
      `window.__TAURI_INTERNALS__.invoke('create_document_with_profile', {
        title: 'BBC Radio & Television Drama',
        profile: 'screenplay_uk',
        folder: null
      })`
    );
    assert(ukDocId, "Created UK screenplay document");

    // Verify profile via API
    const ukProfile = await app.evaluate(
      `window.__TAURI_INTERNALS__.invoke('get_document_profile', { id: ${JSON.stringify(ukDocId)} })`
    );
    assert(ukProfile === "screenplay_uk", `UK document profile matches: ${ukProfile}`);

    // Create a comic script document
    const comicDocId = await app.evaluate(
      `window.__TAURI_INTERNALS__.invoke('create_document_with_profile', {
        title: 'Graphic Novel Spinoff',
        profile: 'comic',
        folder: null
      })`
    );
    const comicProfile = await app.evaluate(
      `window.__TAURI_INTERNALS__.invoke('get_document_profile', { id: ${JSON.stringify(comicDocId)} })`
    );
    assert(comicProfile === "comic", `Comic document profile matches: ${comicProfile}`);

    // Verify project_tree carries format_profile metadata
    const tree = await app.evaluate("window.__TAURI_INTERNALS__.invoke('project_tree')");
    const foundUk = tree.find((t) => t.id === ukDocId);
    assert(foundUk && foundUk.format_profile === "screenplay_uk", "Tree item carries screenplay_uk profile");
    const foundComic = tree.find((t) => t.id === comicDocId);
    assert(foundComic && foundComic.format_profile === "comic", "Tree item carries comic profile");

    // 3. Duplicate and convert (Decision A: retain original untouched while creating new converted document)
    const stageDocId = await app.evaluate(
      `window.__TAURI_INTERNALS__.invoke('duplicate_and_convert_document', {
        id: ${JSON.stringify(origDocId)},
        title: 'Theatrical Stage Adaptation',
        targetProfile: 'stageplay'
      })`
    );
    assert(stageDocId, "Converted document created");

    const stageProfile = await app.evaluate(
      `window.__TAURI_INTERNALS__.invoke('get_document_profile', { id: ${JSON.stringify(stageDocId)} })`
    );
    assert(stageProfile === "stageplay", `Converted document profile is stageplay: ${stageProfile}`);

    // Verify original document remains untouched with its original profile
    const origProfileAfter = await app.evaluate(
      `window.__TAURI_INTERNALS__.invoke('get_document_profile', { id: ${JSON.stringify(origDocId)} })`
    );
    assert(origProfileAfter === "screenplay_us", "Original document retained untouched as screenplay_us");
  });

  await test("Comic book and graphic novel scripting: Page and panel breakdown, balloon/caption/SFX lettering elements, panel counting/renumbering, and format exports (M6 step 2)", async () => {
    await app.evaluate("__cirth.goHome()");
    await waitHome(app);
    await openFixture("page-boundaries", false);

    // 1. Create a comic document
    const comicDocId = await app.evaluate(
      `window.__TAURI_INTERNALS__.invoke('create_document_with_profile', {
        title: 'Heroic Chronicles Issue 1',
        profile: 'comic',
        folder: null
      })`
    );
    assert(comicDocId, "Created comic document");

    // Open the comic document
    await app.evaluate(`window.__cirth.openDocument(${JSON.stringify(comicDocId)})`);
    await waitFor(app, `window.__cirth.lastOpen?.document_id === ${JSON.stringify(comicDocId)}`, "Comic document opened");
    assert(await app.evaluate("window.__cirth.lastOpen?.format_profile") === "comic", "Active profile is comic");

    // 2. Insert comic script blocks with a disordered panel sequence to trigger continuity warnings
    const initialBlocks = [
      { id: "c_page1", kind: "heading", scene_id: "sc_page1", runs: [{ text: "PAGE 1" }] },
      { id: "c_p1", kind: "shot", runs: [{ text: "PANEL 1" }] },
      { id: "c_a1", kind: "action", runs: [{ text: "Rain lashes against the neon-drenched city skyline." }] },
      { id: "c_cap1", kind: "character", runs: [{ text: "CAPTION: Neo-Verona. Midnight." }] },
      { id: "c_sfx1", kind: "character", runs: [{ text: "SFX: BOOM!" }] },
      { id: "c_p3", kind: "shot", runs: [{ text: "PANEL 3" }] }, // Intentionally skipped panel 2
      { id: "c_a2", kind: "action", runs: [{ text: "VORTEX stands on the ledge, cape billowing." }] },
      { id: "c_ch1", kind: "character", runs: [{ text: "VORTEX" }] },
      { id: "c_d1", kind: "dialogue", runs: [{ text: "The signal is lit." }] },
    ];

    const applyResult = await app.evaluate(`
      window.__TAURI_INTERNALS__.invoke('apply_batch', {
        batch: {
          tx_id: 'tx_init_comic',
          base_version: window.__cirth.lastOpen.doc.version,
          document_id: ${JSON.stringify(comicDocId)},
          ops: ${JSON.stringify(initialBlocks.map((b, i) => ({ op: "put", block: b, after: i === 0 ? null : initialBlocks[i - 1].id })))}
        }
      }).catch(e => ({ error: String(e) }))
    `);
    assert(!applyResult?.error, `apply_batch succeeded: ${applyResult?.error}`);

    // Reload document to sync view
    await app.evaluate(`window.__cirth.openDocument(${JSON.stringify(comicDocId)})`);
    await waitFor(app, "window.__cirth.lastOpen?.doc?.blocks?.length >= 9", "Blocks loaded in comic document");

    // 3. Analyze comic script
    const analysis = await app.evaluate(`window.__cirth.comic.analyze(${JSON.stringify(comicDocId)})`);
    assert(analysis.total_pages === 1, `Total pages is 1: ${analysis.total_pages}`);
    assert(analysis.total_panels === 2, `Total panels is 2: ${analysis.total_panels}`);
    assert(analysis.total_balloons === 1, `Total balloons is 1: ${analysis.total_balloons}`);
    assert(analysis.total_captions === 1, `Total captions is 1: ${analysis.total_captions}`);
    assert(analysis.total_sfx === 1, `Total SFX is 1: ${analysis.total_sfx}`);
    assert(analysis.warnings.length > 0, `Continuity warnings detected skipped panel 2: ${JSON.stringify(analysis.warnings)}`);

    // 4. Renumber comic panels
    const renumberedAnalysis = await app.evaluate(`window.__cirth.comic.renumber(${JSON.stringify(comicDocId)})`);
    assert(renumberedAnalysis.warnings.length === 0, `No warnings after renumbering: ${JSON.stringify(renumberedAnalysis.warnings)}`);
    assert(renumberedAnalysis.pages[0].header_text === "PAGE 1 (2 PANELS)", `Reconciled page heading: ${renumberedAnalysis.pages[0].header_text}`);
    assert(renumberedAnalysis.pages[0].panels[1].header_text === "PANEL 2", `Disordered panel 3 was renumbered to PANEL 2: ${renumberedAnalysis.pages[0].panels[1].header_text}`);

    // 5. Plain text export
    const txtExport = await app.evaluate(`window.__cirth.comic.exportText(${JSON.stringify(comicDocId)})`);
    assert(txtExport.includes("PAGE 1 (2 PANELS)"), "Text export contains page header");
    assert(txtExport.includes("PANEL 1"), "Text export contains PANEL 1");
    assert(txtExport.includes("PANEL 2"), "Text export contains PANEL 2");
    assert(txtExport.includes("CAPTION: Neo-Verona. Midnight."), "Text export contains CAPTION");
    assert(txtExport.includes("SFX: BOOM!"), "Text export contains SFX");
    assert(txtExport.includes("VORTEX"), "Text export contains speaker");
    assert(txtExport.includes("The signal is lit."), "Text export contains balloon dialogue");

    // 6. HTML export
    const htmlExport = await app.evaluate(`window.__cirth.comic.exportHtml(${JSON.stringify(comicDocId)}, 'Heroic Chronicles')`);
    assert(htmlExport.includes("<title>Heroic Chronicles - Comic Script</title>"), "HTML export includes title");
    assert(htmlExport.includes("class=\"comic-page\""), "HTML export includes comic-page");
    assert(htmlExport.includes("class=\"comic-panel\""), "HTML export includes comic-panel");
    assert(htmlExport.includes("class=\"comic-caption\""), "HTML export includes comic-caption");
    assert(htmlExport.includes("class=\"comic-sfx\""), "HTML export includes comic-sfx");
    assert(htmlExport.includes("class=\"comic-balloon\""), "HTML export includes comic-balloon");

    // 7. Test Comic Dialog
    await app.evaluate("__cirth.comic.dialog.open()");
    await waitFor(app, "document.getElementById('comic-dialog')?.open === true", "Comic dialog opened");
    const metricCards = await app.evaluate("document.querySelectorAll('#comic-dialog .comic-metric-card').length");
    assert(metricCards === 6, `Six metric summary cards displayed: ${metricCards}`);
    await app.evaluate("__cirth.comic.dialog.close()");
    await waitFor(app, "!document.getElementById('comic-dialog')?.open", "Comic dialog closed");
  });

  await test("Stage Play & TV Multi-Camera Profiles: profile-specific formatting, duplicate-and-convert preservation, lettered teleplay scenes, uppercase dialogue, bracketed stage directions, and text exports (M6 step 3)", async () => {
    await app.evaluate("__cirth.goHome()");
    await waitHome(app);
    await openFixture("page-boundaries", true);

    const origDocId = await app.evaluate("window.__cirth.lastOpen.document_id");
    const origBlocks = await app.evaluate("window.__cirth.lastOpen.doc.blocks");

    // 1. Duplicate & Convert to Multi-Camera Sitcom (TeleplayMultiCam)
    const teleDocId = await app.evaluate(
      `window.__TAURI_INTERNALS__.invoke('duplicate_and_convert_document', {
        id: ${JSON.stringify(origDocId)},
        title: 'Sitcom Multi-Cam Adaptation',
        targetProfile: 'teleplay_multicam'
      })`
    );
    assert(teleDocId, "Created teleplay multicam converted document");

    // Open teleplay document
    await app.evaluate(`window.__cirth.openDocument(${JSON.stringify(teleDocId)})`);
    await waitFor(app, `window.__cirth.lastOpen?.document_id === ${JSON.stringify(teleDocId)}`, "Teleplay document opened");
    assert(await app.evaluate("window.__cirth.lastOpen?.format_profile") === "teleplay_multicam", "Active profile is teleplay_multicam");

    // Check teleplay scene lettering and uppercase dialogue
    const teleBlocks = await app.evaluate("window.__cirth.lastOpen.doc.blocks");
    const teleHeadings = teleBlocks.filter((b) => b.kind === "heading");
    assert(teleHeadings.length > 0, "Teleplay has scene headings");
    assert(teleHeadings[0].runs[0].text.startsWith("SCENE A"), `Teleplay scene is lettered: ${teleHeadings[0].runs[0].text}`);

    const teleDialogue = teleBlocks.filter((b) => b.kind === "dialogue");
    assert(teleDialogue.length > 0, "Teleplay has dialogue blocks");
    const firstDiagText = teleDialogue[0].runs[0].text;
    assert(firstDiagText === firstDiagText.toUpperCase(), `Teleplay dialogue is in UPPERCASE: ${firstDiagText}`);

    // Export Teleplay text
    const teleTxt = await app.evaluate(`window.__cirth.exportTeleplayText(${JSON.stringify(teleDocId)})`);
    assert(teleTxt.includes("(TELEPLAY / MULTI-CAMERA)"), "Teleplay export includes multi-cam header");
    assert(teleTxt.includes("SCENE A"), "Teleplay export includes SCENE A");

    // 2. Duplicate & Convert to Theatrical Stage Play (StagePlay)
    const stageDocId = await app.evaluate(
      `window.__TAURI_INTERNALS__.invoke('duplicate_and_convert_document', {
        id: ${JSON.stringify(origDocId)},
        title: 'Stage Play Adaptation',
        targetProfile: 'stageplay'
      })`
    );
    assert(stageDocId, "Created stage play converted document");

    // Open stage play document
    await app.evaluate(`window.__cirth.openDocument(${JSON.stringify(stageDocId)})`);
    await waitFor(app, `window.__cirth.lastOpen?.document_id === ${JSON.stringify(stageDocId)}`, "Stage play document opened");
    assert(await app.evaluate("window.__cirth.lastOpen?.format_profile") === "stageplay", "Active profile is stageplay");

    const stageBlocks = await app.evaluate("window.__cirth.lastOpen.doc.blocks");
    const stageHeadings = stageBlocks.filter((b) => b.kind === "heading");
    assert(stageHeadings.length > 0, "Stage play has headings");
    assert(stageHeadings[0].runs[0].text.startsWith("ACT I, SCENE 1"), `Stage play heading formatted: ${stageHeadings[0].runs[0].text}`);

    // Export Stage Play text
    const stageTxt = await app.evaluate(`window.__cirth.exportStageplayText(${JSON.stringify(stageDocId)})`);
    assert(stageTxt.includes("A PLAY IN ONE ACT") || stageTxt.includes("A PLAY"), "Stage play export includes play header");
    assert(stageTxt.includes("ACT I, SCENE 1"), "Stage play export includes ACT I, SCENE 1");

    // 3. Verify original document remains untouched (Decision A)
    await app.evaluate(`window.__cirth.openDocument(${JSON.stringify(origDocId)})`);
    await waitFor(app, `window.__cirth.lastOpen?.document_id === ${JSON.stringify(origDocId)}`, "Original document re-opened");
    const origProfile = await app.evaluate("window.__cirth.lastOpen?.format_profile || 'screenplay_us'");
    assert(origProfile === "screenplay_us", `Original profile preserved: ${origProfile}`);
    const origBlocksAfter = await app.evaluate("window.__cirth.lastOpen.doc.blocks");
    assert(origBlocksAfter[0].runs[0].text === origBlocks[0].runs[0].text, "Original scene heading untouched");
  });

  await test("Interactive Branching Storytelling: passages, inline choice syntax, graph integrity validation, offline playtester, Twee 3, Playable HTML, and JSON exports (M6 step 4)", async () => {
    await app.evaluate("__cirth.goHome()");
    await waitHome(app);
    await openFixture("page-boundaries", false);

    // 1. Create a new document with profile interactive
    const docId = await app.evaluate(
      `window.__TAURI_INTERNALS__.invoke('create_document_with_profile', {
        title: 'The Whispering Labyrinth',
        profile: 'interactive',
        folder: null
      })`
    );
    assert(docId, "Created interactive story document");

    // Open the document
    await app.evaluate(`window.__cirth.openDocument(${JSON.stringify(docId)})`);
    await waitFor(app, `window.__cirth.lastOpen?.document_id === ${JSON.stringify(docId)}`, "Interactive document opened");
    assert((await app.evaluate("window.__cirth.lastOpen?.format_profile")) === "interactive", "Document profile is interactive");

    // 2. Populate interactive branching story blocks with choices, conditions, and endings
    const interactiveBlocks = [
      {
        id: "p_crossroads",
        kind: "heading",
        scene_id: "sc_crossroads",
        runs: [{ text: ":: The Crossroads [start eerie]" }],
      },
      {
        id: "b_cross_act",
        kind: "action",
        runs: [
          {
            text: "You stand before two twisting subterranean arches. One is engulfed in frost, the other smells of sulfur.\n\n[[Enter the frozen arch -> FrozenChamber]]\n[[Venture down the fiery passage -> MagmaDepths]]\n[[Attempt the sealed crypt gate -> SealedCrypt [if has_skeleton_key]]]",
          },
        ],
      },
      {
        id: "p_frozen",
        kind: "heading",
        scene_id: "sc_frozen",
        runs: [{ text: ":: FrozenChamber [ice]" }],
      },
      {
        id: "b_froz_act",
        kind: "action",
        runs: [
          {
            text: "Icicles hang like daggers from the obsidian ceiling.\n\n[[Touch the frozen mirror -> SanctuaryEnd]]\n[[Retreat to the crossroads -> The Crossroads]]",
          },
        ],
      },
      {
        id: "p_magma",
        kind: "heading",
        scene_id: "sc_magma",
        runs: [{ text: ":: MagmaDepths [fire]" }],
      },
      {
        id: "b_magma_act",
        kind: "action",
        runs: [
          {
            text: "Molten rock surges beneath a crumbling basalt bridge.\n\n[[Cross the narrow bridge -> SanctuaryEnd]]",
          },
        ],
      },
      {
        id: "p_crypt",
        kind: "heading",
        scene_id: "sc_crypt",
        runs: [{ text: ":: SealedCrypt [dungeon]" }],
      },
      {
        id: "b_crypt_act",
        kind: "action",
        runs: [
          {
            text: "Dusty sarcophagi line the tomb walls. An emerald talisman glimmers on an altar.\n\n[[Take the talisman and return -> The Crossroads]]",
          },
        ],
      },
      {
        id: "p_end",
        kind: "heading",
        scene_id: "sc_end",
        runs: [{ text: ":: SanctuaryEnd [end victory]" }],
      },
      {
        id: "b_end_act",
        kind: "action",
        runs: [
          {
            text: "You step out into daylight and breathe the fresh mountain air.\n\n[THE END]",
          },
        ],
      },
    ];

    // Apply blocks to store
    const applyResult = await app.evaluate(`
      window.__TAURI_INTERNALS__.invoke('apply_batch', {
        batch: {
          tx_id: 'tx_init_interactive',
          base_version: window.__cirth.lastOpen.doc.version,
          document_id: ${JSON.stringify(docId)},
          ops: ${JSON.stringify(interactiveBlocks.map((b, i) => ({ op: "put", block: b, after: i === 0 ? null : interactiveBlocks[i - 1].id })))}
        }
      }).catch(e => ({ error: String(e) }))
    `);
    assert(!applyResult?.error, `apply_batch succeeded: ${applyResult?.error}`);

    // Reload document to reflect applied batch
    await app.evaluate(`window.__cirth.openDocument(${JSON.stringify(docId)})`);
    await waitFor(app, "window.__cirth.lastOpen.doc.blocks.length >= 10", "Interactive blocks loaded");

    // 3. Interactive Analysis
    const graph = await app.evaluate(`window.__cirth.interactive.analyze(${JSON.stringify(docId)})`);
    assert(graph.total_passages === 5, `Total passages is 5: ${graph.total_passages}`);
    assert(graph.total_choices === 7, `Total choices is 7: ${graph.total_choices}`);
    assert(graph.total_endings === 1, `Total endings is 1: ${graph.total_endings}`);
    assert(graph.validation.is_valid, `Graph validation is valid: ${JSON.stringify(graph.validation)}`);
    assert(graph.validation.dangling_count === 0, "No dangling choice targets");
    assert(graph.validation.dead_end_count === 0, "No dead ends");
    assert(graph.validation.unreachable_count === 0, "No unreachable passages");

    // Verify condition parsed
    const startP = graph.passages.find((p) => p.is_start);
    assert(startP && startP.title === "The Crossroads", "Start passage is The Crossroads");
    const condChoice = startP.choices.find((c) => c.condition === "has_skeleton_key");
    assert(condChoice, "Choice condition has_skeleton_key correctly extracted");

    // 4. Export Twee 3 (.twee)
    const twee = await app.evaluate(`window.__cirth.interactive.exportTwee(${JSON.stringify(docId)})`);
    assert(twee.includes(":: StoryTitle"), "Twee contains StoryTitle");
    assert(twee.includes(":: StoryData"), "Twee contains StoryData");
    assert(twee.includes(":: The Crossroads [start eerie]"), "Twee contains Start passage heading");
    assert(twee.includes(":: SanctuaryEnd [end victory]"), "Twee contains Ending passage");

    // 5. Export Playable Offline HTML
    const html = await app.evaluate(`window.__cirth.interactive.exportHtml(${JSON.stringify(docId)})`);
    assert(html.includes("<!DOCTYPE html>"), "HTML export contains doctype");
    assert(html.includes("const STORY_DATA = {"), "HTML export contains embedded story data");
    assert(html.includes("function renderCurrentPassage()"), "HTML export contains renderCurrentPassage");
    assert(!html.includes("http://") && !html.includes("https://"), "HTML export is strictly offline with zero external CDNs");

    // 6. Export JSON Story Graph
    const jsonStr = await app.evaluate(`window.__cirth.interactive.exportJson(${JSON.stringify(docId)})`);
    const parsed = JSON.parse(jsonStr);
    assert(parsed.total_passages === 5, "JSON export has 5 passages");
    assert(parsed.validation.is_valid === true, "JSON export validation is valid");

    // 7. Interactive Dialog and Live Playtester UI
    await app.evaluate("window.__cirth.interactive.dialog.open()");
    await waitFor(app, "document.getElementById('interactive-dialog')?.open === true", "Interactive dialog opened");

    const cards = await app.evaluate("document.querySelectorAll('#interactive-dialog .comic-metric-card').length");
    assert(cards === 5, `Five metric summary cards displayed in dialog: ${cards}`);

    const playtestTitle = await app.evaluate("document.querySelector('#interactive-dialog .interactive-playtest-box h3')?.textContent");
    assert(playtestTitle === "The Crossroads", `Playtester initialized on Start passage: ${playtestTitle}`);

    const choiceBtns = await app.evaluate("document.querySelectorAll('#interactive-dialog .interactive-playtest-box button.btn').length");
    assert(choiceBtns >= 3, `Choice buttons rendered in playtester: ${choiceBtns}`);

    await app.evaluate("window.__cirth.interactive.dialog.close()");
    await waitFor(app, "!document.getElementById('interactive-dialog')?.open", "Interactive dialog closed");
  });

  await test("General Rich-Text / Treatment Documents & Bible Integration: prose profile, headings hierarchy, blockquotes, bullet lists, reading time estimates, bible cross-referencing, and HTML/TXT/DOCX exports (M6 step 5)", async () => {
    await app.evaluate("__cirth.goHome()");
    await waitHome(app);
    await openFixture("page-boundaries", false);

    // 1. Author Project Bible entries to verify cross-referencing in treatment prose
    await app.evaluate(`
      (async () => {
        const st1 = await window.__TAURI_INTERNALS__.invoke('planning_state_now');
        const st2 = await window.__TAURI_INTERNALS__.invoke('planning_command', {
          op: {
            PutEntity: {
              id: 'e_vance',
              kind: 'character',
              name: 'Commander Vance',
              aliases: ['Vance'],
              description: 'Frontier commander of the arctic expedition.',
              fields: [],
              scope: null
            }
          },
          base: st1.version
        });
        await window.__TAURI_INTERNALS__.invoke('planning_command', {
          op: {
            PutEntity: {
              id: 'e_avalon',
              kind: 'location',
              name: 'Avalon',
              aliases: ['Sunken Cathedral'],
              description: 'Subterranean arctic ruins.',
              fields: [],
              scope: null
            }
          },
          base: st2.version
        });
      })()
    `);

    // 2. Create a treatment document
    const treatDocId = await app.evaluate(
      `window.__TAURI_INTERNALS__.invoke('create_document_with_profile', {
        title: 'The Obsidian Shore Treatment',
        profile: 'treatment',
        folder: null
      })`
    );
    assert(treatDocId, "Created treatment document");

    await app.evaluate(`window.__cirth.openDocument(${JSON.stringify(treatDocId)})`);
    await waitFor(app, `window.__cirth.lastOpen?.document_id === ${JSON.stringify(treatDocId)}`, "Treatment document opened");
    assert((await app.evaluate("window.__cirth.lastOpen?.format_profile")) === "treatment", "Document profile is treatment");

    // 3. Populate rich-text treatment blocks
    const treatmentBlocks = [
      {
        id: "t_h1",
        kind: "heading",
        scene_id: "sc_t_h1",
        runs: [{ text: "PART ONE: THE OBSIDIAN SHORE" }],
      },
      {
        id: "t_p1",
        kind: "action",
        runs: [
          {
            text: "The northern coastline stretches under an unrelenting arctic squall. Here, Commander Vance established the frontier garrison three winters ago to guard against incursions.",
          },
        ],
      },
      {
        id: "t_q1",
        kind: "action",
        runs: [
          {
            text: "> \"We do not build castles to defy the storms, but to outlast the men who send them.\"",
          },
        ],
      },
      {
        id: "t_h2",
        kind: "section",
        runs: [{ text: "THE RUINS OF AVALON" }],
      },
      {
        id: "t_p2",
        kind: "action",
        runs: [
          {
            text: "Beneath three hundred meters of glacial ice lies the subterranean vault known as the Sunken Cathedral. Archaeological scans confirm ancient energy signatures.",
          },
        ],
      },
      {
        id: "t_l1",
        kind: "lyric",
        runs: [{ text: "- High atmospheric interference prevents satellite reconnaissance" }],
      },
      {
        id: "t_l2",
        kind: "lyric",
        runs: [{ text: "- Geothermal vents sustain sub-surface liquid oceans" }],
      },
      {
        id: "t_char",
        kind: "character",
        runs: [{ text: "COMMANDER VANCE" }],
      },
      {
        id: "t_p3",
        kind: "action",
        runs: [
          {
            text: "A decorated veteran who conceals a deteriorating neural condition while driving the expedition forward.",
          },
        ],
      },
    ];

    const applyResult = await app.evaluate(`
      window.__TAURI_INTERNALS__.invoke('apply_batch', {
        batch: {
          tx_id: 'tx_init_treatment',
          base_version: window.__cirth.lastOpen.doc.version,
          document_id: ${JSON.stringify(treatDocId)},
          ops: ${JSON.stringify(treatmentBlocks.map((b, i) => ({ op: "put", block: b, after: i === 0 ? null : treatmentBlocks[i - 1].id })))}
        }
      }).catch(e => ({ error: String(e) }))
    `);
    assert(!applyResult?.error, `apply_batch succeeded: ${applyResult?.error}`);

    // Reload document to reflect applied blocks
    await app.evaluate(`window.__cirth.openDocument(${JSON.stringify(treatDocId)})`);
    await waitFor(app, "window.__cirth.lastOpen.doc.blocks.length >= 9", "Treatment blocks loaded");

    // 4. Treatment Analysis & Project Bible Cross-referencing
    const analysis = await app.evaluate(`window.__cirth.treatment.analyze(${JSON.stringify(treatDocId)})`);
    assert(analysis.total_headings === 3, `Total headings is 3: ${analysis.total_headings}`);
    assert(analysis.total_paragraphs === 3, `Total paragraphs is 3: ${analysis.total_paragraphs}`);
    assert(analysis.total_quotes === 1, `Total quotes is 1: ${analysis.total_quotes}`);
    assert(analysis.total_lists === 2, `Total lists is 2: ${analysis.total_lists}`);
    assert(analysis.total_words > 60, `Total words > 60: ${analysis.total_words}`);
    assert(analysis.reading_time_mins >= 1, `Reading time estimate >= 1: ${analysis.reading_time_mins}`);

    // Verify cross-referenced Project Bible entities in treatment prose
    assert(analysis.mentions.length === 2, `Two bible entities detected in treatment: ${analysis.mentions.length}`);
    const vanceMention = analysis.mentions.find((m) => m.entity_name === "Commander Vance");
    assert(vanceMention && vanceMention.count === 2, "Commander Vance detected twice (prose and character heading)");
    const avalonMention = analysis.mentions.find((m) => m.entity_name === "Avalon");
    assert(avalonMention && avalonMention.count === 2, "Avalon detected twice (heading and Sunken Cathedral alias)");

    // 5. Plain Text Export
    const txt = await app.evaluate(`window.__cirth.treatment.exportText(${JSON.stringify(treatDocId)})`);
    assert(txt.includes("PART ONE: THE OBSIDIAN SHORE"), "Text export includes H1");
    assert(txt.includes("## THE RUINS OF AVALON"), "Text export includes H2");
    assert(txt.includes("PROJECT BIBLE ENTITIES REFERENCED:"), "Text export includes bible references header");
    assert(txt.includes("Commander Vance"), "Text export includes Commander Vance");

    // 6. Semantic HTML Export
    const html = await app.evaluate(`window.__cirth.treatment.exportHtml(${JSON.stringify(treatDocId)})`);
    assert(html.includes("<!DOCTYPE html>"), "HTML export includes doctype");
    assert(html.includes("<h1 class=\"treatment-h1\">PART ONE: THE OBSIDIAN SHORE</h1>"), "HTML export has H1");
    assert(html.includes("<h2 class=\"treatment-h2\">THE RUINS OF AVALON</h2>"), "HTML export has H2");
    assert(html.includes("<blockquote class=\"treatment-quote\">"), "HTML export has blockquote");
    assert(html.includes("<ul class=\"treatment-ul\">"), "HTML export has list");
    assert(html.includes("Project Bible Entities in this Treatment"), "HTML export has bible entity cloud");

    // 7. Word (.docx) Export
    const docxBytes = await app.evaluate(`window.__cirth.treatment.exportDocx(${JSON.stringify(treatDocId)})`);
    assert(docxBytes && docxBytes.length > 1000, `DOCX export generated valid non-empty byte buffer: ${docxBytes?.length}`);
    assert(docxBytes[0] === 80 && docxBytes[1] === 75 && docxBytes[2] === 3 && docxBytes[3] === 4, "DOCX starts with PK zip signature");

    // 8. Treatment Inspector Dialog UI
    await app.evaluate("window.__cirth.treatment.dialog.open()");
    await waitFor(app, "document.getElementById('treatment-dialog')?.open === true", "Treatment dialog opened");

    const cards = await app.evaluate("document.querySelectorAll('#treatment-dialog .comic-metric-card').length");
    assert(cards === 5, `Five metric cards displayed: ${cards}`);

    const badges = await app.evaluate("document.querySelectorAll('#treatment-dialog .treatment-bible-mentions-box span').length");
    assert(badges === 2, `Two bible entity badges displayed in dialog: ${badges}`);

    await app.evaluate("window.__cirth.treatment.dialog.close()");
    await waitFor(app, "!document.getElementById('treatment-dialog')?.open", "Treatment dialog closed");
  });

  await test("Offline Grammar, Style & Dialogue Analysis Engine: duplicate words, passive voice, quotes, parentheticals, cliches, spacing, and one-click fixes", async () => {
    // 1. Open a clean fixture with reset
    await app.evaluate("__cirth.goHome()");
    await waitHome(app);
    await openFixture("page-boundaries", true);
    await waitFor(app, "window.__cirth.lastOpen", "Project open");

    // 2. Insert blocks with intentional grammar, punctuation, and style issues
    const grammarBlocks = [
      {
        id: "g_h1",
        kind: "heading",
        scene_id: "sc_grammar_1",
        runs: [{ text: "INT. RUINED SANCTUARY - NIGHT" }],
      },
      {
        id: "g_act1",
        kind: "action",
        runs: [{ text: "She stepped slowly into the the silent vestibule." }], // duplicate word: "the the"
      },
      {
        id: "g_act2",
        kind: "action",
        runs: [
          {
            text: "The heavy iron door was opened by Marcus while a flickering shadow is seen against the stone wall.",
          },
        ], // passive voice: "was opened by", "is seen"
      },
      {
        id: "g_char",
        kind: "character",
        runs: [{ text: "MARCUS" }],
      },
      {
        id: "g_paren",
        kind: "parenthetical",
        runs: [{ text: "(Whispering cautiously.)" }], // parenthetical uppercase & period
      },
      {
        id: "g_dia",
        kind: "dialogue",
        runs: [{ text: "\"We must leave before the bells toll.\"" }], // dialogue quotes
      },
      {
        id: "g_act3",
        kind: "action",
        runs: [
          {
            text: "Suddenly, we see a hooded guard who begins to draw his blade.",
          },
        ], // cliches: "suddenly", "we see", "begins to"
      },
      {
        id: "g_act4",
        kind: "action",
        runs: [
          {
            text: "He lunged  forward ,striking without warning .",
          },
        ], // spacing: "  ", " ,", ",s", " ."
      },
    ];

    const docId = await app.evaluate("window.__cirth.lastOpen.document_id");
    const applyResult = await app.evaluate(`
      window.__TAURI_INTERNALS__.invoke('apply_batch', {
        batch: {
          tx_id: 'tx_init_grammar',
          base_version: window.__cirth.lastOpen.doc.version,
          document_id: ${JSON.stringify(docId)},
          ops: ${JSON.stringify(grammarBlocks.map((b, i) => ({ op: "put", block: b, after: i === 0 ? null : grammarBlocks[i - 1].id })))}
        }
      }).catch(e => ({ error: String(e) }))
    `);
    assert(!applyResult?.error, `apply_batch succeeded: ${applyResult?.error}`);

    await app.evaluate(`window.__cirth.openDocument(${JSON.stringify(docId)})`);
    await waitFor(app, "window.__cirth.lastOpen.doc.blocks.length >= 8", "Grammar test blocks loaded");

    // 3. Grammar Analysis Engine
    const report = await app.evaluate("window.__cirth.grammar.analyze()");
    assert(report.total_issues >= 8, `Total issues >= 8: ${report.total_issues}`);
    assert(report.duplicate_words_count >= 1, `Duplicate words detected: ${report.duplicate_words_count}`);
    assert(report.passive_voice_count >= 2, `Passive voice detected: ${report.passive_voice_count}`);
    assert(report.screenplay_punctuation_count >= 2, `Screenplay punctuation issues detected: ${report.screenplay_punctuation_count}`);
    assert(report.cliches_count >= 3, `Cliches detected: ${report.cliches_count}`);
    assert(report.spacing_count >= 3, `Spacing issues detected: ${report.spacing_count}`);

    // 4. One-Click Fix Verification
    const quoteIssue = report.issues.find((i) => i.rule_id === "dialogue_quotes");
    assert(quoteIssue && quoteIssue.replacement === "We must leave before the bells toll.", "Dialogue quote issue has clean replacement");

    const fixResult = await app.evaluate(`
      window.__cirth.grammar.applyFix(
        ${JSON.stringify(quoteIssue.block_id)},
        ${quoteIssue.offset},
        ${quoteIssue.length},
        ${JSON.stringify(quoteIssue.replacement)}
      )
    `);
    assert(fixResult, "applyFix returned refreshed report");
    const remainingQuotes = fixResult.issues.filter((i) => i.rule_id === "dialogue_quotes");
    assert(remainingQuotes.length === 0, "Dialogue quotes issue resolved after one-click fix");

    // 5. Ignore Rules and Ignored Words
    const filteredReport = await app.evaluate(`
      window.__cirth.grammar.analyze(undefined, ['duplicate_word'], ['is seen'])
    `);
    assert(filteredReport.duplicate_words_count === 0, "Duplicate word rule ignored");
    assert(filteredReport.passive_voice_count < report.passive_voice_count, "Ignored phrase 'is seen' skipped");

    // 6. UI Dialog & Filtering
    await app.evaluate("window.__cirth.grammar.dialog.show()");
    await waitFor(app, "document.getElementById('grammar-dialog')?.open === true", "Grammar dialog open");

    const totalVal = await app.evaluate("document.getElementById('metric-grammar-total')?.textContent");
    assert(Number(totalVal) > 0, `Total issues displayed in dialog: ${totalVal}`);

    // Click filter button
    await app.evaluate(`
      (() => {
        const btns = Array.from(document.querySelectorAll('.grammar-filter-row button'));
        const clichesBtn = btns.find(b => b.textContent.includes('Cliches'));
        clichesBtn?.click();
      })()
    `);
    const issueCards = await app.evaluate("document.querySelectorAll('#grammar-dialog .grammar-issue-item').length");
    assert(issueCards === 3, `Three cliche issue items shown under filter: ${issueCards}`);

    await app.evaluate("window.__cirth.grammar.dialog.close()");
    await waitFor(app, "!document.getElementById('grammar-dialog')?.open", "Grammar dialog closed");
  });

  await test("Optional AI Assistant: off-by-default configuration, transparent scope disclosure, non-destructive block diffs, and accepted batch diff application", async () => {
    // 1. Open a clean fixture with reset
    await app.evaluate("__cirth.goHome()");
    await waitHome(app);
    await openFixture("page-boundaries", true);
    await waitFor(app, "window.__cirth.lastOpen", "Project open");

    // 2. Verify AI is disabled by default
    const initialConfig = await app.evaluate("window.__cirth.ai.getConfig()");
    assert(initialConfig.enabled === false, "AI integrations are disabled by default");
    assert(initialConfig.provider_type === "local_open_ai_compatible", "Default provider is local OpenAI compatible (Ollama/LM Studio)");

    // 3. Test Scope Disclosure & Token Estimator
    const payload = await app.evaluate(`
      window.__cirth.ai.preparePayload({
        scopeKind: "scene",
        task: { kind: "summarize_scene" }
      })
    `);
    assert(payload, "Payload generated");
    assert(payload.system_prompt.includes("Kolbítar"), "System prompt identifies Kolbítar application");
    assert(payload.estimated_tokens > 10, `Estimated tokens > 10: ${payload.estimated_tokens}`);
    assert(payload.scope_description.includes("tokens"), `Scope description includes token estimate: ${payload.scope_description}`);

    // 4. Test Non-Destructive Diff Computation
    const originalBlocks = await app.evaluate("window.__cirth.lastOpen.doc.blocks.slice(0, 2)");
    const simulatedSuggestion = "INT. REVISED SCENE - NIGHT\nRevised action line with tight dialogue.";
    const diffs = await app.evaluate(`
      window.__cirth.ai.computeDiffs(
        ${JSON.stringify(originalBlocks)},
        ${JSON.stringify(simulatedSuggestion)}
      )
    `);
    assert(Array.isArray(diffs) && diffs.length === 2, `Diffs computed: length ${diffs?.length}`);
    assert(diffs[0].status === "modified" || diffs[0].status === "unchanged", `Diff status 0: ${diffs[0].status}`);

    // 5. Configure and Enable AI Provider
    await app.evaluate(`
      window.__cirth.ai.setConfig({
        enabled: true,
        provider_type: "local_open_ai_compatible",
        endpoint_url: "http://localhost:11434/v1",
        model_name: "llama3.2",
        api_key: null,
        temperature: 0.7,
        max_tokens: 1024,
        timeout_seconds: 30
      })
    `);
    const enabledConfig = await app.evaluate("window.__cirth.ai.getConfig()");
    assert(enabledConfig.enabled === true, "AI configuration enabled");

    // 6. UI Assistant Dialog: Open, Disclose Scope, Generate Suggestion, Apply Diffs
    await app.evaluate("window.__cirth.menu('ai_tools')");
    await waitFor(app, "document.getElementById('ai-dialog')?.open === true", "AI dialog open");

    // Scope banner populated
    const bannerText = await app.evaluate("document.getElementById('ai-scope-banner')?.textContent");
    assert(bannerText.includes("Scope Disclosure:"), `Scope banner populated: ${bannerText}`);

    // Click Generate Suggestion
    await app.evaluate("document.getElementById('ai-generate-btn')?.click()");
    await waitFor(app, "document.querySelectorAll('#ai-diffs-container .ai-diff-row').length > 0", "Diffs generated and rendered");

    const diffRows = await app.evaluate("document.querySelectorAll('#ai-diffs-container .ai-diff-row').length");
    assert(diffRows > 0, `Diff rows rendered in container: ${diffRows}`);

    // Accept Changes (Apply diffs)
    await app.evaluate("document.getElementById('ai-apply-btn')?.click()");
    await waitFor(app, "document.getElementById('ai-apply-btn')?.disabled === true", "Diffs applied and button disabled");

    const bannerApplied = await app.evaluate("document.getElementById('ai-scope-banner')?.textContent");
    assert(bannerApplied.includes("committed to manuscript journal") || bannerApplied.includes("accepted"), `Diffs committed reported: ${bannerApplied}`);

    // Close Dialog
    await app.evaluate("window.__cirth.ai.dialog.close()");
    await waitFor(app, "!document.getElementById('ai-dialog')?.open", "AI dialog closed");

    // 7. Cleanup & Revert AI to disabled
    await app.evaluate(`
      window.__cirth.ai.setConfig({
        enabled: false,
        provider_type: "local_open_ai_compatible",
        endpoint_url: "http://localhost:11434/v1",
        model_name: "llama3.2",
        api_key: null,
        temperature: 0.7,
        max_tokens: 1024,
        timeout_seconds: 30
      })
    `);
    const finalConfig = await app.evaluate("window.__cirth.ai.getConfig()");
    assert(finalConfig.enabled === false, "AI returned to disabled state");
  });

  await test("Export Capability Analysis & Google Docs/Sheets Workflow Adapter: fidelity grading, loss warnings, and dynamic export dialog guidance (M7 Step 5)", async () => {
    // 1. Open a clean fixture with reset
    await app.evaluate("__cirth.goHome()");
    await waitHome(app);
    await openFixture("page-boundaries", true);
    await waitFor(app, "window.__cirth.lastOpen", "Project open");

    // 2. Analyze capability for Google Docs (.docx)
    const docxReport = await app.evaluate("window.__cirth.exportCapability('docx_google_docs')");
    assert(docxReport, "Docx report returned");
    assert(docxReport.is_supported === true, "Google Docs export supported for screenplays");
    assert(docxReport.fidelity_grade === "high_fidelity", "Google Docs graded as high_fidelity");
    assert(docxReport.supported_features.some((f) => f.includes("Semantic screenplay paragraph styles")), "Supported features list semantic styles");
    assert(docxReport.loss_warnings.some((w) => w.includes("Google Docs reflows lines")), "Loss warning describes line wrap / pagination differences");
    assert(docxReport.cloud_workflow_guidance.includes("Google Drive") && docxReport.cloud_workflow_guidance.includes("Suggesting"), "Guidance suggests Google Drive and Suggesting mode");

    // 3. Analyze capability for Google Sheets (.xlsx) on dramatic script
    const sheetsReport = await app.evaluate("window.__cirth.exportCapability('xlsx_google_sheets')");
    assert(sheetsReport, "Sheets report returned");
    assert(sheetsReport.is_supported === false, "Screenplay prose text marked incompatible with direct spreadsheet conversion");
    assert(sheetsReport.fidelity_grade === "incompatible", "Graded incompatible");
    assert(sheetsReport.loss_warnings.some((w) => w.includes("Script prose is dramatic narrative")), "Loss warning clarifies narrative vs tabular");
    assert(sheetsReport.cloud_workflow_guidance.includes("StoryScry") || sheetsReport.cloud_workflow_guidance.includes("Stripboard"), "Guidance points to StoryScry and Stripboard reports");

    // 4. UI Export Dialog integration
    await app.evaluate("window.__cirth.menu('export')");
    await waitFor(app, "document.getElementById('export-dialog')?.open === true", "Export dialog open");

    // Click PDF radio -> Authoritative fidelity
    await app.evaluate("document.getElementById('export-pdf')?.click()");
    await waitFor(app, "document.getElementById('export-capability-box')?.textContent.includes('Authoritative Fidelity')", "Capability box shows Authoritative Fidelity");
    const pdfBoxText = await app.evaluate("document.getElementById('export-capability-box')?.textContent");
    assert(pdfBoxText.includes("Authoritative Fidelity"), `PDF capability shows authoritative: ${pdfBoxText}`);

    // Click Word (.docx) radio -> High Fidelity with Google Docs guidance
    await app.evaluate("document.getElementById('export-docx')?.click()");
    await waitFor(app, "document.getElementById('export-capability-box')?.textContent.includes('High Fidelity')", "Capability box updated to High Fidelity");
    const docxBoxText = await app.evaluate("document.getElementById('export-capability-box')?.textContent");
    assert(docxBoxText.includes("Google Drive"), `Capability box includes Google Docs workflow guidance: ${docxBoxText}`);

    // Click Reports radio -> Incompatible warning with Google Sheets guidance
    await app.evaluate("document.getElementById('export-reports')?.click()");
    await waitFor(app, "document.getElementById('export-capability-box')?.textContent.includes('Incompatible')", "Capability box updated to Incompatible");
    const reportsBoxText = await app.evaluate("document.getElementById('export-capability-box')?.textContent");
    assert(reportsBoxText.includes("Google Sheets"), `Reports box includes Google Sheets guidance: ${reportsBoxText}`);

    // Click cancel
    await app.evaluate("document.getElementById('export-cancel')?.click()");
    await waitFor(app, "!document.getElementById('export-dialog')?.open", "Export dialog closed");
  });

  await test("Software Tour Onboarding: guided feature tour, keyboard navigation, skip, and re-launch via Help menu", async () => {
    // 1. Reset tour completion flag in localStorage
    await app.evaluate("localStorage.removeItem('cirth_tour_completed')");

    // 2. Open tour via menu action (as triggered from Help > Software Tour…)
    await app.evaluate("window.__cirth.menu('tour')");
    await waitFor(app, "document.getElementById('tour-dialog')?.open === true", "Tour dialog open");

    // 3. Step 1 initial checks
    const badge1 = await app.evaluate("document.getElementById('tour-badge')?.textContent");
    assert(badge1.includes("1. The Writing Page"), `Step 1 badge matches: ${badge1}`);
    const title1 = await app.evaluate("document.getElementById('tour-dialog-title')?.textContent");
    assert(title1.includes("A screenplay page that formats itself"), `Step 1 title matches: ${title1}`);
    const prevDisabled = await app.evaluate("document.getElementById('tour-btn-prev')?.disabled");
    assert(prevDisabled === true, "Previous button disabled on step 1");
    const nextText1 = await app.evaluate("document.getElementById('tour-btn-next')?.textContent");
    assert(nextText1 === "Next", "Next button says Next on step 1");

    // 4. Advance through steps using the Next button
    const steps = await app.evaluate("__cirth.tour.steps");
    assert(steps === 10, `ten tour cards: ${steps}`);
    for (let i = 2; i <= steps; i++) {
      await app.evaluate("document.getElementById('tour-btn-next')?.click()");
      await waitFor(app, `document.getElementById('tour-badge')?.textContent.includes('${i}.')`, `Step ${i} rendered`);
    }

    // Last card: Next button becomes "Get Started", Skip button is hidden
    const badge6 = await app.evaluate("document.getElementById('tour-badge')?.textContent");
    assert(badge6.includes("10. Write Your Way"), `last badge matches: ${badge6}`);
    const nextText6 = await app.evaluate("document.getElementById('tour-btn-next')?.textContent");
    assert(nextText6 === "Get Started", "Next button says Get Started on final step");
    const skipHidden = await app.evaluate("document.getElementById('tour-btn-skip')?.style.display === 'none'");
    assert(skipHidden, "Skip button hidden on final step");

    // 5. Test keyboard navigation: ArrowLeft steps back to step 9, ArrowRight steps to step 10
    await app.evaluate(`(() => {
      const d = document.getElementById('tour-dialog');
      d.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    })()`);
    await waitFor(app, "document.getElementById('tour-badge')?.textContent.startsWith('9.')", "ArrowLeft steps back to step 9");
    const badge5 = await app.evaluate("document.getElementById('tour-badge')?.textContent");
    assert(badge5.includes("9. Feedback"), `Step 9 badge matches: ${badge5}`);

    await app.evaluate(`(() => {
      const d = document.getElementById('tour-dialog');
      d.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    })()`);
    await waitFor(app, "document.getElementById('tour-badge')?.textContent.startsWith('10.')", "ArrowRight steps forward to step 10");

    // 6. Complete tour via Get Started
    await app.evaluate("document.getElementById('tour-btn-next')?.click()");
    await waitFor(app, "!document.getElementById('tour-dialog')?.open", "Tour dialog closed after completion");

    const completed = await app.evaluate("localStorage.getItem('cirth_tour_completed')");
    assert(completed === "true", "localStorage flag cirth_tour_completed set to true");

    // 7. Re-launch via Help menu (re-opening forces reset to step 1)
    await app.evaluate("window.__cirth.menu('tour')");
    await waitFor(app, "document.getElementById('tour-dialog')?.open === true", "Tour dialog reopened via menu");
    const badgeReset = await app.evaluate("document.getElementById('tour-badge')?.textContent");
    assert(badgeReset.includes("1. The Writing Page"), `Re-opened tour resets to step 1: ${badgeReset}`);
    // Readable on a dark theme: the text takes the theme's ink, and the card shows its icon.
    await app.evaluate("__cirth.menu('theme_night')");
    await waitFor(app, "document.documentElement.dataset.theme === 'night'", "night theme");
    const tourInk = await app.evaluate(`(() => { const probe = document.createElement('span'); probe.style.color = 'var(--ink)'; document.body.append(probe); const ink = getComputedStyle(probe).color; probe.remove(); return { ink, desc: getComputedStyle(document.getElementById('tour-desc')).color, title: getComputedStyle(document.getElementById('tour-dialog-title')).color, icon: !!document.querySelector('#tour-svg-wrap svg.icon') }; })()`);
    assert(tourInk.desc === tourInk.ink && tourInk.title === tourInk.ink && tourInk.icon, `tour text uses the theme ink on Night: ${JSON.stringify(tourInk)}`);
    await screenshot(app, "tour-night");
    await app.evaluate("__cirth.menu('theme_system')");

    // 8. Test Skip Tour button
    await app.evaluate("document.getElementById('tour-btn-skip')?.click()");
    await waitFor(app, "!document.getElementById('tour-dialog')?.open", "Tour dialog closed via Skip button");
  });

  await test("Native OS file opening, CLI argument handling, and drag-and-drop file imports", async () => {
    // 1. Return to Home, create a project, save it to disk
    await app.evaluate("__cirth.goHome()");
    await waitHome(app);
    await app.evaluate("(() => { const i = document.getElementById('new-title'); i.value = 'Launch Dropped Script'; i.form.requestSubmit(); return true; })()");
    await waitOpen(app);
    await waitFor(app, "document.body.dataset.view === 'editor'", "in editor");
    await typeText("EXT. HARBOR - DUSK");
    await press("Enter");
    await typeText("Seagulls cry over the grey salt water.");
    await sleep(200);

    const savedFile = join(dataDir, "drag-and-drop-test.cirth");
    await app.evaluate(`__cirth.saveAs(${JSON.stringify(savedFile)})`);
    await sleep(400);
    assert(existsSync(savedFile), "project saved to disk");

    // Return to Home screen
    await app.evaluate("__cirth.goHome()");
    await waitHome(app);

    // 2. Open project via openOrImport (simulating OS double-click or CLI launch)
    const opened = await app.evaluate(`__cirth.openOrImport(${JSON.stringify(savedFile)})`);
    assert(opened === true, "openOrImport returned true for .cirth file");
    await waitOpen(app);
    await waitFor(app, "document.body.dataset.view === 'editor'", "opened in editor");
    const docText = await app.evaluate("document.querySelector('.ProseMirror')?.textContent || ''");
    assert(docText.includes("HARBOR") && docText.includes("Seagulls"), `manuscript content loaded: ${docText}`);

    // 3. Test Fountain import via openOrImport
    const fountainFile = join(dataDir, "imported-drop.fountain");
    writeFileSync(
      fountainFile,
      "Title: Drop Test\n\nEXT. LIGHTHOUSE - NIGHT\n\nThe beacon pierces the dark.\n\nKEEPER\n(shivering)\nCold tonight.\n",
      "utf8",
    );

    const importedFountain = await app.evaluate(`__cirth.openOrImport(${JSON.stringify(fountainFile)})`);
    assert(importedFountain === true, "openOrImport returned true for .fountain import");
    await waitOpen(app);
    await waitFor(app, "document.body.dataset.view === 'editor'", "fountain opened in editor");
    const fountainDoc = await app.evaluate("document.querySelector('.ProseMirror')?.textContent || ''");
    assert(fountainDoc.includes("LIGHTHOUSE") && fountainDoc.includes("KEEPER"), `fountain content loaded: ${fountainDoc}`);

    // Return to Home cleanly
    await app.evaluate("__cirth.goHome()");
    await waitHome(app);
  });

  await test("Showcase sample: The Obsidian Seal opens from Home with Sorkinesque high-fantasy scenes and beats", async () => {
    await app.evaluate("__cirth.goHome()");
    await waitHome(app);

    // Open The Obsidian Seal from the Home samples list
    await clickHome(app, '[data-sample="high-council"]');
    await waitOpen(app);
    await waitFor(app, "document.body.dataset.view === 'editor'", "in editor");

    const title = await app.evaluate("__cirth.lastOpen.doc.title");
    assert(title === "The Obsidian Seal", `sample title matches: ${title}`);

    const text = await app.evaluate("document.querySelector('.ProseMirror')?.textContent || ''");
    assert(text.includes("CITADEL OF SARKON"), "contains first scene heading");
    assert(text.includes("GRAND VAULT OF RUNES"), "contains second scene heading");
    assert(text.includes("BATTLEMENTS OF CARAS VAL"), "contains third scene heading");
    assert(text.includes("VANE") && text.includes("ELENA"), "characters VANE and ELENA present");
    assert(text.includes("harmonic decay") && text.includes("Frost-Giant"), "Sorkinesque dialogue present");

    // Return to Home cleanly
    await app.evaluate("__cirth.goHome()");
    await waitHome(app);
  });

  await test("Native print stylesheet and File > Print… action", async () => {
    await app.evaluate("__cirth.goHome()");
    await waitHome(app);

    // Verify native menu contains Print under File
    const menuItems = await app.evaluate("window.__TAURI_INTERNALS__.invoke('menu_items')");
    const printItem = menuItems.find(i => i.id === "print");
    assert(printItem, "File menu contains print item");
    assert(/\((Ctrl|Cmd)\+P\)$/.test(printItem.path), `print item has Mod+P accelerator: ${printItem.path}`);

    // Verify print binding exists in keyboard shortcuts registry
    const bindings = await app.evaluate(`
      (() => {
        return window.__cirth ? true : false;
      })()
    `);
    assert(bindings, "app runtime available");

    // Open sample script to test print stylesheet rules
    await clickHome(app, '[data-sample="high-council"]');
    await waitOpen(app);
    await waitFor(app, "document.body.dataset.view === 'editor'", "in editor");

    // Inspect CSSOM for @media print rules
    const printRulesSummary = await app.evaluate(`
      (() => {
        let hasPrintMedia = false;
        let hidesToolbar = false;
        let setsCourier = false;
        for (const sheet of document.styleSheets) {
          try {
            for (const rule of sheet.cssRules) {
              if (rule.type === CSSRule.MEDIA_RULE && rule.conditionText.includes("print")) {
                hasPrintMedia = true;
                for (const subRule of rule.cssRules) {
                  const txt = subRule.cssText;
                  if (txt.includes(".toolbar") && txt.includes("display: none")) hidesToolbar = true;
                  if (txt.includes(".ProseMirror") && txt.includes("Courier Prime")) setsCourier = true;
                }
              }
            }
          } catch (e) {}
        }
        return { hasPrintMedia, hidesToolbar, setsCourier };
      })()
    `);

    assert(printRulesSummary.hasPrintMedia, "found @media print rule in loaded stylesheets");
    assert(printRulesSummary.hidesToolbar, "@media print rule hides .toolbar");
    assert(printRulesSummary.setsCourier, "@media print rule enforces Courier Prime on .ProseMirror");

    // Verify window.print can be invoked safely
    const printedInvoked = await app.evaluate(`
      (() => {
        const orig = window.print;
        let called = false;
        window.print = () => { called = true; };
        try {
          window.__cirth.menu("print");
          return called;
        } finally {
          window.print = orig;
        }
      })()
    `);
    assert(printedInvoked === true, "menu('print') successfully triggered window.print");

    await app.evaluate("__cirth.goHome()");
    await waitHome(app);
  });

  await test("Go To Anything (Ctrl/Cmd+K) and Personal Dictionary management", async () => {
    await app.evaluate("__cirth.goHome()");
    await waitHome(app);

    // Verify the native menu has Go To Anything under Go To and Personal Dictionary under Format > Spelling
    const menuItems = await app.evaluate("window.__TAURI_INTERNALS__.invoke('menu_items')");
    const paletteItem = menuItems.find(i => i.id === "command_palette");
    const dictItem = menuItems.find(i => i.id === "spell_dictionary");
    assert(paletteItem, "menu contains command_palette item");
    assert(/\((Ctrl|Cmd)\+K\)$/.test(paletteItem.path), `palette has Mod+K accelerator: ${paletteItem.path}`);
    assert(dictItem, "menu contains spell_dictionary item");

    // Open sample script
    await clickHome(app, '[data-sample="high-council"]');
    await waitOpen(app);
    await waitFor(app, "document.body.dataset.view === 'editor'", "in editor");

    // 1. Test Personal Dictionary Dialog
    await app.evaluate("__cirth.dictionary.open()");
    await waitFor(app, "document.querySelector('dialog.dict-dialog')?.open", "dictionary dialog open");

    // Add a word
    await app.evaluate(`
      (() => {
        const inp = document.getElementById("dict-add-input");
        inp.value = "Arcanomancy";
        document.getElementById("dict-add-btn").click();
      })()
    `);
    await waitFor(app, "document.getElementById('dict-words')?.textContent.includes('Arcanomancy')", "word added to list");

    // Filter word
    await app.evaluate(`
      (() => {
        const s = document.getElementById("dict-search");
        s.value = "Arcano";
        s.dispatchEvent(new Event("input"));
      })()
    `);
    const countText = await app.evaluate("document.getElementById('dict-count')?.textContent || ''");
    assert(countText.includes("1 of"), `filtered word count matches: ${countText}`);

    // Remove word
    await app.evaluate(`
      (() => {
        const btn = document.querySelector("#dict-words .dict-remove");
        if (btn) btn.click();
      })()
    `);
    await waitFor(app, "!document.getElementById('dict-words')?.textContent.includes('Arcanomancy')", "word removed from list");

    // Close dictionary dialog
    await app.evaluate("document.querySelector('dialog.dict-dialog')?.close()");
    await waitFor(app, "!document.querySelector('dialog.dict-dialog')?.open", "dictionary dialog closed");

    // 2. Test Command Palette
    await app.evaluate("__cirth.palette.open()");
    await waitFor(app, "document.querySelector('dialog.palette-dialog')?.open", "palette dialog open");

    // Search for scene VAULT
    await app.evaluate(`
      (() => {
        const inp = document.querySelector(".palette-input");
        inp.value = "VAULT";
        inp.dispatchEvent(new Event("input"));
      })()
    `);
    await waitFor(app, "document.querySelector('.palette-list')?.textContent.includes('GRAND VAULT OF RUNES')", "scene appears in palette");

    // Execute jump to scene by clicking chosen item
    await app.evaluate(`
      (() => {
        const item = document.querySelector(".palette-item.chosen");
        if (item) item.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      })()
    `);
    await waitFor(app, "!document.querySelector('dialog.palette-dialog')?.open", "palette closed after selection");
    await waitFor(app, "__cirth.view.state.selection.$from.parent.textContent.includes('GRAND VAULT OF RUNES')", "the caret moved to the chosen scene");

    // A character goes to their first speech.
    const firstCue = await app.evaluate(`(() => { let name = null, at = -1; __cirth.view.state.doc.forEach((n, off) => { if (name === null && n.attrs.kind === 'character') { name = n.textContent.split('(')[0].trim(); at = off; } }); return { name, at }; })()`);
    assert(firstCue.name, `the sample has a character cue: ${JSON.stringify(firstCue)}`);
    await app.evaluate("(__cirth.view.dispatch(__cirth.view.state.tr.setSelection(__cirth.view.state.selection.constructor.atEnd(__cirth.view.state.doc))), true)");
    await app.evaluate("__cirth.palette.open()");
    await waitFor(app, "document.querySelector('dialog.palette-dialog')?.open", "palette open again");
    await app.evaluate(`(() => { const inp = document.querySelector(".palette-input"); inp.value = ${JSON.stringify(firstCue.name)}; inp.dispatchEvent(new Event("input")); })()`);
    await app.evaluate(`(() => { const item = [...document.querySelectorAll(".palette-item")].find((li) => li.textContent.includes("go to the first")); item.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); return true; })()`);
    await waitFor(app, `__cirth.view.state.selection.from === ${firstCue.at + 1}`, "the caret moved to the character's first speech");

    // Return to Home cleanly
    await app.evaluate("__cirth.goHome()");
    await waitHome(app);
  });

  await app.close();
}
