// Linking a new device: the first WhatsApp login of a role, by pairing code (hh channels link whatsapp --phone <number>).
// It writes the login directory the bridge then uses. Only one process may hold a login, so the caller makes sure the
// bridge is not running. The phone number and the code go to the person (at the terminal, or in the answer to the owner's
// app) and nowhere else: nothing is logged.
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { WaVersion } from "./version.ts";

export interface LinkUpdate { connection?: string; qr?: string; code?: number }
export interface LinkSocket { on(update: (u: LinkUpdate) => void): void; requestPairingCode(phone: string): Promise<string>; end(): void; logout?(): Promise<void> }
/** Open one WhatsApp connection on a login directory */
export type Connect = (auth: string) => Promise<LinkSocket>;

/** WhatsApp closes the connection with this once the phone accepted the code: connect again, now logged in */
const RESTART = 515;
/** ...and with this when the device is logged out (by unlink below, or removed on the phone) */
const LOGGED_OUT = 401;

/** The real connection: baileys, from this directory's own packages (loaded only here, so the flow below runs without them) */
const baileys: Connect = async (auth) => {
  const lib = "baileys";
  const { default: makeWASocket, Browsers, fetchLatestWaWebVersion, makeCacheableSignalKeyStore, useMultiFileAuthState } = await import(lib);
  // the version baileys ships is refused with 405 (#0161): announce the live one
  const version = await new WaVersion(fetchLatestWaWebVersion).get();
  const quiet = { level: "silent", child() { return quiet; }, trace() {}, debug() {}, info() {}, warn() {}, error() {} };
  const { state, saveCreds } = await useMultiFileAuthState(auth);
  const s = makeWASocket({
    auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, quiet) }, logger: quiet, version,
    browser: Browsers.macOS("Desktop"), markOnlineOnConnect: false, syncFullHistory: false, shouldSyncHistoryMessage: () => false,
  });
  s.ev.on("creds.update", saveCreds);
  return {
    on: (update) => s.ev.on("connection.update", (u: { connection?: string; qr?: string; lastDisconnect?: { error?: { output?: { statusCode?: number } } } }) => {
      const code = u.lastDisconnect?.error?.output?.statusCode;
      update({ ...(u.connection ? { connection: u.connection } : {}), ...(u.qr ? { qr: u.qr } : {}), ...(code === undefined ? {} : { code }) });
    }),
    requestPairingCode: (phone) => s.requestPairingCode(phone),
    logout: () => s.logout(),
    end: () => { void Promise.resolve(s.end(undefined)).catch(() => {}); },
  };
};

/**
 * Link this role as a new device of the WhatsApp account with that phone number. say gets the pairing code, once; the
 * promise settles when the phone has accepted it and the login is on disk (directory 0700, files 0600), or rejects when
 * WhatsApp gave up, or when stop is aborted — then nothing is left behind. A directory that holds anything already is
 * refused, never reused.
 */
export async function link(o: { auth: string; phone: string; say(code: string): void; connect?: Connect; settleMs?: number; stop?: AbortSignal }): Promise<void> {
  const phone = o.phone.replace(/\D/g, "");
  if (phone.length < 6) throw new Error("--phone: the account's number with its country code, digits only or with +");
  if (existsSync(o.auth) && readdirSync(o.auth).length) throw new Error(`${o.auth} is not empty: there is a login there already (hh channels remove, or move it away)`);
  mkdirSync(o.auth, { recursive: true, mode: 0o700 });
  chmodSync(o.auth, 0o700);
  const connect = o.connect ?? baileys;
  const old = process.umask(0o077);
  try {
    await new Promise<void>((resolve, reject) => {
      let asked = false;
      const go = async (): Promise<void> => {
        const s = await connect(o.auth);
        if (o.stop?.aborted) { s.end(); reject(new Error("stopped")); return; }
        o.stop?.addEventListener("abort", () => { s.end(); reject(new Error("stopped")); }, { once: true });
        s.on((u) => {
          if (u.qr && !asked) { asked = true; s.requestPairingCode(phone).then(o.say, reject); }
          // a moment for the keys that arrive right after the login to reach the disk
          if (u.connection === "open") setTimeout(() => { s.end(); resolve(); }, o.settleMs ?? 5_000);
          if (u.connection !== "close") return;
          if (u.code === RESTART) go().catch(reject);
          else reject(new Error(`WhatsApp closed the connection before the device was linked (code ${u.code ?? "none"}): run it again for a new code`));
        });
      };
      go().catch(reject);
    });
  } catch (e) {
    rmSync(o.auth, { recursive: true, force: true });
    throw e;
  } finally {
    process.umask(old);
  }
  for (const f of readdirSync(o.auth)) chmodSync(join(o.auth, f), 0o600);
}

/**
 * Log a linked device out of the WhatsApp account, from its login directory: the phone's "Linked devices" drops it. True
 * once WhatsApp has it logged out (or had already: it was removed on the phone); false when that could not be done within
 * ms (offline, or the login does not connect). The directory is left for the caller.
 */
export function unlink(o: { auth: string; connect?: Connect; ms?: number }): Promise<boolean> {
  return new Promise((resolve) => {
    let s: LinkSocket | undefined, over = false;
    const done = (v: boolean): void => { if (over) return; over = true; clearTimeout(timer); s?.end(); resolve(v); };
    const timer = setTimeout(() => done(false), o.ms ?? 30_000);
    (o.connect ?? baileys)(o.auth).then((sock) => {
      s = sock;
      sock.on((u) => {
        if (u.connection === "open") void (sock.logout?.() ?? Promise.reject(new Error("no logout"))).then(() => done(true), () => done(false));
        else if (u.connection === "close") done(u.code === LOGGED_OUT);
      });
    }, () => done(false));
  });
}
