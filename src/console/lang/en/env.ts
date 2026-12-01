import type { Strings } from "../zh.ts";
import type { env as zh } from "../zh/env.ts";

export const env: Strings<typeof zh> = {
  title: "Environment",
  open: "Open",
  close: "Close",
  copy: "Copy",
  copied: "Copied",
  state: { ok: "OK", setup: "To set up", broken: "Broken", unknown: "Not known", off: "Off", manage: "Channels" },
  unchecked: "Not checked",
  check: "Check ({time})",
  checking: "Checking ({time})…",
  again: "Check everything again ({time})",
  secs: "about {n} s",
  aMinute: "maybe a minute",
  offMore: "{n} more modules are off (show)",
  offLess: "Hide the modules that are off",
  checkedLight: "Checked at {time}. What needs a program started or the network was not checked.",
  checkedAll: "All checked at {time}.",
  failed: "Nothing to show: the console did not answer.",
  barMore: "{text} ({n} more)",
  groups: {
    A: "Thinking", B: "Memory and learning", C: "Channels", D: "This computer's permissions", E: "Programs and tools",
    F: "Modules", G: "Services", H: "Version and updates", I: "Basic settings", J: "Storage and backup",
  },
};
