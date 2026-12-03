// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Axxlabs Limited
//
// The device side of the protocol (SPEC §6.3–§6.6): QR pairing, the authenticated connection to the gateway,
// the end-to-end ratchet with the computer, the outbox and sync. The gateway only ever sees ciphertext.

import * as c from "./crypto";
import type { TopicMeta } from "./fold";
import type { Item, Photo, Store } from "./store";
import { type Place, places } from "./security";

// SPEC §10.2: a release build is "release N"; anything built from main is "hot-staging", both with the commit.
declare const __RELEASE__: string;
export const APP_RELEASE: number | null = typeof __RELEASE__ === "string" && /^\d+$/.test(__RELEASE__) ? Number(__RELEASE__) : null;
export const APP_VERSION = APP_RELEASE === null ? "hot-staging" : `release ${APP_RELEASE}`;
/** The releases back the app supports a computer (SPEC §10.2). */
export const RELEASE_WINDOW = 3;

/** A computer too far behind this app for it to promise everything works: it should update (SPEC §10.2). */
export function computerOutOfDate(app: number | null, computer: number | null): boolean {
  return app !== null && computer !== null && app - computer > RELEASE_WINDOW;
}
const LEGACY_ITEMS = new Set(["msg", "approval", "approval_state"]);
/** A chat item (kept, synced, drawn), not a control frame: the computer marks them (SPEC §6.5). */
export const isItem = (msg: { t?: unknown; item?: unknown; seq?: unknown; [k: string]: unknown }): boolean =>
  typeof msg.seq === "number" && (msg.item === true || LEGACY_ITEMS.has(String(msg.t)));
declare const __BUILD__: string;
const APP_BUILD = typeof __BUILD__ === "string" ? __BUILD__ : "dev";
const enc = new TextEncoder();

export interface PairData {
  v: number;
  gw: string;
  pin: string;
  fp: string;
  code: string;
  psk: string;
  name: string;
  home: string;
}

export interface Cert {
  v: 2;
  device: string;
  instance: string;
  tag: string;
  issued: number;
  expires: number;
  sig: string;
}

export interface Identity {
  v: 1;
  gw: string;
  pin: string;
  home: string;
  name: string;
  deviceName: string;
  keys: Record<"ikPriv" | "ikPub" | "kemSeed" | "kemPub" | "sigPriv" | "sigPub", string>;
  pushKey: string;
  cert: Cert;
  fp?: string; // the computer's fingerprint (base64url SHA-256 of IKc ‖ KEMc), from the pairing link
}

export interface Settings {
  historyDays?: number | null; // how long the computer keeps this person's history (null: forever), as it last said (SPEC §3.8.1)
  notifications: boolean;
  theme: string; // a colour theme id (themes.ts)
  appearance: "auto" | "light" | "dark";
  links?: "app" | "browser"; // where links in replies open in the installed app (links.ts); default "app"
  enterSends?: boolean; // Enter sends the message (Shift+Enter: a new line); default off: Enter is a new line
}

export const DEFAULT_SETTINGS: Settings = { notifications: false, theme: "saffron-hour", appearance: "auto" };

/** Days of messages kept on the device: 5, or 1 when the person keeps only a day of history (SPEC §7.5). */
export function cacheDays(settings: Settings): number {
  return settings.historyDays === 1 ? 1 : 5;
}

/** Drop cached items older than the device keeps (SPEC §7.5); approval cards are kept while they may be open. */
export function pruneCache(store: Store, settings: Settings): Promise<void> {
  // Cards may still be open, and a topic's latest `topic` item says what it is however old (SPEC §4.1).
  return store.prune(Math.floor(Date.now() / 1000) - cacheDays(settings) * 86400, (it) => it.t === "approval" || it.t === "topic");
}

export const HISTORY_CHOICES: [number | null, string][] = [
  [null, "Forever"],
  [365, "1 year"],
  [90, "3 months"],
  [30, "1 month"],
  [7, "1 week"],
  [1, "1 day"],
];

