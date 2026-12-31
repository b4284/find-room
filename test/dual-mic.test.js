import assert from "node:assert/strict";
import { test } from "node:test";
import { findSnaps, judge, judgeSnaps, LISTEN_S, makeSweeps } from "../public/dual-mic.js";

const RATE = 48000;

function seeded(seed) {
  return () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 2 ** 31 - 1;
  };
}

/** 把 source 延遲 samples（可以不是整數）後加到 out */
function add(out, source, samples, gain) {
  const whole = Math.floor(samples);
  const part = samples - whole;
  for (let i = 0; i < source.length; i++) {
    if (i + whole + 1 >= out.length) break;
    out[i + whole] += gain * (1 - part) * source[i];
    out[i + whole + 1] += gain * part * source[i];
  }
}

/** 一支手機：兩個喇叭、兩支麥克風。paths[喇叭][麥克風] 是距離（公尺） */
function phone({ paths, latency = 0.18, noise = 0.0005, seed = 1, offset = 0, echo = 0.4 }) {
  const random = seeded(seed);
  const sweeps = makeSweeps(RATE);
  return [0, 1].map((mic) => {
    const out = new Float32Array(Math.ceil(LISTEN_S * RATE)).map(() => noise * random());
    for (const speaker of [0, 1]) {
      const d = paths[speaker][mic];
      const at = (latency + d / 343) * RATE + (mic ? offset : 0);
      add(out, sweeps[speaker], at, 0.02 / d);
      add(out, sweeps[speaker], at + 0.0021 * RATE, (echo * 0.02) / d); // 桌面或手的反射
    }
    return out;
  });
}

const REAL = [[0.02, 0.15], [0.16, 0.02]]; // 左喇叭在頂部，右喇叭在底部

test("兩支真的麥克風：換喇叭時，時間差跟著變", () => {
  for (let seed = 1; seed <= 5; seed++) {
    const { verdict, shift } = judge(phone({ paths: REAL, seed, latency: 0.05 * seed }), RATE);
    assert.equal(verdict, "two");
    assert.ok(Math.abs(shift + 787) < 60, `${shift}`);
  }
});

test("同一個聲音複製成兩份，即使音量不同或多了一點雜訊", () => {
  const [one] = phone({ paths: REAL });
  const random = seeded(9);
  assert.equal(judge([one, one.slice()], RATE).verdict, "copy");
  assert.equal(judge([one, one.map((v) => 0.5 * v)], RATE).verdict, "copy");
  assert.equal(judge([one, one.map((v) => v + 1e-5 * random())], RATE).verdict, "copy");
});

test("同一支麥克風，但其中一份晚一點或處理過，不算兩支", () => {
  const [one] = phone({ paths: REAL });
  const late = new Float32Array(one.length);
  add(late, one, 12, 1);
  assert.equal(judge([one, late], RATE).verdict, "unclear");
  const softened = one.map((v, i) => 0.6 * v + 0.4 * (one[i - 1] ?? 0));
  assert.notEqual(judge([one, softened], RATE).verdict, "two");
});

test("一邊沒聲音、聽不到喇叭", () => {
  const [one] = phone({ paths: REAL });
  assert.equal(judge([one, new Float32Array(one.length)], RATE).verdict, "silent");
  const random = seeded(3);
  const hiss = () => one.map(() => 0.01 * random());
  assert.equal(judge([hiss(), hiss()], RATE).verdict, "deaf");
});

test("分開打開兩支麥克風：起點不同步，也看得出是不是兩支", () => {
  const two = phone({ paths: REAL, offset: 1700 });
  assert.equal(judge(two, RATE, { separate: true }).verdict, "two");
  const [one] = phone({ paths: REAL });
  const late = new Float32Array(one.length);
  add(late, one, 1700, 1);
  assert.equal(judge([one, late], RATE, { separate: true }).verdict, "unclear");
  assert.equal(judge([one, one.slice()], RATE, { separate: true }).verdict, "unclear");
});

test("在手機兩端彈指", () => {
  const record = (lag, seed) => {
    const random = seeded(seed);
    const click = Float32Array.from({ length: 300 }, (_, i) => Math.exp(-i / 40) * random());
    return [0, lag].map((d) => {
      const out = new Float32Array(5 * RATE).map(() => 0.0005 * random());
      for (const at of [0.9, 2.1, 3.4]) add(out, click, at * RATE + 100 + d, 0.3);
      return out;
    });
  };
  const top = findSnaps(record(22, 1), RATE);
  const bottom = findSnaps(record(-22, 2), RATE);
  assert.equal(top.length, 3);
  const { verdict, shift } = judgeSnaps(top, bottom);
  assert.equal(verdict, "two");
  assert.ok(Math.abs(shift + 917) < 60, `${shift}`);
  assert.equal(judgeSnaps(top, findSnaps(record(22, 5), RATE)).verdict, "unclear");
  assert.equal(judgeSnaps(top, []).verdict, "few");
});
