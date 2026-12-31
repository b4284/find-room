// 模擬一次推拉：房間的反射、身體遮擋、自己喇叭的干擾和失真、雜音、時鐘快慢、加速度感應器的誤差
import { TONES } from "../public/doppler.js";

const SPEED = 344.5;

export function random(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const gaussian = (rnd) => Math.sqrt(-2 * Math.log(1 - rnd())) * Math.cos(2 * Math.PI * rnd());
const smooth = (u) => (u <= 0 ? 0 : u >= 1 ? 1 : u * u * u * (10 - 15 * u + 6 * u * u));

/**
 * angle：對方在手機前方偏右幾度，180 是正後方。blocked：直達聲被身體擋掉幾 dB。
 * own：這台自己發聲的音量（0 是不發聲），other：對方在 1 公尺外的音量。
 */
export function push({ seed = 1, angle = 0, meters = 3, blocked = angle > 90 ? 10 : 0, own = 0.5, other = 0.02, noise = 0.001,
  reflect = 0.5, reach = 0.35, swing = 0.5, lag = 0.1, tilt = 0.4, ios = false, linear = true, rate = 48000, seconds = 8.6, ppm = 40 } = {}) {
  const rnd = random(seed * 7919);
  // 推出去、停、拉回來、停，三次。每次的時間和幅度都不太一樣
  const moves = [];
  for (let k = 0; k < 6; k++) {
    moves.push({ at: 1.2 + 1.1 * k + 0.15 + 0.2 * rnd(), long: swing * (0.85 + 0.3 * rnd()), by: (k % 2 ? -1 : 1) * reach * (0.85 + 0.3 * rnd()) });
  }
  const place = (t) => moves.reduce((sum, m) => sum + m.by * smooth((t - m.at) / m.long), 0);
  const drift = (t) => 0.03 * Math.sin(2 * Math.PI * 0.4 * t + seed); // 手的左右晃動

  const n = Math.round(rate * seconds);
  const rec = new Float32Array(n);
  const turn = (angle * Math.PI) / 180;
  // 每條路徑：起始長度、強度、從哪個方向來。對方不動，所以每面牆的反射也像一個不動的聲源
  const paths = [{ length: meters, gain: 10 ** (-blocked / 20) / meters, from: turn }];
  for (let i = 0; i < 40; i++) {
    const length = meters + 0.2 + 15 * rnd() ** 1.5;
    paths.push({ length, gain: (reflect * (0.3 + 0.7 * rnd()) * Math.exp((meters - length) / 10)) / length, from: 2 * Math.PI * rnd() });
  }
  const step = 48; // 相位每毫秒算一次，中間直線內插
  for (const hz of TONES.still) {
    const f = hz * (1 + ppm * 1e-6);
    const amp = other / 4 * (0.5 + rnd());
    for (const p of paths) {
      const start = rnd();
      const phase = (t) => 2 * Math.PI * (start - (f / SPEED) * (p.length - place(t) * Math.cos(p.from) - drift(t) * Math.sin(p.from)));
      let a = phase(-lag);
      for (let i = 0; i < n; i += step) {
        const b = phase((i + step) / rate - lag);
        for (let j = 0; j < step && i + j < n; j++) rec[i + j] += amp * p.gain * Math.sin(2 * Math.PI * (f * (i + j)) / rate + a + ((b - a) * j) / step);
        a = b;
      }
    }
  }
  for (let i = 0; i < n; i++) {
    let self = 0;
    if (own) for (const [k, hz] of TONES.mover.entries()) self += Math.sin(2 * Math.PI * ((hz * i) / rate + k * k * 0.17)) / 4;
    // 喇叭失真約 3%
    rec[i] = Math.max(-1, Math.min(1, rec[i] + own * (self + 0.06 * self * self + 0.06 * self ** 3) + noise * gaussian(rnd)));
  }

  const motion = [];
  const dt = 1 / 60;
  const bias = [0.05 * gaussian(rnd), 0.05 * gaussian(rnd), 0.05 * gaussian(rnd)];
  const second = (fn, t) => (fn(t + 0.01) - 2 * fn(t) + fn(t - 0.01)) / 1e-4;
  for (let t = 0; t < seconds; t += dt * (0.9 + 0.2 * rnd())) {
    const [y, x] = [second(place, t), second(drift, t)];
    const nod = tilt + 0.05 * Math.sin(2 * Math.PI * 0.9 * t); // 推拉時手腕會跟著上下擺
    const own = [x, y * Math.cos(nod), -y * Math.sin(nod)].map((v, k) => v + bias[k] + 0.1 * gaussian(rnd));
    const all = [own[0], own[1] + 9.81 * Math.sin(nod), own[2] + 9.81 * Math.cos(nod)];
    const s = ios ? -1 : 1;
    motion.push({ t, all: all.map((v) => s * v), own: linear ? own.map((v) => s * v) : null });
  }
  return { rec, rate, motion };
}
