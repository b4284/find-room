// 在鏡頭畫面裡找照著 flash-code.js 閃的光。純計算，不碰畫面，影像只在記憶體保留幾秒。
//
// 1. 手會抖、會轉，所以先比對前後畫面，算出鏡頭轉了多少（steady）。
// 2. 每張畫面都攤平到同一個「四周的地圖」上（一格約 0.24 度），同一個東西就會一直在同一格。
// 3. 每一格的亮度變化和發光的節奏比對。只有照著節奏閃的地方會吻合，一直亮著的燈不會。
import { CHIP_MS, CODE, PERIOD_MS } from "./flash-code.js";

// 手機主鏡頭的長邊大約看得到 67 度。網頁問不到真正的數字，差一兩成只影響箭頭指的角度
const LONG_SIDE_VIEW = (67 * Math.PI) / 180;
const KEEP_MS = PERIOD_MS - 20;
const HALVES = CODE.length * 2; // 比對節奏時，每半格試一次
const LIT = Uint8Array.from([...Array(HALVES).keys()].filter((i) => CODE[i >> 1])); // 該亮的半格
const MIN_FIT = 0.35; // 前後兩張至少要有多少地方對得上
const KEY_MS = 3000; // 對齊用的畫面最多用多久，免得陀螺儀慢慢漂移
const MAX_DISPUTES = 8;
const MAX_OFF = 0.012; // 弧度，約 0.7 度
const COARSE = 4; // 另外用 4×4 格合併的地圖找一次，全黑的地方抓不準手抖時靠它

// 以下門檻由 test/spotter.test.js 的模擬畫面決定
const MIN_SWING = 5; // 亮暗至少差多少（0 到 255）
/**
 * 每次用兩種長度比對：短的快，長的找得到比較暗、比較遠的。
 * ms：最多看多久；span：至少要看到多久；synced、free：有沒有和對方對時，吻合多少才算像。
 * 看得越短、要試的時間差越多，碰巧很像的機會越大，所以門檻越高。
 */
const LOOKS = [
  { ms: 1450, span: 1250, synced: 0.86, free: 0.91 },
  { ms: KEEP_MS, span: 2200, synced: 0.73, free: 0.79 },
];
const CLOSE_MS = 450; // 對時的誤差在這之內，才用 synced 的門檻
const SURE_TIMES = 3;

const { sin, cos, asin, atan2, hypot, round, floor, ceil, min, max, abs, sqrt } = Math;
const TAU = 2 * Math.PI;
const wrap = (a) => a - TAU * round(a / TAU);

// ---- 旋轉矩陣（3×3，照列排） ----

const IDENTITY = [1, 0, 0, 0, 1, 0, 0, 0, 1];
const times = (a, b) => {
  const out = new Array(9);
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) out[3 * r + c] = a[3 * r] * b[c] + a[3 * r + 1] * b[3 + c] + a[3 * r + 2] * b[6 + c];
  return out;
};
const flip = (m) => [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]];
/** 總共轉了多少 */
const angleOf = (m) => Math.acos(min(1, max(-1, (m[0] + m[4] + m[8] - 1) / 2)));
/** 以 (x, y, z) 為軸旋轉，長度就是轉幾弧度 */
export function rotation(x, y, z) {
  const angle = hypot(x, y, z);
  if (angle < 1e-12) return IDENTITY;
  const [i, j, k] = [x / angle, y / angle, z / angle];
  const [s, c] = [sin(angle), cos(angle)];
  const d = 1 - c;
  return [c + i * i * d, i * j * d - k * s, i * k * d + j * s, i * j * d + k * s, c + j * j * d, j * k * d - i * s, i * k * d - j * s, j * k * d + i * s, c + k * k * d];
}

/**
 * 由手機姿態（deviceorientation 的三個角度）得到後鏡頭的姿態。
 * 鏡頭座標：x 往畫面右、y 往畫面下、z 往前。turned 是畫面轉了幾度（screen.orientation.angle）
 */
