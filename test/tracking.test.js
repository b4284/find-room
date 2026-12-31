import assert from "node:assert/strict";
import { test } from "node:test";
import { norm180 } from "../public/geo.js";
import { StepFilter } from "../public/sensors.js";
import { Tracker } from "../public/tracking.js";
import { gaussian, random } from "./acoustics.js";

const rad = (d) => (d * Math.PI) / 180;

/**
 * 模擬一個人拿著手機，對方在 7 公尺外不動。move(狀態)：這 0.1 秒要轉向哪裡、有沒有在走。
 * 步伐長短、手機沒有對準走的方向、漏數和多數的步都是隨機的。回傳每次更新時的方向誤差。
 */
function wander(seed, seconds, move) {
  const rnd = random(seed * 9973);
  const noise = () => gaussian(rnd);
  const stride = 0.5 + 0.25 * rnd();
  const skew = 8 * noise();
  const toward = 360 * rnd();
  const target = [7 * Math.sin(rad(toward)), 7 * Math.cos(rad(toward))];
  const me = { x: 0, y: 0, turn: 360 * rnd(), t: 0, found: null };
  const start = me.turn;
  const tracker = new Tracker();
  const errors = [];
  let walked = 0;
  let late = 0;
  for (let i = 0; i < seconds * 10; i++) {
    me.t = i / 10;
    const { turn = me.turn, walk = false } = move(me, start);
    const by = Math.max(-6, Math.min(6, norm180(turn - me.turn)));
    me.turn += by + 0.3 * noise();
    if (walk) {
      me.x += 0.11 * Math.sin(rad(me.turn + skew));
      me.y += 0.11 * Math.cos(rad(me.turn + skew));
      walked += 0.11;
      if (walked > stride) {
        walked = 0;
        if (rnd() > 0.1) tracker.step(me.t * 1000);
      }
    } else if (Math.abs(by) > 3 && rnd() < 0.03) tracker.step(me.t * 1000);
    if (Math.hypot(target[0] - me.x, target[1] - me.y) < 1.5) return { errors, arrived: true };
    if (i % 7 !== 6) continue; // 每 0.7 秒量一次
    if (rnd() < (walk ? 0.55 : 0.9)) {
      const [px, py] = [me.x + 0.35 * Math.sin(rad(me.turn)), me.y + 0.35 * Math.cos(rad(me.turn))];
      // 相鄰兩次共用一段聲音，常常一起錯
      if (rnd() > 0.5) late = rnd() < 0.07 ? 0.2 + 1.5 * rnd() : 0;
      const meters = Math.hypot(target[0] - px, target[1] - py) + 0.07 * noise() + late;
      tracker.add({ turn: me.turn, meters, blocked: false, at: me.t * 1000 });
    }
    const guess = tracker.estimate();
    me.found = guess?.sure ? guess.turn : null;
    if (me.found !== null) errors.push(Math.abs(norm180(me.found - (Math.atan2(target[0] - me.x, target[1] - me.y) * 180) / Math.PI)));
  }
  return { errors, arrived: false };
}

test("原地慢慢轉，就找得到方向", () => {
  for (const seed of [1, 2, 3, 4]) {
    const { errors } = wander(seed, 45, (me, start) => ({ turn: start + 15 * me.t }));
    assert.ok(errors.length > 3, "沒有找到方向");
    assert.ok(errors.filter((e) => e > 45).length <= errors.length * 0.1, `差了 ${errors.map(Math.round)}`);
  }
});

test("亂走幾步之後跟著箭頭，走得到對方那裡", () => {
  for (const seed of [1, 2, 3]) {
    const { arrived } = wander(seed, 100, (me, start) => ({
      turn: me.found ?? start + 100 * Math.floor(me.t / 6),
      walk: me.t % 5 < 3.2,
    }));
    assert.ok(arrived);
  }
});

test("還不夠準時，先說大概在哪一邊", () => {
  let rough = 0;
  let wrong = 0;
  for (const seed of [1, 2, 3, 4, 5, 6]) {
    const rnd = random(seed * 31);
    const tracker = new Tracker();
    const toward = 360 * rnd();
    for (let i = 0; i < 40; i++) {
      const turn = 25 * i;
      const meters = Math.hypot(5 * Math.sin(rad(toward)) - 0.4 * Math.sin(rad(turn)), 5 * Math.cos(rad(toward)) - 0.4 * Math.cos(rad(turn)));
      tracker.add({ turn, meters: meters + 0.04 * gaussian(rnd), blocked: false, at: i * 670 });
      const guess = tracker.estimate();
      assert.ok(!(guess?.sure && guess.rough));
      if (!guess?.rough) continue;
      rough++;
      if (Math.abs(norm180(guess.turn - toward)) > 90) wrong++;
    }
  }
  assert.ok(rough > 5, `只有 ${rough} 次`);
  assert.ok(wrong <= rough * 0.1, `${rough} 次裡有 ${wrong} 次指錯邊`);
});

test("站著不動時沒有線索，不給方向", () => {
  for (const seed of [1, 2, 3]) assert.equal(wander(seed, 40, () => ({})).errors.length, 0);
});

