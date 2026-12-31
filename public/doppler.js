// 都卜勒測試的計算部分，不碰瀏覽器 API，方便測試。
//
// 對方持續發出幾個固定頻率。手機靠近對方時，聽到的頻率會變高，遠離時變低，差多少和速度成正比。
// 手機自己的加速度感應器則知道正在往前推還是往後拉。兩者一比：
//   往前推時正在靠近 → 對方在前面；往前推時正在遠離 → 對方在後面。

const SPEED = 344.5; // 音速，公尺／秒

// 兩台各用一組頻率（Hz），才能同時發聲。喇叭失真會產生諧波（2a、3a）和互調（a±b、2a±b、a±b±c），
// 這兩組是搜尋出來的：任一組的這些頻率，都離另一組至少 360 Hz
export const TONES = {
  mover: [4820, 5980, 7360, 8480],
  still: [4060, 5320, 6680, 8080],
};

const BASE_RATE = 200; // 降頻後每秒幾點，看得到 ±100 Hz
const PASS_HZ = 60; // 每秒 2 公尺時，8480 Hz 差 49 Hz
const STOP_HZ = 150;
const WINDOW_S = 0.12; // 每次用多長的聲音算速度
export const FRAME_RATE = 50; // 每秒算幾次速度
const MAX_SPEED = 2;
const SPEED_STEP = 0.04;

const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;

export function median(values) {
  const s = [...values].sort((a, b) => a - b);
  return s.length ? s[s.length >> 1] : NaN;
}

/** 要播放的聲音：幾個固定頻率加在一起，頭尾漸強漸弱 */
export function makeTones(rate, tones, seconds) {
  const out = new Float32Array(Math.round(rate * seconds));
  const fade = 0.05 * rate;
  let peak = 0;
  for (let i = 0; i < out.length; i++) {
    for (const [k, hz] of tones.entries()) out[i] += Math.sin(2 * Math.PI * ((hz * i) / rate + (k * k) / (2 * tones.length)));
    peak = Math.max(peak, Math.abs(out[i]));
  }
  for (let i = 0; i < out.length; i++) out[i] *= (0.9 / peak) * clamp(Math.min(i, out.length - 1 - i) / fade, 0, 1);
  return out;
}

/** 低通濾波器：PASS_HZ 以內不變，STOP_HZ 以外小 90 dB，自己喇叭的頻率才不會漏進來 */
function lowpass(rate) {
  const half = Math.ceil((82 / (2.285 * 2 * Math.PI * (STOP_HZ - PASS_HZ))) * rate / 2);
  const cut = (PASS_HZ + STOP_HZ) / rate; // 截止頻率的兩倍
  const beta = 0.1102 * (90 - 8.7);
  const bessel = (x) => {
    let sum = 1;
    for (let k = 1, term = 1; term > 1e-9 * sum; k++) sum += term *= (x / 2 / k) ** 2;
    return sum;
  };
  return Float64Array.from({ length: 2 * half + 1 }, (_, i) => {
    const x = i - half;
    const sinc = x ? Math.sin(Math.PI * cut * x) / (Math.PI * x) : cut;
    return (sinc * bessel(beta * Math.sqrt(1 - (x / half) ** 2))) / bessel(beta);
  });
}

/** 把 hz 附近的聲音搬到 0 Hz，每秒 BASE_RATE 點 */
function toBase(samples, rate, hz, filter) {
  const half = filter.length >> 1;
  const n = Math.floor((samples.length / rate) * BASE_RATE);
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  const c = new Float64Array(samples.length);
  const s = new Float64Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const p = 2 * Math.PI * ((hz * i) / rate % 1);
    c[i] = samples[i] * Math.cos(p);
    s[i] = -samples[i] * Math.sin(p);
  }
  for (let j = 0; j < n; j++) {
    const mid = Math.round((j * rate) / BASE_RATE);
    const from = Math.max(0, mid - half);
    const to = Math.min(samples.length, mid + half + 1);
    for (let i = from; i < to; i++) {
      const w = filter[i - mid + half];
      re[j] += w * c[i];
      im[j] += w * s[i];
    }
  }
  return { re, im };
}

