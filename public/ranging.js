// 聲音測距的計算部分，不碰瀏覽器 API，方便測試。
//
// 兩台裝置輪流發聲，兩台都錄下兩段聲音，各自量「第二段比第一段晚多久」：
//   先發聲的 A 量到 gapA，後發聲的 B 量到 gapB
//   距離 = 音速 ×（gapA − gapB）÷ 2 + 裝置自己的喇叭到麥克風的距離
// 只用到各自錄音裡的時間差，所以兩台的時鐘不必同步，播放延遲也會抵消。
// 方法來自 BeepBeep（Peng 等人，SenSys 2007）。

// 一段聲音有 4 個掃頻音。每個往上掃或往下掃、隔多久發，都由隨機碼決定，所以別的房間不會
// 對得上，外人也無法預先假造。掃頻音本身不隨機：換成隨機編碼的話，室內回音會讓雜訊高出很多，
// 蓋掉較弱的直達聲。
const LOW_HZ = 2000;
const HIGH_HZ = 10000; // 頻段越寬，越分得開直達聲和只多走幾十公分的反射
const SWEEP_S = 0.05; // 短一點才能一直量，走動時也比較不會糊掉
const COUNT = 4;
const REST_S = 0.05; // 兩個音之間至少隔多久，最多再加 JITTER_S
const JITTER_S = 0.04;
/** 一段聲音最長多久 */
export const TRAIN_S = COUNT * SWEEP_S + (COUNT - 1) * (REST_S + JITTER_S);
/** 一輪需要幾個 byte 的隨機碼：掃的方向，加上兩段聲音各 3 個間隔 */
export const CODE_BYTES = 1 + 2 * 2 * (COUNT - 1);

const SPEED = 344.5; // 公尺／秒，約 22°C。氣溫差 10°C，距離差約 2%
const SELF_M = 0.12; // 喇叭到自己麥克風的距離，兩台平均

// 以下門檻用模擬的房間（回音、弱的直達聲、雜音、錄音中斷、別人的聲音）調出來
const MIN_RATIO = 5; // 最強的峰要比到達前的背景強幾倍，才算聽到
const DIRECT_RATIO = 2.6; // 直達聲至少要比背景強幾倍
const DIRECT_SHARE = 0.12; // 直達聲至少要有最強峰的幾成
const LOOK_BACK_MS = 45; // 直達聲最多比最強的反射早多久
const OWN_BACK_MS = 3; // 自己的喇叭離麥克風很近，直達聲幾乎就是最強的
// 沒有遮擋時，到達後 1.5 毫秒內就會接近最強；被牆或人擋住時，聲音是慢慢變大的。
// 實測：沒有遮擋的 25 次都在 0.5 以上，8 公尺被擋住的 10 次，兩台中較低的都在 0.36 以下
const CLEAR_SHARE = 0.42;
const CLEAR_MS = 1.5;
// 被擋住時，最早到的一點點聲音每次抓到的位置不同。改看聲音明顯變大（最強峰的 −10 dB）的時間，
// 在 L 型轉角實測 15 次，換算的路程和沿路走的 7、8 公尺相差 0.4 公尺以內
const RISE_SHARE = 0.316;
const SAME_MS = 0.35; // 4 個音的回音輪廓要對齊到這個程度（約 12 公分）
const MIN_AGREE = 3;
// 走動時，4 個音之間的距離一直在變，要連速度一起找。公尺／秒，正的是遠離
const MAX_SPEED = 1.65;
const SPEED_STEP = 0.15;
const SURER = 1.2; // 換一個速度找直達聲時，要比背景再高一點
const ARRIVE_MS = 0.25; // 走動時，每個音的直達聲要對齊到這個程度
const STILL_BONUS = 1.05; // 差不多時當作沒有移動

// 一律兩個往上、兩個往下。走動會讓往上掃的看起來晚到、往下掃的早到，兩種都有才分得出是走動還是距離
const PATTERNS = [0b0011, 0b0101, 0b0110, 0b1001, 0b1010, 0b1100];