test("數得出步數，拿著不動或慢慢轉時不會亂數", () => {
  const count = (size) => {
    const filter = new StepFilter();
    let steps = 0;
    for (let ms = 0; ms < 20_000; ms += 16) if (filter.push(size(ms / 1000), ms)) steps++;
    return steps;
  };
  const rnd = random(5);
  // 每秒 1.8 步，上下晃動約 2.5 m/s²
  const walking = count((t) => 9.8 + 2.5 * Math.sin(2 * Math.PI * 1.8 * t) + 0.3 * gaussian(rnd));
  assert.ok(Math.abs(walking - 36) <= 3, `數成 ${walking} 步`);
  assert.equal(count((t) => 9.8 + 0.3 * Math.sin(2 * Math.PI * 0.4 * t) + 0.2 * gaussian(rnd)), 0);
});

test("走動卻沒數到步時，不會把走動當成轉身而指錯方向", () => {
  let shown = 0;
  let wrong = 0;
  for (const seed of [1, 2, 3, 4, 5, 6]) {
    const rnd = random(seed * 6007);
    const tracker = new Tracker();
    const away = 3 + 3 * rnd();
    const reach = 0.25 + 0.3 * rnd();
    const me = { x: 0, y: 0, turn: 360 * rnd() };
    let walk = false;
    for (let i = 0; i < 450; i++) {
      if (i % 60 === 0) walk = rnd() < 0.5;
      me.turn += walk ? 1.8 : 4.5;
      if (walk) {
        me.x += 0.045 * Math.sin(rad(me.turn));
        me.y += 0.045 * Math.cos(rad(me.turn));
      }
      if (i % 7 !== 6) continue;
      const [px, py] = [me.x + reach * Math.sin(rad(me.turn)), me.y + reach * Math.cos(rad(me.turn))];
      tracker.add({ turn: me.turn, meters: Math.hypot(px, away - py) + 0.03 * gaussian(rnd), blocked: false, at: i * 100 });
      const guess = tracker.estimate();
      if (!guess?.sure) continue;
      shown++;
      if (Math.abs(norm180(guess.turn - (Math.atan2(-me.x, away - me.y) * 180) / Math.PI)) > 60) wrong++;
    }
  }
  assert.ok(shown > 50, `只有 ${shown} 次有方向`);
  assert.ok(wrong <= shown * 0.08, `${shown} 次裡有 ${wrong} 次指錯`);
});

test("結果晚兩秒才算出來時，用發聲當時的位置", () => {
  // 朝 0 度走，對方在正前方 6 公尺。每次量測都在兩秒、大約 4 步之後才收到
  const late = [];
  const tracker = new Tracker();
  let error = 0;
  let count = 0;
  let turn = 0;
  let y = 0;
  for (let i = 0; i < 300; i++) {
    const at = i * 100;
    turn += 6;
    const walking = i % 100 >= 60 && y < 3.5;
    if (walking && i % 5 === 0) {
      y += 0.6;
      tracker.step(at);
    }
    const [px, py] = [0.4 * Math.sin(rad(turn)), y + 0.4 * Math.cos(rad(turn))];
    if (i % 7 === 6) late.push({ turn, meters: Math.hypot(px, 6 - py), blocked: false, at });
    if (late[0]?.at <= at - 2000) tracker.add(late.shift());
    const guess = i % 7 === 6 && tracker.estimate();
    if (!guess?.sure) continue;
    count++;
    error = Math.max(error, Math.abs(norm180(guess.turn)));
  }
  assert.ok(count > 10, `只有 ${count} 次有方向`);
  assert.ok(error < 30, `最多差 ${Math.round(error)} 度`);
});

test("走走停停又漏數步時，箭頭不會偏到旁邊", () => {
  // 照實測的情況：先背對對方走遠，再走回來，再走遠，最後在原地轉。三步只數到一步
  let shown = 0;
  let wrong = 0;
  for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
    const rnd = random(seed * 4001);
    const tracker = new Tracker();
    const reach = 0.3 + 0.25 * rnd();
    const me = { x: 0, y: 0, turn: 0 }; // 對方在 0 度、2.5 公尺外
    let walked = 0;
    for (let i = 0; i < 560; i++) {
      const t = i / 10;
      const [toward, speed] =
        t < 7 ? [40 * t, 0] : t < 11 ? [180, 0.45] : t < 14 ? [180 + 60 * (t - 11), 0] : t < 21 ? [0, 0.5] : t < 24 ? [60 * (t - 21), 0] : t < 28 ? [180, 0.5] : [180 + 40 * (t - 28), 0];
      me.turn += Math.max(-7, Math.min(7, norm180(toward - me.turn))) + 0.5 * gaussian(rnd);
      const by = (speed * (0.7 + 0.6 * rnd())) / 10;
      me.x += by * Math.sin(rad(me.turn));
      me.y += by * Math.cos(rad(me.turn));
      walked += by;
      if (walked > 0.5) {
        walked = 0;
        if (rnd() < 0.33) tracker.step(i * 100);
      }
      if (i % 7 !== 6) continue;
      const meters = Math.hypot(me.x + reach * Math.sin(rad(me.turn)), 2.5 - me.y - reach * Math.cos(rad(me.turn)));
      tracker.add({ turn: me.turn, meters: meters + 0.03 * gaussian(rnd) + (rnd() < 0.05 ? 0.6 : 0), blocked: false, at: i * 100 });
      const guess = tracker.estimate();
      if (!guess?.sure || meters < 1.2) continue;
      shown++;
      if (Math.abs(norm180(guess.turn - (Math.atan2(-me.x, 2.5 - me.y) * 180) / Math.PI)) > 45) wrong++;
    }
  }
  assert.ok(shown > 100, `只有 ${shown} 次有方向`);
  assert.ok(wrong <= shown * 0.05, `${shown} 次裡有 ${wrong} 次偏太多`);
});