export function parsePairLink(hash: string): PairData {
  const m = /^#pair=([A-Za-z0-9_-]+)$/.exec(hash);
  if (!m) throw new Error("This isn't a pairing link.");
  const data = JSON.parse(new TextDecoder().decode(c.b64urlDecode(m[1]))) as PairData;
  if (data.v !== 1 || !data.code || !data.psk || !data.fp || !data.pin || typeof data.gw !== "string")
    throw new Error("This pairing link is incomplete.");
  // wss:// only; plain ws:// just for a gateway on this same machine, in development (SPEC §6.4).
  const url = new URL(data.gw);
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "wss:" && !(url.protocol === "ws:" && local)) throw new Error("This pairing link doesn't use a secure connection.");
  return data;
}

/** What people compare with `sha status` (SPEC §6.4): 16 base32 characters of the fingerprint, in groups of 4. */
export function shortFingerprint(fpB64url: string): string {
  const bytes = c.b64urlDecode(fpB64url);
  const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0, value = 0, out = "";
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5 && out.length < 16) {
      out += A[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    if (out.length >= 16) break;
  }
  return out.match(/.{4}/g)!.join(" ");
}

const proofContext = "sha-gateway-v1|";

/** The gateway proves it holds the pinned key by signing our nonce (SPEC §6.3). */
export function gatewayProved(pin: string, nonce: string, sig: unknown): boolean {
  return typeof sig === "string" && c.verify(c.b64d(pin, 32), enc.encode(proofContext + nonce), c.b64d(sig));
}

function certBody(cert: Cert): Uint8Array {
  // Same bytes as certs.cert_body() in Python: sorted keys, compact JSON.
  const fields = { device: cert.device, expires: cert.expires, instance: cert.instance, issued: cert.issued, tag: cert.tag, v: cert.v };
  return enc.encode("sha-cert-v2|" + JSON.stringify(fields));
}

export function certValid(cert: Cert, pin: string, now = Math.floor(Date.now() / 1000)): boolean {
  return cert.v === 2 && now < cert.expires && c.verify(c.b64d(pin, 32), certBody(cert), c.b64d(cert.sig));
}

function defaultDeviceName(): string {
  const ua = navigator.userAgent;
  const os = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android" : /Mac/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows" : "Linux";
  const browser = /Firefox\//.test(ua) ? "Firefox" : /Edg\//.test(ua) ? "Edge" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "browser";
  return `${os} · ${browser}`;
}

/** Pair this device using a QR link (SPEC §6.4). Resolves with the identity and the fresh ratchet. */
export function pair(data: PairData, deviceName = defaultDeviceName()): Promise<{ identity: Identity; ratchet: c.Ratchet }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(data.gw);
    let fin: ReturnType<typeof c.deviceFinish> | null = null;
    let keys: c.DeviceKeys | null = null;
    let proved = false;
    const nonce = c.b64e(c.randomBytes(32));
    const fail = (msg: string) => {
      ws.close();
      reject(new Error(msg));
    };
    const timer = setTimeout(() => fail("The computer didn't answer. Is sha running there?"), 30_000);
    ws.onerror = () => fail("Couldn't reach the gateway.");
    ws.onmessage = (ev) => {
      let f: any;
      try {
        f = JSON.parse(ev.data as string);
      } catch {
        return fail("The gateway sent something unexpected.");
      }
      try {
        if (f.t === "hello") {
          if (f.gateway !== data.pin) return fail("The gateway's key doesn't match the pairing link.");
          ws.send(JSON.stringify({ t: "pair_hello", code: data.code, nonce }));
        } else if (f.t === "ready") {
          if (!gatewayProved(data.pin, nonce, f.sig)) return fail("The gateway couldn't prove it holds the key in the pairing link.");
          proved = true;
        } else if (f.t === "notice") {
          return fail(f.code === "pair_unknown" ? "This pairing link has expired or was already used. Run `sha pair` again." : "Pairing was refused.");
        } else if (f.t === "pair" && !proved) {
          return fail("The gateway didn't prove its key before pairing.");
        } else if (f.t === "pair" && f.body?.t === "bundle") {
          keys = c.generateDeviceKeys();
          fin = c.deviceFinish(f.body, c.b64urlDecode(data.fp), c.b64urlDecode(data.psk), keys);
          ws.send(JSON.stringify({ t: "pair", body: { t: "finish", ...fin.message } }));
        } else if (f.t === "pair" && f.body?.t === "ok" && fin && keys) {
          c.deviceCheckComputer(fin.pk, c.b64d(f.body.mac, 32));
          const cert = JSON.parse(f.body.cert) as Cert;
          if (cert.device !== c.b64e(keys.sigPub) || !certValid(cert, data.pin)) return fail("The certificate doesn't check out.");
          const ratchet = c.Ratchet.initDevice(fin.pk.sk, c.sessionAd(keys.ikPub, fin.ikc), fin.ekc, keys.kemSeed, fin.kemc);
          const identity: Identity = {
            v: 1,
            gw: data.gw,
            pin: data.pin,
            home: data.home,
            name: data.name,
            deviceName,
            keys: {
              ikPriv: c.b64e(keys.ikPriv), ikPub: c.b64e(keys.ikPub), kemSeed: c.b64e(keys.kemSeed),
              kemPub: c.b64e(keys.kemPub), sigPriv: c.b64e(keys.sigPriv), sigPub: c.b64e(keys.sigPub),
            },
            pushKey: c.b64e(fin.pk.pushKey),
            cert,
            fp: data.fp,
          };
          clearTimeout(timer);
          ws.close();
          resolve({ identity, ratchet });
        } else if (f.t === "pair" && f.body?.t === "error") {
          return fail("The computer refused the pairing (wrong or tampered link).");
        }
      } catch (e) {
        fail(e instanceof c.CryptoError ? "The pairing didn't verify: the link may be wrong, or someone tampered with it." : String(e));
      }
    };
  });
}

