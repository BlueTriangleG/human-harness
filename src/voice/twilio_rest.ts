// Twilio 的 REST（#0133）：号码的来电网址、打出去、查一通电话的状态、改一通正在打的电话。
// 凭证每次现读角色给的 env 文件（account_sid、auth_token、picked_number，可选 fallback_url），不进日志、不进命令行参数。
// 号码的 SID 不写死：按 picked_number 现查，查到了记住。
// 每个调用最多等 8 秒（review0133 ③：一次挂住会把后面改 VoiceUrl 的都堵住）；报错正文里的号码只留后三位（⑩）。
import { readFileSync } from "node:fs";

/** apiKeySid、apiKeySecret：可选（#0147，AU1 只发 API key）；两个都有，REST 的 Basic 用它们，否则用 accountSid:authToken。签名校验永远用 authToken */
export interface TwilioCreds { accountSid: string; authToken: string; number: string; fallbackUrl: string; apiKeySid?: string; apiKeySecret?: string }

export function readCreds(file: string): TwilioCreds {
  const kv: Record<string, string> = {};
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const m = /^\s*([A-Za-z_][\w]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (m) kv[m[1]!.toLowerCase()] = m[2]!.replace(/^(["'])(.*)\1$/, "$2");
  }
  const accountSid = kv.account_sid ?? "", authToken = kv.auth_token ?? "", number = kv.picked_number ?? kv.number ?? "";
  if (!accountSid || !authToken || !number) throw new Error("twilio: the env file needs account_sid, auth_token and picked_number");
  const apiKeySid = kv.api_key_sid ?? "", apiKeySecret = kv.api_key_secret ?? "";
  return { accountSid, authToken, number, fallbackUrl: kv.fallback_url ?? "", ...(apiKeySid && apiKeySecret ? { apiKeySid, apiKeySecret } : {}) };
}

/** 不配 api_base 就是 US1，老行为 */
export const DEFAULT_API_BASE = "https://api.twilio.com";

/** env 文件里可选的 api_base（#0147：换区，如 https://api.sydney.au1.twilio.com）；没有或空就是默认；末尾的斜杠去掉 */
export function readApiBase(file: string): string {
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const m = /^\s*api_base\s*=\s*(.*?)\s*$/i.exec(line);
    const v = m?.[1]?.replace(/^(["'])(.*)\1$/, "$2").replace(/\/+$/, "");
    if (v) return v;
  }
  return DEFAULT_API_BASE;
}

/** 一通电话的状态（Twilio 的词） */
export type CallStatus = "queued" | "initiated" | "ringing" | "in-progress" | "completed" | "busy" | "no-answer" | "failed" | "canceled";

export interface TwilioApi {
  creds(): TwilioCreds;
  /** 号码的 SID；Twilio 上没有这个号（还没买好）是 null */
  numberSid(): Promise<string | null>;
  /** 号码来电时去要 TwiML 的网址，和它打不通时的兜底 */
  setVoiceUrl(url: string, fallback: string): Promise<void>;
  /** fallback：接起来以后 url 打不通时 Twilio 去要的 TwiML（⑧） */
  dial(o: { to: string; url: string; fallback: string; timeout: number; timeLimit: number }): Promise<string>;
  status(callSid: string): Promise<CallStatus>;
  /** 正在打的电话换成这段 TwiML（说一句再挂） */
  redirect(callSid: string, twiml: string): Promise<void>;
}

export type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal }) => Promise<{ status: number; text(): Promise<string> }>;

/** 一个调用最多等多久 */
export const REST_TIMEOUT_MS = 8_000;
/** 报错正文里的号码（Twilio 常把 To/From 原样回显）只留后三位 */
export const maskNumbers = (s: string): string => s.replace(/\+\d{6,15}/g, (m) => `+…${m.slice(-3)}`);

export function twilioApi(envFile: string, o: { fetch?: Fetch; base?: string; timeoutMs?: number } = {}): TwilioApi {
  const fetchFn: Fetch = o.fetch ?? ((url, init) => fetch(url, init));
    let sid: { number: string; sid: string } | null = null;
  const creds = () => readCreds(envFile);
  async function call(method: "GET" | "POST", path: string, form?: Record<string, string>): Promise<Record<string, unknown>> {
    const c = creds();
    const base = o.base ?? readApiBase(envFile);
    const r = await fetchFn(`${base}/2010-04-01/Accounts/${encodeURIComponent(c.accountSid)}${path}`, {
      method,
      headers: { authorization: `Basic ${Buffer.from(c.apiKeySid && c.apiKeySecret ? `${c.apiKeySid}:${c.apiKeySecret}` : `${c.accountSid}:${c.authToken}`).toString("base64")}`, ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}) },
      ...(form ? { body: new URLSearchParams(form).toString() } : {}),
      signal: AbortSignal.timeout(o.timeoutMs ?? REST_TIMEOUT_MS),
    }).catch((e: unknown) => { throw new Error(`twilio ${method} ${path.split("?")[0]}: ${maskNumbers(String(e)).slice(0, 200)}`); });
    const text = await r.text();
    if (r.status < 200 || r.status >= 300) throw new Error(`twilio ${method} ${path.split("?")[0]}: ${r.status} ${maskNumbers(text).slice(0, 200)}`);
    return text ? JSON.parse(text) as Record<string, unknown> : {};
  }
  const numberSid = async (): Promise<string | null> => {
    const number = creds().number;
    if (sid?.number === number) return sid.sid;
    const r = await call("GET", `/IncomingPhoneNumbers.json?PhoneNumber=${encodeURIComponent(number)}`);
    const found = (r.incoming_phone_numbers as Array<{ sid?: string; phone_number?: string }> | undefined ?? []).find((n) => n.phone_number === number);
    if (!found?.sid) return null;
    sid = { number, sid: found.sid };
    return found.sid;
  };
  return {
    creds,
    numberSid,
    setVoiceUrl: async (url, fallback) => {
      const s = await numberSid();
      if (!s) throw new Error("twilio: the number is not on the account");
      await call("POST", `/IncomingPhoneNumbers/${s}.json`, { VoiceUrl: url, VoiceMethod: "POST", ...(fallback ? { VoiceFallbackUrl: fallback, VoiceFallbackMethod: "POST" } : {}) });
    },
    dial: async ({ to, url, fallback, timeout, timeLimit }) => {
      const r = await call("POST", "/Calls.json", { To: to, From: creds().number, Url: url, Method: "POST", FallbackUrl: fallback, FallbackMethod: "POST", Timeout: String(timeout), TimeLimit: String(timeLimit) });
      if (typeof r.sid !== "string") throw new Error("twilio: no call sid");
      return r.sid;
    },
    status: async (callSid) => String((await call("GET", `/Calls/${encodeURIComponent(callSid)}.json`)).status ?? "") as CallStatus,
    redirect: async (callSid, twiml) => { await call("POST", `/Calls/${encodeURIComponent(callSid)}.json`, { Twiml: twiml }); },
  };
}
