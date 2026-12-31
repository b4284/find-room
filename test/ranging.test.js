// 用算出來的錄音測距離：有房間反射、雜音、各自的時鐘和取樣率
import assert from "node:assert/strict";
import { test } from "node:test";
import { chirps, CODE_BYTES, coded, distance, makeTrain, measureGap, median } from "../public/ranging.js";

const SPEED = 344.5;
const SELF = 0.12;

/** 固定種子的亂數，每次結果都一樣 */
function random(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const gaussian = (rnd) => Math.sqrt(-2 * Math.log(1 - rnd())) * Math.cos(2 * Math.PI * rnd());

/** 把 sound（取樣率 from）以 gain 加進錄音，從第 at 秒開始 */
function mix(rec, rate, sound, from, at, gain) {
  const start = Math.ceil(at * rate);
  for (let i = start; i < rec.length; i++) {
    const x = (i / rate - at) * from;
    const j = Math.floor(x);
    if (j + 1 >= sound.length) break;
    rec[i] += gain * (sound[j] + (x - j) * (sound[j + 1] - sound[j]));
  }
}

const code = (seed) => {
  const rnd = random(seed);
  return coded(Uint8Array.from({ length: CODE_BYTES }, () => rnd() * 256));
};
const CHIRPS = { A: chirps(true), B: chirps(false) };
const codes = (seed) => ({ A: code(seed * 1000), B: code(seed * 1000 + 1) });

/** 量一次。signals：發出的信號；expect：以為對方會發的信號。回傳距離，聽不到時回傳錯誤 */
function simulate(meters, { seed = 1, rateA = 48000, rateB = 48000, noise = 0.003, direct = 1, echoes = 12, drop = 0, dropAt = 0.3, signals = CHIRPS, expect = signals, intruder } = {}) {
  const rnd = random(seed);
  const at = { A: 0.35 + rnd() * 0.2, B: 1.9 + rnd() * 0.3 };
  const sound = { A: makeTrain(rateA, signals.A), B: makeTrain(rateB, signals.B) };
  const rate = { A: rateA, B: rateB };
  // 兩個方向走同一條路徑，反射也相同
  const paths = Array.from({ length: echoes }, () => {
    const extra = 0.3 + rnd() * 12;
    return { d: meters + extra, gain: ((0.7 * rnd()) / (meters + extra)) * Math.exp(-extra / 15) };
  });
  const hear = (me, other) => {
    // 時鐘快慢差 40 ppm
    const r = rate[me] * (me === "A" ? 1 : 1.00004);
    let rec = new Float32Array(Math.round(3.4 * rate[me]));
    mix(rec, r, sound[me], rate[me], at[me] + SELF / SPEED, 1);
    mix(rec, r, sound[other], rate[other], at[other] + meters / SPEED, (direct * 0.12) / Math.max(meters, 0.2));
    for (const p of paths) mix(rec, r, sound[other], rate[other], at[other] + p.d / SPEED, 0.12 * p.gain);
    // 別人的聲音和對方的重疊，而且更大聲
    if (intruder) mix(rec, r, intruder, 48000, at[other] + 0.012, 0.08);
    for (let i = 0; i < rec.length; i++) rec[i] = Math.max(-1, Math.min(1, rec[i] + noise * gaussian(rnd)));
    if (drop && me === "A") {
      // 錄音在對方發聲途中掉了一小段
      const cut = Math.round((at.B + dropAt) * rate.A);
      rec = Float32Array.from([...rec.subarray(0, cut), ...rec.subarray(cut + drop)]);
    }
    return rec;
  };
  const a = measureGap(hear("A", "B"), rateA, signals.A, expect.B, true);
  const b = measureGap(hear("B", "A"), rateB, signals.B, expect.A, false);
  return a.error || b.error ? { error: [a.error, b.error] } : { meters: distance(a.gap, b.gap), a, b };
}

test("0.3 到 10 公尺，有反射和雜音，誤差在 10 公分內", () => {
  for (const meters of [0.3, 1, 3, 5, 10]) {
    for (const pick of [() => CHIRPS, codes]) {
      const got = [1, 2, 3].map((seed) => simulate(meters, { seed, signals: pick(seed) }).meters);
      assert.ok(Math.abs(median(got) - meters) < 0.1, `${meters} 公尺量成 ${got}`);
    }
  }
});

test("兩台的取樣率不同也能量", () => {
  for (const signals of [CHIRPS, codes(3)]) {
    const { meters } = simulate(3, { rateA: 44100, rateB: 48000, signals });
    assert.ok(Math.abs(meters - 3) < 0.1, `量成 ${meters}`);
  }
});

test("收到的音量：距離加倍，少 6 dB；自己的聲音接近滿格", () => {
  const [near, far] = [2, 4].map((m) => simulate(m, { echoes: 0 }).a);
  assert.ok(Math.abs(near.other.level - far.other.level - 6) <= 1, `${near.other.level}、${far.other.level}`);
  assert.ok(Math.abs(near.own.level) <= 1, `${near.own.level}`);
});

test("直達聲比反射弱時，仍取直達聲", () => {
  const { meters } = simulate(4, { direct: 0.5, echoes: 0 });
  assert.ok(Math.abs(meters - 4) < 0.1, `量成 ${meters}`);
  const blocked = simulate(4, { seed: 5, direct: 0.6, echoes: 30 });
  assert.ok(Math.abs(blocked.meters - 4) < 0.1, `量成 ${blocked.meters}`);
});

test("只有雜音時說聽不到，不亂給距離", () => {
  const rnd = random(9);
  for (let i = 0; i < 5; i++) {
    const rec = Float32Array.from({ length: 48000 * 3 }, () => 0.1 * gaussian(rnd));
    assert.equal(measureGap(rec, 48000, CHIRPS.A, CHIRPS.B, true).error, "own");
  }
  assert.equal(measureGap(new Float32Array(48000 * 3), 48000, CHIRPS.A, CHIRPS.B, true).error, "own");
  assert.deepEqual(simulate(5, { direct: 0, echoes: 0 }).error, ["other", "other"]);
});

test("錄音中途掉了一段時不採用", () => {
  assert.deepEqual(simulate(3, { drop: 480 }).error, ["other-broken", undefined]);
});

test("錄音在第一個音之後掉了一段，也不會錯開一整個音", () => {
  for (const drop of [441, 960]) {
    const got = simulate(3, { drop, dropAt: 0.12 });
    assert.deepEqual(got.error, ["other-broken", undefined]);
  }
});

test("用別的隨機碼發出的聲音不會被當成對方", () => {
  const got = simulate(1, { signals: codes(1), expect: codes(2) });
  assert.deepEqual(got.error, ["other", "other"]);
});

test("別的房間同時在旁邊量，編碼信號仍量得到", () => {
  const signals = codes(1);
  const outsider = makeTrain(48000, code(77));
  const got = simulate(3, { signals, intruder: outsider });
  assert.ok(Math.abs(got.meters - 3) < 0.1, `量成 ${JSON.stringify(got.error ?? got.meters)}`);
});