/** A site the person's browser on the computer remembers (SPEC §3.4, Settings → Your browser). */
export interface BrowserSite {
  site: string;
}

/** A model the computer can run (SPEC §3.2, Settings → Model). */
export interface ModelChoice {
  id: string;
  name: string;
  note: string;
  ready: boolean;
}

/** The computer's `model` message, keeping only well-formed entries. */
export function modelChoices(raw: unknown): { current: string; choices: ModelChoice[] } {
  const m = (raw ?? {}) as { current?: unknown; choices?: unknown };
  const choices = Array.isArray(m.choices)
    ? m.choices
        .filter((c): c is ModelChoice => !!c && typeof c.id === "string" && typeof c.name === "string" && c.id.length <= 64)
        .map((c) => ({ id: c.id, name: c.name, note: typeof c.note === "string" ? c.note : "", ready: c.ready === true }))
    : [];
  return { current: typeof m.current === "string" ? m.current : "", choices };
}

/** One record of the task behind a message (SPEC §3.8, ⋯ → Show details): a model call, a tool, a check… */
export interface TraceEvent {
  ts: string;
  kind: string;
  [k: string]: unknown;
}

/** The computer's `trace` events, keeping only well-formed ones. */
export function traceEvents(raw: unknown): TraceEvent[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((e): e is TraceEvent => !!e && typeof e === "object" && typeof e.kind === "string" && typeof e.ts === "string");
}

/** The computer's live diagnostics (SPEC §7.4): each part only when the computer could read it. */
export interface Stats {
  cpu?: { load?: number; temp?: number };
  mem?: { used: number; total: number };
  gpu?: { load: number; temp: number; mem: number; mem_total: number };
}

const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** The computer's `stats`, keeping only numbers. */
export function stats(raw: unknown): Stats {
  const m = (raw ?? {}) as Record<string, Record<string, unknown> | undefined>;
  const out: Stats = {};
  const cpu = m.cpu ?? {};
  if (num(cpu.load) || num(cpu.temp)) out.cpu = { ...(num(cpu.load) ? { load: cpu.load } : {}), ...(num(cpu.temp) ? { temp: cpu.temp } : {}) };
  const mem = m.mem ?? {};
  if (num(mem.used) && num(mem.total) && mem.total > 0) out.mem = { used: mem.used, total: mem.total };
  const gpu = m.gpu ?? {};
  if (num(gpu.load) && num(gpu.temp) && num(gpu.mem) && num(gpu.mem_total)) out.gpu = { load: gpu.load, temp: gpu.temp, mem: gpu.mem, mem_total: gpu.mem_total };
  return out;
}

/** A transcript time ("2026-11-23T08:41:02+0000") as epoch milliseconds, or NaN. */
export function traceTime(ts: string): number {
  return Date.parse(ts.replace(/([+-]\d\d)(\d\d)$/, "$1:$2"));
}

/** The computer's `browser` list, keeping only well-formed entries. */
export function browserSites(raw: unknown): BrowserSite[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((s): s is BrowserSite => !!s && typeof s.site === "string" && s.site.length <= 255)
    .map((s) => ({ site: s.site }));
}

