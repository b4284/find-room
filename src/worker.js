import { DurableObject } from "cloudflare:workers";
import { cleanName, cleanPos, ROOM_CODE } from "./protocol.js";

const MAX_MEMBERS = 30;
const MAX_MESSAGE = 1024;
const MIN_POS_INTERVAL_MS = 500;
const MIN_CALL_INTERVAL_MS = 2000;
// 斷線的人保留最後位置多久（只在記憶體）
const GHOST_TTL_MS = 30 * 60_000;

const CLOSE_REPLACED = 4000;
const CLOSE_FULL = 4001;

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

/**
 * 一個房間。狀態只放在兩個地方，都不寫入資料庫：
 * - 每條連線的 attachment：這個人的名字和最後位置（休眠後仍在）
 * - this.ghosts：已斷線者的最後位置（只在記憶體，盡力保留）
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
    const me = ws.deserializeAttachment();
    if (msg?.t === "join") return me ? undefined : this.join(ws, msg);
    if (!me) return;

    if (msg?.t === "pos") {
      const now = Date.now();
      if (me.pos && now - me.lastPosAt < MIN_POS_INTERVAL_MS) return;
      const pos = cleanPos(msg, now);
      if (!pos) return;
      this.update(ws, { ...me, pos, lastPosAt: now });
    } else if (msg?.t === "away") {
      this.update(ws, { ...me, away: msg.away === true });
    } else if (msg?.t === "beacon") {
      this.update(ws, { ...me, beacon: msg.on === "called" ? "called" : msg.on ? "self" : false });
    } else if (msg?.t === "call") {
      this.call(ws, me, msg.to);
    } else if (msg?.t === "hush") {
      this.hush(msg.to);
    } else if (msg?.t === "leave") {
      ws.serializeAttachment(null);
      this.broadcast({ t: "gone", id: me.id });
      ws.close(1000, "left");
    }
  }

  async webSocketClose(ws) {
    this.disconnected(ws);
  }

  async webSocketError(ws) {
    this.disconnected(ws);
  }

  async join(ws, msg) {
    if (typeof msg.key !== "string" || msg.key.length < 16 || msg.key.length > 64) {
      return ws.close(1008, "bad key");
    }
    // key 是只有本人知道的密鑰，公開的 id 由它雜湊而來，別人無法冒用
    const id = await publicId(msg.key);
    // 雜湊期間同一條連線可能又送了一次 join
    if (ws.deserializeAttachment()) return;
    this.pruneGhosts();

    let previous = this.ghosts.get(id);
    const others = [];
    for (const [peerWs, peer] of this.members()) {
      if (peer.id === id) {
        previous = peer;
        peerWs.serializeAttachment(null);
        peerWs.close(CLOSE_REPLACED, "replaced");
      } else {
        others.push(peer);
      }
    }
    if (others.length >= MAX_MEMBERS) return ws.close(CLOSE_FULL, "full");
    this.ghosts.delete(id);

    const me = {
      id,
      name: cleanName(msg.name),
      pos: previous?.pos ?? null,
      lastPosAt: 0,
      away: false,
      beacon: false,
    };
    ws.serializeAttachment(me);
    ws.send(
      JSON.stringify({
        t: "welcome",
        id,
        peers: [
          ...others.map((p) => view(p, true)),
          ...[...this.ghosts.values()].map((p) => view(p, false)),
        ],
      }),
    );
    this.broadcast({ t: "peer", peer: view(me, true) }, ws);
  }

  /** 請某個人的手機發光發聲，只有他會收到 */
  call(ws, me, to) {
    const now = Date.now();
    if (now - (me.lastCallAt ?? 0) < MIN_CALL_INTERVAL_MS) return;
    for (const [peerWs, peer] of this.members()) {
      if (peer.id !== to || peerWs === ws) continue;
      ws.serializeAttachment({ ...me, lastCallAt: now });
      peerWs.send(JSON.stringify({ t: "call", from: me.name }));
      return;
    }
  }

  /** 請某個人的手機停下來。只能停掉別人叫起來的，不能停掉他自己按的 */
  hush(to) {
    for (const [peerWs, peer] of this.members()) {
      if (peer.id === to && peer.beacon === "called") peerWs.send(JSON.stringify({ t: "hush" }));
    }
  }

  update(ws, me) {
    ws.serializeAttachment(me);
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

/** 給其他人看的樣子。位置只送「幾毫秒前」，避免各支手機時鐘不同。 */
function view(p, online) {
  return {
    id: p.id,
    name: p.name,
    online,
    away: p.away,
    beacon: online && p.beacon, // 正在發光發聲：false、"self"（自己按的）、"called"（別人叫的）
    pos: p.pos && {
      lat: p.pos.lat,
      lng: p.pos.lng,
      acc: p.pos.acc,
      age: Math.max(0, Date.now() - p.pos.at),
    },
  };
}

async function publicId(key) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  return [...new Uint8Array(hash, 0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
