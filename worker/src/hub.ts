import { DurableObject } from "cloudflare:workers";
import {
  AgentStop,
  DEFAULT_MODEL,
  MODELS,
  checkOpenRouterKey,
  cleanPrompt,
  isModel,
  runAgent,
  trimEntries,
  visibleEntries,
  zdrProviders,
  type Entry,
  type Shot,
  type ZdrList,
} from "./agent";
import type { Env } from "./index";
import { seal, sealingConfigured, unseal, type Sealed } from "./secrets";

export type MachineOS = "darwin" | "windows";

export interface Machine {
  id: string;
  name: string;
  os: string;
  width: number;
  height: number;
  createdAt: number;
  lastSeen: number | null;
  version: string;
}

export interface MachineView extends Machine {
  online: boolean;
}

export interface MachinePatch {
  name?: string;
  width?: number;
  height?: number;
}

export type SocketRole = "connector" | "viewer" | "stream";

/** Internal headers the worker sets when forwarding a WebSocket upgrade to the hub. */
export const HUB_ROLE_HEADER = "X-Doremote-Role";
export const HUB_MID_HEADER = "X-Doremote-Mid";
export const HUB_SID_HEADER = "X-Doremote-Sid";

export const DEFAULT_WIDTH = 1920;
export const DEFAULT_HEIGHT = 1080;
export const MAX_NAME_LENGTH = 64;

interface Attachment {
  role: SocketRole;
  mid: string;
  sid?: string;
  /** Stream sockets: what the connector's `ready` message said it supports. */
  caps?: string[];
}

/** Stored under ACCOUNT_KEY: the user's Computer Use settings. */
interface AccountRecord {
  /** GitHub user id the key is sealed for. */
  uid?: string;
  openrouter?: { sealed: Sealed; last4: string; limited: boolean; savedAt: number };
  model?: string;
}

export interface AccountView {
  /** False when this deployment has no KEY_ENCRYPTION_KEY, so keys cannot be stored. */
  available: boolean;
  openrouter: { last4: string; limited: boolean; savedAt: number } | null;
  model: string;
  models: ReadonlyArray<{ id: string; label: string }>;
}

interface PendingShot {
  resolve(shot: Shot): void;
  reject(err: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

const OPEN = 1;
const MACHINE_PREFIX = "machine:";
const AGENT_PREFIX = "agent:";
const ZDR_PREFIX = "zdr:";
const ACCOUNT_KEY = "account";
/** Binary stream message kinds (first byte). */
const KIND_VIDEO = 1;
const KIND_SCREENSHOT = 2;
const SCREENSHOT_HEADER = 14;
const SCREENSHOT_TIMEOUT_MS = 15_000;
/** Connector capabilities Computer Use needs. */
const AGENT_CAPS = ["shot", "type"];
const encoder = new TextEncoder();

export function hubFor(ns: DurableObjectNamespace<Hub>, userId: string): DurableObjectStub<Hub> {
  return ns.get(ns.idFromName(`user:${userId}`));
}

/** Strips control characters, collapses whitespace, trims and truncates to MAX_NAME_LENGTH code points. */
export function normalizeMachineName(raw: string): string {
  const cleaned = raw.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim();
  return Array.from(cleaned).slice(0, MAX_NAME_LENGTH).join("").trim();
}

function attachment(ws: WebSocket): Attachment | null {
  try {
    return (ws.deserializeAttachment() as Attachment | null) ?? null;
  } catch {
    return null;
  }
}

/** Close codes a server may send; reserved/invalid codes (1005, 1006, 1015, …) become 1000. */
function sendableCloseCode(code: number): number {
  if (code === 1000 || code === 1001 || code === 1011) return code;
  if (code >= 3000 && code <= 4999) return code;
  return 1000;
}

function truncateReason(reason: string): string {
  // Close reasons are limited to 123 UTF-8 bytes.
  let out = reason;
  while (encoder.encode(out).length > 123) out = Array.from(out).slice(0, -1).join("");
  return out;
}

function closeSocket(ws: WebSocket, code: number, reason: string): void {
  try {
    ws.close(sendableCloseCode(code), truncateReason(reason));
  } catch {
    // Already closed or closing.
  }
}

function sendTo(ws: WebSocket, message: string | ArrayBuffer): void {
  try {
    ws.send(message);
  } catch {
    // Socket went away between lookup and send; its close handler cleans up.
  }
}

function rejectSocket(server: WebSocket, code: number, reason: string): void {
  server.accept();
  closeSocket(server, code, reason);
}

/**
 * One Hub per GitHub user. Stores the user's machines and relays sessions between
 * connector control/stream sockets and browser viewer sockets using hibernatable WebSockets.
 */
export class Hub extends DurableObject<Env> {
  // Computer Use state lives in memory only: a run does not survive the object being evicted
  // (its conversation does, in storage), and screenshots are never written anywhere.
  private runs = new Map<string, { sid: string; controller: AbortController }>();
  private images = new Map<string, Map<number, string>>();
  private shots = new Map<number, PendingShot>();
  private shotSeq = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"t":"ping"}', '{"t":"pong"}'));
  }

