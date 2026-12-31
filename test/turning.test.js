import assert from "node:assert/strict";
import { test } from "node:test";
import { norm180 } from "../public/geo.js";
import { advice, findDirection, MAX_ERROR, reachDistance } from "../public/turning.js";
import { gaussian, random } from "./acoustics.js";

/** 轉一圈。body：背對對方時，身體擋住直達聲的機會 */
function circle(seed, { toward, center, reach = 0.55, stops = 12, spread = 0.05, body = 0.6, late = 0, lost = 0 }) {
  const rnd = random(seed * 104729);
  const points = [];
  for (let i = 0; i < stops; i++) {
    const turn = i * (360 / stops) + 4 * gaussian(rnd);
    const angle = norm180(turn - toward);
    const behind = Math.abs(angle) > 110;
    if (behind && rnd() < lost) continue;
    const blocked = behind && rnd() < body;
    let meters = reachDistance(center, reach, angle) + spread * gaussian(rnd);
    if (blocked) meters += 0.25 * Math.abs(gaussian(rnd));
    if (rnd() < late) meters += 0.2 + 1.5 * rnd();
    points.push({ turn, meters, blocked });
  }
  return points;
}

test("各種方向和距離都找得到，誤差在 15 度內", () => {
  let seed = 1;
  for (const toward of [0, 95, 200, 355])
    for (const center of [1.5, 4, 8]) {
      const found = findDirection(circle(seed++, { toward, center }));
      assert.ok(Math.abs(norm180(found.turn - toward)) < 15, `${toward} 度找成 ${found.turn}`);
      assert.ok(found.error <= 25);
      assert.ok(Math.abs(found.meters - center) < 0.2);
    }
});

test("有幾個方向量錯或量不到，仍找得到", () => {
  for (const seed of [31, 32, 33, 34]) {
    const found = findDirection(circle(seed, { toward: 120, center: 4, late: 0.15, lost: 0.5 }));
    assert.ok(Math.abs(norm180(found.turn - 120)) < 25, `找成 ${found.turn}`);
  }
});

test("手沒有伸出去、資料太少時，不給方向", () => {
  for (const seed of [41, 42, 43, 44]) {
    assert.ok(findDirection(circle(seed, { toward: 0, center: 4, reach: 0, body: 0 })).error > MAX_ERROR);
  }
  assert.equal(findDirection(circle(45, { toward: 0, center: 4, stops: 5, body: 0 })), null);
});

test("走動時的提示", () => {
  assert.equal(advice(6, Infinity, 5.5), "walk");
  assert.equal(advice(6, 4, 6), "away");
  assert.equal(advice(6, 5, 7.8), "away");
  assert.equal(advice(6, 3, 2.2), "close");
  assert.equal(advice(6, 3, 1.2), "here");
});
