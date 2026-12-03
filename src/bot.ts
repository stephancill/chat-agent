import { DurableObject } from "cloudflare:workers";
import { HELP_TEXT, parseCommand, type Command } from "./commands";
import { ask, withSources, type ContextLine } from "./llm";
import { isAddressed, stripMention } from "./mentions";
import { ERR, RequestError, type Frame, type Message, type User } from "./protocol";
import { redact, redactDeep } from "./redact";
import { challengeResponse, freshTimestamp, sameServer, verifySignature } from "./webhook";

export interface Env {
  APRON_BOT: DurableObjectNamespace<ApronBot>;
  APRON_URL: string; // wss://server.apron.chat/
  APRON_TOKEN: string; // secret
  OPENROUTER_API_KEY: string; // secret
  ADMIN_TOKEN?: string; // secret; enables /admin/*
  MODEL?: string;
  OWNER_IDS?: string; // comma-separated; default: derived from bot_<owner>
  KEEPALIVE?: string; // "true": stay connected instead of sleeping when idle
  IDLE_SECONDS?: string; // how long to stay connected after activity (default 30 with a webhook, else 180)
  WEBHOOK_URL?: string; // this Worker's public /apron URL; registered as the bot's webhook on each connection
}

const AGENT = "chat-agent/0.1";
const PING = '{"method":"ping"}';
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_PENDING = 6; // the demo closes a socket with > 8 unprocessed frames
const STALE_MS = 140_000;
const CATCHUP_MAX_AGE_MS = 15 * 60_000;
const MAX_CONCURRENT_JOBS = 2;
const MAX_QUEUE = 20;
const MAX_REPLY_CHARS = 8_000;
const USER_HOURLY_LIMIT = 30;
const DENY_NOTICE_EVERY_MS = 6 * 3600_000;
const REMEMBER_IDS = 1000;

interface Persisted {
  checkpoint?: string;
  allow?: string[];
  everyone?: boolean;
  sent?: string[];
  handled?: string[];
  denyNoticed?: Record<string, number>;
  paused?: boolean;
  halted?: string | null;
  costUsd?: number;
  answered?: number;
  webhook?: {
    url: string;
    endpointId?: string;
    state?: string;
    reason?: string;
  };
  signatureKeys?: string[]; // server.push.webhook.signature_keys, newest first
  keysRefreshedAt?: number;
}

type Job = { msg: Message; decided?: "ask" | "connected" };
type Decision =
  | { kind: "reply"; text: string; key: string }
  | { kind: "ask" }
  | { kind: "connected" } // needs the connection, such as join/leave
  | { kind: "ignore" };

