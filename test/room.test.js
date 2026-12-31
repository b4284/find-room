// 對著真的本機伺服器測房間行為：先執行 npm run dev，再執行 npm test
import assert from "node:assert/strict";
import { test } from "node:test";

const BASE = process.env.BASE ?? "http://127.0.0.1:8787";
const ALPHABET = "23456789abcdefghjkmnpqrstuvwxyz";
const roomCode = () => Array.from({ length: 8 }, () => ALPHABET[Math.floor(Math.random() * 31)]).join("");
const KEY = { a: "a".repeat(32), b: "b".repeat(32), c: "c".repeat(32) };

async function client(room, key, name) {
  const ws = new WebSocket(`${BASE.replace("http", "ws")}/ws/${room}`);
  const inbox = [];
  const waiting = [];
  const push = (m) => (waiting.length ? waiting.shift()(m) : inbox.push(m));
  ws.onmessage = (e) => push(e.data === "pong" ? "pong" : JSON.parse(e.data));
  ws.onclose = (e) => push({ closed: e.code });
  await new Promise((ok, no) => ((ws.onopen = ok), (ws.onerror = no)));
  const c = {
    ws,
    inbox,
    send: (m) => ws.send(JSON.stringify(m)),
    next: () =>
      inbox.length
        ? Promise.resolve(inbox.shift())
        : new Promise((ok, no) => {
            const t = setTimeout(() => no(new Error("等不到訊息")), 3000);
            waiting.push((m) => (clearTimeout(t), ok(m)));
          }),
  };
  if (key) {
    c.send({ t: "join", key, name });
    c.welcome = await c.next();
  }
  return c;
}
const pos = (lat) => ({ t: "pos", lat, lng: 121, acc: 5, age: 1000 });

test("位置轉送、斷線保留、重連還原、主動離開", async () => {
  const room = roomCode();
  const a = await client(room, KEY.a, "小明");
  assert.deepEqual(a.welcome.peers, []);

  const b = await client(room, KEY.b, "小華");
  assert.equal(b.welcome.peers[0].name, "小明");
  assert.equal((await a.next()).peer.name, "小華");

  b.send(pos(25));
  const got = (await a.next()).peer;
  assert.equal(got.pos.lat, 25);
  assert.ok(got.pos.age >= 1000 && got.pos.age < 1500, `age ${got.pos.age}`);
  assert.equal(JSON.stringify(got).includes(KEY.b), false, "不可洩漏密鑰");

  b.send({ t: "away", away: true });
  assert.equal((await a.next()).peer.away, true);

  b.ws.close();
  const off = (await a.next()).peer;
  assert.equal(off.online, false);
  assert.equal(off.pos.lat, 25);

  // 晚到的人也看得到斷線者的最後位置
  const c = await client(room, KEY.c, "阿美");
  assert.equal(c.welcome.peers.find((p) => p.name === "小華").pos.lat, 25);
  await a.next();

  const b2 = await client(room, KEY.b, "小華");
  const back = (await a.next()).peer;
  assert.equal(back.id, got.id);
  assert.equal(back.online, true);
  assert.equal(back.pos.lat, 25);

  b2.send({ t: "leave" });
  assert.deepEqual(await a.next(), { t: "gone", id: got.id });
  a.ws.close();
  c.ws.close();
});

test("同一支手機開第二個分頁會取代第一個", async () => {
  const room = roomCode();
  const watcher = await client(room, KEY.a, "小明");
  const first = await client(room, KEY.b, "小華");
  await watcher.next();
  const second = await client(room, KEY.b, "小華");
  assert.equal(second.welcome.peers.length, 1);
  assert.equal((await first.next()).closed, 4000);
  assert.equal((await watcher.next()).peer.online, true);
  second.ws.send("ping");
  assert.equal(await second.next(), "pong");
  assert.equal(watcher.inbox.length, 0, "不應誤報斷線");
  watcher.ws.close();
  second.ws.close();
});

test("請對方發光：只有本人收到，狀態會通知大家，太頻繁會被忽略", async () => {
  const room = roomCode();
  const a = await client(room, KEY.a, "小明");
  const b = await client(room, KEY.b, "小華");
  const c = await client(room, KEY.c, "阿美");
  await a.next(); // b 加入
  await a.next(); // c 加入
  await b.next(); // c 加入

  a.send({ t: "call", to: b.welcome.id });
  a.send({ t: "call", to: b.welcome.id });
  assert.deepEqual(await b.next(), { t: "call", from: "小明" });
  b.send({ t: "beacon", on: "called" });
  assert.equal((await a.next()).peer.beacon, "called");
  assert.equal((await c.next()).peer.beacon, "called", "c 先收到的應是狀態，不是呼叫");
  assert.deepEqual(b.inbox, []);

  // 遠端停止：叫起來的可以停，他自己按的不行
  a.send({ t: "hush", to: b.welcome.id });
  assert.deepEqual(await b.next(), { t: "hush" });
  b.send({ t: "beacon", on: false });
  assert.equal((await a.next()).peer.beacon, false);
  b.send({ t: "beacon", on: "self" });
  assert.equal((await a.next()).peer.beacon, "self");
  a.send({ t: "hush", to: b.welcome.id });
  b.ws.send("ping");
  assert.equal(await b.next(), "pong");
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(b.inbox, []);

  b.ws.close();
  assert.equal((await a.next()).peer.beacon, false);
  a.ws.close();
  c.ws.close();
});

test("不同房間互不相通；未加入的連線收不到也送不出位置", async () => {
  const room = roomCode();
  const a = await client(room, KEY.a, "小明");
  const other = await client(roomCode(), KEY.b, "小華");
  const lurker = await client(room);
  other.send(pos(1));
  lurker.send(pos(2));
  a.send(pos(3));
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual([a.inbox, other.inbox, lurker.inbox], [[], [], []]);
  for (const c of [a, other, lurker]) c.ws.close();
});

test("HTTP 路由", async () => {
  assert.equal((await fetch(`${BASE}/ws/${roomCode()}`)).status, 426);
  assert.equal((await fetch(`${BASE}/ws/nope`)).status, 404);
  const page = await fetch(`${BASE}/r/${roomCode()}`, { headers: { "Sec-Fetch-Mode": "navigate" } });
  assert.equal(page.status, 200);
  assert.match(await page.text(), /找到彼此/);
});
