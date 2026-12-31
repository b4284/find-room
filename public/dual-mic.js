// 判斷錄到的兩個聲道，是不是兩支不同位置的麥克風。只有計算，不碰瀏覽器。
//
// 手機輪流用兩個喇叭發聲。如果真的有兩支麥克風，靠近哪個喇叭的那支會先聽到，
// 所以換喇叭時，兩聲道的時間差也會跟著變。同一支麥克風複製成兩份就不會變。

const LOW = 2000;
const HIGH = 8000;
const CHIRP_S = 0.04;
const TAIL_S = 1; // 從播放到錄到，最多晚幾秒

/** 每次發聲的時間和喇叭（0 左、1 右）。間隔不規則，才不會對錯次 */
export const SLOTS = [0, 0.31, 0.73, 1.08, 1.6, 1.93, 2.37, 2.86].map((at, i) => ({ at, speaker: i % 2 }));
export const PLAY_S = SLOTS.at(-1).at + CHIRP_S;
export const LISTEN_S = PLAY_S + TAIL_S;

const chirpPhase = (t) => 2 * Math.PI * (LOW * t + ((HIGH - LOW) / (2 * CHIRP_S)) * t * t);

/** 要播放的聲音：[左, 右] */
export function makeSweeps(rate, volume = 0.7) {
  const out = [0, 1].map(() => new Float32Array(Math.ceil((PLAY_S + 0.05) * rate)));
  const n = Math.round(CHIRP_S * rate);
  for (const { at, speaker } of SLOTS) {
    const start = Math.round(at * rate);
    for (let i = 0; i < n; i++) out[speaker][start + i] = volume * Math.sin((Math.PI * i) / n) ** 2 * Math.sin(chirpPhase(i / rate));
  }
  return out;
}