export function cameraTilt(alpha, beta, gamma, turned) {
  const [a, b, g, s] = [alpha, beta, gamma, turned].map((d) => (d * Math.PI) / 180);
  const device = times(times(rotation(0, 0, a), rotation(b, 0, 0)), rotation(0, g, 0));
  return times(device, [cos(s), -sin(s), 0, -sin(s), -cos(s), 0, 0, 0, -1]);
}

// ---- 影像 ----

function halve({ w, h, px }) {
  const [W, H] = [w >> 1, h >> 1];
  const out = new Float32Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0, i = 2 * y * w; x < W; x++, i += 2) out[y * W + x] = (px[i] + px[i + 1] + px[i + w] + px[i + w + 1]) / 4;
  }
  return { w: W, h: H, px: out };
}

/** 解 n 元一次方程式，a 是對稱矩陣 */
function solve(a, b, n) {
  for (let i = 0; i < n; i++) {
    for (let r = i + 1; r < n; r++) {
      const f = a[r * n + i] / a[i * n + i];
      for (let c = i; c < n; c++) a[r * n + c] -= f * a[i * n + c];
      b[r] -= f * b[i];
    }
  }
  for (let i = n - 1; i >= 0; i--) {
    for (let c = i + 1; c < n; c++) b[i] -= a[i * n + c] * b[c];
    b[i] /= a[i * n + i];
  }
  return b;
}

/**
 * 從 from 到 to，鏡頭轉了多少。guess 是起點。
 * 逐步逼近（Gauss-Newton），從最小的圖做到大的，走動的人和閃光這類對不上的地方減少份量。
 * trusted：起點來自陀螺儀，已經很接近，一開始對不上的多半是會動的東西。
 */
function align(from, to, f, guess, trusted) {
  let q = guess;
  let fit = 1;
  for (let level = from.length - 1; level >= 0; level--) {
    const { w, h, px: a } = from[level];
    const b = to[level].px;
    const scale = from[level].scale;
    const F = f / scale;
    const [cx, cy] = [(w - 1) / 2, (h - 1) / 2];
    const step = w * h > 6000 ? 2 : 1;
    let soft = trusted ? 5 : 12;
    for (let round_ = 0; round_ < (level ? 6 : 4); round_++) {
      const H = new Float64Array(16);
      const g = new Float64Array(4);
      let used = 0;
      let seen = 0;
      let off = 0;
      for (let y = 1; y < h - 1; y += step) {
        for (let x = 1; x < w - 1; x += step) {
          const [X, Y] = [x - cx, y - cy];
          const Z = q[6] * X + q[7] * Y + q[8] * F;
          const u = (F * (q[0] * X + q[1] * Y + q[2] * F)) / Z + cx;
          const v = (F * (q[3] * X + q[4] * Y + q[5] * F)) / Z + cy;
          const [ui, vi] = [floor(u), floor(v)];
          if (ui < 0 || vi < 0 || ui >= w - 1 || vi >= h - 1) continue;
          seen++;
          const [du, dv] = [u - ui, v - vi];
          const j = vi * w + ui;
          const at = (b[j] * (1 - du) + b[j + 1] * du) * (1 - dv) + (b[j + w] * (1 - du) + b[j + w + 1] * du) * dv;
          const i = y * w + x;
          const e = at - a[i];
          const gx = (a[i + 1] - a[i - 1]) / 2;
          const gy = (a[i + w] - a[i - w]) / 2;
          const weight = 1 / (1 + (e / soft) ** 2);
          used += weight;
          off += abs(e);
          // 鏡頭繞 x、y、z 軸各轉一點時，這一點的亮度會怎麼變；最後一項是整張變亮
          const J = [gx * ((-X * Y) / F) - gy * (F + (Y * Y) / F), gx * (F + (X * X) / F) + gy * ((X * Y) / F), -gx * Y + gy * X, 1];
          for (let r = 0; r < 4; r++) {
            g[r] -= weight * J[r] * e;
            for (let c = r; c < 4; c++) H[4 * r + c] += weight * J[r] * J[c];
          }
        }
      }
      if (seen < 100) return null; // 轉太快，兩張幾乎沒有重疊
      for (let r = 0; r < 4; r++) for (let c = 0; c < r; c++) H[4 * r + c] = H[4 * c + r];
      // 沒有東西可以對齊時（全黑），當作沒有轉
      for (let r = 0; r < 3; r++) H[5 * r] += 3 * F * F;
      H[15] += 1;
      const d = solve(H, g, 4);
      q = times(rotation(d[0], d[1], d[2]), q);
      fit = used / seen;
      soft = max(4, min(12, (2 * off) / seen));
      if (hypot(d[0], d[1], d[2]) * F < 0.02) break;
    }
  }
  return { q, fit };
}