/**
 * 從錄音算出每一刻靠近對方的速度（公尺／秒，正的是靠近），每秒 FRAME_RATE 筆。
 * snr：每個頻率比旁邊的雜音大幾 dB；level：每個頻率的音量 dB。
 */
export function approachSpeed(samples, rate, tones) {
  const filter = lowpass(rate);
  const size = Math.round(WINDOW_S * BASE_RATE);
  const window = Float64Array.from({ length: size }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * (i + 0.5)) / size));
  const gain = window.reduce((a, b) => a + b, 0);
  const hop = BASE_RATE / FRAME_RATE;
  const speeds = [];
  for (let v = -MAX_SPEED; v <= MAX_SPEED + 1e-9; v += SPEED_STEP) speeds.push(v);
  const count = Math.floor((samples.length / rate) * FRAME_RATE);

  const total = Array.from({ length: count }, () => new Float64Array(speeds.length));
  const snr = [];
  const level = [];
  for (const hz of tones) {
    const { re, im } = toBase(samples, rate, hz, filter);
    /** 第 f 筆附近，頻率差 d Hz 的強度 */
    const power = (f, d) => {
      const from = f * hop - (size >> 1);
      let a = 0;
      let b = 0;
      for (let i = Math.max(0, -from); i < size && from + i < re.length; i++) {
        const p = (-2 * Math.PI * d * i) / BASE_RATE;
        const [c, s] = [Math.cos(p) * window[i], Math.sin(p) * window[i]];
        a += re[from + i] * c - im[from + i] * s;
        b += re[from + i] * s + im[from + i] * c;
      }
      return (a * a + b * b) / (gain * gain);
    };
    const power2d = total.map((_, f) => Float64Array.from(speeds, (v) => power(f, (v * hz) / SPEED)));
    // 雜音取通帶邊緣，那裡只有動得很快時才會有對方的聲音
    const edge = [];
    for (let f = 0; f < count; f += 5) for (const d of [-58, -52, 52, 58]) edge.push(power(f, d));
    const noise = median(edge) / Math.LN2 + 1e-12; // 雜音的強度是指數分布，中位數是平均的 ln2 倍
    const best = median(power2d.map((row) => row.reduce((a, b) => Math.max(a, b))));
    snr.push(Math.round(10 * Math.log10(best / noise + 1)));
    level.push(Math.round(10 * Math.log10(4 * best + 1e-12)));
    // 取對數再相加：某個頻率剛好被回音抵消，或被反射蓋過時，其他頻率仍能作主
    for (const [f, row] of total.entries()) for (let i = 0; i < row.length; i++) row[i] += Math.log(1 + power2d[f][i] / noise);
  }

  const speed = new Float64Array(count);
  const weight = new Float64Array(count); // 0 到 1，這一筆有多可信
  for (const [f, row] of total.entries()) {
    let top = 0;
    for (let i = 1; i < row.length; i++) if (row[i] > row[top]) top = i;
    const [a, b, c] = [row[top - 1] ?? row[top], row[top], row[top + 1] ?? row[top]];
    const bend = a - 2 * b + c;
    speed[f] = speeds[top] + (bend < 0 ? (0.5 * (a - c)) / bend : 0) * SPEED_STEP;
    weight[f] = clamp((row[top] / tones.length - 1.5) / 2.5, 0, 1);
  }
  return { speed, weight, snr, level, total, speeds };
}

/**
 * 從加速度感應器算出手機往前、往右的加速度。「前」是手機頂部在水平面上指的方向，所以稍微斜著拿也可以。
 * motion：[{ t 秒, all: [x,y,z] 含重力, own: [x,y,z] 或 null 不含重力 }]
 */
