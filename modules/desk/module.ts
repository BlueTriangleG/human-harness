// Desk: a desktop of the role's own, a Linux desktop (Xfce, Firefox) in Docker that it drives with screenshots, clicks
// and typing (bin/desk). It needs no macOS permission and never touches the Mac's own screen; anyone on the Mac can
// watch it live in a browser (noVNC on localhost). The image is built from docker/ on first use.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { defineModule, z } from "../../src/modules/api.ts";

export default defineModule({
  name: "desk",
  summary: "a desktop of the role's own: a Linux desktop in Docker it sees and works with clicks and typing, not the Mac's screen",
  config: {
    // port: where the desktop can be watched, http://localhost:<port>/vnc.html (one port per role on the machine)
    // keepOpen: the desktop is always up (started within five minutes when it is not; desk down leaves it running)
    shape: { port: z.number().int(), keepOpen: z.boolean() },
    defaults: { port: 6080, keepOpen: false },
  },
  // keepOpen: start the desktop when it is not running (after a reboot, or Docker coming back); quiet either way
  timers: [{
    name: "keep-open", everyMs: 300_000, run: {
      timeoutMs: 600_000,   // the very first start builds the image
      run: async (m) => { if (m.config.keepOpen === true) await m.run("scripts/desk.py", ["up"], { timeoutMs: 590_000 }); return ""; },
    },
  }],
  requires: { bins: ["docker"], setup: ["Docker running (Docker Desktop, OrbStack or Colima)"] },
  check: async (m) => {
    try {
      await promisify(execFile)("docker", ["info", "--format", "{{.ServerVersion}}"], { timeout: 15_000 });
      return [{ status: "ok", text: m.text("dockerOk") }];
    } catch {
      return [{ status: "setup", text: m.text("noDocker") }];
    }
  },
});
