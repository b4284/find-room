// 模擬手機鏡頭拍到的畫面，給 spotter.test.js 用：手抖、慢慢轉、雜訊、自動曝光、路人和別的閃燈
import { litAt } from "../public/flash-code.js";
import { rotation } from "../public/spotter.js";

const TAU = 2 * Math.PI;
const rad = (d) => (d * Math.PI) / 180;

/** 固定種子的亂數，每次測試都一樣 */
export function dice(seed) {
  let s = seed >>> 0;
  const next = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  next.between = (a, b) => a + (b - a) * next();
  next.normal = () => Math.sqrt(-2 * Math.log(1 - next())) * Math.cos(TAU * next());
  return next;
}

const PER_DEGREE = 5; // 背景貼圖一度幾格
const [TW, TH] = [360 * PER_DEGREE, 120 * PER_DEGREE];

/** kind：day（白天街道）、night（路燈和窗戶）、dark（只有幾盞小燈） */
function backdrop(kind, random) {
  const px = new Float32Array(TW * TH);
  const box = (x, y, w, h, v) => {
    for (let r = Math.max(0, y | 0); r < Math.min(TH, y + h); r++) for (let c = 0; c < w; c++) px[r * TW + (((x + c) | 0) + TW) % TW] = v;
  };
  if (kind === "dark") {
    // 只有遠處幾盞一直亮著的小燈
    px.fill(4);
    for (let i = 0; i < 14; i++) box(random() * TW, random.between(0.35, 0.6) * TH, 3, 3, random.between(60, 255));
    return px;
  }
  const day = kind === "day";
  for (let y = 0; y < TH; y++) px.fill(day ? 190 - (120 * y) / TH : 12, y * TW, (y + 1) * TW);
  for (let i = 0; i < 90; i++) {
    const [x, w, top] = [random() * TW, random.between(30, 160), random.between(0.15, 0.5) * TH];
    const v = day ? random.between(40, 200) : random.between(5, 40);
    box(x, top, w, TH * 0.65 - top, v);
    for (let k = 0; k < 14; k++) box(x + random() * w, random.between(top, TH * 0.62), random.between(3, 12), random.between(3, 14), day ? random.between(20, 230) : random() < 0.3 ? random.between(80, 255) : 15);
  }
  for (let i = 0; i < 500; i++) box(random() * TW, random.between(0.6, 1) * TH, random.between(2, 30), random.between(1, 6), day ? random.between(40, 200) : random.between(5, 50));
  return px;
}

/**
 * o：{ seed, kind, w, h, fps, pan（每秒幾度）, shake（幾度）, view（長邊看到幾度）, noise,
 *      target: { yaw, pitch, meters, light: "screen" | "led", glow } 或 null, others, auto（自動曝光）, gyro }
 * 逐張回傳 { t, gray, tilt, phase, truth }。phase 是發光的節奏走到哪（還沒算螢幕慢多少），truth 是目標在畫面上的位置
 */