export function forwardMotion(motion) {
  const useOwn = motion.every((m) => m.own);
  const axis = (k) => mean(motion.map((m) => m.all[k] - (useOwn ? m.own[k] : 0)));
  let up = [0, 1, 2].map(axis);
  // 規格是螢幕朝上時 z 為正。iPhone 全部相反，把正負號一起翻回來
  const sign = up[2] >= 0 ? 1 : -1;
  const size = Math.hypot(...up) || 1;
  const gravity = up;
  up = up.map((v) => (sign * v) / size);
  const flat = Math.hypot(up[0], up[2]); // 手機頂部和水平面的夾角的 cos
  const front = [-up[1] * up[0], 1 - up[1] * up[1], -up[1] * up[2]].map((v) => v / (flat || 1));
  const right = [front[1] * up[2] - front[2] * up[1], front[2] * up[0] - front[0] * up[2], front[0] * up[1] - front[1] * up[0]];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  return {
    flat,
    sign,
    samples: motion.map(({ t, all, own }) => {
      const a = (useOwn ? own : all.map((v, k) => v - gravity[k])).map((v) => v * sign);
      return { t, front: dot(a, front), right: dot(a, right) };
    }),
  };
}

const SKIP = Math.round(0.3 * FRAME_RATE); // 開頭濾波器還沒穩定，不看
const LEAK_S = 0.8; // 加速度積分成速度時慢慢忘記過去，微小的偏差才不會越積越多

/** 把加速度積分成速度，每秒 FRAME_RATE 筆，從第 0 秒開始 */
function integrate(samples, key, count) {
  const out = new Float64Array(count);
  const keep = Math.exp(-1 / FRAME_RATE / LEAK_S);
  let v = 0;
  let i = 0;
  for (let f = 0; f < count; f++) {
    const t = f / FRAME_RATE;
    while (i + 1 < samples.length && samples[i + 1].t <= t) i++;
    const [a, b] = [samples[i], samples[i + 1] ?? samples[i]];
    const u = b.t > a.t ? clamp((t - a.t) / (b.t - a.t), 0, 1) : 0;
    v = (v + (a[key] + u * (b[key] - a[key])) / FRAME_RATE) * keep;
    out[f] = v;
  }
  return out;
}

/** 對聲音算出的速度做同樣的「忘記過去」，兩者才能直接比。兩台時鐘的微小差別也會在這裡消掉 */
function settle(speed, weight) {
  const keep = Math.exp(-1 / FRAME_RATE / LEAK_S);
  const out = new Float64Array(speed.length);
  let last = 0;
  let v = 0;
  // 一開始手機不動，速度是 0
  for (let f = SKIP; f < speed.length; f++) {
    const now = weight[f] > 0.1 ? speed[f] : last; // 聽不清楚時當作速度沒變
    v = (v + now - last) * keep;
    last = now;
    out[f] = v;
  }
  return out;
}

const MIN_MOVE = 0.12; // 手機至少要動多快（公尺／秒，均方根）
// 對方在背後時，直達聲被身體擋住，前方牆壁的反射可能反而較強，看起來有點像在前面。
// 模擬裡這種假的「前面」slope 都在 0.4 以下，真的在前面則多半超過 0.6，所以判斷前面要更嚴格
const FRONT = { match: 0.7, slope: 0.5 };
const BACK = { match: -0.5, slope: -0.3 };

/**
 * 比對手機的動作和靠近對方的速度。lag：聲音比動作晚幾秒記錄，在 [from, to] 裡找。
 * side："front"、"back" 或 null（分不出來，原因在 why）
 * match：兩條速度線有多像，-1 到 1；slope：往前 1 公尺，靠近對方幾公尺，-1 到 1 左右
 */