/** 由隨機碼產生先發聲和後發聲的信號 */
export function makeSignals(code) {
  const pattern = PATTERNS[code[0] % PATTERNS.length];
  const signal = (flip, offset) => {
    let at = 0;
    return Array.from({ length: COUNT }, (_, k) => {
      if (k > 0) {
        const i = offset + 2 * (k - 1);
        at += SWEEP_S + REST_S + (JITTER_S * (code[i] * 256 + code[i + 1])) / 65536;
      }
      // 兩段聲音同一個位置的方向相反，更不容易認錯
      return { at, rising: Boolean((pattern >> k) & 1) !== flip };
    });
  };
  return [signal(false, 1), signal(true, 1 + 2 * (COUNT - 1))];
}

/** 平常用的聲音：從幾赫茲到幾赫茲，頭尾各用幾秒漸強漸弱，避免爆音 */
export const V1 = { low: LOW_HZ, high: HIGH_HZ, fade: 0.005 };

/** 掃頻音第 t 秒的相位 */
function phase(t, rising, { low, high } = V1) {
  const slope = (high - low) / SWEEP_S;
  return 2 * Math.PI * (rising ? low * t + (slope / 2) * t * t : high * t - (slope / 2) * t * t);
}

/** 要播放的聲音 */
export function makeTrain(rate, signal, band = V1) {
  const n = Math.round(SWEEP_S * rate);
  const fade = band.fade * rate;
  const out = new Float32Array(Math.ceil(TRAIN_S * rate));
  for (const { at, rising } of signal) {
    const start = Math.round(at * rate);
    for (let i = 0; i < n; i++) {
      const edge = Math.min(1, i / fade, (n - 1 - i) / fade);
      out[start + i] = 0.95 * Math.sin((Math.PI / 2) * edge) ** 2 * Math.sin(phase(i / rate, rising, band));
    }
  }
  return out;
}

/**
 * 從這一輪的錄音量出兩段聲音的間隔（秒）。first：這台是不是先發聲的。
 * 成功時有 gap；other.clear 是 false 時，直達聲可能被擋住，距離不可靠。失敗時 error 是 "own"（聽不到自己）或 "other"（聽不到對方）。
 * 聽得到但 4 個音對不起來時，加上 "-broken"：錄音中途掉了一小段，或混進別的聲音。
 * most：兩段聲音的開頭最多隔幾秒，免得找到自己的下一段。
 */
export function measureGap(samples, rate, ownSignal, otherSignal, first, most = Infinity) {
  const levels = matchedFilter(samples, rate);
  const span = Math.round(TRAIN_S * rate);
  const own = findTrain(levels, rate, ownSignal, 0, samples.length - span);
  if (own.error !== undefined) return { error: `own${own.error}`, own };
  // 自己的聲音通常大得多，所以先找到它，再到它的前面或後面找對方的
  const other = first
    ? findTrain(levels, rate, otherSignal, own.at + span + Math.round(0.1 * rate), Math.min(samples.length - span, own.at + Math.round(most * rate)), true)
    : findTrain(levels, rate, otherSignal, 0, own.at - span, true);
  if (other.error !== undefined) return { error: `other${other.error}`, own, other };
  return { gap: Math.abs(other.at - own.at) / rate, own, other };
}

export const distance = (gapFirst, gapSecond) => (SPEED * (gapFirst - gapSecond)) / 2 + SELF_M;

/** 直達聲被擋住時，聲音繞過來大約走了多遠。riseA、riseB：兩台各自的 other.rise */
export const pathAround = (meters, riseA, riseB) => meters + (SPEED * (riseA + riseB)) / 2 / 1000;