/** A topic whose message waits until the run in `behind` ends (SPEC §4.1 "One run per topic"). */
export interface Behind {
  topic: number;
  behind: number;
}

const behinds = (list: unknown): Behind[] =>
  Array.isArray(list) ? list.filter((w): w is Behind => typeof w?.topic === "number" && typeof w?.behind === "number") : [];

export interface Events {
  item(it: Item, live: boolean): void;
  typing(on: boolean, queued?: boolean, topic?: number, wake?: boolean): void; // queued: waiting while someone else's request runs; topic: where; wake: a topic woke up on its own
  status(s: { connected: boolean; computer: boolean }): void;
  history(items: Item[]): void;
  historyStart(start: number): void; // items before `start` were deleted on the computer
  historySettings(days: number | null): void;
  memories(items: { id: string; text: string }[], topics: { id: string; title: string; text: string; ts: number }[]): void;
  search?(id: number, topics: { topic: number; count: number }[]): void; // the topic filter's answer (SPEC §7.4)
  security?(items: Place[], openAny?: boolean): void; // Security: where cards went, the most trusted then most asked first (SPEC §5.7)
  topics(list: TopicMeta[]): void; // every topic's title and state, with each sync (SPEC §4.1)
  computerRelease?(release: number | null): void; // the computer's release, with each sync (SPEC §10.2)
  waiting?(list: Behind[]): void; // the topics whose message waits for another topic's run (SPEC §4.1)
  devices(items: { id: string; name: string; created: number; last_seen: number; this: boolean }[]): void;
  browser(sites: BrowserSite[]): void;
  connections(emails: string[], services?: Record<string, string[]>): void; // every connected account, what each was given (SPEC §3.4)
  model(m: { current: string; choices: ModelChoice[] }): void;
  trace(seq: number, events: TraceEvent[]): void;
  step(task: string, event: TraceEvent): void; // a request's record as it happens (SPEC §7.4 "Details")
  stats(s: Stats): void; // the computer's live diagnostics (SPEC §7.4 "Live diagnostics")
  seen?(topic: number, seq: number): void; // a topic was seen up to seq on one of the person's devices (SPEC §4.1)
  idle?(seconds: number): void; // how long checks wait for no one using sha (SPEC §3.4), as the computer says
  error(code: string): void;
  revoked(): void;
  report(msg: { t: "report_draft" | "report_sent"; id: string; text?: string; ok?: boolean; code?: string }): void;
}

/** The authenticated connection and the end-to-end session with the computer. */
export class Client {
  ws: WebSocket | null = null;
  connected = false;
  computer = false;
  vapid = "";
  last = 0;
  private retry = 1000;
  private stopped = false;
  private helloSent = false;
  private nonce = "";

  constructor(
    private store: Store,
    public identity: Identity,
    private ratchet: c.Ratchet,
    public settings: Settings,
    private on: Events,
  ) {}

  get dev(): string {
    return this.identity.keys.sigPub;
  }

  async start(): Promise<void> {
    this.last = (await this.store.get<number>("last")) ?? 0;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.ws?.close();
  }

  private connect(): void {
    if (this.stopped) return;
    const ws = new WebSocket(this.identity.gw);
    this.ws = ws;
    ws.onopen = () => (this.retry = 1000);
    ws.onclose = (ev) => {
      this.connected = this.computer = false;
      this.helloSent = false;
      this.on.status({ connected: false, computer: false });
      if (ev.code === 4403) return this.on.revoked();
      if (ev.code === 4409) return this.on.error("other_tab");
      if (!this.stopped) setTimeout(() => this.connect(), this.retry * (0.8 + Math.random() * 0.4));
      this.retry = Math.min(this.retry * 2, 60_000);
    };
    ws.onmessage = (ev) => void this.frame(ev.data as string);
  }