  // -------------------------------------------------------------------------
  // RPC API (called by the worker after authenticating the user)
  // -------------------------------------------------------------------------

  async listMachines(): Promise<MachineView[]> {
    const stored = await this.ctx.storage.list<Machine>({ prefix: MACHINE_PREFIX });
    return Array.from(stored.values(), (m) => this.view(m)).sort((a, b) => a.createdAt - b.createdAt);
  }

  async createMachine(name: string, os: MachineOS): Promise<MachineView> {
    const machine: Machine = {
      id: crypto.randomUUID(),
      name: normalizeMachineName(name),
      os,
      width: DEFAULT_WIDTH,
      height: DEFAULT_HEIGHT,
      createdAt: Date.now(),
      lastSeen: null,
      version: "",
    };
    await this.ctx.storage.put(MACHINE_PREFIX + machine.id, machine);
    return this.view(machine);
  }

  /** `patch` must already be validated by the caller. Returns null if the machine does not exist. */
  async updateMachine(mid: string, patch: MachinePatch): Promise<MachineView | null> {
    const machine = await this.getMachine(mid);
    if (!machine) return null;
    if (patch.name !== undefined) machine.name = normalizeMachineName(patch.name);
    if (patch.width !== undefined) machine.width = patch.width;
    if (patch.height !== undefined) machine.height = patch.height;
    await this.ctx.storage.put(MACHINE_PREFIX + mid, machine);
    return this.view(machine);
  }

  /** Deletes the machine (revoking its connector token) and closes all of its sockets. */
  async deleteMachine(mid: string): Promise<boolean> {
    const existed = await this.ctx.storage.delete(MACHINE_PREFIX + mid);
    this.stopRun(mid, "The machine was removed.");
    this.images.delete(mid);
    await this.ctx.storage.delete(AGENT_PREFIX + mid);
    for (const ws of this.sockets(`m:${mid}`, "connector")) closeSocket(ws, 4401, "machine removed");
    this.endMachineSessions(mid, 4404, "machine removed");
    return existed;
  }

  async getAccount(): Promise<AccountView> {
    return this.accountView((await this.ctx.storage.get<AccountRecord>(ACCOUNT_KEY)) ?? {});
  }

  /** Checks `key` with OpenRouter, then stores it encrypted for `userId`. */
  async setOpenRouterKey(userId: string, key: string): Promise<AccountView | { error: string }> {
    const secret = this.env.KEY_ENCRYPTION_KEY;
    if (!sealingConfigured(secret)) return { error: "This server is not set up to store keys." };
    const check = await checkOpenRouterKey(key);
    if (!check.ok) return { error: check.message };
    const record = (await this.ctx.storage.get<AccountRecord>(ACCOUNT_KEY)) ?? {};
    record.uid = userId;
    record.openrouter = {
      sealed: await seal(secret, `openrouter:${userId}`, key),
      last4: key.slice(-4),
      limited: check.limited,
      savedAt: Date.now(),
    };
    await this.ctx.storage.put(ACCOUNT_KEY, record);
    return this.accountView(record);
  }

  async deleteOpenRouterKey(): Promise<AccountView> {
    const record = (await this.ctx.storage.get<AccountRecord>(ACCOUNT_KEY)) ?? {};
    delete record.openrouter;
    await this.ctx.storage.put(ACCOUNT_KEY, record);
    for (const mid of [...this.runs.keys()]) this.stopRun(mid, "The OpenRouter key was removed.");
    return this.accountView(record);
  }

  /** `model` must already be validated by the caller. */
  async setModel(model: string): Promise<AccountView> {
    const record = (await this.ctx.storage.get<AccountRecord>(ACCOUNT_KEY)) ?? {};
    record.model = model;
    await this.ctx.storage.put(ACCOUNT_KEY, record);
    return this.accountView(record);
  }

