"use strict";
// Settings → environment: what this Human needs around it, group by group (A thinking … J storage and backup), as HH
// reads it (/api/env, src/env.ts: its own sentences, in the viewer's language). Each item says how it is and how to set
// it right: a block of settings opened under its row, or, until the app can change it, the command for it (only ever
// shown as text, to copy). What starts a program or goes to the network is read only when the owner asks.
// The bar across the top: Claude signed out, or anything broken here; its button opens that item.
import { HH, T } from "./i18n.js";
import { $, el } from "./core.js";
import { readClaude } from "./claude.js";
import { hm } from "./timeline.js";

const GROUPS = ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J"];
const get = (path) => fetch(path).then((r) => (r.ok ? r.json() : null)).catch(() => null);
const button = (text, cls, fn) => { const b = el("button", cls, text); b.type = "button"; b.addEventListener("click", fn); return b; };

/** the settings blocks an item's fix opens under its row (settings.js): fix.app → { box: its element's id, load }, or a
 *  form made for the item ({ make(key), has(key) }) */
let drawers = {};
/** the rows whose block is there whatever their state: signing in again is for a login that works too */
const HOME = { "claude.login": "claude-login", "service.hhd": "config" };
/** the item whose block is open */
let open = null;
/** the forms made for items, kept while the rows are drawn again (what was said under one stays) */
const made = new Map();
let ready = Promise.resolve();
/** a deep check under way: clicking again starts no second one, and a light read waits for it */
let checking = false;
/** about how long a deep check takes, as the last reading said */
let took = null;
/** the modules that are off: one line saying how many, opened on a click */
let showOff = false;
const time = () => (took ? T("env.secs", { n: took }) : T("env.aMinute"));

/** the blocks back where they wait (hidden), before the rows they were under go */
function park() {
  for (const d of Object.values(drawers)) { const b = d.box && document.getElementById(d.box); if (b) $("#drawers").append(b); }
  for (const f of made.values()) f.remove();
}

/** an item's block under its row, or closed again; load: read it again (opening it), else as it was (the rows drawn again) */
function toggle(r, load = true) {
  const d = drawers[r.dataset.app], slot = r.querySelector(".envdrawer"), key = r.dataset.key;
  const was = open === r.dataset.key;
  for (const s of document.querySelectorAll("#env .envdrawer")) { s.hidden = true; s.previousElementSibling.textContent = s.dataset.label; }
  park();
  open = null;
  if (was && load) return;
  open = key;
  if (d.make) { if (load || !made.has(key)) made.set(key, d.make(key, r.item)); slot.append(made.get(key)); }
  else { const box = document.getElementById(d.box); slot.append(box); box.hidden = false; if (load) d.load(); }
  slot.hidden = false;
  slot.previousElementSibling.textContent = T("env.close");
}

/** one item: its state, HH's sentence for it, and how to set it right */
function row(it, deep) {
  const unchecked = it.heavy && it.state === "unknown";
  const r = el("li", "envrow");
  r.dataset.key = it.key;
  r.item = it;
  r.dataset.state = unchecked ? "unchecked" : it.state;
  r.append(el("span", "envstate", unchecked ? T("env.unchecked") : T("env.state." + it.state)), el("span", "envtext", it.text));
  // a block that takes the row whatever its fix says (the channels: hh env prints their commands, the page does them)
  const claimed = Object.keys(drawers).find((a) => drawers[a].claims?.(it.key, it));
  const app = claimed ?? (it.fix ? it.fix.app : HOME[it.key]), d = drawers[app];
  if (d && (!d.has || d.has(it.key))) {
    r.dataset.app = app;
    const label = d.label ? d.label(it.key) : T("env.open");
    r.append(button(label, "link", () => toggle(r)));
    const slot = el("div", "envdrawer"); slot.hidden = true; slot.dataset.label = label;
    r.append(slot);
  } else if (unchecked) r.append(button(T("env.check", { time: time() }), "link envcheck", () => deep()));
  else if (it.fix?.command) {
    // for now, the whole command for this Human, to copy into a terminal (text only: nothing here runs it)
    const c = el("span", "envcmd");
    const copy = button(T("env.copy"), "link", () => navigator.clipboard.writeText(it.fix.command).then(() => { copy.textContent = T("env.copied"); }, () => undefined));
    c.append(el("code", "cmd", it.fix.command), copy);
    r.append(c);
  }
  return r;
}