export function compareMotion(moves, approach, [from, to] = [-0.05, 0.3]) {
  const count = approach.speed.length;
  const front = integrate(moves.samples, "front", count);
  const right = integrate(moves.samples, "right", count);
  const heard = settle(approach.speed, approach.weight);
  const move = Math.sqrt(mean([...front.subarray(SKIP)].map((v) => v * v)));
  const clear = mean([...approach.weight.subarray(SKIP)]);

  let best = { match: 0, slope: 0, lag: 0 };
  for (let shift = Math.round(from * FRAME_RATE); shift <= to * FRAME_RATE; shift++) {
    let [xx, yy, xy, x, y, n] = [0, 0, 0, 0, 0, 0];
    for (let f = Math.max(SKIP, SKIP - shift); f < count && f + shift < count; f++) {
      const w = approach.weight[f + shift];
      n += w;
      x += w * front[f];
      y += w * heard[f + shift];
      xx += w * front[f] ** 2;
      yy += w * heard[f + shift] ** 2;
      xy += w * front[f] * heard[f + shift];
    }
    if (!n) continue;
    [xx, yy, xy] = [xx - (x * x) / n, yy - (y * y) / n, xy - (x * y) / n];
    const match = xx > 0 && yy > 0 ? xy / Math.sqrt(xx * yy) : 0;
    if (Math.abs(match) > Math.abs(best.match)) best = { match, slope: xy / xx, lag: shift / FRAME_RATE };
  }

  const side =
    best.match >= FRONT.match && best.slope >= FRONT.slope ? "front"
    : best.match <= BACK.match && best.slope <= BACK.slope ? "back"
    : null;
  const why =
    moves.flat < 0.5 ? "upright"
    : move < MIN_MOVE ? "still"
    : clear < 0.3 ? "faint"
    : !side ? "unclear"
    : undefined;
  return { side: why ? null : side, why, ...best, move, clear, front, right, heard };
}

/**
 * 聲音從哪些方向來，留給事後分析：假設對方在「往前 1 公尺就靠近 g 公尺」的方向，整段聲音有多符合。
 * g 從 -1.2（後面）到 1.2（前面），每 0.1 一個字，z 最符合。直達聲和各個反射會是不同的峰
 */
export function beam({ total, speeds }, front, lag) {
  const shift = Math.round(lag * FRAME_RATE);
  const sums = Array.from({ length: 25 }, (_, k) => {
    let sum = 0;
    for (let f = 0; f < front.length; f++) {
      const row = total[f + shift];
      if (!row || Math.abs(front[f]) < 0.15) continue; // 幾乎沒動時，每個方向都一樣
      const i = clamp(((k - 12) / 10) * front[f] - speeds[0], 0, 2 * MAX_SPEED) / SPEED_STEP;
      sum += row[clamp(Math.round(i), 0, row.length - 1)];
    }
    return sum;
  });
  const [low, high] = [Math.min(...sums), Math.max(...sums)];
  return sums.map((v) => Math.round((35 * (v - low)) / (high - low || 1)).toString(36)).join("");
}

// ---- 速度的紀錄：傳給另一台、放進複製的紀錄 ----

const LOG_RATE = 20;

/** 換成每秒 to 筆，中間直線內插 */
function resample(values, from, to) {
  return Float64Array.from({ length: Math.round((values.length * to) / from) }, (_, i) => {
    const at = Math.min((i * from) / to, values.length - 1);
    const a = values[Math.floor(at)];
    return a + (at % 1) * ((values[Math.floor(at) + 1] ?? a) - a);
  });
}

/** 每秒 20 筆，每筆兩個字：公分／秒加 648，寫成 36 進位 */
export const packSpeed = (speed) =>
  Array.from(resample(speed, FRAME_RATE, LOG_RATE), (v) => clamp(Math.round(v * 100) + 648, 0, 1295).toString(36).padStart(2, "0")).join("");

/** 可信程度，每秒 20 筆，每筆一個 0 到 9 */
export const packWeight = (weight) => Array.from(resample(weight, FRAME_RATE, LOG_RATE), (w) => Math.round(9 * w)).join("");

/** 還原成 compareMotion 要的格式 */
export function unpackApproach(speed, weight) {
  const speeds = (String(speed).match(/[0-9a-z]{2}/g) ?? []).map((s) => (parseInt(s, 36) - 648) / 100);
  const weights = speeds.map((_, i) => (Number(String(weight)[i]) || 0) / 9);
  return { speed: resample(speeds, LOG_RATE, FRAME_RATE), weight: resample(weights, LOG_RATE, FRAME_RATE) };
}
