// 用模擬畫面測。真的鏡頭會有這裡沒有的問題，所以門檻通過不代表實際一定找得到
import assert from "node:assert/strict";
import { test } from "node:test";
import { cameraTilt, Spotter } from "../public/spotter.js";
import { film } from "./scene.js";

/** synced：和對方對過時，但差了 60 毫秒。回傳第一次說「找到了」是第幾秒，以及說找到時最多偏幾格（長邊 320 格約 67 度） */
function watch(options) {
  const { w = 320, h = 240, synced = true } = options;
  const spotter = new Spotter(w, h);
  let start;
  let searched = 0;
  const out = { first: null, off: 0 };
  for (const { t, gray, tilt, phase, truth } of film({ gyro: true, seconds: 4, ...options, w, h })) {
    start ??= t;
    spotter.push(gray, t, tilt);
    if (t - searched < 200) continue;
    searched = t;
    const result = spotter.search(synced ? { phase: phase - 140, slack: 200 } : null);
    if (result?.state !== "found") continue;
    const spot = spotter.locate(result);
    out.first ??= (t - start) / 1000;
    out.off = Math.max(out.off, truth ? Math.hypot((spot.x - truth.x) * w, (spot.y - truth.y) * h) : Infinity);
  }
  return out;
}

const phone = (meters) => ({ yaw: 4, pitch: -3, meters, glow: 230 });
const cases = {
  "白天街道，10 公尺": { kind: "day", target: phone(10) },
  "晚上街道，20 公尺，直拿": { kind: "night", target: phone(20), w: 240, h: 320 },
  "很暗又有人走動，10 公尺": { kind: "dark", target: phone(10) },
  "邊慢慢轉邊找": { kind: "day", pan: 10, from: -25, target: phone(8) },
  "掃得快，每秒 25 度": { kind: "night", pan: 25, from: -20, target: phone(10), seconds: 3 },
  "還沒對時": { kind: "night", synced: false, target: phone(10) },
  "手很抖": { kind: "night", shake: 1.5, target: phone(10) },
  "沒有陀螺儀": { kind: "night", gyro: false, target: phone(10) },
  "陀螺儀的方向是反的": { kind: "night", gyro: "wrong", pan: 8, from: -20, target: phone(10), seconds: 5 },
};
for (const [name, options] of Object.entries(cases)) {
  test(`${name}：找得到，而且圈對地方`, () => {
    const { first, off } = watch(options);
    assert.ok(first !== null, "沒找到");
    assert.ok(first < (options.gyro === "wrong" ? 4.5 : 2.8), `花了 ${first?.toFixed(1)} 秒`);
    assert.ok(off < 10, `偏了 ${off.toFixed(1)} 格`);
  });
}

// 畫面裡有路人、會變的螢幕，還有每秒 1、1.5、2、4 次的閃燈
for (const [kind, synced] of [["day", true], ["night", false], ["dark", true]]) {
  test(`沒有人在發光（${kind}）：不能說找到了`, () => assert.equal(watch({ kind, synced, target: null, seconds: 6, seed: 5 }).first, null));
}

test("相機的姿態：直拿、橫拿，鏡頭都朝水平", () => {
  const near = (got, want) => got.forEach((v, i) => assert.ok(Math.abs(v - want[i]) < 1e-9, `${got} ≠ ${want}`));
  const column = (m, i) => [m[i], m[3 + i], m[6 + i]];
  // 直拿面向北方：畫面往下就是地面（東、北、上）
  const upright = cameraTilt(0, 90, 0, 0);
  near(column(upright, 2), [0, 1, 0]);
  near(column(upright, 1), [0, 0, -1]);
  // 往左倒成橫的，畫面跟著轉 90 度，畫面往下仍然是地面
  const sideways = cameraTilt(0, 0, -90, 90);
  near(column(sideways, 1), [0, 0, -1]);
  assert.ok(Math.abs(column(sideways, 2)[2]) < 1e-9);
});
