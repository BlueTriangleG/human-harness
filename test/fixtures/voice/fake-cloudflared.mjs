// Stands in for cloudflared in test/voice-tunnel.test.ts (#0103): writes the arguments it got to $HOME/args.json, prints a
// made-up quick-tunnel address on stderr the way cloudflared does (not if $HOME/mute is there; only a
// registration error naming api.trycloudflare.com if $HOME/api-error is), then waits to be killed.
// #0164: while $HOME/fails holds a number above 0, it takes one off, prints a refusal and exits 1 at once (as a quick tunnel refused does).
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const home = process.env.HOME ?? ".";
writeFileSync(join(home, "args.json"), JSON.stringify({ pid: process.pid, args: process.argv.slice(2), env: Object.keys(process.env).sort() }));
const fails = join(home, "fails");
if (existsSync(fails) && Number(readFileSync(fails, "utf8")) > 0) {
  writeFileSync(fails, String(Number(readFileSync(fails, "utf8")) - 1));
  process.stderr.write("2026-12-01T13:01:13Z ERR failed to request quick Tunnel: 429 Too Many Requests\n");
  process.exit(1);
}
if (existsSync(join(home, "api-error"))) {
  process.stderr.write("2026-11-24T00:00:00Z ERR Error unmarshaling QuickTunnel response: failed to request quick Tunnel: Post \"https://api.trycloudflare.com/tunnel\": EOF\n");
} else if (!existsSync(join(home, "mute"))) {
  process.stderr.write("2026-11-24T00:00:00Z INF Requesting new quick Tunnel on trycloudflare.com...\n");
  process.stderr.write(`2026-11-24T00:00:00Z INF |  https://fake-${process.pid}.trycloudflare.com                    |\n`);
}
setInterval(() => {}, 60_000);
