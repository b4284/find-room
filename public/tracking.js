// 一邊轉動或走動，一邊用聲音量到的距離推算對方在哪裡。純計算，不碰畫面。
//
// 每次量測知道三件事：手機朝哪裡、從上次之後走了幾步、離對方多遠。手機拿在身體前方，轉身時會
// 靠近或遠離對方；走路時差得更多。從不同位置量到的距離，只有某些位置能同時符合，那就是對方。
// 走過的路靠數步估計，越走越不準，所以越早的量測份量越輕。

import { norm180, norm360 } from "./geo.js";

const rad = (d) => (d * Math.PI) / 180;

const KEEP = 36; // 最多用最近幾次
const KEEP_MS = 90_000;
const MIN_POINTS = 5;
export const MAX_ERROR = 30; // 誤差範圍在這個角度內，才開始給方向
const KEEP_ERROR = 40; // 給了之後，超過這個角度才收回，免得箭頭閃爍
const SURE = 0.9; // 誤差範圍要涵蓋的機會

const ANGLE = 6; // 試算方向的間隔，度
const RANGE = 0.25; // 試算距離的間隔，公尺
// 每個人不同，所以一起估計。都是 0 代表看不出手機有移動，用來避免硬湊出方向
const REACH = [0, 0.25, 0.45, 0.6]; // 手機離身體中心多遠，公尺
const STRIDE = [0, 0.4, 0.6, 0.75]; // 一步多長，公尺。0 是原地踏步轉身
const SKEW = [-15, 0, 15]; // 走的方向和手機朝向差幾度

// 直達聲的誤差，公尺。實測的 4 圈裡，和同一圈的其他次相比，一半差 0.03 以內，八成差 0.07 以內
const SPREAD = 0.08;
// 相鄰的兩次共用一段聲音，錯會一起錯，不能當成兩次獨立的量測
const WORTH = 0.5;
const BLOCKED_SPREAD = 0.4; // 直達聲被擋住時
const LATE = 4; // 錯把反射當成直達時，最多多算幾公尺
const WRONG = 0.12; // 直達聲仍然量錯的機會
const BLOCKED_WRONG = 0.6;
const PER_STEP = 0.08; // 之後每走一步，多不準幾公尺
const PER_SECOND = 0.01; // 對方可能也會動一點

// 拿手機和走路方式的各種組合。沒有走動時，走的方向偏幾度沒有差別
const BODIES = REACH.flatMap((reach) =>
  STRIDE.flatMap((stride) => (stride ? SKEW : [0]).map((skew) => ({ reach, stride, sin: Math.sin(rad(skew)), cos: Math.cos(rad(skew)) }))),
);
const SIN = Array.from({ length: 360 / ANGLE }, (_, a) => Math.sin(rad(a * ANGLE)));
const COS = Array.from({ length: 360 / ANGLE }, (_, a) => Math.cos(rad(a * ANGLE)));

export class Tracker {
  #points = [];
  #x = 0; // 走到哪裡了，單位是步，y 是 turn = 0 的方向
  #y = 0;
  #steps = 0;
  #sure = false;

  /** 走了一步。turn：手機的朝向，當作走的方向 */
  step(turn) {
    this.#x += Math.sin(rad(turn));
    this.#y += Math.cos(rad(turn));
    this.#steps++;
  }

  get steps() {
    return this.#steps;
  }

  /** 量到一次距離。at：什麼時候，毫秒 */
  add({ turn, meters, blocked, at }) {
    this.#points.push({ turn, meters, blocked, at, x: this.#x, y: this.#y, steps: this.#steps });
    if (this.#points.length > KEEP) this.#points.shift();
  }

  /**
   * 對方現在在哪裡：{ turn: 方向, error: 左右各可能差幾度, sure: 方向能不能用, meters: 離身體多遠 }。
   * 方向和手機朝向用同一個起點。資料太少時是 null。
   */
  estimate(now) {
    const points = this.#points.filter((p) => now - p.at < KEEP_MS);
    if (points.length < MIN_POINTS) {
      this.#sure = false;
      return null;
    }
    const recent = points.slice(-4).map((p) => p.meters);
    const low = Math.max(0.25, Math.min(...recent) - 1.5);
    const count = Math.ceil((Math.max(...recent) + 1.5 - low) / RANGE);
    const angles = 360 / ANGLE;
    const logs = new Float64Array(BODIES.length * angles * count);

    for (const p of points) {
      const steps = this.#steps - p.steps;
      const drift = Math.hypot(PER_STEP * steps, (PER_SECOND * (now - p.at)) / 1000);
      const spread = Math.hypot(p.blocked ? BLOCKED_SPREAD : SPREAD, drift);
      const wrong = p.blocked ? BLOCKED_WRONG : WRONG;
      const height = (1 - wrong) / (spread * Math.sqrt(2 * Math.PI));
      const sharp = -0.5 / (spread * spread);
      const [ux, uy] = [Math.sin(rad(p.turn)), Math.cos(rad(p.turn))];
      let i = 0;
      const [dx, dy] = [this.#x - p.x, this.#y - p.y];
      for (const { reach, stride, sin: ks, cos: kc } of BODIES) {
        // 量的時候手機在哪裡，以身體現在的位置為原點
        const px = reach * ux - stride * (dx * kc + dy * ks);
        const py = reach * uy - stride * (dy * kc - dx * ks);
        const square = px * px + py * py;
        for (let a = 0; a < angles; a++) {
          const along = px * SIN[a] + py * COS[a];
          for (let k = 0; k < count; k++, i++) {
            const d = low + k * RANGE;
            const off = p.meters - Math.sqrt(Math.max(0, d * d + square - 2 * d * along));
            // 量錯時只會偏遠，因為反射一定比直達慢
            const late = off > -spread && off < LATE ? wrong / LATE : 0;
            logs[i] += WORTH * Math.log(height * Math.exp(sharp * off * off) + late + 1e-4);
          }
        }
      }
    }

    const top = logs.reduce((m, v) => Math.max(m, v), -Infinity);
    const chance = new Float64Array(angles);
    let total = 0;
    let meters = 0;
    logs.forEach((log, i) => {
      const value = Math.exp(log - top);
      const k = i % count;
      chance[Math.floor(i / count) % angles] += value;
      total += value;
      meters += value * (low + k * RANGE);
    });
    const direction = narrowest(chance, total);
    this.#sure = direction.error <= (this.#sure ? KEEP_ERROR : MAX_ERROR);
    return { ...direction, sure: this.#sure, meters: meters / total };
  }
}

/** 涵蓋 SURE 的機會、最窄的一段方向。左右兩邊都有可能時會很寬 */
function narrowest(chance, total) {
  const n = chance.length;
  let best = { from: 0, width: n };
  for (let from = 0; from < n; from++) {
    let sum = 0;
    for (let width = 1; width < best.width; width++) {
      sum += chance[(from + width - 1) % n];
      if (sum >= SURE * total) best = { from, width };
    }
  }
  let x = 0;
  let y = 0;
  for (let i = best.from; i < best.from + best.width; i++) {
    x += chance[i % n] * Math.sin(rad(i * ANGLE));
    y += chance[i % n] * Math.cos(rad(i * ANGLE));
  }
  const turn = norm360((Math.atan2(x, y) * 180) / Math.PI);
  // 重心不一定在正中間，取較遠的一邊
  const edges = [best.from - 0.5, best.from + best.width - 0.5].map((i) => Math.abs(norm180(i * ANGLE - turn)));
  return { turn, error: best.width === n ? 180 : Math.ceil(Math.max(...edges)) };
}
