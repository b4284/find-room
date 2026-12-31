// 一邊轉動或走動，一邊用聲音量到的距離推算對方在哪裡。純計算，不碰畫面。
//
// 每次量測知道三件事：手機朝哪裡、這段時間有沒有數到步、離對方多遠。手機拿在身體前方，轉身時會
// 靠近或遠離對方；走路時差得更多。從不同位置量到的距離，只有某些位置能同時符合，那就是對方。
//
// 步數常常漏數，走走停停時又沒有固定的走法，所以不直接相信步數，改用粒子濾波：同時假設幾千種情況，
// 每一種都有自己的對方位置、手臂多長、現在有沒有在走、走多快、往哪裡走。每量到一次，
// 符合的留下、不符合的淘汰。剩下的都指向同一邊時，才給方向。

import { norm180, norm360 } from "./geo.js";
import { median } from "./ranging.js";

const rad = (d) => (d * Math.PI) / 180;
const deg = (r) => (r * 180) / Math.PI;

const COUNT = 6000; // 同時假設幾種情況
const MIN_POINTS = 5;
const RESTART_S = 20; // 這麼久沒有量到，就重新開始
export const MAX_ERROR = 30; // 誤差範圍在這個角度內，才開始給方向
const KEEP_ERROR = 40; // 給了之後，超過這個角度才收回，免得箭頭閃爍
const ROUGH_ERROR = 60; // 還不到箭頭的程度，但在這個角度內，可以先說大概在哪一邊
const SURE = 0.9; // 誤差範圍要涵蓋的機會
const ANGLE = 6; // 統計方向的間隔，度
const MISS = 0.4; // 最近三次裡，有兩次和推算的差超過幾公尺，就是還沒跟上，不給方向

// 直達聲的誤差，公尺。實測轉圈時，一半差 0.03 以內，八成差 0.07 以內
const SPREAD = 0.06;
const BLOCKED_SPREAD = 0.4; // 直達聲被擋住時
const LATE = 4; // 錯把反射當成直達時，最多多算幾公尺
const WRONG = 0.12; // 直達聲仍然量錯的機會
const BLOCKED_WRONG = 0.6;
// 相鄰的兩次共用一段聲音，錯會一起錯，不能當成兩次獨立的量測
const WORTH = 0.6;

const START = 0.15; // 站著的人，每秒有多少機會開始走
const STOP = 0.3; // 走著的人，每秒有多少機會停下來
const SLOW = 0.15; // 走多快，公尺／秒
const FAST = 1;
const SKEW = 15; // 走的方向和手機朝向通常差幾度
const ASTRAY = 0.15; // 倒退或側著走的機會
const DRIFT = 0.05; // 身體晃動，或對方稍微移動
// 量測間隔 TYPICAL 秒時，數到步的機會。Li 的紀錄裡，走三步常常只數到一步；原地轉身偶爾也會數到
const TYPICAL = 0.67;
const STEP_WALKING = 0.35;
const STEP_STILL = 0.05;
const FRESH = 0.005; // 每次換掉多少，重新猜位置。全部都猜錯時才有機會改正

export class Tracker {
  // 每一種情況：對方離身體的位置（公尺，y 是 turn = 0 的方向）、手機離身體多遠、
  // 走多快（0 是站著）、走的方向和手機朝向差多少（弧度）、有多可能
  #x = new Float64Array(COUNT);
  #y = new Float64Array(COUNT);
  #reach = new Float64Array(COUNT);
  #speed = new Float64Array(COUNT);
  #skew = new Float64Array(COUNT);
  #weight = new Float64Array(COUNT);
  #last = null; // 上一次量測
  #points = 0;
  #misses = []; // 最近三次和推算的差多少
  #steps = 0;
  #pending = []; // 還沒用到的步，是什麼時候走的
  #sure = false;
  #seed = 1;

  /** 走了一步。at：什麼時候，毫秒 */
  step(at) {
    this.#steps++;
    this.#pending.push(at);
  }

  get steps() {
    return this.#steps;
  }