export function median(values) {
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/**
 * 多次量測合成一個距離。只用直達聲清楚的。過半數要彼此相近，而且至少 3 次，否則回傳 null：
 * 只量到反射時，每次的結果會不一樣，或比其他次遠。within：相差多少公尺以內算一致。
 */
export function combine(meters, within = 0.15) {
  if (meters.length < 3) return null;
  const mid = median(meters);
  const close = meters.filter((m) => Math.abs(m - mid) <= within);
  return close.length >= 3 && close.length > meters.length / 2 ? median(close) : null;
}

/**
 * 距離以每秒 speed 公尺變遠時，每個音比原本的時間表晚幾秒到，以整段聲音的中間為準。
 * 除了路程變長，頻率也會變低，往上掃的音看起來就像晚到，往下掃的像早到。
 */
function slips(signal, speed) {
  const middle = signal.reduce((sum, { at }) => sum + at, 0) / COUNT;
  const chirp = (((LOW_HZ + HIGH_HZ) / 2) * SWEEP_S) / (HIGH_HZ - LOW_HZ);
  return signal.map(({ at, rising }) => (speed / SPEED) * (at - middle + (rising ? chirp : -chirp)));
}

/**
 * 在 [from, to) 找一段聲音的開頭。moving：找對方的聲音，兩台之間的距離可能正在變，要連速度一起找；
 * false 是找自己的。
 * 失敗時 error 是空字串（沒聽到）或 "-broken"（對不起來）
 */
function findTrain(levels, rate, signal, from, to, moving = false) {
  const ms = rate / 1000;
  if (to - from < 60 * ms) return { error: "-broken" };

  // 4 個音疊在一起看。去掉最大和最小的再平均，單獨一次的拍手聲或別人的聲音才不會算進來
  const stack = (speed) => {
    const late = slips(signal, speed);
    const tones = signal.map(({ at, rising }, k) => ({
      level: rising ? levels.rising : levels.falling,
      at: Math.round((at + late[k]) * rate),
    }));
    const [a, b, c, d] = tones.map(({ level, at }) => level.subarray(Math.max(0, from + at)));
    const sum = new Float32Array(to - from);
    let top = 0;
    for (let i = 0; i < sum.length; i++) {
      const [p, q, r, s] = [a[i] || 0, b[i] || 0, c[i] || 0, d[i] || 0];
      sum[i] = (p + q + r + s - Math.min(p, q, r, s) - Math.max(p, q, r, s)) / (COUNT - 2);
      if (sum[i] > sum[top]) top = i;
    }
    return { speed, tones, sum, top };
  };
  let best = stack(0);
  const all = [best];
  const still = best.sum[best.top] * STILL_BONUS;
  if (moving) {
    for (let speed = SPEED_STEP; speed <= MAX_SPEED + 0.01; speed += SPEED_STEP) {
      for (const next of [stack(speed), stack(-speed)]) {
        all.push(next);
        if (next.sum[next.top] > Math.max(still, best.sum[best.top])) best = next;
      }
    }
  }
  const { sum, top } = best;

  // 背景取「整段」和「到達前一刻」較大的。別人的聲音會讓到達前也變高，不會突然出現一個峰
  const back = Math.round((moving ? LOOK_BACK_MS : OWN_BACK_MS) * ms);
  const before = sum.subarray(Math.max(0, top - back - Math.round(20 * ms)), Math.max(1, top - back));
  const noise = Math.max(background(sum), background(before));
  const db = (x) => Math.round(20 * Math.log10(x));
  const info = { snr: db(sum[top] / noise), level: db(sum[top]), speed: Math.round(best.speed * 100) / 100 };
  if (!(sum[top] >= MIN_RATIO * noise)) return { error: "", ...info };

  // 直達聲一定最早到，但可能比反射弱很多，所以取第一個高出背景的峰，不是最強的
  const need = Math.max(DIRECT_RATIO * noise, DIRECT_SHARE * sum[top]);
  const firstPeak = (sum, need) => {
    for (let i = Math.max(1, top - back); i < top; i++) if (sum[i] >= need && sum[i] >= sum[i - 1] && sum[i] > sum[i + 1]) return i;
    return top;
  };
  let start = firstPeak(sum, need);
  let direct = best;
  let agree = best.speed ? 0 : compareTones(best.tones, from + start, ms);
  if (agree < MIN_AGREE && moving) {
    // 最強的常常是反射。走動時每面牆的反射快慢都不同，照它的速度看，直達聲會糊掉，
    // 所以找出哪個速度讓最早到的那個峰最整齊
    for (const other of all) {
      const at = firstPeak(other.sum, SURER * need);
      const same = Math.abs(at - start) < ms;
      if (same ? other.sum[at] > direct.sum[start] : at < start) [start, direct] = [at, other];
    }
    agree = direct.speed ? sameArrival(direct.tones, from + start, ms, noise) : agree;
  }
  const rise = sum.subarray(start, top + 1).findIndex((v) => v >= RISE_SHARE * sum[top]);
  const arrival = sum.subarray(start, start + Math.ceil(CLEAR_MS * ms) + 1).reduce((a, b) => Math.max(a, b));
  Object.assign(info, {
    agree,
    speed: Math.round(direct.speed * 100) / 100,
    clear: arrival >= CLEAR_SHARE * sum[top],
    rise: Math.round((rise / ms) * 100) / 100, // 到達後幾毫秒才明顯變大
    lead: Math.round(((top - start) / ms) * 10) / 10, // 直達聲比最強的峰早幾毫秒
    shape: describeShape(sum, start, top, ms),
  });
  return agree < MIN_AGREE ? { error: "-broken", ...info } : { at: from + start, ...info };
}

/**
 * 有幾個音的回音輪廓一致。同一條路徑的回音每次都一樣，別人的聲音則不會。
 * 輪廓一樣但時間移位，代表錄音中途掉了一段，間隔不能用，回傳 0。
 */
function compareTones(tones, start, ms) {
  const step = 4; // 每 4 個取樣取最大值，夠細又快很多
  const width = Math.round((45 * ms) / step);
  const shift = Math.round((30 * ms) / step);
  const profiles = tones.map(({ level, at }) =>
    Float32Array.from({ length: width + 2 * shift }, (_, i) => {
      const p = Math.round(start + at - 5 * ms) + (i - shift) * step;
      return Math.max(0, ...level.subarray(Math.max(0, p), Math.max(0, p + step)));
    }),
  );
  let agree = 0;
  for (const profile of profiles) {
    const others = new Float32Array(width);
    for (const p of profiles) if (p !== profile) for (let i = 0; i < width; i++) others[i] += p[i + shift];
    let best = { alike: 0, by: 0 };
    for (let by = -shift; by <= shift; by++) {
      const alike = correlation(others, profile.subarray(by + shift, by + shift + width));
      if (alike > best.alike) best = { alike, by };
    }
    const aligned = Math.abs(best.by * step) <= SAME_MS * ms;
    if (aligned && best.alike > 0.5) agree++;
    if (!aligned && best.alike > 0.6) return 0;
  }
  return agree;
}

/**
 * 走動時，每面牆的反射拉開或擠近的程度不同，後面的回音本來就不會一樣，所以只看有幾個音的直達聲
 * 在該到的時候到。錄音中途掉了一段時，後面的音會對不上
 */
function sameArrival(tones, start, ms, noise) {
  const by = Math.ceil(ARRIVE_MS * ms);
  return tones.filter(({ level, at }) => {
    const from = Math.max(0, start + at - by);
    const near = level.subarray(from, from + 2 * by + 1).reduce((a, b) => Math.max(a, b), 0);
    const before = level.subarray(Math.max(0, from - Math.round(2 * ms)), from).reduce((a, b) => Math.max(a, b), 0);
    return near >= 2 * noise && near > before;
  }).length;
}

function correlation(a, b) {
  const n = a.length;
  let sa = 0;
  let sb = 0;
  let aa = 0;
  let bb = 0;
  let ab = 0;
  for (let i = 0; i < n; i++) {
    sa += a[i];
    sb += b[i];
    aa += a[i] * a[i];
    bb += b[i] * b[i];
    ab += a[i] * b[i];
  }
  const spread = (aa - (sa * sa) / n) * (bb - (sb * sb) / n);
  return spread > 0 ? (ab - (sa * sb) / n) / Math.sqrt(spread) : 0;
}

/** 到達前後的強度，寫成一串字方便複製回來分析：直達聲前 10 毫秒到後 20 毫秒，每 0.25 毫秒一個字，z 最強，每級 1.5 dB */
function describeShape(sum, start, top, ms) {
  let text = "";
  for (let k = -40; k < 80; k++) {
    const i = Math.max(0, start + Math.round((k * ms) / 4));
    const v = Math.max(0, ...sum.subarray(i, i + Math.ceil(ms / 4)));
    text += Math.min(35, Math.max(0, Math.round(35 + (20 * Math.log10(v / sum[top])) / 1.5))).toString(36);
  }
  return text;
}

/** 背景強度：取樣後的中位數 */
function background(values) {
  const step = Math.max(1, Math.floor(values.length / 4000));
  const picked = [];
  for (let i = 0; i < values.length; i += step) picked.push(values[i]);
  return median(picked) || Number.MIN_VALUE;
}

/** 錄音裡每個位置有多像上升音和下降音，數值是那個音的振幅 */
function matchedFilter(samples, rate) {
  const n = Math.round(SWEEP_S * rate);
  let size = 1;
  while (size < samples.length + n) size *= 2;
  const fft = makeFft(size);
  const re = new Float64Array(size);
  const im = new Float64Array(size);
  re.set(samples);
  fft(re, im);

  const compare = (rising) => {
    const pr = new Float64Array(size);
    const pi = new Float64Array(size);
    let total = 0;
    for (let i = 0; i < n; i++) {
      const w = Math.sin((Math.PI * (i + 0.5)) / n) ** 2; // 頭尾放輕，壓低主峰旁的假峰
      total += w;
      pr[i] = w * Math.cos(phase(i / rate, rising));
      pi[i] = w * Math.sin(phase(i / rate, rising));
    }
    fft(pr, pi);
    // 乘上共軛，再用 conj(FFT(conj(x))) 做逆轉換；只需要大小，所以省略最後的共軛
    for (let i = 0; i < size; i++) {
      const r = re[i] * pr[i] + im[i] * pi[i];
      pi[i] = -(im[i] * pr[i] - re[i] * pi[i]);
      pr[i] = r;
    }
    fft(pr, pi);
    const level = new Float32Array(samples.length);
    for (let i = 0; i < level.length; i++) level[i] = Math.hypot(pr[i], pi[i]) / size / (total / 2);
    return level;
  };
  return { rising: compare(true), falling: compare(false) };
}

/** 測試也用這個。長度為 2 的次方的 FFT，直接改寫傳入的陣列 */
export function makeFft(size) {
  const cos = new Float64Array(size / 2);
  const sin = new Float64Array(size / 2);
  for (let i = 0; i < size / 2; i++) {
    cos[i] = Math.cos((2 * Math.PI * i) / size);
    sin[i] = -Math.sin((2 * Math.PI * i) / size);
  }
  return (re, im) => {
    for (let i = 1, j = 0; i < size; i++) {
      let bit = size >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) {
        [re[i], re[j]] = [re[j], re[i]];
        [im[i], im[j]] = [im[j], im[i]];
      }
    }
    for (let half = 1; half < size; half *= 2) {
      const stride = size / (2 * half);
      for (let start = 0; start < size; start += 2 * half) {
        for (let k = 0; k < half; k++) {
          const a = start + k;
          const b = a + half;
          const c = cos[k * stride];
          const s = sin[k * stride];
          const xr = re[b] * c - im[b] * s;
          const xi = re[b] * s + im[b] * c;
          re[b] = re[a] - xr;
          im[b] = im[a] - xi;
          re[a] += xr;
          im[a] += xi;
        }
      }
    }
  };
}
