import assert from "node:assert/strict";
import { test } from "node:test";
import { norm180 } from "../public/geo.js";
import { sideOf, Tracker } from "../public/tracking.js";
import { advise, Trend } from "../public/trend.js";
import { gaussian, random } from "./acoustics.js";

const rad = (d) => (d * Math.PI) / 180;
const deg = (r) => (r * 180) / Math.PI;

test("走近說變近，走遠說變遠，掉頭後會改口", () => {
  const trend = new Trend();
  const said = [];
  for (let i = 0; i < 30; i++) {
    const meters = i < 15 ? 8 - 0.4 * i : 2.4 + 0.4 * (i - 15);
    trend.add({ at: i * 670, turn: 0, meters });
    said.push(trend.now(0, i * 670));
  }
  assert.equal(said[6].way, "closer");
  assert.equal(said[14].way, "closer");
  assert.deepEqual(said[19], { way: "farther", passed: true });
  assert.equal(trend.now(90, 29 * 670).way, null, "已經轉彎了，等新的量測");
  assert.equal(trend.now(0, 29 * 670 + 7000).way, null, "太久沒有量到");
});

test("站著不動、原地轉身，或偶爾量到反射，都不說變近變遠", () => {
  const rnd = random(3);
  for (const spin of [0, 25, 60]) {
    const trend = new Trend();
    for (let i = 0; i < 40; i++) {
      const turn = spin * i;
      const meters = Math.hypot(4 - 0.4 * Math.cos(rad(turn)), 0.4 * Math.sin(rad(turn))) + 0.03 * gaussian(rnd) + (i % 13 === 7 ? 4 : 0);
      trend.add({ at: i * 670, turn, meters });
      assert.equal(trend.now(turn, i * 670).way, null);
    }
  }
});

test("提示的文字", () => {
  const far = { way: "farther", passed: false };
  assert.equal(advise({ way: "closer" }, "left", "arrow"), "正在變近，繼續走");
  assert.equal(advise(far, "left", null), "正在變遠，往左轉");
  assert.equal(advise(far, "front", null), "正在變遠，轉身往回走"); // 推算和量到的矛盾，相信量到的
  assert.equal(advise({ ...far, passed: true }, null, null), "正在變遠，走過頭了，往左或往右轉");
  assert.equal(advise({ way: null }, null, null), "往前走幾步，看是變近還是變遠");
});

/** 一個只照畫面提示走的人，在空曠的地方，對方在 4 到 9 公尺外。回傳幾秒走到，沒走到是 null。turns：有沒有方向感應器 */
function follow(seed, turns, advised = true) {
  const rnd = random(seed * 7717);
  const noise = () => gaussian(rnd);
  const [trend, tracker] = [new Trend(), new Tracker()];
  const away = 4 + 5 * rnd();
  const toward = 2 * Math.PI * rnd();
  const target = [away * Math.sin(toward), away * Math.cos(toward)];
  const me = { x: 0, y: 0, turn: 360 * rnd() };
  let want = me.turn;
  let skew = 0; // 走的方向和手機朝向差多少，一直在變
  let heard = null;
  let react = 0;
  const past = [];
  for (let i = 0; i < 1200; i++) {
    me.turn += Math.max(-9, Math.min(9, norm180(want + 20 * Math.sin(i * 0.09) - me.turn)));
    skew += -0.04 * skew + 10 * noise();
    if (Math.abs(norm180(want - me.turn)) < 50) {
      me.x += 0.07 * Math.sin(rad(me.turn + skew));
      me.y += 0.07 * Math.cos(rad(me.turn + skew));
    }
    const meters = Math.hypot(target[0] - me.x - 0.4 * Math.sin(rad(me.turn)), target[1] - me.y - 0.4 * Math.cos(rad(me.turn)));
    if (meters < 1.5) return i / 10;
    past.push({ turn: me.turn, meters });
    if (i % 7 !== 6 || rnd() < 0.15) continue;
    const old = past[Math.max(0, i - 14)]; // 結果晚 1.4 秒
    const point = { turn: turns ? old.turn : null, meters: old.meters + 0.03 * noise() + (rnd() < 0.06 ? 0.3 + 0.7 * rnd() : 0), blocked: false, at: (i - 14) * 100 };
    trend.add(point);
    if (turns) tracker.add(point);
    if (!advised) {
      if (rnd() < 0.1) want = 360 * rnd();
      continue;
    }
    const guess = turns ? tracker.estimate() : null;
    const now = trend.now(turns ? me.turn : null, i * 100);
    const known = guess?.sure || guess?.rough ? guess.turn : null;
    if (known !== null && !(now.way === "farther" && Math.abs(norm180(known - me.turn)) < 60)) {
      want = known;
      heard = null;
      continue;
    }
    const text = advise(now, guess && sideOf(guess.chances, me.turn), null);
    if (text !== heard) [heard, react] = [text, i + 7 + 6 * rnd()];
    if (i < react || !react) continue;
    react = 0;
    if (text.includes("往左或往右")) want = me.turn + 90;
    else if (text.includes("往右轉")) want = me.turn + 90;
    else if (text.includes("往左轉")) want = me.turn - 90;
    else if (text.includes("轉身")) want = me.turn + 180;
  }
  return null;
}

test("照著提示走，走得到對方身邊", () => {
  const seeds = Array.from({ length: 24 }, (_, i) => i + 1);
  const arrived = (...args) => seeds.filter((seed) => follow(seed, ...args) !== null).length / seeds.length;
  const [guided, distance, wander] = [arrived(true), arrived(false), arrived(false, false)];
  assert.ok(guided >= 0.9, `有方向感應器時 ${guided}`);
  assert.ok(distance >= 0.6, `只有距離時 ${distance}`);
  assert.ok(wander < 0.4, `亂走也有 ${wander}，這個測試太簡單`);
});
