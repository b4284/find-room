// 兩台不停輪流發聲：用真的時間跑，聲音經過模擬的房間
import assert from "node:assert/strict";
import { test } from "node:test";
import { SoundLink } from "../public/sound-link.js";
import { SLOT_S } from "../public/sound-relay.js";
import { FakeAir } from "./fake-air.js";

/** 量幾秒。lag：訊息要多久才到，毫秒 */
async function chase(meters, seconds, { lag = 60, ...options } = {}) {
  const air = new FakeAir(meters, options);
  const links = {};
  const sent = [];
  const tell = (to) => async (_, body) => {
    sent.push(body);
    setTimeout(() => links[to].receive("x", structuredClone(body)), typeof lag === "function" ? lag(body) : lag);
  };
  links.A = new SoundLink({ audio: air.a, roomKey: "k".repeat(22), tell: tell("B") });
  links.B = new SoundLink({ audio: air.b, roomKey: "k".repeat(22), tell: tell("A") });
  const results = [];
  const running = links.A.follow("B", (r) => results.push(r));
  await new Promise((ok) => setTimeout(ok, seconds * 1000));
  links.A.close();
  links.B.close();
  await running;
  return { results, sent, good: results.filter((r) => !r.error) };
}

// 一次只跑一組：分析很花時間，同時跑會讓聲音晚到
test("不停輪流發聲：平均每 0.67 秒量到一次，距離正確", async () => {
  const { good, results } = await chase(4, 5.5);
  assert.ok(good.length >= 5, JSON.stringify(results.map((r) => r.error ?? r.meters)));
  for (const r of good) assert.ok(Math.abs(r.meters - 4) < 0.15, String(r.meters));
  // at 是兩段聲音的中間，不是算完的時候
  const last = good.slice(-3).map((r) => r.at);
  for (const i of [0, 1]) assert.ok(Math.abs((last[i + 1] - last[i]) / 1000 - SLOT_S) < 0.1, String(last));
});

test("訊息晚到時，另一台會自己對時", async () => {
  const { good, results } = await chase(3, 5.5, { lag: (b) => (b.kind === "relay" ? 420 : 150) });
  assert.ok(good.length >= 4, JSON.stringify(results.map((r) => r.error ?? r.meters)));
  for (const r of good) assert.ok(Math.abs(r.meters - 3) < 0.15, String(r.meters));
});

test("關掉後兩台都不再發聲", async () => {
  const { sent } = await chase(3, 2);
  const count = sent.length;
  assert.ok(count > 1);
  await new Promise((ok) => setTimeout(ok, 1500));
  assert.equal(sent.length, count);
});
