"use strict";
// Settings → environment, version (routes/upgrade.ts over src/upgrade.ts): this machine's HH upgraded to the version on
// npm, or the kept one put back, as npx human-harness does. Said before the owner confirms: every role running from this
// HH gets the new code, the console and module services restart at once, each role's hhd once it is calm; it downloads,
// a minute or two. The run is a process of its own; this page keeps asking how it goes, through the console's restart.
import { HH, T } from "./i18n.js";
import { el } from "./core.js";

const write = (path, body) => fetch(path, { method: "POST", headers: { "content-type": "application/json", "x-hh-console": "1" }, body: JSON.stringify(body) })
  .then((r) => r.json().catch(() => ({ error: `HTTP ${r.status}` })), (e) => ({ error: String(e) }));
const read = (latest = false) => fetch(latest ? "/api/upgrade?latest=1" : "/api/upgrade").then((r) => (r.ok ? r.json() : null)).catch(() => null);
const button = (text, cls, fn) => { const b = el("button", cls, text); b.type = "button"; b.addEventListener("click", fn); return b; };
const row = (...nodes) => { const r = el("div", "cfgrow"); r.append(...nodes); return r; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const newer = (a, b) => { const x = a.split(".").map(Number), y = b.split(".").map(Number); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return (x[i] ?? 0) > (y[i] ?? 0); return false; };

/** a run followed to its end: its last lines, and the console not answering while it restarts on the new code */
async function follow(f) {
  const lines = el("pre", "chanlines");
  f.add(lines);
  for (let i = 0; i < 400; i++) {
    await sleep(3000);
    const u = await read();
    if (!u) { f.say(T("upd.restarting")); continue; }
    const s = u.state;
    if (!s) continue;
    lines.textContent = s.lines.join("\n");
    if (s.state === "running") { f.say(s.action === "rollback" ? T("upd.goingBack", { to: s.to }) : T("upd.running", { to: s.to })); continue; }
    if (s.state === "done") f.say(s.action === "rollback" ? T("upd.backDone", { to: s.to }) : T("upd.done", { to: s.to }));
    else f.say(T("upd.failed", { code: s.code ?? "—" }), true);
    f.add(row(button(T("upd.reload"), null, () => location.reload())));
    return;
  }
}

/** asked once more, saying what it does, before it starts */
function ask(f, text, what, label, go) {
  const panel = el("div", "chanask"); panel.hidden = true;
  const start = button(text, "primary", () => { panel.hidden = false; start.hidden = true; });
  const sure = button(label, "danger", async () => {
    sure.disabled = no.disabled = true;
    const r = await go();
    if (!r.ok) { sure.disabled = no.disabled = false; f.say(r.error || T("upd.failedStart"), true); return; }
    panel.remove(); start.remove();
    follow(f);
  });
  const no = button(T("upd.cancel"), null, () => { panel.hidden = true; start.hidden = false; });
  panel.append(el("p", null, what), row(sure, no));
  f.add(row(start), panel);
}

/** the block under the version row: this HH's version, npm's (when checked), the kept one */
function upgradeBlock(key, it) {
  const box = el("div", "cfg");
  const body = el("div", "cfgbody");
  const status = el("p", "status");
  const f = { add: (...n) => body.append(...n), say: (text, bad) => { status.textContent = text; status.className = bad ? "status bad" : "status"; } };
  box.append(body, status);
  const draw = (u, latest) => {
    body.replaceChildren();
    f.add(el("p", null, T("upd.now", { version: u.version || "—" })));
    if (!u.runner) { f.add(el("p", "status bad", T("upd.noRunner"))); return; }
    if (!latest) {
      // npm asked only now, when the owner asks
      const check = button(T("upd.askNpm"), null, async () => {
        check.disabled = true;
        const v = await read(true);
        if (!v?.latest) { check.disabled = false; f.say(T("upd.npmNone"), true); return; }
        f.say("");
        draw(v, v.latest);
      });
      f.add(row(check));
    } else if (u.version && newer(String(latest), u.version)) {
      ask(f, T("upd.upgradeTo", { to: latest }), T("upd.what", { to: latest, from: u.version }), T("upd.confirm"), () => write("/api/upgrade", { to: latest, lang: HH.lang }));
    } else f.add(el("p", null, T("upd.newest")));
    if (u.previous) ask(f, T("upd.backTo", { to: u.previous }), T("upd.backWhat", { to: u.previous, from: u.version || "—" }), T("upd.backConfirm"), () => write("/api/upgrade/rollback", { lang: HH.lang }));
    // how the last run ended, when it was a while ago and this console was not there to see it
    if (u.state && u.state.state !== "running") f.add(el("p", "hint", u.state.state === "done" ? T("upd.lastDone", { to: u.state.to }) : T("upd.lastFailed", { to: u.state.to })));
  };
  read().then((u) => {
    if (!u) { body.append(el("p", "hint offline", T("env.failed"))); return; }
    if (u.state?.state === "running") { follow(f); return; }
    draw(u, it?.fill?.latest);
  });
  return box;
}

export { upgradeBlock };
/** the version row, when npx installed this HH (one deployed from git, or by repair's deploys, has none) */
export const claims = (key, it) => key === "version.npm" && it?.fill?.npx === true;
export const labelOf = () => T("upd.open");