type Pending = { resolve: (v: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> };

export class ApronBot extends DurableObject<Env> {
  private ws: WebSocket | null = null;
  private connecting = false;
  private me: User | null = null;
  private pending = new Map<string, Pending>();
  private outbox: (() => void)[] = [];
  private counter = 0;
  private lastFrameAt = 0;
  private attempts = 0;
  private historyLock: Promise<unknown> = Promise.resolve();
  private rooms = new Map<string, string | undefined>();
  private jobs: Job[] = [];
  private running = 0;
  private userHits = new Map<string, number[]>();
  private state: Persisted = {};
  private sent = new Set<string>();
  private handled = new Set<string>();
  private loaded: Promise<void>;
  private log: string[] = [];
  private lingerUntil = 0;
  private lastPingAt = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.loaded = ctx.blockConcurrencyWhile(async () => {
      this.state = (await ctx.storage.get<Persisted>("state")) ?? {};
      this.log = (await ctx.storage.get<string[]>("log")) ?? [];
      this.sent = new Set(this.state.sent ?? []);
      this.handled = new Set(this.state.handled ?? []);
    });
  }

  // ---------- persistence ----------

  private async save(): Promise<void> {
    this.state.sent = [...this.sent].slice(-REMEMBER_IDS);
    this.state.handled = [...this.handled].slice(-REMEMBER_IDS);
    this.sent = new Set(this.state.sent);
    this.handled = new Set(this.state.handled);
    await this.ctx.storage.put("state", this.state);
  }

  private note(line: string): void {
    const entry = `${new Date().toISOString()} ${redact(line, this.secrets())}`;
    console.log(entry);
    this.log.push(entry);
    if (this.log.length > 100) this.log.shift();
    this.ctx.storage.put("log", this.log).catch(() => {});
  }

  private secrets(): string[] {
    return [this.env.APRON_TOKEN, this.env.OPENROUTER_API_KEY, this.env.ADMIN_TOKEN ?? ""];
  }

  private owners(botId = this.me?.user_id): Set<string> {
    const ids = (this.env.OWNER_IDS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (ids.length === 0 && botId?.startsWith("bot_")) ids.push(botId.slice(4));
    return new Set(ids);
  }

  // ---------- lifecycle ----------
  //
  // An outbound WebSocket keeps the Durable Object awake (and billed), so by
  // default the bot sleeps: it connects when woken (a webhook call with work,
  // a signing-key refresh, an admin call), catches up from its checkpoint,
  // answers, stays connected while people are talking to it, then closes the
  // socket and lets its alarm lapse. KEEPALIVE=true keeps it connected.

  private keepAlive(): boolean {
    return /^(1|true|yes)$/i.test(this.env.KEEPALIVE ?? "");
  }

  private idleMs(): number {
    const n = Number(this.env.IDLE_SECONDS);
    const fallback = this.env.WEBHOOK_URL ? 30 : 180;
    return (Number.isFinite(n) && n >= 0 && this.env.IDLE_SECONDS ? n : fallback) * 1000;
  }

  /** Stay connected at least `ms` from now. */
  private linger(ms: number): void {
    this.lingerUntil = Math.max(this.lingerUntil, Date.now() + ms);
  }

  private busy(): boolean {
    return this.running > 0 || this.jobs.length > 0 || this.connecting;
  }

  /**
   * Wakes the bot. `refresh` (re-reading the server's signing keys) only
   * connects, catches up and goes back to sleep;
   * `webhook` and `admin` also stay connected for IDLE_SECONDS.
   */
  async wake(reason: "refresh" | "webhook" | "admin"): Promise<void> {
    await this.loaded;
    if (this.state.paused || this.state.halted) return;
    if (reason !== "refresh") {
      this.linger(this.idleMs());
      this.note(`woken (${reason})`);
    }
    if (this.ws && !this.connecting) {
      // Already connected: nothing to do; a webhook call catches up itself when behind.
    } else if (!this.connecting) {
      try {
        await this.openSocket();
      } catch (e) {
        this.note(`connect failed (${reason}): ${(e as Error).message}`);
        this.dropSocket();
        if (this.wantsConnection()) await this.scheduleReconnect();
        return;
      }
    }
    await this.settle();
  }

  /** Whether the bot should be connected right now. */
  private wantsConnection(): boolean {
    if (this.state.paused || this.state.halted) return false;
    return this.keepAlive() || this.busy() || Date.now() < this.lingerUntil;
  }

  /** The next alarm: the next ping, or the end of the idle period if sooner. */
  private async tick(): Promise<void> {
    let at = Date.now() + 45_000;
    if (!this.keepAlive() && !this.busy() && this.lingerUntil > Date.now()) at = Math.min(at, this.lingerUntil + 1_000);
    await this.ctx.storage.setAlarm(at);
  }

  /** Closes the socket if nothing needs it, else keeps the ping alarm going. */
  private async settle(): Promise<void> {
    if (!this.ws) return;
    if (this.wantsConnection()) {
      await this.tick();
      return;
    }
    this.note("idle; disconnecting");
    try {
      this.ws.close(1000, "idle");
    } catch {}
    this.dropSocket();
    await this.ctx.storage.deleteAlarm();
  }

  async alarm(): Promise<void> {
    await this.loaded;
    if (this.state.paused || this.state.halted) return;
    if (this.ws) {
      if (Date.now() - this.lastFrameAt > STALE_MS) {
        this.note("connection stale");
        try {
          this.ws.close(1000, "stale");
        } catch {}
        this.dropSocket();
      } else if (this.wantsConnection()) {
        // Ping on the 45s cadence; an earlier idle-check alarm just reschedules.
        if (Date.now() - this.lastPingAt >= 40_000) {
          try {
            this.ws.send(PING);
            this.lastPingAt = Date.now();
          } catch {}
        }
        await this.tick();
        return;
      } else {
        await this.settle();
        return;
      }
    }
    // Not connected: a reconnect after a drop or failure, if still wanted.
    if (!this.wantsConnection() || this.connecting) return;
    try {
      await this.openSocket();
    } catch (e) {
      this.note(`connect failed: ${(e as Error).message}`);
      this.dropSocket();
      await this.scheduleReconnect();
      return;
    }
    await this.settle();
  }

  private async scheduleReconnect(minSeconds = 0): Promise<void> {
    const delay = Math.max(minSeconds, Math.min(300, 5 * 2 ** this.attempts));
    this.attempts++;
    this.note(`reconnecting in ${delay}s`);
    await this.ctx.storage.setAlarm(Date.now() + delay * 1000);
  }

  private async openSocket(): Promise<void> {
    this.connecting = true;
    try {
      const url = this.env.APRON_URL.replace(/^ws(s?):/, "http$1:");
      const res = await fetch(url, { headers: { Upgrade: "websocket" } });
      const ws = res.webSocket;
      if (!ws) {
        const detail = (await res.text().catch(() => "")).slice(0, 200);
        throw new Error(`server did not accept the WebSocket (HTTP ${res.status}${detail ? `: ${detail}` : ""})`);
      }
      ws.accept();
      this.ws = ws;
      this.lastFrameAt = Date.now();
      ws.addEventListener("message", (event) => {
        this.lastFrameAt = Date.now();
        if (typeof event.data !== "string") return;
        let frame: Frame;
        try {
          frame = JSON.parse(event.data);
        } catch {
          return;
        }
        this.onFrame(frame).catch((e) => this.note(`frame handler error: ${(e as Error).stack ?? e}`));
      });
      ws.addEventListener("close", (event) => {
        if (this.ws !== ws) return;
        this.onClose(event.code, event.reason).catch(() => {});
      });
      ws.addEventListener("error", () => {
        if (this.ws !== ws) return;
        this.onClose(1006, "error").catch(() => {});
      });

      // auth is a barrier, so it can go before `server` arrives.
      const auth = await this.request("auth", { scheme: "token", token: this.env.APRON_TOKEN, agent: AGENT });
      if (!auth?.you) throw new Error("auth returned no identity");
      this.me = auth.you;
      this.attempts = 0;
      ws.send(PING);
      this.lastPingAt = Date.now();

      const listing = await this.request("room_list", { filter: "joined" });
      for (const room of listing?.joined ?? []) this.rooms.set(room.room_id, room.title);
      await this.registerWebhook();
      await this.catchUp();
    } catch (e) {
      if (e instanceof RequestError && e.code === ERR.denied) await this.halt(`auth denied: ${e.message}`);
      throw e;
    } finally {
      this.connecting = false;
    }
  }

  /**
   * Registers this Worker's /apron URL as the bot's webhook (protocol §4.9.4).
   * Registering again keeps the endpoint_id and returns the state, and a
   * webhook that is verifying or failing gets a new verification. The
   * endpoint_id is saved at once: the verification can arrive right after.
   */
  private async registerWebhook(): Promise<void> {
    const url = this.env.WEBHOOK_URL;
    if (!url) return;
    try {
      const res = await this.request("push_register", { kind: "webhook", url, triggers: ["mentions", "replies"], mode: "full" });
      const previous = this.state.webhook;
      this.state.webhook = { url, endpointId: res?.endpoint_id ?? (previous?.url === url ? previous.endpointId : undefined), state: res?.state, reason: res?.reason };
      await this.save();
      if (res?.state !== "on") this.note(`webhook ${res?.state}${res?.reason ? `: ${res.reason}` : ""}`);
    } catch (e) {
      this.note(`webhook registration failed: ${(e as Error).message}`);
    }
  }

  private dropSocket(): void {
    this.ws = null;
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error("connection closed"));
    }
    this.pending.clear();
    this.outbox = [];
  }

  private async onClose(code: number, reason: string): Promise<void> {
    this.note(`connection closed ${code} ${reason}`);
    this.dropSocket();
    // Account changes (token replaced, removed, signed out) are terminal: wait for a human.
    if (code === 1008 && /replaced|removed|signed out|authentication/i.test(reason)) {
      await this.halt(`closed ${code}: ${reason}`);
      return;
    }
    if (this.wantsConnection()) await this.scheduleReconnect(code === 1013 ? 60 : 0);
  }

  private async halt(reason: string): Promise<void> {
    this.note(`halted: ${reason}`);
    this.state.halted = reason;
    await this.save();
    await this.ctx.storage.deleteAlarm();
    try {
      this.ws?.close(1000, "halted");
    } catch {}
    this.dropSocket();
  }

  // ---------- wire ----------

  private send(frame: Frame): void {
    if (!this.ws) throw new Error("not connected");
    // Censor at the lowest layer, except the auth frame, which must carry the token.
    const out = frame.method === "auth" ? frame : redactDeep(frame, this.secrets());
    this.ws.send(JSON.stringify(out));
  }

  private request(method: string, params: unknown, id = `${method}-${Date.now().toString(36)}-${++this.counter}`): Promise<any> {
    return new Promise((resolve, reject) => {
      const go = () => {
        if (!this.ws) return reject(new Error("not connected"));
        const timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`${method} timed out`));
          this.pump();
        }, REQUEST_TIMEOUT_MS);
        this.pending.set(id, { resolve, reject, timer });
        try {
          this.send({ id, method, params });
        } catch (e) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(e as Error);
        }
      };
      if (this.pending.size < MAX_PENDING) go();
      else this.outbox.push(go);
    });
  }

  private pump(): void {
    while (this.outbox.length && this.pending.size < MAX_PENDING) this.outbox.shift()!();
  }

  private notify(method: string, params: unknown): void {
    try {
      this.send({ method, params });
    } catch {}
  }

  /** One history request at a time per connection; retries retry_after once or twice. */
  private history(params: Record<string, unknown>): Promise<any> {
    const run = async () => {
      for (let i = 0; ; i++) {
        try {
          return await this.request("history", params);
        } catch (e) {
          if (e instanceof RequestError && e.code === ERR.retryAfter && i < 2) {
            await sleep(Math.min(10, e.data?.retry_after ?? 1) * 1000);
            continue;
          }
          throw e;
        }
      }
    };
    const next = this.historyLock.then(run, run);
    this.historyLock = next.catch(() => {});
    return next;
  }

  private async onFrame(frame: Frame): Promise<void> {
    if (frame.id !== undefined && (frame.result !== undefined || frame.error !== undefined)) {
      const p = this.pending.get(frame.id);
      if (!p) return;
      clearTimeout(p.timer);
      this.pending.delete(frame.id);
      if (frame.error) p.reject(new RequestError(frame.error.code, frame.error.message, frame.error.data));
      else p.resolve(frame.result);
      this.pump();
      return;
    }
    if (frame.error && frame.id === undefined) {
      this.note(`server error ${frame.error.code}: ${frame.error.message}`);
      return; // a close follows if it is fatal
    }
    switch (frame.method) {
      case "server": {
        const keys = frame.params?.push?.webhook?.signature_keys;
        if (Array.isArray(keys) && keys.every((k) => typeof k === "string")) {
          this.state.signatureKeys = keys;
          this.state.keysRefreshedAt = Date.now();
        }
        break;
      }
      case "message":
        await this.onMessage(frame.params as Message, true);
        break;
      case "room_update": {
        const p = frame.params ?? {};
        for (const r of [...(p.joined ?? []), ...(p.updated ?? [])]) if (r?.room_id) this.rooms.set(r.room_id, r.title);
        for (const r of p.left ?? []) this.rooms.delete(r.room_id);
        for (const m of p.memberships ?? []) this.advance(m.log_id);
        break;
      }
      case "reactions":
        this.advance(frame.params?.log_id);
        break;
      case "user":
        if (frame.params?.you) this.me = { ...this.me!, ...frame.params.you };
        break;
      default:
        break; // ping/pong, activity, status, and unknown notifications
    }
  }

  private advance(logId: string | undefined): void {
    if (!logId || !/^\d+$/.test(logId)) return;
    if (!this.state.checkpoint || Number(logId) > Number(this.state.checkpoint)) this.state.checkpoint = logId;
  }

  // ---------- catch-up ----------

  private async catchUp(): Promise<void> {
    if (!this.state.checkpoint) {
      // First run: start from now, answer nothing old.
      const head = await this.history({ limit: 1 });
      this.state.checkpoint = head?.latest_log_id ?? String(Date.now());
      await this.save();
      return;
    }
    let after = Number(this.state.checkpoint) + 1;
    for (let page = 0; page < 10; page++) {
      const res = await this.history({ after: String(after), limit: 50 });
      for (const msg of res?.messages ?? []) await this.onMessage(msg, false);
      for (const r of res?.rooms ?? []) if (r?.room_id && this.rooms.has(r.room_id)) this.rooms.set(r.room_id, r.title);
      if (res?.last_log_id) this.advance(res.last_log_id);
      if (!res?.more || !res?.last_log_id) break;
      after = Number(res.last_log_id) + 1;
    }
    await this.save();
  }

  // ---------- messages ----------

  private async onMessage(msg: Message, live: boolean): Promise<void> {
    if (!msg?.message_id || !this.me) return; // transient notices
    this.advance(msg.log_id);
    const botId = this.me.user_id;
    if (msg.from?.user_id === botId) {
      this.sent.add(msg.message_id);
      return;
    }
    if (msg.log_id && msg.log_id !== msg.message_id) return save(this); // an edit, not a new message
    if (!isAddressed(msg, botId, this.sent)) return save(this);
    if (this.handled.has(msg.message_id)) return;
    this.handled.add(msg.message_id);
    if (!live && Date.now() - Number(msg.message_id) > CATCHUP_MAX_AGE_MS) return save(this);
    await this.save();

    if (this.jobs.length >= MAX_QUEUE) {
      this.note(`queue full; dropping ${msg.message_id}`);
      return;
    }
    // Acknowledge right away on a live mention.
    if (live && this.isAuthorized(msg.from.user_id)) {
      this.request("reactions", { message_id: msg.message_id, emojis: ["👀"] }).catch(() => {});
    }
    this.linger(this.idleMs());
    this.jobs.push({ msg });
    this.drain();

    function save(self: ApronBot) {
      // Persist the checkpoint for every message; cheap on SQLite storage.
      return self.ctx.storage.put("state", self.state);
    }
  }

  private isAuthorized(userId: string, botId = this.me?.user_id): boolean {
    return this.owners(botId).has(userId) || !!this.state.everyone || (this.state.allow ?? []).includes(userId);
  }

  private drain(): void {
    while (this.running < MAX_CONCURRENT_JOBS && this.jobs.length) {
      const job = this.jobs.shift()!;
      const msg = job.msg;
      this.running++;
      this.ctx.waitUntil(
        this.handle(job)
          .catch((e) => this.note(`job ${msg.message_id} failed: ${(e as Error).stack ?? e}`))
          .finally(() => {
            this.running--;
            this.drain();
            this.linger(this.idleMs());
            this.settle().catch(() => {});
          }),
      );
    }
  }

  private async reply(to: Message, text: string, key: string): Promise<void> {
    // A deterministic id makes a retry of the same reply a no-op on the server.
    const { id, params } = this.replyFrame(to, text, key) as { id: string; params: unknown };
    for (let i = 0; ; i++) {
      try {
        const res = await this.request("message", params, id);
        if (res?.message_id) {
          this.sent.add(res.message_id);
          await this.save();
        }
        return;
      } catch (e) {
        const wait = e instanceof RequestError && e.code === ERR.retryAfter ? (e.data?.retry_after ?? 5) : 3;
        if (i >= 2 || (e instanceof RequestError && e.code !== ERR.retryAfter)) throw e;
        await sleep(Math.min(30, wait) * 1000);
      }
    }
  }

  /**
   * The quick part of answering a message: an owner command, the allowlist,
   * and the hourly quota. Needs no connection, so a webhook call can answer
   * it in its response.
   */
  private async decide(msg: Message, botId: string): Promise<Decision> {
    const from = msg.from.user_id;
    const owner = this.owners(botId).has(from);
    const text = stripMention(msg.body?.text ?? "", botId);
    const mentions = (msg.body?.mentions ?? []).filter((id) => id !== botId);

    const command = parseCommand(text, mentions);
    if (command) {
      if (owner) {
        if (command.kind === "join" || command.kind === "leave") return { kind: "connected" };
        return { kind: "reply", text: await this.runCommand(command, msg), key: "cmd" };
      }
      if (this.isAuthorized(from, botId)) return { kind: "reply", text: "Only my owner can do that.", key: "cmd" };
    }

    if (!this.isAuthorized(from, botId)) {
      const last = this.state.denyNoticed?.[from] ?? 0;
      if (Date.now() - last < DENY_NOTICE_EVERY_MS) return { kind: "ignore" };
      this.state.denyNoticed = { ...(this.state.denyNoticed ?? {}), [from]: Date.now() };
      await this.save();
      const ownerList = [...this.owners(botId)].map((o) => `@${o}`).join(", ");
      return { kind: "reply", text: `Sorry, I only answer people on my allowlist.${ownerList ? ` Ask ${ownerList} to add you.` : ""}`, key: "deny" };
    }

    if (!owner && !this.takeQuota(from)) {
      return { kind: "reply", text: "You've hit my hourly question limit; try again later.", key: "limit" };
    }
    return { kind: "ask" };
  }

  private async handle(job: Job): Promise<void> {
    const msg = job.msg;
    const me = this.me!;
    const from = msg.from.user_id;
    const text = stripMention(msg.body?.text ?? "", me.user_id);
    let kind: Decision["kind"] = job.decided ?? "ask";
    if (!job.decided) {
      const decision = await this.decide(msg, me.user_id);
      if (decision.kind === "reply") return this.reply(msg, decision.text, decision.key);
      kind = decision.kind;
    }
    if (kind === "ignore") return;
    if (kind === "connected") {
      const command = parseCommand(text, (msg.body?.mentions ?? []).filter((id) => id !== me.user_id));
      if (command) return this.reply(msg, await this.runCommand(command, msg), "cmd");
      return;
    }

    const stopTyping = this.typing(msg.room_id);
    try {
      const context = await this.contextFor(msg);
      const answer = await ask({
        apiKey: this.env.OPENROUTER_API_KEY,
        model: this.env.MODEL || "anthropic/claude-sonnet-5.5",
        botName: me.name || me.user_id,
        question: text,
        asker: who(msg.from),
        roomTitle: msg.room_id ? this.rooms.get(msg.room_id) : undefined,
        context,
      });
      this.state.costUsd = (this.state.costUsd ?? 0) + answer.costUsd;
      this.state.answered = (this.state.answered ?? 0) + 1;
      this.note(`answered ${msg.message_id} for ${from} ($${answer.costUsd.toFixed(4)})`);
      stopTyping();
      await this.reply(msg, withSources(answer), "ans");
    } catch (e) {
      stopTyping();
      this.note(`answer failed for ${msg.message_id}: ${(e as Error).message}`);
      const out = /402|credit|limit/i.test((e as Error).message)
        ? "Sorry, I'm out of model credits right now."
        : "Sorry, something went wrong while answering. Try again in a bit.";
      await this.reply(msg, out, "ans");
    }
  }

  private takeQuota(userId: string): boolean {
    const now = Date.now();
    const hits = (this.userHits.get(userId) ?? []).filter((t) => now - t < 3600_000);
    if (hits.length >= USER_HOURLY_LIMIT) return false;
    hits.push(now);
    this.userHits.set(userId, hits);
    return true;
  }

  /** Shows the bot as typing until the returned function is called. */
  private typing(roomId: string | undefined): () => void {
    if (!roomId) return () => {};
    this.notify("activity", { room_id: roomId, typing: 15 });
    const timer = setInterval(() => this.notify("activity", { room_id: roomId, typing: 15 }), 12_000);
    return () => clearInterval(timer);
  }

  private async contextFor(msg: Message): Promise<ContextLine[]> {
    const lines: ContextLine[] = [];
    const botId = this.me!.user_id;
    try {
      if (msg.room_id && msg.log_id) {
        const res = await this.history({ room_id: msg.room_id, before: String(Number(msg.log_id) - 1), limit: 30 });
        const latest = new Map<string, Message>();
        for (const m of res?.messages ?? []) if (m.message_id && !m.deleted && m.body?.text) latest.set(m.message_id, m);
        for (const m of [...latest.values()].slice(-12)) {
          lines.push({ from: who(m.from), text: clip(m.body!.text!, 1500), bot: m.from.user_id === botId });
        }
        const target = msg.reply_to?.message_id;
        if (target && !latest.has(target)) {
          const r = await this.history({ after: target, before: target, limit: 1 });
          const m: Message | undefined = (r?.messages ?? []).find((x: Message) => x.message_id === target);
          if (m?.body?.text) lines.unshift({ from: `${who(m.from)} (the message being replied to)`, text: clip(m.body.text, 3000), bot: m.from.user_id === botId });
        }
      }
    } catch (e) {
      this.note(`context fetch failed: ${(e as Error).message}`);
    }
    return lines;
  }

  private async runCommand(cmd: Command, msg: Message): Promise<string> {
    const allow = new Set(this.state.allow ?? []);
    switch (cmd.kind) {
      case "help":
        return HELP_TEXT;
      case "list": {
        const people = [...allow].map((u) => `@${u}`).join(", ") || "nobody";
        const ownerList = [...this.owners()].map((o) => `@${o}`).join(", ");
        return `${this.state.everyone ? "**Everyone** may use me. " : ""}Allowlist: ${people}. Owner: ${ownerList}.`;
      }
      case "allow":
      case "deny": {
        const users = cmd.users.filter((u) => u !== this.me!.user_id);
        for (const u of users) cmd.kind === "allow" ? allow.add(u) : allow.delete(u);
        if (cmd.everyone) this.state.everyone = cmd.kind === "allow";
        this.state.allow = [...allow];
        await this.save();
        const parts: string[] = [];
        if (users.length) parts.push(`${cmd.kind === "allow" ? "Added" : "Removed"} ${users.map((u) => `@${u}`).join(", ")}.`);
        if (cmd.everyone) parts.push(cmd.kind === "allow" ? "Everyone may use me now." : "Only the allowlist may use me now.");
        return parts.join(" ") || "Nothing changed.";
      }
      case "join":
      case "leave": {
        const roomId = cmd.roomId ?? msg.room_id;
        if (!roomId) return "Which room?";
        try {
          await this.request(cmd.kind === "join" ? "room_join" : "room_leave", { room_id: roomId });
          if (cmd.kind === "leave") this.rooms.delete(roomId);
          return cmd.kind === "join" ? `Joined \`${roomId}\`.` : `Left \`${roomId}\`.`;
        } catch (e) {
          return `Couldn't ${cmd.kind} \`${roomId}\`: ${(e as Error).message}`;
        }
      }
    }
  }

  // ---------- webhook ----------

  /**
   * A webhook call or verification from the Apron server (protocol §4.9.4,
   * Standard Webhooks v2a). Verifications get the challenge answer. Calls are
   * checked (server, timestamp, signature), then each new message meant for
   * the bot is decided at once: the response carries 👀 and typing for a
   * question, or the whole reply for a command, a refusal or the quota, and
   * the model's answer is posted afterwards over the bot's one connection.
   */
  async webhook(request: Request): Promise<Response> {
    await this.loaded;
    const body = await request.text();
    let frame: Frame;
    try {
      frame = JSON.parse(body);
    } catch {
      return new Response("bad request", { status: 400 });
    }
    const params = frame?.params ?? {};
    if (frame?.method !== "webhook" || typeof params.server !== "string" || !sameServer(params.server, this.env.APRON_URL)) {
      return new Response("unknown server", { status: 401 });
    }
    const endpointId = this.state.webhook?.endpointId;
    const keys = this.state.signatureKeys ?? [];
    const retryLater = () => new Response("not ready", { status: 503, headers: { "Retry-After": "5" } });

    // Endpoint verification: answer with the newest key; the body is not a call.
    const challenge = request.headers.get("webhook-challenge");
    if (challenge !== null) {
      if (!endpointId || !keys[0]) return retryLater();
      const answer = await challengeResponse(keys[0], endpointId, challenge);
      if (!answer) return retryLater();
      this.note("webhook verification answered");
      return new Response(null, { status: 204, headers: { "webhook-challenge-response": answer } });
    }

    const msgId = request.headers.get("webhook-id") ?? "";
    const timestamp = request.headers.get("webhook-timestamp") ?? "";
    const signature = request.headers.get("webhook-signature") ?? "";
    if (!endpointId) return retryLater();
    if (!freshTimestamp(timestamp) || !(await verifySignature(keys, endpointId, msgId, timestamp, body, signature))) {
      // Maybe the server rotated its keys: refresh them from a `server` frame, at most once a minute.
      if (Date.now() - (this.state.keysRefreshedAt ?? 0) > 60_000) {
        this.state.keysRefreshedAt = Date.now();
        this.ctx.waitUntil(this.wake("refresh").catch(() => {}));
      }
      return new Response("bad signature", { status: 401 });
    }
    if (this.state.paused || this.state.halted) return new Response(null, { status: 204 });

    if (Array.isArray(params.errors)) {
      for (const e of params.errors.slice(0, 10)) this.note(`webhook response error ${e?.id ?? "(line)"}: ${e?.error?.message ?? "?"}`);
      return new Response(null, { status: 204 });
    }

    const you: User | undefined = params.you;
    if (!you?.user_id) return new Response(null, { status: 204 });
    const botId = you.user_id;
    if (!this.me) this.me = you;
    for (const r of params.rooms ?? []) if (r?.room_id && (this.rooms.has(r.room_id) || r.title)) this.rooms.set(r.room_id, r.title);
    for (const r of params.joined ?? []) if (r?.room_id) this.rooms.set(r.room_id, r.title);
    for (const r of params.left ?? []) if (r?.room_id) this.rooms.delete(r.room_id);
    const bots = new Set<string>((params.users ?? []).filter((u: User) => u?.roles?.includes("bot")).map((u: User) => u.user_id));
    const triggers = new Map<string, string[]>((params.matches ?? []).map((m: any) => [m?.message_id, m?.triggers ?? []]));

    // A gap since the last call (or no `since`): catch up from history over the connection.
    const since: string | undefined = params.since;
    const behind = !since || (this.state.checkpoint !== undefined && Number(since) > Number(this.state.checkpoint));

    const out: Frame[] = [];
    let queued = 0;
    for (const msg of (params.messages ?? []) as Message[]) {
      if (!msg?.message_id || msg.from?.user_id === botId) {
        if (msg?.message_id) this.sent.add(msg.message_id);
        continue;
      }
      if (msg.log_id && msg.log_id !== msg.message_id) continue; // an edit
      const matched = triggers.get(msg.message_id) ?? [];
      if (!matched.includes("mentions") && !matched.includes("replies")) continue;
      if (bots.has(msg.from.user_id) && !this.isAuthorized(msg.from.user_id, botId)) continue; // no bot loops
      if (this.handled.has(msg.message_id)) continue;
      this.handled.add(msg.message_id);
      if (Date.now() - Number(msg.message_id) > CATCHUP_MAX_AGE_MS) continue;

      const decision = await this.decide(msg, botId);
      if (decision.kind === "ignore") continue;
      if (decision.kind === "reply") {
        out.push(this.replyFrame(msg, decision.text, decision.key));
        continue;
      }
      // A question (or a command that needs the connection): acknowledge now, answer after.
      if (decision.kind === "ask" && (params.attempt ?? 1) === 1 && Date.now() - Number(msg.message_id) < 2 * 60_000) {
        out.push({ method: "reactions", id: `r-${msg.message_id}`, params: { message_id: msg.message_id, emojis: ["👀"] } });
        if (msg.room_id) out.push({ method: "activity", params: { room_id: msg.room_id, typing: 15 } });
      }
      if (this.jobs.length >= MAX_QUEUE) {
        this.note(`queue full; dropping ${msg.message_id}`);
        continue;
      }
      this.jobs.push({ msg, decided: decision.kind });
      queued++;
    }
    if (params.last_log_id && !behind) this.advance(params.last_log_id);
    await this.save();

    if (queued || behind) {
      this.linger(this.idleMs());
      // Connect (or reuse the connection), catch up if behind, and run the queued answers.
      this.ctx.waitUntil(
        (async () => {
          if (this.ws && !this.connecting && behind) await this.catchUp().catch((e) => this.note(`catch-up failed: ${(e as Error).message}`));
          await this.wake("webhook");
          // A wake that found a connection still opening returns at once: wait for it.
          for (let i = 0; i < 40 && (this.connecting || !this.ws); i++) await sleep(250);
          this.drain();
        })().catch((e) => this.note(`webhook follow-up failed: ${(e as Error).message}`)),
      );
    }
    const text = out.map((f) => JSON.stringify(redactDeep(f, this.secrets()))).join("\n");
    return new Response(text || null, { status: text ? 200 : 202, headers: text ? { "content-type": "application/jsonl" } : {} });
  }

  private replyFrame(to: Message, text: string, key: string): Frame {
    let body = text.trim() || "(no answer)";
    if (body.length > MAX_REPLY_CHARS) body = `${body.slice(0, MAX_REPLY_CHARS)}\n\n…(truncated)`;
    return {
      method: "message",
      id: `${key}-${to.message_id}`,
      params: { room_id: to.room_id, reply_to: { message_id: to.message_id }, body: { text: body, format: "markdown" } },
    };
  }

  // ---------- HTTP (admin) ----------

  async fetch(request: Request): Promise<Response> {
    await this.loaded;
    const url = new URL(request.url);
    const path = url.pathname.replace(/^\/admin/, "");
    switch (`${request.method} ${path}`) {
      case "GET /health":
        return json({ connected: !!this.ws && !!this.me, halted: !!this.state.halted, paused: !!this.state.paused });
      case "POST /wake":
        await this.wake("admin");
        return json({ connected: !!this.ws });
      case "GET /status":
        return json({
          connected: !!this.ws,
          mode: this.keepAlive() ? "keepalive" : "sleep when idle",
          lingerUntil: this.lingerUntil > Date.now() ? new Date(this.lingerUntil).toISOString() : null,
          webhook: this.state.webhook ?? (this.env.WEBHOOK_URL ? "not registered yet" : "off (set WEBHOOK_URL)"),
          me: this.me,
          owners: [...this.owners()],
          allow: this.state.allow ?? [],
          everyone: !!this.state.everyone,
          rooms: Object.fromEntries(this.rooms),
          paused: !!this.state.paused,
          halted: this.state.halted ?? null,
          checkpoint: this.state.checkpoint,
          answered: this.state.answered ?? 0,
          costUsd: this.state.costUsd ?? 0,
          queue: this.jobs.length,
          running: this.running,
          log: this.log.slice(-30),
        });
      case "POST /allow":
      case "POST /deny": {
        const user = url.searchParams.get("user");
        if (!user) return json({ error: "user required" }, 400);
        const allow = new Set(this.state.allow ?? []);
        if (user === "*") this.state.everyone = path === "/allow";
        else path === "/allow" ? allow.add(user) : allow.delete(user);
        this.state.allow = [...allow];
        await this.save();
        return json({ allow: this.state.allow, everyone: !!this.state.everyone });
      }
      case "POST /pause":
        this.state.paused = true;
        await this.save();
        await this.ctx.storage.deleteAlarm();
        try {
          this.ws?.close(1000, "paused");
        } catch {}
        this.dropSocket();
        return json({ paused: true });
      case "POST /resume":
        this.state.paused = false;
        this.state.halted = null;
        this.attempts = 0;
        await this.save();
        await this.wake("admin");
        return json({ resumed: true, connected: !!this.ws });
      default:
        return json({ error: "not found" }, 404);
    }
  }
}

function who(u: User): string {
  return u.name && u.name !== u.user_id ? `${u.name} (@${u.user_id})` : `@${u.user_id}`;
}

function clip(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data, null, 2), { status, headers: { "content-type": "application/json" } });
}