  /** 量到一次距離。turn：手機的朝向。at：發聲的時候，毫秒，不是算完的時候 */
  add(point) {
    const { turn, meters, blocked, at } = point;
    const before = this.#last;
    const stepped = this.#pending.some((t) => t <= at);
    this.#pending = this.#pending.filter((t) => t > at);
    this.#last = point;
    if (!before || at - before.at > RESTART_S * 1000) {
      for (let i = 0; i < COUNT; i++) this.#guess(i, point);
      this.#weight.fill(1 / COUNT);
      this.#points = 1;
      this.#misses = [];
      this.#sure = false;
      return;
    }
    this.#points++;

    const seconds = Math.max(0.05, (at - before.at) / 1000);
    const starts = 1 - Math.exp(-START * seconds);
    const stops = 1 - Math.exp(-STOP * seconds);
    const counted = (chance) => (stepped ? 1 - (1 - chance) ** (seconds / TYPICAL) : (1 - chance) ** (seconds / TYPICAL));
    const ifWalking = counted(STEP_WALKING);
    const ifStill = counted(STEP_STILL);
    const middle = rad(before.turn + norm180(turn - before.turn) / 2);
    // 隔太久時，中間往哪裡走過就不清楚了
    const drift = DRIFT * Math.sqrt(seconds) + 0.3 * Math.max(0, seconds - 1.5);

    const spread = blocked ? BLOCKED_SPREAD : SPREAD;
    const wrong = blocked ? BLOCKED_WRONG : WRONG;
    const height = (1 - wrong) / (spread * Math.sqrt(2 * Math.PI));
    const [sin, cos] = [Math.sin(rad(turn)), Math.cos(rad(turn))];
    let total = 0;
    let expected = 0;
    for (let i = 0; i < COUNT; i++) {
      if (this.#speed[i] === 0) {
        if (this.#random() < starts) this.#walk(i);
      } else if (this.#random() < stops) this.#speed[i] = 0;
      const moved = this.#speed[i] * seconds;
      this.#x[i] += drift * this.#noise() - moved * Math.sin(middle + this.#skew[i]);
      this.#y[i] += drift * this.#noise() - moved * Math.cos(middle + this.#skew[i]);
      const away = Math.hypot(this.#x[i] - this.#reach[i] * sin, this.#y[i] - this.#reach[i] * cos);
      expected += this.#weight[i] * away;
      const off = meters - away;
      // 量錯時只會偏遠，因為反射一定比直達慢
      const late = off > -spread && off < LATE ? wrong / LATE : 0;
      const fits = (height * Math.exp(-0.5 * (off / spread) ** 2) + late + 1e-4) ** WORTH;
      this.#weight[i] *= fits * (moved ? ifWalking : ifStill);
      total += this.#weight[i];
    }
    if (!blocked) this.#misses = [...this.#misses, Math.abs(meters - expected)].slice(-3);

    let squares = 0;
    for (let i = 0; i < COUNT; i++) {
      this.#weight[i] /= total;
      squares += this.#weight[i] ** 2;
    }
    if (1 / squares < COUNT / 2) this.#resample();
    for (let n = 0; n < COUNT * FRESH; n++) this.#guess(Math.floor(this.#random() * COUNT), point);
  }

  /**
   * 對方現在在哪裡：{ turn: 方向, error: 左右各可能差幾度, sure: 方向能不能用, meters: 離身體多遠,
   * moving: 正在走的機會, chances: 每 ANGLE 度各有多少機會 }。還不能用時，rough 表示大概在那一邊。方向和手機朝向用同一個起點。
   * 資料太少時是 null。
   */
  estimate() {
    if (this.#points < MIN_POINTS) return null;
    const chance = new Float64Array(360 / ANGLE);
    let total = 0;
    let meters = 0;
    let moving = 0;
    for (let i = 0; i < COUNT; i++) {
      const weight = this.#weight[i];
      const turn = norm360(deg(Math.atan2(this.#x[i], this.#y[i])));
      chance[Math.floor(turn / ANGLE) % chance.length] += weight;
      total += weight;
      meters += weight * Math.hypot(this.#x[i], this.#y[i]);
      if (this.#speed[i]) moving += weight;
    }
    const found = narrowest(chance, total);
    const follows = median(this.#misses) < MISS;
    this.#sure = follows && found.error <= (this.#sure ? KEEP_ERROR : MAX_ERROR);
    return {
      ...found,
      sure: this.#sure,
      rough: follows && !this.#sure && found.error <= ROUGH_ERROR,
      meters: meters / total,
      moving: Math.round((100 * moving) / total) / 100,
      chances: chance.map((c) => c / total),
    };
  }

  /** 第 i 種情況重新猜：對方在這個距離，但不知道哪一邊 */
  #guess(i, { turn, meters, blocked }) {
    const reach = this.#random() < 0.1 ? 0 : 0.15 + 0.5 * this.#random();
    const away = Math.max(0.05, meters + SPREAD * this.#noise() - (blocked ? 2 * this.#random() : 0));
    const toward = 2 * Math.PI * this.#random();
    this.#reach[i] = reach;
    this.#x[i] = reach * Math.sin(rad(turn)) + away * Math.sin(toward);
    this.#y[i] = reach * Math.cos(rad(turn)) + away * Math.cos(toward);
    this.#speed[i] = 0;
    if (this.#random() < START / (START + STOP)) this.#walk(i);
  }

  /** 第 i 種情況開始走 */
  #walk(i) {
    this.#speed[i] = SLOW + (FAST - SLOW) * this.#random();
    this.#skew[i] = this.#random() < ASTRAY ? 2 * Math.PI * this.#random() : rad(SKEW) * this.#noise();
  }

  /** 照可能性重抽：很可能的變成好幾份，不可能的消失。再各自稍微變動，免得都一樣 */
  #resample() {
    const from = new Int32Array(COUNT);
    let at = this.#random() / COUNT;
    let sum = this.#weight[0];
    for (let n = 0, i = 0; n < COUNT; n++, at += 1 / COUNT) {
      while (at > sum && i < COUNT - 1) sum += this.#weight[++i];
      from[n] = i;
    }
    for (const values of [this.#x, this.#y, this.#reach, this.#speed, this.#skew]) {
      const old = values.slice();
      for (let n = 0; n < COUNT; n++) values[n] = old[from[n]];
    }
    this.#weight.fill(1 / COUNT);
    for (let i = 0; i < COUNT; i++) {
      this.#reach[i] = Math.min(0.7, Math.max(0, this.#reach[i] + 0.01 * this.#noise()));
      if (this.#speed[i] === 0) continue;
      this.#speed[i] = Math.max(0.05, this.#speed[i] + 0.04 * this.#noise());
      this.#skew[i] += 0.05 * this.#noise();
    }
  }

  /** 0 到 1。用固定的起點，同一份紀錄重算時結果才會一樣 */
  #random() {
    this.#seed = (this.#seed + 0x6d2b79f5) | 0;
    let t = Math.imul(this.#seed ^ (this.#seed >>> 15), this.#seed | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** 常態分布，標準差 1 */
  #noise() {
    return Math.sqrt(-2 * Math.log(1 - this.#random())) * Math.cos(2 * Math.PI * this.#random());
  }
}

const SIDES = ["front", "right", "back", "left"];

/** 對方最可能在前後左右哪一邊，機會不到一半時是 null。chances：estimate() 給的。turn：手機現在的朝向 */
export function sideOf(chances, turn) {
  const sides = [0, 0, 0, 0];
  chances.forEach((chance, i) => (sides[Math.round(norm360((i + 0.5) * ANGLE - turn) / 90) % 4] += chance));
  const best = sides.indexOf(Math.max(...sides));
  return sides[best] > 0.5 ? SIDES[best] : null;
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
    x += chance[i % n] * Math.sin(rad((i + 0.5) * ANGLE));
    y += chance[i % n] * Math.cos(rad((i + 0.5) * ANGLE));
  }
  const turn = norm360(deg(Math.atan2(x, y)));
  // 重心不一定在正中間，取較遠的一邊
  const edges = [best.from, best.from + best.width].map((i) => Math.abs(norm180(i * ANGLE - turn)));
  return { turn, error: best.width === n ? 180 : Math.ceil(Math.max(...edges)) };
}
