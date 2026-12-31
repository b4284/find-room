import assert from "node:assert/strict";
import { test } from "node:test";
import { CODE_BYTES, combine, distance, makeSignals, makeTrain, measureGap, pathAround } from "../public/ranging.js";
import { gaussian, random, record } from "./acoustics.js";

const signals = (seed) => {
  const rnd = random(seed);
  return makeSignals(Uint8Array.from({ length: CODE_BYTES }, () => rnd() * 256));
};
const sound = (signal) => (rate) => makeTrain(rate, signal);

/** 量一次。played：實際發出的信號，預設就是雙方說好的 */
function measure(meters, seed, { played = signals(seed), rate = { A: 48000, B: 48000 }, ...options } = {}) {
  const [first, second] = signals(seed);
  const rec = record(meters, seed, { A: sound(played[0]), B: sound(played[1]) }, { rate, ...options });
  const a = measureGap(rec.A, rate.A, first, second, true);
  const b = measureGap(rec.B, rate.B, second, first, false);
  return { a, b, meters: a.error || b.error ? null : distance(a.gap, b.gap), clear: Boolean(a.other?.clear && b.other?.clear) };
}
const near = (got, meters, within = 0.1) => assert.ok(got !== null && Math.abs(got - meters) < within, `${meters} 公尺量成 ${got}`);

test("0.5 到 10 公尺，有回音和雜音，誤差在 10 公分內", () => {
  for (const meters of [0.5, 1, 3, 5, 8, 10]) for (const seed of [1, 2]) near(measure(meters, seed).meters, meters);
});

test("直達聲比反射弱很多時，仍取直達聲", () => {
  for (const seed of [3, 4, 5]) near(measure(4, seed, { direct: 0.2 }).meters, 4);
});

test("分得出直達聲清楚和被擋住", () => {
  let missed = 0;
  for (const seed of [20, 21, 22, 23, 24, 25]) {
    if (seed < 23) assert.equal(measure(3, seed).clear, true);
    const { a, b, meters, clear } = measure(8, seed, { direct: 0.1, wall: true });
    if (clear) missed++;
    assert.ok(pathAround(meters, a.other.rise, b.other.rise) >= meters);
  }
  assert.ok(missed <= 1, `${missed} 次沒發現被擋住`);
});

test("兩台的取樣率不同也能量", () => {
  near(measure(3, 6, { rate: { A: 44100, B: 48000 } }).meters, 3);
});

test("走動時多半量得到，誤差在 20 公分內", () => {
  for (const speed of [-1.1, 0.6, 1.1]) {
    const got = [1, 2, 3, 4, 5, 6].map((seed) => measure(4, seed * 7 + 1, { speed }).meters).filter((m) => m !== null);
    assert.ok(got.length >= 5, `${speed} 公尺／秒只量到 ${got.length} 次`);
    for (const m of got) near(m, 4, 0.2);
  }
});

test("只有雜音時說聽不到，不亂給距離", () => {
  const rnd = random(9);
  const [own, other] = signals(1);
  for (let i = 0; i < 3; i++) {
    const rec = Float32Array.from({ length: 48000 * 3 }, () => 0.1 * gaussian(rnd));
    assert.equal(measureGap(rec, 48000, own, other, true).error, "own");
  }
  assert.equal(measureGap(new Float32Array(48000 * 3), 48000, own, other, true).error, "own");
  const { a, b } = measure(5, 7, { loud: 0 });
  assert.deepEqual([a.error, b.error], ["other", "other"]);
});

test("錄音中途掉了一段時不採用", () => {
  for (const at of [0.1, 0.25]) for (const n of [128, 480]) {
    assert.equal(measure(3, 8, { drop: { at, n } }).a.error, "other-broken");
  }
});

test("別人的聲音不會被當成對方", () => {
  for (const seed of [10, 11, 12]) {
    const [, stranger] = signals(seed + 500);
    const { a, meters } = measure(2, seed, { loud: 0, intruder: sound(stranger) });
    assert.equal(meters, null);
    assert.match(a.error, /^other/);
  }
});

test("每次的信號都不同，兩台算出來的相同", () => {
  assert.deepEqual(signals(1), signals(1));
  assert.notDeepEqual(signals(1), signals(2));
});

test("合成多次結果：排除少數量錯的，差太多就不給距離", () => {
  near(combine([3.02, 3.0, 4.4, 3.01, 2.99]), 3, 0.03);
  assert.equal(combine([3.0, 3.01]), null);
  assert.equal(combine([3, 3.6, 4.4, 5, 3.05]), null);
  near(combine([7.98, 7.93, 8.22, 7.66, 7.65], 0.5), 7.93, 0.01);
  assert.equal(combine([]), null);
});
