// 聲音測距的計算部分，不碰瀏覽器 API，方便測試。
//
// 兩台裝置輪流發聲，兩台都錄下兩段聲音，各自量「第二段比第一段晚多久」：
//   先發聲的 A 量到 gapA，後發聲的 B 量到 gapB
//   距離 = 音速 ×（gapA − gapB）÷ 2 + 裝置自己的喇叭到麥克風的距離
// 只用到各自錄音裡的時間差，所以兩台的時鐘不必同步，播放延遲也會抵消。
// 方法來自 BeepBeep（Peng 等人，SenSys 2007）。

const LOW_HZ = 2000;
const HIGH_HZ = 6000;
const PULSE_S = 0.05;
// 每個短音從第幾秒開始。間隔故意不同，錄音掉了一段時才不會錯開一整個音，差出 34 公尺
const STARTS_S = [0, 0.2, 0.41, 0.63];
const COUNT = STARTS_S.length;
/** 一段聲音（連續 4 個短音）的長度 */
export const TRAIN_S = STARTS_S.at(-1) + PULSE_S;

const MID_HZ = (LOW_HZ + HIGH_HZ) / 2;
const CHIPS = 200; // 編碼信號每個短音分成幾格，每格 0.25 毫秒，占用的頻段和掃頻音差不多
/** 一段編碼信號要幾個 byte 的隨機碼 */
export const CODE_BYTES = (CHIPS * COUNT) / 8;

const SPEED = 344.5; // 公尺／秒，約 22°C。氣溫差 10°C，距離差約 2%
const SELF_M = 0.12; // 喇叭到自己麥克風的距離，兩台平均。手機大多 10 到 15 公分

const MIN_RATIO = 4.5; // 要比背景強幾倍才算聽到。模擬中，別人的信號最多 3.6 倍
const FIRST_PATH = 0.35; // 直達聲可能比反射弱，達到最強峰的幾成就採用
const NOT_NOISE = 3.3; // 比背景強這麼多倍，才可能是直達聲
const LOOK_BACK_S = 0.02; // 直達聲最多比最強的反射早多久
const AGREE_S = 0.0003; // 每個短音的位置要一致到這個程度（約 10 公分）
const SLIP_S = 0.03;
const AGREE_LEVEL = 0.5; // 在那個位置，至少要有平均強度的幾成
const MIN_AGREE = 3;

// 信號是 4 個短音（pulses），每個短音用「第 t 秒的相位」表示。兩種信號：
// - 掃頻音：固定不變，誰都一樣。先發聲的用上升音，後發聲的用下降音
// - 編碼信號：每次都不同，要知道隨機碼才產生得出來，也才認得出來

export function chirps(rising) {
  const slope = (HIGH_HZ - LOW_HZ) / PULSE_S;
  const pulse = (t) => 2 * Math.PI * (rising ? LOW_HZ * t + (slope / 2) * t * t : HIGH_HZ * t - (slope / 2) * t * t);
  // smooth：比對時頭尾放輕，可以壓低掃頻音主峰旁的假峰
  return { pulses: Array(COUNT).fill(pulse), smooth: true };
}

/** code：CODE_BYTES 個隨機 byte。每一格依隨機碼決定要不要反相 */
export function coded(code) {
  const pulses = Array.from({ length: COUNT }, (_, k) => (t) => {
    const i = k * CHIPS + Math.min(CHIPS - 1, Math.floor((t / PULSE_S) * CHIPS));
    return 2 * Math.PI * MID_HZ * t + Math.PI * ((code[i >> 3] >> (i & 7)) & 1);
  });
  return { pulses, smooth: false };
}

/** 要播放的聲音 */
export function makeTrain(rate, signal) {
  const n = Math.round(PULSE_S * rate);
  const fade = n / 10; // 頭尾漸強漸弱，避免爆音
  const out = new Float32Array(Math.ceil(TRAIN_S * rate));
  signal.pulses.forEach((pulse, k) => {
    const start = Math.round(STARTS_S[k] * rate);
    for (let i = 0; i < n; i++) {
      const edge = Math.min(1, i / fade, (n - 1 - i) / fade);
      out[start + i] = 0.95 * Math.sin((Math.PI / 2) * edge) ** 2 * Math.sin(pulse(i / rate));
    }
  });
  return out;
}

/**
 * 從這一輪的錄音量出兩段聲音的間隔（秒）。
 * own、other：自己和對方用的信號。first：這台是不是先發聲的。
 * 成功時有 gap；失敗時 error 是 "own"（聽不到自己）或 "other"（聽不到對方）。
 * 聽得到但短音的位置對不起來時，加上 "-broken"：多半是錄音中途掉了一小段。
 */
