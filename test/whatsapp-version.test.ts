// #0161: WhatsApp refuses the WA Web version baileys 7.0.0-rc14 ships (2.3000.1043857760) with 405 client_too_old, and
// the bridge reconnected every 3 s forever. bridge/whatsapp/version.ts: the version to announce, and the reconnect delay.
import "./names.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { FALLBACK_VERSION, reconnectDelay, TOO_OLD, WaVersion } from "../bridge/whatsapp/version.ts";

const live = (rev: number, isLatest = true) => async () => ({ version: [2, 3000, rev], isLatest });

test("the live WA Web version is announced, not baileys' built-in one", async () => {
  const v = new WaVersion(live(1056700000));
  assert.deepEqual(await v.get(), [2, 3000, 1056700000]);
});

test("the fallback is newer than the version WhatsApp refused on 2026-12-01", () => {
  assert.ok(FALLBACK_VERSION[2] > 1043857760);
});

test("when the lookup fails, is not the latest, is malformed or is older than the fallback, the fallback is used", async () => {
  assert.deepEqual(await new WaVersion(async () => { throw new Error("offline"); }).get(), FALLBACK_VERSION);
  assert.deepEqual(await new WaVersion(live(1056700000, false)).get(), FALLBACK_VERSION);
  assert.deepEqual(await new WaVersion(async () => ({ version: [2, 3000], isLatest: true })).get(), FALLBACK_VERSION);
  assert.deepEqual(await new WaVersion(live(1043857760)).get(), FALLBACK_VERSION);
});

test("a lookup that hangs gives the fallback after the timeout", async () => {
  const v = new WaVersion(() => new Promise(() => {}), { timeoutMs: 20 });
  assert.deepEqual(await v.get(), FALLBACK_VERSION);
});

test("the version is looked up once and kept, and looked up again when forced (after a 405) or when old", async () => {
  let calls = 0, now = 0;
  const v = new WaVersion(async () => ({ version: [2, 3000, 1056700000 + ++calls], isLatest: true }), { now: () => now, ttlMs: 1000 });
  assert.deepEqual(await v.get(), [2, 3000, 1056700001]);
  assert.deepEqual(await v.get(), [2, 3000, 1056700001]);
  assert.deepEqual(await v.get(true), [2, 3000, 1056700002]);
  now = 1001;
  assert.deepEqual(await v.get(), [2, 3000, 1056700003]);
  assert.equal(calls, 3);
});

test("reconnecting backs off: 3 s, doubling, at most 5 minutes; a 405 waits at least 30 s", () => {
  const none = () => 0;
  assert.equal(reconnectDelay(0, 428, none), 3_000);
  assert.equal(reconnectDelay(1, 428, none), 6_000);
  assert.equal(reconnectDelay(3, 428, none), 24_000);
  assert.equal(reconnectDelay(40, 428, none), 300_000);
  assert.equal(TOO_OLD, 405);
  assert.equal(reconnectDelay(0, 405, none), 30_000);
  assert.equal(reconnectDelay(2, 405, none), 120_000);
  assert.equal(reconnectDelay(40, 405, none), 300_000);
  // jitter adds up to a fifth, never past the cap
  assert.equal(reconnectDelay(0, 428, () => 1), 3_600);
  assert.equal(reconnectDelay(40, 428, () => 1), 300_000);
});
