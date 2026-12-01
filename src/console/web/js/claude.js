"use strict";
// Settings → Claude login (routes/claude.ts), opened under its row of settings → environment (env.js, which also draws
// the red bar across the top when it has stopped working). The read says the kind of login only. Signing in again is Claude Code's own sign-in: the server starts it; when Claude Code could
// not open a browser, its sign-in link comes back in the answer to this page's write, and the code the sign-in page
// then shows goes back to it the same way. Neither is kept here beyond the moment it is shown or sent.
import { T } from "./i18n.js";
import { $, el } from "./core.js";

const post = (path, body) => fetch(path, { method: "POST", headers: { "content-type": "application/json", "x-hh-console": "1" }, body: JSON.stringify(body) })
  .then((r) => r.json().catch(() => ({ error: `HTTP ${r.status}` })));
/** GET /api/claude, or null for a console without it (an older role); fresh: the login read now (the settings block), else
 *  the server's last reading (the minute's look for the bar starts no Claude Code) */
const readClaude = (fresh) => fetch(fresh ? "/api/claude?fresh=1" : "/api/claude").then((r) => (r.ok ? r.json() : null)).catch(() => null);

/** the login, as a few words */
function loginWords(login) {
  const k = login?.kind ?? "none";
  if (k === "subscription") {
    const plan = login.plan ? T("signin.plan", { plan: login.plan }) : "";
    return T("signin.kind.subscription", { plan });
  }
  if (k === "unknown") return T("signin.kind.unknown", { said: login.said || "—" });
  return T("signin.kind." + k);
}

let polling = 0;
async function loadClaude() {
  const box = $("#claude");
  if (!box) return;
  const s = await readClaude(true);
  if (!s) { box.replaceChildren(el("p", "hint offline", T("env.failed"))); return; }
  const head = el("p", "ckind", T("signin.now", { login: loginWords(s.login) }));
  const flow = el("div", "cflow");
  const go = el("button", "primary", T("signin.again")); go.type = "button";
  const alt = el("button", "link", T("signin.console")); alt.type = "button";
  const start = el("div", "crow"); start.append(go, alt);
  const say = (text, bad) => flow.replaceChildren(el("p", bad ? "status bad" : "status", text));
  const idle = (on) => { go.disabled = alt.disabled = !on; };

  /** how a sign-in stands: its link and the code field, or the browser, or how it ended */
  let shownLink = null;
  const follow = (r) => {
    clearTimeout(polling);
    if (r.error && r.running === undefined) { idle(true); say(r.error, true); return; }
    if (r.end) {
      idle(true); shownLink = null;
      if (r.end.ok) {
        say(T("signin.done", { login: loginWords(r.login) }));
        if (r.hhd && r.hhd.ok === false) flow.append(el("p", "hint", T("signin.hhdLater")));
        head.textContent = T("signin.now", { login: loginWords(r.login) });
        document.dispatchEvent(new Event("hh-signin"));
      } else if (r.end.badLink) say(T("signin.badLink"), true);
      else if (r.end.why === "timeout") say(T("signin.timeout"), true);
      else if (r.end.why === "cancelled") say(T("signin.cancelled"));
      else say(r.end.said ? T("signin.failed", { said: r.end.said }) : T("signin.failedPlain"), true);
      return;
    }
    idle(false);
    // drawn again only when something changed: a code being typed is kept
    if (shownLink !== (r.link ?? "")) {
      shownLink = r.link ?? "";
      const nodes = [];
      if (r.link) {
        const a = el("a", "popen", T("signin.openLink")); a.href = r.link; a.target = "_blank"; a.rel = "noopener noreferrer";
        const input = el("input", "cinput"); input.type = "text"; input.autocomplete = "off"; input.spellcheck = false; input.setAttribute("aria-label", T("signin.code"));
        const send = el("button", null, T("signin.send")); send.type = "button";
        send.addEventListener("click", async () => {
          const code = input.value.trim();
          if (!code) { input.focus(); return; }
          send.disabled = true; send.textContent = T("signin.sending");
          const x = await post("/api/claude/login/code", { code });
          input.value = "";
          if (x.error && x.running === undefined) { send.disabled = false; send.textContent = T("signin.send"); hint.className = "status bad"; hint.textContent = x.error; return; }
          follow(x);
        });
        const hint = el("p", "hint", T("signin.linkHint"));
        const row = el("div", "crow"); row.append(input, send);
        nodes.push(a, hint, row);
      } else nodes.push(el("p", "status", T("signin.browser")));
      const stop = el("button", null, T("signin.stop")); stop.type = "button";
      stop.addEventListener("click", async () => follow(await post("/api/claude/login/cancel", {})));
      nodes.push(stop);
      flow.replaceChildren(...nodes);
    }
    // it may finish by itself (a browser on the role's own desktop): ask again in a moment, while this page shows it
    polling = setTimeout(async () => { if (box.isConnected && !box.hidden) follow(await post("/api/claude/login/state", {})); }, 3000);
  };
  const run = async (method) => {
    idle(false); say(T("signin.starting"));
    follow(await post("/api/claude/login", { method }));
  };
  go.addEventListener("click", () => run("claudeai"));
  alt.addEventListener("click", () => run("console"));
  box.replaceChildren(head, ...(s.failing ? [el("p", "status bad", T("signin.failing"))] : []), start, flow, el("p", "hint", T("signin.note")));
  // a sign-in already under way (started from here before): pick it up
  if (s.signin?.running) follow(await post("/api/claude/login/state", {}));
}

export { loadClaude, readClaude };
