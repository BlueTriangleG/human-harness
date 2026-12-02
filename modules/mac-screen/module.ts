// Mac screen: the Mac's own apps seen and worked through Peekaboo (github.com/openclaw/Peekaboo, an open-source command
// line tool, MIT), without OpenClaw.app. Peekaboo works through a background service of its own (its "Bridge": the
// peekaboo program run as a daemon, started on demand), so macOS's Screen Recording and Accessibility go to that, not
// to the role's app or a terminal; `peekaboo permissions status` names the host it checked.
import { defineModule } from "../../src/modules/api.ts";

export default defineModule({
  name: "mac-screen",
  summary: "the Mac's own apps seen and worked through Peekaboo (open source), without OpenClaw: buttons and fields by id, typing, menus, windows",
  requires: {
    bins: ["peekaboo"],
    setup: [
      "Peekaboo on PATH (macOS 15 or later): brew install openclaw/tap/peekaboo, or the release from github.com/openclaw/Peekaboo",
      "Screen Recording and Accessibility allowed for the host `peekaboo permissions status` names (by default the peekaboo program itself: add it with + in System Settings)",
    ],
  },
});