  private async frame(raw: string): Promise<void> {
    let f: any;
    try {
      f = JSON.parse(raw);
    } catch {
      return;
    }
    switch (f.t) {
      case "hello": {
        if (f.gateway !== this.identity.pin) {
          this.stopped = true;
          this.ws?.close();
          return this.on.error("pin");
        }
        this.vapid = f.vapid || "";
        this.nonce = c.b64e(c.randomBytes(32));
        const sig = c.sign(c.b64d(this.identity.keys.sigPriv, 32), enc.encode(`sha-device-v1|${f.nonce}|${this.dev}`));
        this.ws?.send(JSON.stringify({ t: "dev_auth", cert: this.identity.cert, sig: c.b64e(sig), nonce: this.nonce }));
        break;
      }
      case "ready":
        if (!gatewayProved(this.identity.pin, this.nonce, f.sig)) {
          // Something answers for the gateway's name without its key: don't talk to it (SPEC §6.3).
          this.stopped = true;
          this.ws?.close();
          return this.on.error("pin");
        }
        this.connected = true;
        await this.setComputer(!!f.online);
        break;
      case "computer":
        await this.setComputer(!!f.online);
        break;
      case "e2e":
        await this.receive(f.box);
        break;
      case "ping":
        this.ws?.send(JSON.stringify({ t: "pong" }));
        break;
    }
  }

  private async setComputer(online: boolean): Promise<void> {
    this.computer = online;
    this.on.status({ connected: this.connected, computer: online });
    if (!online) return;
    if (!this.helloSent) {
      this.helloSent = true;
      await this.send({ t: "hello", name: this.identity.deviceName, version: `${APP_VERSION} (${APP_BUILD})`, ...(await this.pushField()) });
    }
    await this.send({ t: "sync_request", after: this.last, ...(this.last === 0 ? { days: cacheDays(this.settings) } : {}) });
    for (const m of await this.store.outbox()) await this.send({ t: "say", text: m.text, cid: m.cid, ...(m.image ? { image: m.image } : {}), ...(m.topic ? { topic: m.topic } : {}) });
  }

  private async pushField(): Promise<{ push?: unknown }> {
    if (!this.settings.notifications || !("serviceWorker" in navigator)) return {};
    const reg = await navigator.serviceWorker.getRegistration();
    const sub = await reg?.pushManager.getSubscription();
    return sub ? { push: sub.toJSON() } : {};
  }