export function measureGap(samples, rate, ownSignal, otherSignal, first) {
  const [ownLevel, otherLevel] = matchedFilter(samples, rate, [ownSignal, otherSignal]);
  const span = Math.round(TRAIN_S * rate);
  const own = findTrain(ownLevel, rate, 0, samples.length - span);
  if (!own || own.broken) return { error: own ? "own-broken" : "own" };
  // 自己的聲音大得多，所以先找到它，再到它的前面或後面找對方的
  const other = first
    ? findTrain(otherLevel, rate, own.at + span + Math.round(0.1 * rate), samples.length - span)
    : findTrain(otherLevel, rate, 0, own.at - span);
  if (!other || other.broken) return { error: other ? "other-broken" : "other", own };
  return { gap: Math.abs(other.at - own.at) / rate, own, other };
}

export const distance = (gapFirst, gapSecond) => (SPEED * (gapFirst - gapSecond)) / 2 + SELF_M;

export function median(values) {
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/**
 * 在 [from, to) 找一段聲音的開頭。levels：4 個短音各自的曲線。
 * snr：比背景強幾 dB。level：收到的音量，0 dB 是錄音能記錄的最大振幅
 */
function findTrain(levels, rate, from, to) {
  if (to - from < LOOK_BACK_S * rate) return null;
  const starts = STARTS_S.map((s) => Math.round(s * rate));
  // 4 個短音疊在一起找，比單獨找一個更能從雜音中認出來
  const sum = new Float32Array(to - from);
  let top = 0;
  for (let i = 0; i < sum.length; i++) {
    for (let k = 0; k < COUNT; k++) sum[i] += levels[k][from + i + starts[k]];
    if (sum[i] > sum[top]) top = i;
  }
  // 也和前後 25 毫秒比：很大的雜音或別的信號只會整片變高，不會有突出的一點
  const around = Math.round(rate * 0.025);
  const noise = Math.max(background(sum), background(sum.subarray(Math.max(0, top - around), top + around)));
  const ratio = sum[top] / noise;
  if (!(ratio >= MIN_RATIO)) return null;

  const back = Math.round(LOOK_BACK_S * rate);
  const at = from + firstPeak(sum, top, back, NOT_NOISE * noise);

  const strong = (AGREE_LEVEL * sum[at - from]) / COUNT;
  const heardNear = (k, seconds) => {
    const expected = at + starts[k];
    const width = Math.ceil(seconds * rate);
    return levels[k].subarray(Math.max(0, expected - width), expected + width + 1).some((v) => v >= strong);
  };
  let agree = 0;
  for (let k = 0; k < COUNT; k++) {
    if (heardNear(k, AGREE_S)) agree++;
    else if (heardNear(k, SLIP_S)) return { broken: true }; // 這個音移位了：錄音中途掉了一小段
  }
  if (agree < MIN_AGREE) return { broken: true };
  const db = (x) => Math.round(20 * Math.log10(x));
  return { at, agree, snr: db(ratio), level: db(sum[top] / COUNT) };
}

/** 從最強的峰往前找最早的峰：直達聲一定比反射早到 */
function firstPeak(level, top, back, floor) {
  const need = Math.max(FIRST_PATH * level[top], floor);
  for (let i = Math.max(1, top - back); i < top; i++) {
    if (level[i] >= need && level[i] >= level[i - 1] && level[i] > level[i + 1]) return i;
  }
  return top;
}

/** 背景強度：取樣後的中位數 */
function background(values) {
  const step = Math.max(1, Math.floor(values.length / 4000));
  const picked = [];
  for (let i = 0; i < values.length; i += step) picked.push(values[i]);
  return median(picked) || Number.MIN_VALUE;
}

/** 錄音裡每個位置有多像各個短音。signals 的每一項回傳 4 條曲線 */
function matchedFilter(samples, rate, signals) {
  const n = Math.round(PULSE_S * rate);
  let size = 1;
  while (size < samples.length + n) size *= 2;
  const fft = makeFft(size);
  const re = new Float64Array(size);
  const im = new Float64Array(size);
  re.set(samples);
  fft(re, im);

  const compare = (pulse, smooth) => {
    const pr = new Float64Array(size);
    const pi = new Float64Array(size);
    let total = 0;
    for (let i = 0; i < n; i++) {
      const w = smooth ? Math.sin((Math.PI * (i + 0.5)) / n) ** 2 : 1;
      total += w;
      pr[i] = w * Math.cos(pulse(i / rate));
      pi[i] = w * Math.sin(pulse(i / rate));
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
  // 掃頻音的 4 個短音相同，算一次就好
  const done = new Map();
  return signals.map(({ pulses, smooth }) =>
    pulses.map((pulse) => {
      if (!done.has(pulse)) done.set(pulse, compare(pulse, smooth));
      return done.get(pulse);
    }),
  );
}

/** 長度為 2 的次方的 FFT，直接改寫傳入的陣列 */
function makeFft(size) {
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
