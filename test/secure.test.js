import assert from "node:assert/strict";
import { test } from "node:test";
import { newRoomCode, ROOM_CODE } from "../public/protocol.js";
import { isRoomKey, newRoomKey, SecureRoom } from "../public/secure.js";

const CODE = "abcd2345";
const KEY = newRoomKey();
const open = (device, code = CODE, key = KEY) => SecureRoom.open(code, key, device);

test("代碼和金鑰的格式", () => {
  for (let i = 0; i < 200; i++) {
    assert.match(newRoomCode(), ROOM_CODE);
    assert.ok(isRoomKey(newRoomKey()));
  }
  assert.ok(!isRoomKey(""));
  assert.ok(!isRoomKey(KEY.slice(1)));
});

test("同房間的人解得開，內容不變", async () => {
  const [a, b] = await Promise.all([open("a"), open("b")]);
  const got = await b.openState(await a.sealState({ name: "小明", pos: { lat: 25.03 } }), a.id);
  assert.equal(got.name, "小明");
  assert.equal(got.pos.lat, 25.03);
});

test("金鑰不同、換了房間、內容被改，都解不開", async () => {
  const [a, b] = await Promise.all([open("a"), open("b")]);
  const sealed = await a.sealState({ name: "小明" });
  assert.equal(await (await open("b", CODE, newRoomKey())).openState(sealed, a.id), null);
  assert.equal(await (await open("b", "abcd2346")).openState(sealed, a.id), null);
  const flipped = (sealed[40] === "A" ? "B" : "A") + sealed.slice(41);
  assert.equal(await b.openState(sealed.slice(0, 40) + flipped, a.id), null);
  assert.equal(await b.openState("不是密文", a.id), null);
});

test("伺服器不能張冠李戴：換寄件人、換收件人、把訊息當狀態", async () => {
  const [a, b, c] = await Promise.all([open("a"), open("b"), open("c")]);
  const state = await a.sealState({ name: "小明" });
  assert.equal(await b.openState(state, c.id), null);
  const msg = await a.sealMessage({ kind: "call" }, b.id);
  assert.equal((await b.openMessage(msg, a.id)).kind, "call");
  assert.equal(await c.openMessage(msg, a.id), null);
  assert.equal(await b.openMessage(msg, c.id), null);
  assert.equal(await b.openState(msg, a.id), null);
});

test("seq 只會變大，相同內容每次密文都不同", async () => {
  const [a, b] = await Promise.all([open("a"), open("b")]);
  const sealed = await Promise.all([1, 2, 3].map(() => a.sealState({ name: "小明" })));
  assert.equal(new Set(sealed).size, 3);
  const [x, y, z] = await Promise.all(sealed.map((s) => b.openState(s, a.id)));
  assert.ok(x.seq < y.seq && y.seq < z.seq);
});

test("同一支手機在不同房間，伺服器看到的身分不同", async () => {
  const [a, b] = await Promise.all([open("a"), open("a", "abcd2346")]);
  assert.notEqual(a.memberKey, b.memberKey);
  assert.notEqual(a.id, b.id);
});
