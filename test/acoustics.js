// 模擬兩台裝置在房間裡互相發聲，產生各自的錄音。
// 有牆面反射、殘響、喇叭的共振、雜音、時鐘快慢和不同的取樣率。
import { makeFft, TRAIN_S } from "../public/ranging.js";

export const SPEED = 344.5;
export const SELF = 0.12;

/** 固定種子的亂數，每次結果都一樣 */
export function random(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export const gaussian = (rnd) => Math.sqrt(-2 * Math.log(1 - rnd())) * Math.cos(2 * Math.PI * rnd());

export function convolve(x, h) {
  let size = 1;
  while (size < x.length + h.length) size *= 2;
  const fft = makeFft(size);
  const [a, ai, b, bi] = Array.from({ length: 4 }, () => new Float64Array(size));
  a.set(x);
  b.set(h);
  fft(a, ai);
  fft(b, bi);
  for (let i = 0; i < size; i++) [a[i], ai[i]] = [a[i] * b[i] - ai[i] * bi[i], -(a[i] * bi[i] + ai[i] * b[i])];
  fft(a, ai);
  return a.subarray(0, x.length + h.length).map((v) => v / size);
}

/** 在 h 的第 t 秒加一個脈衝，位置可以落在兩個取樣之間 */
function pulse(h, rate, t, gain) {
  const at = t * rate;
  for (let i = Math.max(0, Math.ceil(at) - 8); i < Math.min(h.length, at + 8); i++) {
    const u = i - at;
    h[i] += gain * (u ? Math.sin(Math.PI * u) / (Math.PI * u) : 1) * (0.5 + 0.5 * Math.cos((Math.PI * u) / 8));
  }
}

/**
 * 相距 meters 的兩點之間的回音。direct：直達聲的強弱，喇叭或麥克風背對時很弱。
 * wall：中間隔著東西，聲音要繞過去，在大約 20 毫秒內慢慢變大（照 8 公尺實測的樣子）
 */
export function room(rnd, rate, meters, direct, wall) {
  const h = new Float64Array(Math.round(rate * 0.5));
  pulse(h, rate, meters / SPEED, direct / meters);
  for (let i = 0; i < 80; i++) {
    const path = meters + 0.15 + 15 * rnd() ** 1.5;
    pulse(h, rate, path / SPEED, ((0.3 + 0.5 * rnd()) / path) * Math.exp((meters - path) / 12) * (wall ? Math.min(1, (path - meters) / 7) : 1));
  }
  // 殘響：0.45 秒衰減 60 dB
  for (let i = Math.round((meters / SPEED + 0.01) * rate); i < h.length; i++) {
    h[i] += 0.012 * gaussian(rnd) * Math.exp(-6.9 * ((i / rate - meters / SPEED) / 0.45));
  }
  return h;
}

/**
 * 走動時聽到的聲音：每條路徑的長度一直在變。直達聲以每秒 speed 公尺變遠，反射依方向不同快慢。
 * sound 從 start 秒開始播放，距離 meters 是整段聲音中間那一刻的
 */
function walking(rnd, rate, sound, meters, direct, speed) {
  const middle = sound.length / rate / 2;
  const out = new Float64Array(sound.length + Math.round(rate * 0.15));
  const path = (length, gain, v) => {
    for (let i = 0; i < out.length; i++) {
      const t = i / rate;
      const at = (t - (length + v * (t - middle)) / SPEED) * rate;
      const k = Math.floor(at);
      if (k < 1 || k + 2 >= sound.length) continue;
      const u = at - k; // 三次內插
      const [a, b, c, d] = [sound[k - 1], sound[k], sound[k + 1], sound[k + 2]];
      out[i] += gain * (b + 0.5 * u * (c - a + u * (2 * a - 5 * b + 4 * c - d + u * (3 * (b - c) + d - a))));
    }
  };
  path(meters, direct / meters, speed);
  for (let i = 0; i < 40; i++) {
    const length = meters + 0.15 + 15 * rnd() ** 1.5;
    path(length, ((0.3 + 0.5 * rnd()) / length) * Math.exp((meters - length) / 12), speed * Math.cos(2 * Math.PI * rnd()));
  }
  return out;
}

/** 喇叭的共振。同一個喇叭在兩份錄音裡的延遲相同，會互相抵消 */
export function device(rnd, rate) {
  const h = new Float64Array(200);
  h[0] = 1;
  for (let k = 0; k < 3; k++) {
    const [hz, gain, decay] = [1800 + 5000 * rnd(), 0.25 * rnd(), 0.0002 + 0.0005 * rnd()];
    for (let i = 1; i < 200; i++) h[i] += gain * Math.exp(-i / rate / decay) * Math.cos((2 * Math.PI * hz * i) / rate);
  }
  return h;
}

/**
 * trains：{ A: (rate) => 聲音, B: … }，A 先發聲。回傳 { A, B } 兩份錄音。
 * speed：兩台之間每秒變遠幾公尺，meters 是兩段聲音中間那一刻的距離。loud：對方的聲音有多大。intruder：同時在旁邊發聲的別人。drop：A 的錄音在對方開始後第 at 秒掉了 n 個取樣。
 */
export function record(meters, seed, trains, { rate = { A: 48000, B: 48000 }, direct = 0.6, noise = 1, loud = 1, wall = false, speed = 0, intruder, drop } = {}) {
  const rnd = random(seed * 7919);
  const at = { A: 0.3 + rnd() * 0.1, B: 0.55 + TRAIN_S + rnd() * 0.15 };
  // 照實測的音量：平板的喇叭小聲，雜音則是平板這邊大
  const power = { A: 0.06, B: 0.012 };
  const own = { A: 0.7, B: 0.08 };
  const floor = { A: 0.0004, B: 0.002 };
  const out = {};
  for (const [me, other] of [["A", "B"], ["B", "A"]]) {
    const r = rate[me];
    const clock = me === "A" ? 1 : 1.00003;
    const rec = new Float32Array(Math.round((at.B + TRAIN_S + 0.5) * r));
    const add = (sound, speaker, distance, start, gain, straight) => {
      if (speed && distance !== SELF) {
        const away = speed * (start + (TRAIN_S - (at.B + TRAIN_S + at.A)) / 2);
        const heard = walking(rnd, r, convolve(sound(r), device(random(seed * 100 + speaker), r)), distance + away, straight, speed);
        const first = Math.round(start * clock * r);
        for (let i = 0; i < heard.length && first + i < rec.length; i++) rec[first + i] += gain * heard[i];
        return;
      }
      const heard = convolve(convolve(sound(r), device(random(seed * 100 + speaker), r)), room(rnd, r, distance, straight, wall && distance !== SELF));
      const first = Math.round(start * clock * r);
      for (let i = 0; i < heard.length && first + i < rec.length; i++) rec[first + i] += gain * heard[i];
    };
    add(trains[me], me === "A" ? 1 : 2, SELF, at[me], own[me] * SELF, 1);
    add(trains[other], other === "A" ? 1 : 2, meters, at[other], loud * power[other], direct);
    if (intruder) add(intruder, 3, meters, at[other] + 0.013, 0.03, 1);
    for (let i = 0; i < rec.length; i++) rec[i] = Math.max(-1, Math.min(1, rec[i] + noise * floor[me] * gaussian(rnd)));
    out[me] = rec;
  }
  if (drop) {
    const cut = Math.round((at.B + drop.at) * rate.A);
    out.A = Float32Array.from([...out.A.subarray(0, cut), ...out.A.subarray(cut + drop.n)]);
  }
  return out;
}
