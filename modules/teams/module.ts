// The Teams channel: the bridge process (bridge/teams/main.ts) that watches one Teams channel as the role's own Microsoft
// 365 account, as a launchd service outside hhd, and a self-check of the whole path. The bridge's code stays under
// bridge/; this module only declares it, and that the channel's messages heard in passing (the bridge hands them to the
// gate, src "teams") are a chat source. No tools, no manual.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { defineModule, z } from "../../src/modules/api.ts";

const channel = (m: { config: Readonly<Record<string, unknown>> }): string => String(m.config.channel);

export default defineModule({
  name: "teams",
  summary: "the role's Microsoft Teams channel: its bridge as a service that outlives hhd, and a check of the whole path",
  // channel: the name this channel goes by in the role's config (channels.<name>) and in the message tool
  config: { shape: { channel: z.string().min(1) }, defaults: { channel: "teams" } },
  requires: { setup: ["the role's own Microsoft 365 account, and the channel set up and signed in (hh channels add teams, hh channels link teams)"] },
  services: [{
    name: "bridge", script: "../../bridge/teams/main.ts",
    argv: (m) => [channel(m)],
    label: (m) => `bridge.${channel(m)}`,
    // nothing to run before the channel is set up and signed in
    when: (m) => existsSync(join(m.role.stateDir, "channels", `${channel(m)}.json`)) && existsSync(join(m.role.stateDir, "channels", `${channel(m)}.auth`)),
  }],
  check: (m) => m.channelCheck(channel(m), "teams"),
  senseKinds: { chat: ["teams"] },
});
