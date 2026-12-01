import type { Strings } from "../zh.ts";
import type { upd as zh } from "../zh/upd.ts";

export const upd: Strings<typeof zh> = {
  open: "Upgrade",
  now: "This is HH {version}.",
  noRunner: "No npx on this computer's PATH (HH's own Node cannot upgrade HH itself): install Node to upgrade from here.",
  askNpm: "Check npm for a newer version",
  npmNone: "npm did not answer: maybe no network; try again in a while.",
  newest: "This is the newest version on npm.",
  upgradeTo: "Upgrade to {to}",
  what: "From {from} to {to}: it downloads, a minute or two. Every role on this computer running from this HH gets the new code: the console and module services restart at once (this page drops for a moment), and each role's hhd once it is calm (ten minutes at most). {from} is kept beside it, to go back to.",
  confirm: "Upgrade",
  backTo: "Go back to {to}",
  backWhat: "From {from} back to the kept {to}: again every role running from this HH changes code and restarts (each hhd once calm). {from} is kept beside it, to upgrade to again.",
  backConfirm: "Go back",
  cancel: "Not now",
  failedStart: "It did not start.",
  running: "Upgrading to {to}…",
  goingBack: "Going back to {to}…",
  restarting: "The console is restarting on the new code; back in a moment…",
  done: "Upgraded to {to}. Each role's hhd restarts once, when calm.",
  backDone: "Back on {to}. Each role's hhd restarts once, when calm.",
  failed: "It did not work (exit code {code}); the version in use is as it was. Its last lines:",
  reload: "Reload this page",
  lastDone: "Last time: to {to}, done.",
  lastFailed: "Last time: to {to}, it did not work.",
};