const round = (v, digits = 0) => (Number.isFinite(v) ? Math.round(v * 10 ** digits) / 10 ** digits : null);
const median = (list) => {
  const s = [...list].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const dB = (ratio) => round(10 * Math.log10(Math.max(ratio, 1e-12)), 1);
const energy = (x) => x.reduce((sum, v) => sum + v * v, 0) / (x.length || 1);

/** 兩聲道相差多少。left、right 是音量 dB，rest 是把左聲道縮放後減掉，右聲道還剩多少 dB */
export function compareChannels([a, b]) {
  const [ea, eb] = [energy(a), energy(b)];
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  dot /= a.length;
  const rest = eb > 0 && ea > 0 ? 1 - (dot * dot) / (ea * eb) : 1;
  return { left: dB(ea), right: dB(eb), rest: dB(rest), same: a.every((v, i) => v === b[i]) };
}

/**
 * 分析一段錄音。channels 是 [左, 右]，從開始播放的那一刻錄起，至少 LISTEN_S 秒。
 * separate：兩聲道來自兩個分開打開的麥克風，起點不同步，所以不能比較內容是否相同。
 *
 * verdict：
 * - two：兩支不同位置的麥克風
 * - copy：同一個聲音複製成兩份
 * - silent：其中一個聲道沒有聲音
 * - deaf：聽不清楚自己的喇叭，不能判斷
 * - unclear：兩聲道不一樣，但時間差沒有跟著喇叭變
 */
export function judge(channels, rate, { separate = false } = {}) {
  const pair = compareChannels(channels);
  const result = { ...pair, slots: [] };
  if (Math.min(pair.left, pair.right) < -100 || Math.abs(pair.left - pair.right) > 50) return { verdict: "silent", ...result };
  if (!separate && (pair.same || pair.rest < -35)) return { verdict: "copy", ...result };

  const heard = channels.map((x) => locate(envelope(x, rate), rate));
  const us = 1e6 / rate;
  result.latency = heard.map((h) => round((1000 * h.latency) / rate));
  result.slots = SLOTS.map(({ speaker }, i) => {
    const [l, r] = heard.map((h) => h.slots[i]);
    return { speaker, clear: Math.min(l.snr, r.snr) >= 12, us: round((r.at - l.at) * us), snr: [l.snr, r.snr], level: round(r.level - l.level, 1) };
  });
  // 波形附近的樣子，事後才能重新檢查
  result.shape = [0, 1].map((slot) => heard.map((h) => h.slots[slot].shape));

  const sides = [0, 1].map((speaker) => result.slots.filter((s) => s.speaker === speaker && s.clear).map((s) => s.us));
  if (sides.some((s) => s.length < 3)) return { verdict: "deaf", ...result };
  const middle = sides.map(median);
  // 大部分要一致，容許一次被雜音干擾
  const steady = sides.every((s, k) => s.filter((v) => Math.abs(v - middle[k]) < 80).length >= 3);
  result.shift = round(middle[1] - middle[0]);
  // 兩支麥克風相距 d，換喇叭最多差 2d／音速。手機長約 16 公分，所以不會超過 1.1 毫秒
  const real = steady && Math.abs(result.shift) >= 200 && Math.abs(result.shift) <= 1300;
  return { verdict: real ? "two" : "unclear", ...result };
}

/** 和發出的聲音比對，回傳每個時間點有多像 */
function envelope(x, rate) {
  const n = Math.round(CHIRP_S * rate);
  let size = 1;
  while (size < x.length + n) size *= 2;
  const [ar, ai, br, bi] = Array.from({ length: 4 }, () => new Float64Array(size));
  ar.set(x);
  for (let i = 0; i < n; i++) {
    const w = Math.sin((Math.PI * i) / n) ** 2;
    br[i] = w * Math.cos(chirpPhase(i / rate));
    bi[i] = w * Math.sin(chirpPhase(i / rate));
  }
  fft(ar, ai);
  fft(br, bi);
  for (let i = 0; i < size; i++) {
    const re = ar[i] * br[i] + ai[i] * bi[i];
    ai[i] = ai[i] * br[i] - ar[i] * bi[i];
    ar[i] = re;
  }
  // 反轉換：交換實部和虛部再做一次
  fft(ai, ar);
  return Float64Array.from({ length: x.length }, (_, i) => Math.hypot(ar[i], ai[i]) / size);
}

/** 找出每次發聲是什麼時候聽到的 */
function locate(env, rate) {
  const starts = SLOTS.map((s) => Math.round(s.at * rate));
  const noise = median(env.filter((_, i) => i % 97 === 0)) || 1e-12;
  const cap = 30 * noise; // 不讓某一次特別大聲的蓋過其他次
  let latency = 0;
  let best = -1;
  for (let d = 0; d < TAIL_S * rate - 1; d++) {
    let sum = 0;
    for (const s of starts) sum += Math.min(env[s + d] ?? 0, cap);
    if (sum > best) [best, latency] = [sum, d];
  }
  const near = Math.round(0.003 * rate);
  const slots = starts.map((s) => {
    const from = Math.max(1, s + latency - near);
    const to = Math.min(env.length - 2, s + latency + near);
    let top = from;
    for (let i = from; i <= to; i++) if (env[i] > env[top]) top = i;
    // 桌面的反射可能比直達聲大，所以取第一個夠大的
    let at = top;
    for (let i = from; i < top; i++) {
      if (env[i] >= 0.6 * env[top] && env[i] >= env[i - 1] && env[i] > env[i + 1]) {
        at = i;
        break;
      }
    }
    const [p, q, r] = [env[at - 1], env[at], env[at + 1]];
    const bend = p - 2 * q + r;
    const shape = Array.from({ length: 2 * near + 1 }, (_, k) => env[s + latency - near + k] ?? 0)
      .filter((_, k) => k % 3 === 0)
      .map((v) => Math.round((35 * v) / env[top] || 0).toString(36))
      .join("");
    return { at: at + (bend ? (0.5 * (p - r)) / bend : 0) - s, snr: round(20 * Math.log10(q / noise)), level: 20 * Math.log10(q), shape };
  });
  return { latency, slots };
}

/** 在手機旁邊彈指的錄音：每一聲，右聲道比左聲道晚幾微秒 */
export function findSnaps(channels, rate, most = 6) {
  const step = Math.round(rate / 1000);
  // 只看變化快的部分，減少說話和手移動的聲音
  const sharp = channels.map((x) => x.map((v, i) => (i ? v - x[i - 1] : 0)));
  const frames = Array.from({ length: Math.floor(sharp[0].length / step) }, (_, f) => {
    let sum = 0;
    for (const x of sharp) for (let i = f * step; i < (f + 1) * step; i++) sum += x[i] * x[i];
    return sum;
  });
  const noise = median(frames) || 1e-12;
  const reach = Math.round(0.0012 * rate);
  const used = new Uint8Array(frames.length);
  const snaps = [];
  for (const f of frames.map((_, f) => f).sort((a, b) => frames[b] - frames[a])) {
    if (snaps.length === most || frames[f] < 100 * noise) break;
    if (used[f]) continue;
    used.fill(1, Math.max(0, f - 200), f + 200);
    // 從聲音剛開始的地方比，避開後面的回音
    let first = f;
    while (first > 0 && f - first < 8 && frames[first - 1] > 0.05 * frames[f]) first--;
    const [from, to] = [(first - 2) * step, (first + 4) * step];
    if (from < reach || to + reach > sharp[0].length) continue;
    let best = { match: -1 };
    for (let lag = -reach; lag <= reach; lag++) {
      let [ab, aa, bb] = [0, 0, 0];
      for (let i = from; i < to; i++) {
        const [a, b] = [sharp[0][i], sharp[1][i + lag]];
        ab += a * b;
        aa += a * a;
        bb += b * b;
      }
      const match = ab / Math.sqrt(aa * bb || 1);
      if (match > best.match) best = { match, us: round((1e6 * lag) / rate) };
    }
    snaps.push({ at: round((f * step) / rate, 2), us: best.us, match: round(best.match, 2), loud: dB(frames[f] / noise) });
  }
  return snaps.sort((a, b) => a.at - b.at);
}

/** 比較在手機兩端彈指的結果 */
export function judgeSnaps(top, bottom) {
  const good = [top, bottom].map((list) => list.filter((s) => s.match >= 0.5).map((s) => s.us));
  if (good.some((s) => s.length < 2)) return { verdict: "few" };
  const middle = good.map(median);
  const shift = round(middle[1] - middle[0]);
  const steady = good.every((s, k) => s.filter((v) => Math.abs(v - middle[k]) < 200).length > s.length / 2);
  return { verdict: steady && Math.abs(shift) >= 300 ? "two" : "unclear", shift };
}

function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let size = 2; size <= n; size *= 2) {
    const half = size / 2;
    const cos = Float64Array.from({ length: half }, (_, k) => Math.cos((-2 * Math.PI * k) / size));
    const sin = Float64Array.from({ length: half }, (_, k) => Math.sin((-2 * Math.PI * k) / size));
    for (let i = 0; i < n; i += size) {
      for (let k = 0; k < half; k++) {
        const [p, q] = [i + k, i + k + half];
        const tr = re[q] * cos[k] - im[q] * sin[k];
        const ti = re[q] * sin[k] + im[q] * cos[k];
        re[q] = re[p] - tr;
        im[q] = im[p] - ti;
        re[p] += tr;
        im[p] += ti;
      }
    }
  }
}
