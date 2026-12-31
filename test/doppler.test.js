import assert from "node:assert/strict";
import { test } from "node:test";
import { approachSpeed, compareMotion, forwardMotion, packSpeed, packWeight, TONES, unpackApproach } from "../public/doppler.js";
import { push } from "./doppler-room.js";

const judge = (options) => {
  const { rec, rate, motion } = push(options);
  const heard = approachSpeed(rec, rate, TONES.still);
  return { ...compareMotion(forwardMotion(motion), heard), snr: heard.snr };
};

test("諧波和互調都離另一台的頻率很遠", () => {
  for (const [mine, theirs] of [[TONES.mover, TONES.still], [TONES.still, TONES.mover]]) {
    const made = [];
    for (const a of mine) {
      made.push(a, 2 * a, 3 * a);
      for (const b of mine) {
        made.push(a + b, Math.abs(a - b));
        for (const c of mine) made.push(Math.abs(a + b - c));
      }
    }
    for (const t of theirs) for (const m of made) assert.ok(Math.abs(t - m) >= 360, `${m} 太靠近 ${t}`);
  }
});

test("對方在前面，自己同時大聲發聲、有失真", () => {
  const r = judge({ seed: 1, own: 0.8, other: 0.005 });
  assert.equal(r.side, "front");
  assert.ok(r.slope > 0.7);
});

test("對方在後面", () => assert.equal(judge({ seed: 2, angle: 180, blocked: 0 }).side, "back"));

test("iPhone 的加速度正負號相反，取樣率不同", () => {
  assert.equal(judge({ seed: 3, ios: true, rate: 44100 }).side, "front");
  assert.equal(judge({ seed: 4, ios: true, angle: 180, blocked: 0 }).side, "back");
});

test("沒有不含重力的加速度時也能用", () => assert.equal(judge({ seed: 5, linear: false }).side, "front"));

test("沒聽到對方，或手機沒動，就不給方向", () => {
  assert.equal(judge({ seed: 6, other: 0 }).why, "faint");
  assert.equal(judge({ seed: 7, reach: 0.01 }).why, "still");
});

test("傳給另一台的速度可以還原", () => {
  const speed = Float64Array.from({ length: 430 }, (_, i) => Math.sin(i / 15));
  const text = [packSpeed(speed), packWeight(speed.map(() => 1))];
  assert.ok(text.join("").length < 600); // 加密後一則訊息最多 1200 個字
  const back = unpackApproach(...text);
  assert.equal(back.speed.length, 430);
  assert.equal(back.weight[200], 1);
  for (let i = 0; i < 420; i++) assert.ok(Math.abs(back.speed[i] - speed[i]) < 0.02);
});