export class Spotter {
  #frames = []; // 最近幾秒攤平後的畫面：{ t, fine, coarse }
  #pose = IDENTITY; // 鏡頭座標 → 四周的地圖
  #key = null; // 用來對齊的那張畫面
  #sight = IDENTITY; // 只看畫面的話，從 #key 到最近一張轉了多少
  #streak = null; // 最近一次像的地方，和連續幾次了
  #found = null;
  #disputes = 0; // 陀螺儀和畫面都說轉了很多，方向卻不同，發生過幾次

  /** w、h：畫面大小，長邊建議 320 */
  constructor(w, h) {
    this.w = w;
    this.h = h;
    this.f = max(w, h) / 2 / Math.tan(LONG_SIDE_VIEW / 2);
    // 攤平後的一塊。上下傾斜時左右會變寬，多留一點
    this.fw = 4 * ceil((1.2 * 2 * atan2(w / 2, this.f) * this.f) / 4);
    this.fh = 4 * ceil((1.1 * 2 * atan2(h / 2, this.f) * this.f) / 4);
  }

  /** 忘掉看過的畫面 */
  reset() {
    this.#frames = [];
    this.#key = null;
    this.#pose = IDENTITY;
    this.#streak = null;
    this.#found = null;
  }

  /**
   * 放進一張畫面。gray 是 w×h 的亮度，t 是毫秒，tilt 是陀螺儀量到的鏡頭姿態（沒有就是 null）。
   * 回傳有沒有跟上鏡頭的轉動
   */
  push(gray, t, tilt = null) {
    const pyramid = [halve({ w: this.w, h: this.h, px: gray })];
    pyramid.push(halve(pyramid[0]));
    pyramid.push(halve(pyramid[1]));
    pyramid.forEach((p, i) => (p.scale = 2 << i));

    let ok = true;
    if (this.#key) {
      const felt = this.#disputes < MAX_DISPUTES && tilt && this.#key.tilt && times(flip(tilt), this.#key.tilt);
      const good = (m) => m && m.fit > MIN_FIT && (!felt || angleOf(times(flip(m.q), felt)) < MAX_OFF);
      let moved = align(this.#key.pyramid, pyramid, this.f, this.#sight, false);
      if (moved) this.#sight = moved.q;
      if (felt && moved?.fit > 0.6) {
        // 走動的人只會讓畫面看起來在轉，陀螺儀不會。兩邊都說轉了差不多多、方向卻不同，就是陀螺儀的方向不對
        const [a, b] = [angleOf(moved.q), angleOf(felt)];
        if (min(a, b) > 0.05 && max(a, b) < 1.4 * min(a, b) && angleOf(times(flip(moved.q), felt)) > a) this.#disputes++;
        if (this.#disputes >= MAX_DISPUTES) {
          this.reset(); // 之前的位置都是照錯的方向算的
          return false;
        }
      }
      if (felt && !good(moved)) {
        // 夜裡最亮的可能是走動的人，畫面會跟著人跑。從陀螺儀的角度再試一次，還是不合就相信陀螺儀
        moved = align(this.#key.pyramid, pyramid, this.f, felt, true);
        if (!good(moved)) moved = { q: felt, fit: 1 };
      }
      if (moved && moved.fit > MIN_FIT) {
        this.#pose = times(this.#key.pose, flip(moved.q));
        if (angleOf(moved.q) > 0.17) this.#key = null; // 轉了 10 度以上，換一張來對齊
      } else {
        // 跟丟了，之前的畫面對不上，從頭來過
        this.reset();
        ok = false;
      }
    }
    const pitch = asin(max(-1, min(1, this.#pose[5])));
    const roll = atan2(this.#pose[3], this.#pose[4]);
    if (abs(pitch) > 1 || abs(roll) > 0.6) this.reset(); // 太斜，地圖會變形
    if (!this.#key || t - this.#key.t > KEY_MS) {
      this.#key = { t, pyramid, tilt, pose: this.#pose };
      this.#sight = IDENTITY;
    }

    while (this.#frames.length && t - this.#frames[0].t > KEEP_MS) this.#frames.shift();
    const fine = this.#flatten(gray);
    this.#frames.push({ t, fine, coarse: merge(fine) });
    return ok;
  }

  /** 攤平到四周的地圖。0 表示沒有拍到 */
  #flatten(gray) {
    const { w, h, f, fw, fh } = this;
    const m = this.#pose;
    const yaw = atan2(m[2], m[8]);
    const pitch = asin(max(-1, min(1, m[5])));
    const x0 = 4 * round((yaw * f - fw / 2) / 4);
    const y0 = 4 * round((pitch * f - fh / 2) / 4);
    const px = new Uint8Array(fw * fh);
    const [cx, cy] = [(w - 1) / 2, (h - 1) / 2];
    const sx = new Float32Array(fw);
    const sz = new Float32Array(fw);
    for (let x = 0; x < fw; x++) {
      sx[x] = sin((x0 + x) / f);
      sz[x] = cos((x0 + x) / f);
    }
    for (let y = 0; y < fh; y++) {
      const down = sin((y0 + y) / f);
      const level = cos((y0 + y) / f);
      for (let x = 0; x < fw; x++) {
        const X = sx[x] * level;
        const Z = sz[x] * level;
        const depth = m[2] * X + m[5] * down + m[8] * Z;
        if (depth < 0.1) continue;
        const u = (f * (m[0] * X + m[3] * down + m[6] * Z)) / depth + cx;
        const v = (f * (m[1] * X + m[4] * down + m[7] * Z)) / depth + cy;
        if (u < 0 || v < 0 || u >= w - 1 || v >= h - 1) continue;
        const [ui, vi] = [u | 0, v | 0];
        const [du, dv] = [u - ui, v - vi];
        const i = vi * w + ui;
        const value = (gray[i] * (1 - du) + gray[i + 1] * du) * (1 - dv) + (gray[i + w] * (1 - du) + gray[i + w + 1] * du) * dv;
        px[y * fw + x] = max(1, value + 0.5);
      }
    }
    return { x0, y0, w: fw, h: fh, px };
  }

  /**
   * 找一次，大約每 0.2 秒呼叫一次。沒有頭緒時是 null，否則是 { state, yaw, pitch, match, swing }：
   * - maybe：有個地方像，還在確認
   * - found：確定。之後就算轉開、看不到了，也會記得它在哪
   * yaw 和 pitch 是在四周地圖上的角度，交給 locate() 換成畫面上的位置。
   * expect：和對方對過時的話，{ phase, slack } 是節奏應該走到哪、可能差幾毫秒。要比對的少很多，就能更快確定。
   */
  search(expect = null) {
    const hit = this.#look(expect);
    const last = this.#streak;
    // 連續幾次都在同一個地方、同一個節奏才算數。雜訊偶爾會很像，但不會一直在同一處
    this.#streak = hit && { ...hit, times: last && this.#same(hit, last) ? last.times + 1 : 1 };
    const known = this.#found;
    if (hit && (this.#streak.times >= SURE_TIMES || (known && this.#same(hit, known)))) {
      this.#found = { ...hit, seenAt: this.#frames.at(-1).t };
    }
    if (this.#found) return { state: "found", ...this.#found };
    return hit && (expect?.slack <= CLOSE_MS || this.#streak.times >= 2) ? { state: "maybe", ...hit } : null;
  }

  #same(a, b) {
    return hypot(a.yaw - b.yaw, a.pitch - b.pitch) * this.f < 6 && gapOf(a.phase, b.phase) < CHIP_MS / 3;
  }

  #look(expect) {
    const now = this.#frames.at(-1)?.t;
    const close = expect?.slack <= CLOSE_MS;
    let best = null;
    for (const { ms, span, ...pass } of LOOKS) {
      const frames = this.#frames.filter((s) => now - s.t <= ms);
      if (frames.length < 10 || now - frames[0].t < span) continue;
      for (const [layer, scale] of [["fine", 1], ["coarse", COARSE]]) {
        const hit = compare(frames.map((s) => ({ t: s.t, ...s[layer] })), scale, span, expect);
        const margin = hit ? hit.match - (close ? pass.synced : pass.free) : -1;
        if (margin >= 0 && !(best?.margin >= margin)) best = { ...hit, margin };
      }
    }
    return best && { match: best.match, swing: best.swing, phase: best.phase, yaw: best.x / this.f, pitch: best.y / this.f };
  }

  /** 四周地圖上的方向，現在在畫面的哪裡。inside 為 false 時，angle 是該往哪轉（0 是上、90 是右） */
  locate({ yaw, pitch }) {
    const m = this.#pose;
    const d = [sin(yaw) * cos(pitch), sin(pitch), cos(yaw) * cos(pitch)];
    const X = m[0] * d[0] + m[3] * d[1] + m[6] * d[2];
    const Y = m[1] * d[0] + m[4] * d[1] + m[7] * d[2];
    const Z = m[2] * d[0] + m[5] * d[1] + m[8] * d[2];
    const x = (this.f * X) / Z / this.w + 0.5;
    const y = (this.f * Y) / Z / this.h + 0.5;
    const inside = Z > 0.1 && x >= 0 && x <= 1 && y >= 0 && y <= 1;
    return { x, y, inside, angle: ((atan2(X, -Y) * 180) / Math.PI + 360) % 360 };
  }
}

/** 每 4×4 格合成一格，全部都有拍到才算 */
function merge({ x0, y0, w, h, px }) {
  const [W, H] = [w / COARSE, h / COARSE];
  const out = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      let sum = 0;
      let all = true;
      for (let r = 0; r < COARSE && all; r++) {
        for (let c = 0, i = (COARSE * y + r) * w + COARSE * x; c < COARSE; c++, i++) {
          if (!px[i]) {
            all = false;
            break;
          }
          sum += px[i];
        }
      }
      if (all) out[y * W + x] = max(1, sum / COARSE ** 2 + 0.5);
    }
  }
  return { x0: x0 / COARSE, y0: y0 / COARSE, w: W, h: H, px: out };
}

/** 兩個節奏位置差多少毫秒 */
const gapOf = (a, b) => {
  const d = (((a - b) % PERIOD_MS) + PERIOD_MS) % PERIOD_MS;
  return min(d, PERIOD_MS - d);
};

/** 最近一張畫面的每一格，和節奏比對，回傳最吻合的地方 */
function compare(frames, scale, minSpan, expect) {
  const now = frames.at(-1);
  const { w, h, x0, y0 } = now;
  const size = w * h;
  const sum = new Float32Array(size);
  const squares = new Float32Array(size);
  const count = new Uint8Array(size);
  for (const s of frames) {
    const [dx, dy] = [x0 - s.x0, y0 - s.y0];
    const [left, right] = [max(0, -dx), min(w, s.w - dx)];
    for (let y = max(0, -dy); y < min(h, s.h - dy); y++) {
      for (let x = left, i = y * w + left, j = (y + dy) * s.w + left + dx; x < right; x++, i++, j++) {
        const v = s.px[j];
        if (!v) continue;
        sum[i] += v;
        squares[i] += v * v;
        count[i]++;
      }
    }
  }

  const bins = new Float32Array(HALVES);
  const hits = new Uint8Array(HALVES);
  const slot = frames.map((s) => floor((s.t / CHIP_MS) * 2) % HALVES);
  const need = (frames.length * minSpan) / max(minSpan, now.t - frames[0].t);
  const tries = [...Array(HALVES).keys()].filter((p) => !expect || gapOf((p * CHIP_MS) / 2, expect.phase) <= expect.slack + CHIP_MS / 4);
  // 亮暗各半時，亮度的標準差約是亮暗差的一半
  const minVariance = (MIN_SWING / 2) ** 2 * 0.8;
  const found = [];
  for (let y = 0; y < h; y++) {
    // 一個光點至少佔兩格，細的地圖隔一格看就夠了
    for (let x = scale === 1 ? y & 1 : 0; x < w; x += scale === 1 ? 2 : 1) {
      const i = y * w + x;
      const n = count[i];
      if (n < need || !now.px[i]) continue;
      const variance = squares[i] / n - (sum[i] / n) ** 2;
      if (variance < minVariance) continue;
      bins.fill(0);
      hits.fill(0);
      const [px, py] = [x0 + x, y0 + y];
      let first = now.t;
      for (let k = frames.length - 1; k >= 0; k--) {
        const s = frames[k];
        const c = px - s.x0;
        const r = py - s.y0;
        if (c < 0 || r < 0 || c >= s.w || r >= s.h) continue;
        const v = s.px[r * s.w + c];
        if (!v) continue;
        first = s.t;
        bins[slot[k]] += v;
        hits[slot[k]]++;
      }
      if (now.t - first < minSpan) continue;
      // 先每半格粗略比一次
      let top = -1;
      let phase = 0;
      for (const p of tries) {
        let on = 0;
        let onSum = 0;
        for (let k = 0; k < LIT.length; k++) {
          let b = LIT[k] - p;
          if (b < 0) b += HALVES;
          on += hits[b];
          onSum += bins[b];
        }
        const m = matchOf(on, onSum, n, sum[i], variance);
        if (m > top) {
          top = m;
          phase = p;
        }
      }
      if (top > 0.5) found.push({ px, py, phase, top, span: now.t - first, variance });
    }
  }
  if (!found.length) return null;

  // 最好的幾個再細看，每 1/8 格試一次
  found.sort((a, b) => b.top - a.top);
  let best = null;
  const fineOnes = found.slice(0, 300).map((c) => {
    const seen = [];
    for (const s of frames) {
      const [x, y] = [c.px - s.x0, c.py - s.y0];
      if (x < 0 || y < 0 || x >= s.w || y >= s.h) continue;
      const v = s.px[y * s.w + x];
      if (v) seen.push([s.t, v]);
    }
    const total = seen.reduce((a, [, v]) => a + v, 0);
    let match = -1;
    let phase = 0;
    let swing = 0;
    for (let k = -8; k <= 8; k++) {
      const p = (c.phase / 2 + k / 8) * CHIP_MS + PERIOD_MS;
      let on = 0;
      let onSum = 0;
      for (const [t, v] of seen) {
        if (!CODE[floor((t + p) / CHIP_MS) % CODE.length]) continue;
        on++;
        onSum += v;
      }
      const m = matchOf(on, onSum, seen.length, total, c.variance);
      if (m > match) {
        [match, phase] = [m, p % PERIOD_MS];
        swing = onSum / on - (total - onSum) / (seen.length - on);
      }
    }
    return { ...c, match, phase, swing };
  });
  for (const c of fineOnes) if (c.swing >= MIN_SWING && (!best || c.match > best.match)) best = c;
  if (!best) return null;
  // 同一個光會佔好幾格，取中心
  let [mass, mx, my] = [0, 0, 0];
  for (const c of fineOnes) {
    if (abs(c.px - best.px) > 6 || abs(c.py - best.py) > 6 || c.match < best.match - 0.15) continue;
    const weight = max(0, c.swing);
    mass += weight;
    mx += weight * c.px;
    my += weight * c.py;
  }
  const middle = (scale - 1) / 2;
  return { ...best, x: (mx / mass) * scale + middle, y: (my / mass) * scale + middle };
}

/** 亮度和節奏的相關係數。n 張裡有 on 張該亮 */
function matchOf(on, onSum, n, total, variance) {
  if (on < 3 || n - on < 3) return -1;
  const share = on / n;
  const gap = onSum / on - (total - onSum) / (n - on);
  return (gap * sqrt(share * (1 - share))) / sqrt(variance);
}