  /** Encrypt and send one message; the ratchet is saved before the box leaves (SPEC §6.8). */
  async send(message: object): Promise<boolean> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.connected) return false;
    const box = c.encryptJson(this.ratchet, message);
    await this.store.put("ratchet", this.ratchet.toJSON());
    this.ws.send(JSON.stringify({ t: "e2e", box }));
    return true;
  }

  private async receive(box: string): Promise<void> {
    let msg: { t: string; [k: string]: any };
    try {
      msg = c.decryptJson(this.ratchet, box);
    } catch {
      return; // not from our computer, or tampered: drop it
    }
    await this.store.put("ratchet", this.ratchet.toJSON());
    // Anything the computer numbered for the chat is an item, whatever its type: kept and drawn the same way live
    // as from a sync, so a new kind of item can't be dropped on one path only (seen: titles, before). The list is
    // for a computer from before the `item` mark.
    if (isItem(msg)) {
      const { item: _, ...it } = msg;
      await this.accept([it as unknown as Item], true);
      return;
    }
    switch (msg.t) {
      case "typing":
        this.on.typing(!!msg.on, msg.queued === true, typeof msg.topic === "number" ? msg.topic : 0, msg.wake === true);
        break;
      case "sync":
        if (typeof msg.start === "number") await this.dropBefore(msg.start);
        await this.accept((msg.items ?? []) as Item[], false);
        if (Array.isArray(msg.topics)) this.on.topics(msg.topics.filter((m: { topic?: unknown }) => typeof m?.topic === "number"));
        // Whether a reply is owed now: the `typing` messages sent while this device was offline never came.
        if (typeof msg.working === "boolean") this.on.typing(msg.working);
        if (Array.isArray(msg.waiting)) this.on.waiting?.(behinds(msg.waiting));
        this.on.computerRelease?.(typeof msg.release === "number" ? msg.release : null);
        // A new device's days come in pages (SPEC §6.6): ask for the one before the oldest item until the window is full.
        if (msg.more === true) {
          const seqs = ((msg.items ?? []) as Item[]).map((it) => it.seq).filter((s) => typeof s === "number");
          if (seqs.length) await this.send({ t: "sync_request", after: 0, days: cacheDays(this.settings), before: Math.min(...seqs) });
        }
        break;
      case "waiting":
        this.on.waiting?.(behinds(msg.topics));
        break;
      case "history_start":
        if (typeof msg.start === "number") await this.dropBefore(msg.start);
        break;
      case "history_settings": {
        const days = typeof msg.days === "number" ? msg.days : null;
        this.settings = { ...this.settings, historyDays: days };
        await this.store.put("settings", this.settings);
        await pruneCache(this.store, this.settings);
        this.on.historySettings(days);
        break;
      }
      case "history":
        this.on.history((msg.items ?? []) as Item[]);
        break;
      case "memories":
        this.on.memories(msg.items ?? [], Array.isArray(msg.topics) ? msg.topics : []);
        break;
      case "search":
        if (typeof msg.id === "number" && Array.isArray(msg.topics)) {
          const found = (msg.topics as unknown[]).filter((x): x is { topic: number; count: number } => !!x && typeof (x as { topic?: unknown }).topic === "number" && typeof (x as { count?: unknown }).count === "number");
          this.on.search?.(msg.id, found);
        }
        break;
      case "security":
        this.on.security?.(places(msg.items), typeof msg.open_any === "boolean" ? msg.open_any : undefined);
        break;
      case "devices":
        this.on.devices(msg.items ?? []);
        break;
      case "browser":
        this.on.browser(browserSites(msg.sites));
        break;
      case "connections":
        {
          const list = Array.isArray(msg.emails) ? msg.emails.filter((e): e is string => typeof e === "string") : [];
          const given: Record<string, string[]> = {};
          for (const a of Array.isArray(msg.accounts) ? msg.accounts : []) {
            if (a && typeof a.email === "string" && Array.isArray(a.services)) given[a.email] = a.services.filter((x: unknown) => typeof x === "string");
          }
          this.on.connections(list.length ? list : typeof msg.email === "string" && msg.email ? [msg.email] : [], given);
        }
        break;
      case "model":
        this.on.model(modelChoices(msg));
        break;
      case "seen":
        if (typeof msg.topic === "number" && typeof msg.seq === "number") this.on.seen?.(msg.topic, msg.seq);
        break;
      case "topic_idle":
        if (typeof msg.idle_after === "number" && msg.idle_after > 0) this.on.idle?.(msg.idle_after);
        break;
      case "trace":
        if (typeof msg.seq === "number") this.on.trace(msg.seq, traceEvents(msg.events));
        break;
      case "step": {
        const [event] = traceEvents([msg.event]);
        if (typeof msg.task === "string" && msg.task && event) this.on.step(msg.task, event);
        break;
      }
      case "stats":
        this.on.stats(stats(msg));
        break;
      case "cert":
        if (msg.cert && certValid(msg.cert, this.identity.pin) && msg.cert.device === this.dev) {
          this.identity = { ...this.identity, cert: msg.cert };
          await this.store.put("identity", this.identity);
        }
        break;
      case "report_draft":
      case "report_sent":
        this.on.report(msg as never);
        break;
      case "error":
        this.on.error(String(msg.code));
        break;
    }
  }

  /** History before `start` is gone from the computer (its length, or Clear history): delete it here too. */
  private async dropBefore(start: number): Promise<void> {
    await this.store.dropBefore(start);
    this.on.historyStart(start);
  }

  private async accept(items: Item[], live: boolean): Promise<void> {
    const fresh = items.filter((it) => typeof it.seq === "number" && it.seq > 0);
    await this.store.putItems(fresh);
    for (const it of fresh) if (it.t === "topic" && it.state === "deleted" && typeof it.topic === "number") await this.store.dropTopic(it.topic);
    for (const it of fresh) {
      if (it.t === "msg" && it.role === "me" && typeof it.cid === "string") await this.store.unqueue(it.cid);
      if (it.seq > this.last) this.last = it.seq;
      this.on.item(it, live);
    }
    await this.store.put("last", this.last);
  }

  /** A message, in topic `topic` (the one open), or starting a new topic (0) (SPEC §4.1 "Routing"). */
  async say(text: string, image?: Photo, topic = 0): Promise<string> {
    const cid = c.b64e(c.randomBytes(9)).replace(/[+/=]/g, "x");
    await this.store.queue({ cid, text, ts: Math.floor(Date.now() / 1000), ...(image ? { image } : {}), ...(topic ? { topic } : {}) });
    if (this.computer) await this.send({ t: "say", text, cid, ...(image ? { image } : {}), ...(topic ? { topic } : {}) });
    return cid;
  }
}
