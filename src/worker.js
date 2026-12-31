import { DurableObject } from "cloudflare:workers";
import { ROOM_CODE } from "../public/protocol.js";

// 內容都由手機端對端加密（public/secure.js）。伺服器只看得到密文 data，負責轉送。

const PROTOCOL = 2;
const MAX_MEMBERS = 30;
const MAX_MESSAGE = 2048;
const MAX_DATA = 1200;
// 每條連線 10 秒內最多幾則。正常使用約 5 則
const WINDOW_MS = 10_000;
const MAX_PER_WINDOW = 60;
// 斷線的人保留最後狀態多久（只在記憶體）
const GHOST_TTL_MS = 30 * 60_000;

const CLOSE_REPLACED = 4000;
const CLOSE_FULL = 4001;
const CLOSE_OUTDATED = 4002;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const code = url.pathname.match(/^\/ws\/([^/]+)$/)?.[1];
    if (!code || !ROOM_CODE.test(code)) return new Response("Not found", { status: 404 });
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket", { status: 426 });
    }
    // 只接受自己的網頁連線，避免別的網站借用
    const origin = request.headers.get("Origin");
    if (origin && URL.parse(origin)?.host !== url.host) {
      return new Response("Forbidden", { status: 403 });
    }
    return env.ROOMS.getByName(code).fetch(request);
  },
};

const isData = (data) => typeof data === "string" && data.length > 0 && data.length <= MAX_DATA;

/**
 * 一個房間。狀態只放在兩個地方，都不寫入資料庫：
 * - 每條連線的 attachment：這個人最後送出的密文（休眠後仍在）
 * - this.ghosts：已斷線者最後的密文（只在記憶體，盡力保留）
 */
export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ghosts = new Map();
    // 心跳由平台直接回覆，不會喚醒房間
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async fetch() {
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, raw) {
    if (typeof raw !== "string" || raw.length > MAX_MESSAGE) return ws.close(1009, "too large");
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return ws.close(1007, "bad json");
    }
    let me = ws.deserializeAttachment();
    if (msg?.t === "join") return me ? undefined : this.join(ws, msg);
    if (!me) return;

    if (msg?.t === "leave") {
      ws.serializeAttachment(null);
      this.broadcast({ t: "gone", id: me.id });
      return ws.close(1000, "left");
    }

    const now = Date.now();
    me = now - me.windowAt < WINDOW_MS ? { ...me, count: me.count + 1 } : { ...me, windowAt: now, count: 1 };
    if (me.count > MAX_PER_WINDOW) return;
    if (msg?.t === "state" && isData(msg.data)) {
      me = { ...me, data: msg.data, at: now };
      this.broadcast({ t: "peer", peer: view(me, true) }, ws);
    } else if (msg?.t === "send" && isData(msg.data)) {
      for (const [peerWs, peer] of this.members()) {
        if (peer.id === msg.to) peerWs.send(JSON.stringify({ t: "msg", from: me.id, data: msg.data }));
      }
    }
    ws.serializeAttachment(me);
  }

  async webSocketClose(ws) {
    this.disconnected(ws);
  }

  async webSocketError(ws) {
    this.disconnected(ws);
  }

  async join(ws, msg) {
    if (msg.v !== PROTOCOL) return ws.close(CLOSE_OUTDATED, "outdated");
    if (typeof msg.key !== "string" || msg.key.length < 16 || msg.key.length > 64 || !isData(msg.data)) {
      return ws.close(1008, "bad join");
    }
    // key 是只有本人知道的密鑰，公開的 id 由它雜湊而來，別人無法冒用
    const id = await publicId(msg.key);
    // 雜湊期間同一條連線可能又送了一次 join
    if (ws.deserializeAttachment()) return;
    this.pruneGhosts();

    const others = [];
    for (const [peerWs, peer] of this.members()) {
      if (peer.id === id) {
        peerWs.serializeAttachment(null);
        peerWs.close(CLOSE_REPLACED, "replaced");
      } else {
        others.push(peer);
      }
    }
    if (others.length >= MAX_MEMBERS) return ws.close(CLOSE_FULL, "full");
    this.ghosts.delete(id);

    const now = Date.now();
    const me = { id, data: msg.data, at: now, windowAt: now, count: 0 };
    ws.serializeAttachment(me);
    ws.send(
      JSON.stringify({
        t: "welcome",
        peers: [
          ...others.map((p) => view(p, true)),
          ...[...this.ghosts.values()].map((p) => view(p, false)),
        ],
      }),
    );
    this.broadcast({ t: "peer", peer: view(me, true) }, ws);
  }

  disconnected(ws) {
    const me = ws.deserializeAttachment();
    if (!me) return; // 主動離開、被取代或從未加入
    ws.serializeAttachment(null);
    this.pruneGhosts();
    this.ghosts.set(me.id, { ...me, leftAt: Date.now() });
    this.broadcast({ t: "peer", peer: view(me, false) }, ws);
  }

  *members() {
    for (const ws of this.ctx.getWebSockets()) {
      const peer = ws.deserializeAttachment();
      if (peer) yield [ws, peer];
    }
  }

  broadcast(msg, except) {
    const data = JSON.stringify(msg);
    for (const [ws] of this.members()) {
      if (ws === except) continue;
      try {
        ws.send(data);
      } catch {
        // 連線正在關閉，close 事件會處理
      }
    }
  }

  pruneGhosts() {
    const oldest = Date.now() - GHOST_TTL_MS;
    for (const [id, g] of this.ghosts) if (g.leftAt < oldest) this.ghosts.delete(id);
  }
}

/** 時間只送「幾毫秒前收到」，避免各支手機時鐘不同 */
const view = (p, online) => ({ id: p.id, online, data: p.data, age: Math.max(0, Date.now() - p.at) });

async function publicId(key) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  return [...new Uint8Array(hash, 0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