  private accountView(record: AccountRecord): AccountView {
    const key = record.openrouter;
    return {
      available: sealingConfigured(this.env.KEY_ENCRYPTION_KEY),
      openrouter: key ? { last4: key.last4, limited: key.limited, savedAt: key.savedAt } : null,
      model: isModel(record.model) ? record.model : DEFAULT_MODEL,
      models: MODELS,
    };
  }

  // -------------------------------------------------------------------------
  // WebSocket upgrades (forwarded by the worker with internal role headers)
  // -------------------------------------------------------------------------

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }
    const role = request.headers.get(HUB_ROLE_HEADER);
    const mid = request.headers.get(HUB_MID_HEADER) ?? "";
    const { 0: client, 1: server } = new WebSocketPair();

    switch (role) {
      case "connector":
        await this.acceptConnector(server, mid);
        break;
      case "viewer":
        await this.acceptViewer(server, mid);
        break;
      case "stream":
        this.acceptStream(server, mid, request.headers.get(HUB_SID_HEADER) ?? "");
        break;
      default:
        return new Response("Unknown role", { status: 400 });
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  private async acceptConnector(server: WebSocket, mid: string): Promise<void> {
    const machine = await this.getMachine(mid);
    if (!machine) {
      rejectSocket(server, 4401, "unknown machine");
      return;
    }
    const previous = this.sockets(`m:${mid}`, "connector");
    if (previous.length > 0) {
      for (const ws of previous) closeSocket(ws, 4409, "replaced");
      // Sessions belonged to the replaced control connection.
      this.endMachineSessions(mid, 4404, "machine reconnected");
    }

    this.ctx.acceptWebSocket(server, ["connector", `m:${mid}`]);
    server.serializeAttachment({ role: "connector", mid } satisfies Attachment);

    machine.lastSeen = Date.now();
    await this.ctx.storage.put(MACHINE_PREFIX + mid, machine);
  }

  private async acceptViewer(server: WebSocket, mid: string): Promise<void> {
    const machine = await this.getMachine(mid);
    if (!machine) {
      rejectSocket(server, 4404, "machine not found");
      return;
    }
    const control = this.sockets(`m:${mid}`, "connector")[0];
    if (!control) {
      rejectSocket(server, 4404, "machine offline");
      return;
    }

    for (const old of this.sockets(`m:${mid}`, "viewer")) {
      const oldSid = attachment(old)?.sid;
      closeSocket(old, 4409, "replaced");
      if (oldSid) this.endSession(oldSid, mid, { streamCode: 1000, streamReason: "replaced" });
    }

    const sid = crypto.randomUUID();
    this.ctx.acceptWebSocket(server, ["viewer", `s:${sid}`, `m:${mid}`]);
    server.serializeAttachment({ role: "viewer", mid, sid } satisfies Attachment);

    sendTo(control, JSON.stringify({ t: "session", sid, width: machine.width, height: machine.height }));
    sendTo(server, JSON.stringify({ t: "status", message: "starting" }));
  }

  private acceptStream(server: WebSocket, mid: string, sid: string): void {
    const viewer = sid ? this.sockets(`s:${sid}`, "viewer").find((v) => attachment(v)?.mid === mid) : undefined;
    if (!viewer) {
      rejectSocket(server, 4404, "session not found");
      return;
    }
    for (const old of this.sockets(`s:${sid}`, "stream")) closeSocket(old, 4409, "replaced");

    this.ctx.acceptWebSocket(server, ["stream", `s:${sid}`]);
    server.serializeAttachment({ role: "stream", mid, sid } satisfies Attachment);
  }

  // -------------------------------------------------------------------------
  // Hibernation handlers
  // -------------------------------------------------------------------------

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const att = attachment(ws);
    if (!att) return;
    switch (att.role) {
      case "viewer": {
        if (typeof message === "string") {
          if (message.startsWith('{"t":"agent.')) {
            await this.handleAgentMessage(ws, att, message);
            return;
          }
          // The person took the keyboard or mouse: the agent must not keep acting alongside.
          if (this.runs.size > 0 && (message.startsWith('{"t":"key"') || message.startsWith('{"t":"button"'))) {
            this.stopRun(att.mid, "Stopped because you took control.");
          }
        }
        const stream = this.sockets(`s:${att.sid}`, "stream")[0];
        if (stream) sendTo(stream, message);
        return;
      }
      case "stream": {
        if (typeof message === "string") {
          // Short text messages are control messages worth a look; clipboard texts pass through.
          if (message.length <= 2048 && this.handleStreamText(ws, att, message)) return;
        } else if (message.byteLength > 0 && new Uint8Array(message, 0, 1)[0] !== KIND_VIDEO) {
          this.handleStreamBinary(message);
          return;
        }
        const viewer = this.sockets(`s:${att.sid}`, "viewer")[0];
        if (viewer) sendTo(viewer, message);
        return;
      }
      case "connector":
        if (typeof message === "string") await this.handleControlMessage(ws, att.mid, message);
        return;
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    closeSocket(ws, code, reason);
    await this.socketGone(ws, code, reason);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    closeSocket(ws, 1011, "error");
    await this.socketGone(ws, 1011, "");
  }

  private async handleControlMessage(ws: WebSocket, mid: string, raw: string): Promise<void> {
    let msg: { t?: unknown; name?: unknown; os?: unknown; version?: unknown };
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (typeof msg !== "object" || msg === null) return;

    if (msg.t === "ping") {
      sendTo(ws, '{"t":"pong"}');
      return;
    }
    if (msg.t !== "hello") return;

    const machine = await this.getMachine(mid);
    if (!machine) {
      closeSocket(ws, 4401, "unknown machine");
      return;
    }
    if (msg.os === "darwin" || msg.os === "windows") machine.os = msg.os;
    if (typeof msg.version === "string") machine.version = msg.version.slice(0, 64);
    if (!machine.name && typeof msg.name === "string") machine.name = normalizeMachineName(msg.name);
    machine.lastSeen = Date.now();
    await this.ctx.storage.put(MACHINE_PREFIX + mid, machine);
  }

  // -------------------------------------------------------------------------
  // Computer Use
  // -------------------------------------------------------------------------

  /** Returns true when the message was for the hub and must not reach the viewer. */
  private handleStreamText(ws: WebSocket, att: Attachment, raw: string): boolean {
    let msg: { t?: unknown; caps?: unknown; id?: unknown; message?: unknown };
    try {
      msg = JSON.parse(raw);
    } catch {
      return false;
    }
    if (typeof msg !== "object" || msg === null) return false;
    if (msg.t === "ready") {
      const caps = Array.isArray(msg.caps) ? msg.caps.filter((c): c is string => typeof c === "string").slice(0, 16) : [];
      ws.serializeAttachment({ ...att, caps } satisfies Attachment);
      return false;
    }
    if (msg.t === "shot.error" && typeof msg.id === "number") {
      const pending = this.shots.get(msg.id);
      if (pending) {
        this.shots.delete(msg.id);
        clearTimeout(pending.timer);
        pending.reject(new Error(`The computer couldn't take a screenshot: ${String(msg.message ?? "unknown error")}`));
      }
      return true;
    }
    return false;
  }

  private handleStreamBinary(message: ArrayBuffer): void {
    if (message.byteLength <= SCREENSHOT_HEADER) return;
    const view = new DataView(message);
    if (view.getUint8(0) !== KIND_SCREENSHOT) return;
    const id = view.getUint32(10, true);
    const pending = this.shots.get(id);
    if (!pending) return;
    this.shots.delete(id);
    clearTimeout(pending.timer);
    pending.resolve({
      jpeg: new Uint8Array(message, SCREENSHOT_HEADER),
      width: view.getUint16(2, true),
      height: view.getUint16(4, true),
      displayWidth: view.getUint16(6, true),
      displayHeight: view.getUint16(8, true),
    });
  }

  private requestShot(sid: string): Promise<Shot> {
    const stream = this.sockets(`s:${sid}`, "stream")[0];
    if (!stream) return Promise.reject(new AgentStop("The session ended."));
    const id = (this.shotSeq = (this.shotSeq + 1) >>> 0 || 1);
    return new Promise<Shot>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.shots.delete(id);
        reject(new Error("The computer didn't send a screenshot in time."));
      }, SCREENSHOT_TIMEOUT_MS);
      this.shots.set(id, { resolve, reject, timer });
      sendTo(stream, JSON.stringify({ t: "shot", id }));
    });
  }

  private stopRun(mid: string, reason: string): void {
    this.runs.get(mid)?.controller.abort(new AgentStop(reason));
  }

  private emitAgent(sid: string, message: Record<string, unknown>): void {
    const text = JSON.stringify(message);
    for (const viewer of this.sockets(`s:${sid}`, "viewer")) sendTo(viewer, text);
  }

  private async agentState(att: Attachment): Promise<Record<string, unknown>> {
    const account = await this.getAccount();
    const stream = this.sockets(`s:${att.sid}`, "stream")[0];
    const caps = (stream && attachment(stream)?.caps) || [];
    const entries = (await this.ctx.storage.get<Entry[]>(AGENT_PREFIX + att.mid)) ?? [];
    return {
      t: "agent.state",
      available: account.available,
      configured: account.openrouter !== null,
      supported: AGENT_CAPS.every((cap) => caps.includes(cap)),
      model: account.model,
      models: account.models,
      running: this.runs.has(att.mid),
      entries: visibleEntries(entries),
    };
  }

  private async handleAgentMessage(ws: WebSocket, att: Attachment, raw: string): Promise<void> {
    if (!att.sid) return;
    let msg: { t?: unknown; text?: unknown; model?: unknown };
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    switch (msg.t) {
      case "agent.hello":
        sendTo(ws, JSON.stringify(await this.agentState(att)));
        return;
      case "agent.stop":
        this.stopRun(att.mid, "Stopped.");
        return;
      case "agent.reset":
        this.stopRun(att.mid, "Stopped.");
        this.images.delete(att.mid);
        await this.ctx.storage.delete(AGENT_PREFIX + att.mid);
        sendTo(ws, JSON.stringify(await this.agentState(att)));
        return;
      case "agent.model":
        if (isModel(msg.model)) await this.setModel(msg.model);
        sendTo(ws, JSON.stringify(await this.agentState(att)));
        return;
      case "agent.prompt": {
        const text = cleanPrompt(msg.text);
        if (text) await this.startRun(att.mid, att.sid, text);
        return;
      }
    }
  }

  private async startRun(mid: string, sid: string, text: string): Promise<void> {
    const fail = (message: string) =>
      this.emitAgent(sid, { t: "agent.entry", entry: { k: "error", text: message, at: Date.now() } satisfies Entry });
    if (this.runs.has(mid)) return fail("Still working on the previous request. Stop it first.");

    // Claim the machine before the first await so two prompts cannot both start.
    const controller = new AbortController();
    this.runs.set(mid, { sid, controller });
    let started = false;
    try {
      const secret = this.env.KEY_ENCRYPTION_KEY;
      const record = (await this.ctx.storage.get<AccountRecord>(ACCOUNT_KEY)) ?? {};
      const machine = await this.getMachine(mid);
      const stream = this.sockets(`s:${sid}`, "stream")[0];
      const caps = (stream && attachment(stream)?.caps) || [];
      if (!machine || !stream) return fail("The session ended.");
      if (!AGENT_CAPS.every((cap) => caps.includes(cap))) {
        return fail("The doremote app on this computer is too old for Computer Use. It updates itself within the hour.");
      }
      if (!sealingConfigured(secret) || !record.openrouter || !record.uid) {
        return fail("Add an OpenRouter key on the Account page first.");
      }
      const apiKey = await unseal(secret, `openrouter:${record.uid}`, record.openrouter.sealed);
      if (!apiKey) return fail("The saved OpenRouter key can no longer be read. Save it again on the Account page.");

      const model = isModel(record.model) ? record.model : DEFAULT_MODEL;
      const entries = trimEntries((await this.ctx.storage.get<Entry[]>(AGENT_PREFIX + mid)) ?? []);
      const prompt: Entry = { k: "user", text, at: Date.now() };
      entries.push(prompt);
      await this.ctx.storage.put(AGENT_PREFIX + mid, entries);
      this.emitAgent(sid, { t: "agent.entry", entry: prompt });
      this.emitAgent(sid, { t: "agent.status", running: true, text: "Starting" });

      let zdr: ZdrList;
      try {
        zdr = await zdrProviders(model, await this.ctx.storage.get<ZdrList>(ZDR_PREFIX + model));
        await this.ctx.storage.put(ZDR_PREFIX + model, zdr);
      } catch (err) {
        this.emitAgent(sid, { t: "agent.status", running: false, text: "" });
        return fail(err instanceof Error ? err.message : String(err));
      }

      let images = this.images.get(mid);
      if (!images) this.images.set(mid, (images = new Map()));
      const run = runAgent({
        apiKey,
        model,
        zdr,
        canOpenUrl: caps.includes("open"),
        os: machine.os,
        machineName: machine.name || "this computer",
        entries,
        images,
        signal: controller.signal,
        host: {
          input: (message) => {
            const target = this.sockets(`s:${sid}`, "stream")[0];
            if (!target) throw new AgentStop("The session ended.");
            sendTo(target, JSON.stringify(message));
          },
          screenshot: () => this.requestShot(sid),
          emit: (message) => this.emitAgent(sid, message),
          save: (all) => this.ctx.storage.put(AGENT_PREFIX + mid, all),
        },
      }).finally(() => {
        if (this.runs.get(mid)?.controller === controller) this.runs.delete(mid);
      });
      // The run outlives this message handler; keep the object in memory until it settles.
      this.ctx.waitUntil(run);
      started = true;
    } catch (err) {
      console.error("starting an agent run failed", err);
      fail("Couldn't start. Try again.");
    } finally {
      if (!started && this.runs.get(mid)?.controller === controller) this.runs.delete(mid);
    }
  }

  private async socketGone(ws: WebSocket, code: number, reason: string): Promise<void> {
    const att = attachment(ws);
    if (!att) return;
    if (att.role !== "connector" && this.runs.get(att.mid)?.sid === att.sid) {
      this.stopRun(att.mid, "The session ended.");
    }
    switch (att.role) {
      case "connector": {
        // A replaced connector must not tear down sessions owned by its successor.
        const successor = this.sockets(`m:${att.mid}`, "connector").some((other) => other !== ws);
        if (!successor) this.endMachineSessions(att.mid, 4404, "machine went offline");
        const machine = await this.getMachine(att.mid);
        if (machine) {
          machine.lastSeen = Date.now();
          await this.ctx.storage.put(MACHINE_PREFIX + att.mid, machine);
        }
        return;
      }
      case "viewer":
        if (att.sid) this.endSession(att.sid, att.mid, { streamCode: 1000, streamReason: "viewer disconnected" });
        return;
      case "stream":
        if (att.sid) {
          const forwarded = code >= 4000 && code <= 4999;
          this.endSession(att.sid, att.mid, {
            viewerCode: forwarded ? code : 1000,
            viewerReason: reason || "session ended",
          });
        }
        return;
    }
  }

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  /** Open sockets carrying `tag` whose attachment role is `role`. */
  private sockets(tag: string, role: SocketRole): WebSocket[] {
    return this.ctx.getWebSockets(tag).filter((ws) => ws.readyState === OPEN && attachment(ws)?.role === role);
  }

  /**
   * Closes the remaining viewer/stream sockets of a session and tells the connector it ended.
   * Sockets whose close codes are omitted are left alone (they are the ones already closing).
   */
  private endSession(
    sid: string,
    mid: string,
    opts: { viewerCode?: number; viewerReason?: string; streamCode?: number; streamReason?: string },
  ): void {
    if (opts.viewerCode !== undefined) {
      for (const v of this.sockets(`s:${sid}`, "viewer")) closeSocket(v, opts.viewerCode, opts.viewerReason ?? "");
    }
    if (opts.streamCode !== undefined) {
      for (const s of this.sockets(`s:${sid}`, "stream")) closeSocket(s, opts.streamCode, opts.streamReason ?? "");
    }
    const control = this.sockets(`m:${mid}`, "connector")[0];
    if (control) sendTo(control, JSON.stringify({ t: "end", sid }));
  }

  /** Closes every viewer (with `code`/`reason`) and every stream of a machine. */
  private endMachineSessions(mid: string, code: number, reason: string): void {
    this.stopRun(mid, "The session ended.");
    for (const viewer of this.sockets(`m:${mid}`, "viewer")) closeSocket(viewer, code, reason);
    for (const stream of this.sockets("stream", "stream")) {
      if (attachment(stream)?.mid === mid) closeSocket(stream, 1001, reason);
    }
  }

  private async getMachine(mid: string): Promise<Machine | null> {
    if (!mid) return null;
    return (await this.ctx.storage.get<Machine>(MACHINE_PREFIX + mid)) ?? null;
  }

  private view(machine: Machine): MachineView {
    return { ...machine, online: this.sockets(`m:${machine.id}`, "connector").length > 0 };
  }
}
