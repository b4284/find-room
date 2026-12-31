// 對著真的本機伺服器測房間行為：先執行 npm run dev，再執行 npm test
import assert from "node:assert/strict";
import { test } from "node:test";
import { newRoomCode } from "../public/protocol.js";
import { newRoomKey, SecureRoom } from "../public/secure.js";

const BASE = process.env.BASE ?? "http://127.0.0.1:8787";
const POS = { lat: 25.03396, lng: 121.56447, acc: 5, age: 1000 };

async function socket(code) {
  const ws = new WebSocket(`${BASE.replace("http", "ws")}/ws/${code}`);
  const inbox = [];
  const waiting = [];
  const frames = []; // 伺服器經手的所有原始內容
  const push = (m) => (waiting.length ? waiting.shift()(m) : inbox.push(m));
  ws.onmessage = (e) => {
    frames.push(e.data);
    push(e.data === "pong" ? "pong" : JSON.parse(e.data));
  };
  ws.onclose = (e) => push({ closed: e.code });
  await new Promise((ok, no) => ((ws.onopen = ok), (ws.onerror = no)));
  return {
    ws,
    inbox,
    frames,
    send(m) {
      frames.push(JSON.stringify(m));
      ws.send(JSON.stringify(m));
    },
    next: () =>
      inbox.length
        ? Promise.resolve(inbox.shift())
        : new Promise((ok, no) => {
            const t = setTimeout(() => no(new Error("等不到訊息")), 3000);
            waiting.push((m) => (clearTimeout(t), ok(m)));
          }),
  };
}

async function member(room, device, name) {
  const secure = await SecureRoom.open(room.code, room.key, device);
  const c = await socket(room.code);
  c.id = secure.id;
  c.secure = secure;
  c.state = async (state) => c.send({ t: "state", data: await secure.sealState({ name, ...state }) });
  c.tell = async (to, kind) => c.send({ t: "send", to, data: await secure.sealMessage({ kind }, to) });
  c.read = (peer) => secure.openState(peer.data, peer.id);
  c.send({ t: "join", v: 2, key: secure.memberKey, data: await secure.sealState({ name }) });
  c.welcome = await c.next();
  return c;
}
const newRoom = () => ({ code: newRoomCode(), key: newRoomKey() });
const quiet = () => new Promise((r) => setTimeout(r, 300));

test("狀態轉送、斷線保留、重連還原、主動離開", async () => {
  const room = newRoom();
  const a = await member(room, "a", "小明");
  assert.deepEqual(a.welcome.peers, []);

  const b = await member(room, "b", "小華");
  assert.equal((await b.read(b.welcome.peers[0])).name, "小明");
  const joined = (await a.next()).peer;
  assert.equal(joined.id, b.id, "手機和伺服器算出的 id 要相同");
  assert.equal((await a.read(joined)).name, "小華");

  await b.state({ pos: POS });
  const got = (await a.next()).peer;
  assert.deepEqual((await a.read(got)).pos, POS);
  assert.ok(got.age < 500);

  b.ws.close();
  const off = (await a.next()).peer;
  assert.equal(off.online, false);
  assert.equal((await a.read(off)).pos.lat, POS.lat);

  // 晚到的人也看得到斷線者的最後位置，而且知道放了多久
  await quiet();
  const c = await member(room, "c", "阿美");
  const ghost = c.welcome.peers.find((p) => p.id === b.id);
  assert.equal((await c.read(ghost)).pos.lat, POS.lat);
  assert.ok(ghost.age >= 300, `age ${ghost.age}`);
  await a.next();

  const b2 = await member(room, "b", "小華");
  const back = (await a.next()).peer;
  assert.deepEqual([back.id, back.online], [b.id, true]);

  b2.send({ t: "leave" });
  assert.deepEqual(await a.next(), { t: "gone", id: b.id });
  a.ws.close();
  c.ws.close();
});

test("伺服器經手的內容裡沒有名字、座標、訊息種類或金鑰", async () => {
  const room = newRoom();
  const a = await member(room, "a", "Alice");
  const b = await member(room, "b", "Bob");
  await a.next();
  await b.state({ pos: POS, beacon: "called" });
  await a.next();
  await a.tell(b.id, "call");
  assert.equal((await b.secure.openMessage((await b.next()).data, a.id)).kind, "call");

  const seen = [...a.frames, ...b.frames];
  assert.ok(seen.length >= 8);
  for (const frame of seen) {
    const decoded = (frame.match(/"data":"([^"]+)"/g) ?? []).map((d) => atob(d.slice(8, -1))).join("");
    for (const secret of ["Alice", "Bob", "25.03", "121.56", "lat", "call", "beacon", room.key]) {
      assert.ok(!frame.includes(secret) && !decoded.includes(secret), `看得到 ${secret}`);
    }
  }
  a.ws.close();
  b.ws.close();
});

test("訊息只送給指定的人", async () => {
  const room = newRoom();
  const a = await member(room, "a", "小明");
  const b = await member(room, "b", "小華");
  const c = await member(room, "c", "阿美");
  await a.tell(b.id, "call");
  assert.equal((await b.next()).t, "peer"); // c 加入
  assert.equal((await b.next()).from, a.id);
  await quiet();
  assert.deepEqual(c.inbox, []);
  for (const m of [a, b, c]) m.ws.close();
});

test("同一支手機開第二個分頁會取代第一個", async () => {
  const room = newRoom();
  const watcher = await member(room, "a", "小明");
  const first = await member(room, "b", "小華");
  await watcher.next();
  const second = await member(room, "b", "小華");
  assert.equal(second.welcome.peers.length, 1);
  assert.equal((await first.next()).closed, 4000);
  assert.equal((await watcher.next()).peer.online, true);
  second.ws.send("ping");
  assert.equal(await second.next(), "pong");
  assert.equal(watcher.inbox.length, 0, "不應誤報斷線");
  watcher.ws.close();
  second.ws.close();
});

test("不同房間互不相通；未加入的連線收不到也送不出內容", async () => {
  const room = newRoom();
  const a = await member(room, "a", "小明");
  const other = await member(newRoom(), "b", "小華");
  const lurker = await socket(room.code);
  await other.state({ pos: POS });
  await a.state({ pos: POS });
  lurker.send({ t: "state", data: "AAAA" });
  await quiet();
  assert.deepEqual([a.inbox, other.inbox, lurker.inbox], [[], [], []]);
  for (const c of [a, other, lurker]) c.ws.close();
});

test("舊版網頁會被請去重新整理；內容過大或太頻繁會被忽略", async () => {
  const room = newRoom();
  const old = await socket(room.code);
  old.send({ t: "join", key: "a".repeat(32), name: "小明" });
  assert.equal((await old.next()).closed, 4002);

  const a = await member(room, "a", "小明");
  const b = await member(room, "b", "小華");
  await a.next();
  b.send({ t: "state", data: "A".repeat(1300) });
  for (let i = 0; i < 80; i++) b.send({ t: "state", data: "AAAA" });
  await quiet();
  assert.equal(a.inbox.length, 59, "10 秒內最多 60 則，過大的那則也計入");
  a.ws.close();
  b.ws.close();
});

test("HTTP 路由", async () => {
  const code = newRoomCode();
  assert.equal((await fetch(`${BASE}/ws/${code}`)).status, 426);
  assert.equal((await fetch(`${BASE}/ws/nope`)).status, 404);
  const page = await fetch(`${BASE}/r/${code}`, { headers: { "Sec-Fetch-Mode": "navigate" } });
  assert.equal(page.status, 200);
  assert.match(await page.text(), /找到彼此/);
});
