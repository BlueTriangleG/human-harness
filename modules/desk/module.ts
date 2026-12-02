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
    shape: { port: z.number().int() },
    defaults: { port: 6080 },
  },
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