export function* film(o) {
  const { seed = 1, kind = "day", w = 320, h = 240, fps = 15, pan = 0, shake = 0.6, view = 67, noise = 2.5, seconds = 8, others = true, auto = true, lag = 80 } = o;
  const random = dice(seed);
  const back = backdrop(kind, random);
  const f = Math.max(w, h) / 2 / Math.tan(rad(view) / 2);
  const waves = [0, 1, 2].map((axis) => [0.23, 0.6, 1.1, 2.3].map((hz, i) => ({ hz: hz * random.between(0.8, 1.2), at: random() * TAU, size: (shake * [1, 0.6, 0.35, 0.12][i]) / (axis === 2 ? 2 : 1) })));
  const sway = (axis, t) => rad(waves[axis].reduce((a, s) => a + s.size * Math.sin(TAU * s.hz * t + s.at), 0));
  const start = random() * 3000 + 200;
  const people = others && o.people !== false ? Array.from({ length: 6 }, () => ({ yaw: random.between(-40, 40), speed: random.between(-12, 12), wide: random.between(1.5, 5), tall: random.between(8, 22), v: random.between(5, kind === "day" ? 220 : 40) })) : [];
  const blinkers = others && o.blinkers !== false
    ? [1.5, 1, 2, 4].map((hz) => ({ yaw: random.between(-35, 35), pitch: random.between(-8, 12), flux: random.between(200, 1500), on: (t) => (t * hz) % 1 < 0.5 }))
    : [];
  const tv = { yaw: random.between(-30, 30), v: 100, next: 0 };
  // 雜訊先算好一批，每張從不同的地方開始取，比較快
  const grain = Float32Array.from({ length: 50_021 }, () => noise * random.normal());
  let gain = 1;
  let clock = random() * 1000;
  const base = clock;
  const aim = (t) => matMul(rotation(0, sway(1, t) + rad((o.from ?? 0) + pan * t), 0), matMul(rotation(sway(0, t), 0, 0), rotation(0, 0, sway(2, t))));
  for (let n = 0; n < seconds * fps; n++) {
    clock += (1000 / fps) * random.between(0.85, 1.15);
    const t = (clock - base) / 1000;
    const R = aim(t);
    // 陀螺儀慢 40 毫秒、慢慢漂移，瀏覽器又只給到 0.1 度。wrong：上下左右都顛倒
    const tilt = o.gyro ? matMul(rotation(0, rad(0.1 * t), 0), matMul(aim(t - 0.04), rotation(...[0, 0, o.gyro === "wrong" ? 180 : 0].map((d) => rad(d + 0.05 * random.normal()))))) : null;
    const img = new Float32Array(w * h);
    let mean = 0;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const [a, b, c] = [x - (w - 1) / 2, y - (h - 1) / 2, f];
        const X = R[0] * a + R[1] * b + R[2] * c;
        const Y = R[3] * a + R[4] * b + R[5] * c;
        const Z = R[6] * a + R[7] * b + R[8] * c;
        const yaw = (Math.atan2(X, Z) / TAU) * 360;
        const pitch = (Math.atan2(Y, Math.sqrt(X * X + Z * Z)) / TAU) * 360;
        const u = (yaw + 360) * PER_DEGREE;
        const v = Math.min(TH - 2, Math.max(0, (pitch + 60) * PER_DEGREE));
        const [ui, vi] = [Math.floor(u), Math.floor(v)];
        const [du, dv] = [u - ui, v - vi];
        const at = (r, c) => back[r * TW + (c % TW)];
        let value = (at(vi, ui) * (1 - du) + at(vi, ui + 1) * du) * (1 - dv) + (at(vi + 1, ui) * (1 - du) + at(vi + 1, ui + 1) * du) * dv;
        for (const p of people) {
          const off = yaw - (p.yaw + p.speed * t);
          if (Math.abs(off) < p.wide / 2 && pitch > -p.tall / 3 && pitch < (p.tall * 2) / 3) value = p.v;
        }
        if (others && Math.abs(yaw - tv.yaw) < 3 && Math.abs(pitch + 5) < 2) value = tv.v;
        img[y * w + x] = value;
        mean += value / (w * h);
      }
    }
    if (t > tv.next) [tv.v, tv.next] = [random.between(20, 250), t + random.between(0.2, 1.2)];

    /** 在畫面上加一個小光點。flux 是總亮度，會糊開成一兩格 */
    const spot = (yaw, pitch, flux, wide = 0, tall = 0) => {
      const d = [Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch)];
      const Z = R[2] * d[0] + R[5] * d[1] + R[8] * d[2];
      const x = (f * (R[0] * d[0] + R[3] * d[1] + R[6] * d[2])) / Z + (w - 1) / 2;
      const y = (f * (R[1] * d[0] + R[4] * d[1] + R[7] * d[2])) / Z + (h - 1) / 2;
      if (Z <= 0) return null;
      const [sx, sy] = [Math.hypot(0.7, wide / 3.5), Math.hypot(0.7, tall / 3.5)];
      for (let r = Math.max(0, Math.floor(y - 3 * sy)); r <= Math.min(h - 1, y + 3 * sy); r++) {
        for (let c = Math.max(0, Math.floor(x - 3 * sx)); c <= Math.min(w - 1, x + 3 * sx); c++) {
          img[r * w + c] += (flux * Math.exp(-(((c - x) / sx) ** 2 + ((r - y) / sy) ** 2) / 2)) / (TAU * sx * sy);
        }
      }
      return { x: x / w, y: y / h };
    };
    for (const b of blinkers) if (b.on(t)) spot(rad(b.yaw), rad(b.pitch), b.flux);
    let truth = null;
    if (o.target) {
      const { yaw, pitch = 0, meters, light = "screen", glow } = o.target;
      const lit = litAt(clock + start - lag);
      const [wide, tall] = light === "screen" ? [(0.07 / meters) * f, (0.15 / meters) * f] : [0, 0];
      const flux = light === "screen" ? glow * wide * tall : glow / meters ** 2;
      truth = spot(rad(yaw), rad(pitch), lit ? flux : 0, wide, tall);
    }
    if (auto) {
      const bright = img.reduce((a, v) => a + Math.min(255, v * gain), 0) / img.length;
      const want = kind === "day" ? 110 : 40;
      gain *= (want / Math.max(5, bright)) ** 0.08;
      gain = Math.min(kind === "dark" ? 2 : 4, Math.max(0.3, gain));
    }
    const gray = new Uint8Array(w * h);
    const skip = Math.floor(random() * grain.length);
    for (let i = 0; i < gray.length; i++) gray[i] = Math.max(0, Math.min(255, img[i] * gain + grain[(skip + i) % grain.length]));
    yield { t: clock, gray, tilt, phase: start, truth };
  }
}

function matMul(a, b) {
  return a.map((_, i) => {
    const [r, c] = [Math.floor(i / 3), i % 3];
    return a[3 * r] * b[c] + a[3 * r + 1] * b[3 + c] + a[3 * r + 2] * b[6 + c];
  });
}