/** the page: d, the blocks (settings.js, once); deep, the heavy items read too (a few seconds) */
function loadEnv(d, deep = false, fresh = false) {
  if (d) drawers = d;
  if (checking) return ready;
  ready = draw(deep, fresh);
  return ready;
}
async function draw(deep, fresh) {
  const box = $("#env");
  if (!box) return;
  if (deep) {
    checking = true;
    for (const b of box.querySelectorAll(".envhead button, .envcheck")) { b.disabled = true; b.textContent = T("env.checking", { time: time() }); }
  }
  let r;
  try { r = await get(`/api/env?lang=${encodeURIComponent(HH.lang)}${deep ? "&deep=1" : ""}${fresh ? "&fresh=1" : ""}`); } finally { if (deep) checking = false; }
  park();
  if (!r) { box.replaceChildren(el("p", "hint offline", T("env.failed"))); return; }
  took = r.deepSeconds ?? null;
  const again = () => loadEnv(null, true);
  const top = el("div", "envhead");
  const at = hm(r.checkedAt).slice(0, 5);
  top.append(el("p", "hint", r.deep ? T("env.checkedAll", { time: at }) : T("env.checkedLight", { time: at })), button(T("env.again", { time: time() }), null, () => loadEnv(null, true, true)));
  const rows = new Map();
  const sections = GROUPS.map((g) => {
    const list = el("ul", "envitems");
    const mine = r.items.filter((i) => i.group === g);
    // channels: connecting another one, or deleting what earlier disconnects left, when the readout has no row for it
    if (g === "C" && drawers.channels && !mine.some((i) => i.key === "channels")) mine.push({ group: "C", key: "channels.manage", state: "manage", text: T("chan.manageRow") });
    for (const it of mine.filter((i) => i.state !== "off")) { const x = row(it, again); rows.set(it.key, x); list.append(x); }
    // modules that are off: neutral, folded into one line until asked for
    const off = mine.filter((i) => i.state === "off");
    if (off.length) {
      const more = el("li", "envmore");
      const inner = el("ul", "envitems"); inner.hidden = !showOff;
      for (const it of off) { const x = row(it, again); rows.set(it.key, x); inner.append(x); }
      const flip = button(showOff ? T("env.offLess") : T("env.offMore", { n: off.length }), "link", () => {
        showOff = inner.hidden; inner.hidden = !showOff;
        flip.textContent = showOff ? T("env.offLess") : T("env.offMore", { n: off.length });
      });
      more.append(flip, inner);
      list.append(more);
    }
    const sec = el("section", "envgroup");
    sec.append(el("h4", null, T("env.groups." + g)), list);
    return sec;
  });
  box.replaceChildren(top, ...sections);
  // the block that was open stays open, as it was
  const o = open && rows.get(open);
  open = null;
  if (o?.dataset.app) toggle(o, false);
}

/** settings is open (or opening): the item's row in view, its block open */
async function showItem(key) {
  await ready;
  const x = document.querySelector(`#env .envrow[data-key="${CSS.escape(key)}"]`);
  if (!x) return;
  if (x.dataset.app && open !== key) toggle(x);
  x.scrollIntoView({ block: "start" });
}

/** the bar: Claude signed out (its last reading: no Claude Code started for it), else the first broken item */
async function checkBar() {
  const bar = $("#authbar");
  if (!bar) return;
  const [s, b] = await Promise.all([readClaude(false), get(`/api/env/broken?lang=${encodeURIComponent(HH.lang)}`)]);
  const items = b?.items ?? [];
  const out = !!s && (s.login?.kind === "none" || s.failing === true);
  bar.hidden = !out && !items.length;
  document.body.classList.toggle("authout", !bar.hidden);
  if (bar.hidden) return;
  if (out) {
    $("#authmsg").textContent = s.failing && s.login?.kind !== "none" ? T("signin.barFailing") : T("signin.barOut");
    $("#authgo").textContent = T("signin.barButton");
    bar.dataset.key = "claude.login";
  } else {
    $("#authmsg").textContent = items.length > 1 ? T("env.barMore", { text: items[0].text, n: items.length - 1 }) : items[0].text;
    $("#authgo").textContent = T("env.open");
    bar.dataset.key = items[0].key;
  }
}

// signed in again (claude.js): the bar and the rows as they are now
document.addEventListener("hh-signin", () => { checkBar(); if (!$("#settingsview").hidden) loadEnv(); });
// a change to the config written (config.js): the rows say what the file says now
document.addEventListener("hh-config", () => loadEnv());

export { checkBar, loadEnv, showItem };
