// 一邊轉動或走動，一邊用聲音量到的距離推算對方在哪裡。純計算，不碰畫面。
//
// 每次量測知道三件事：手機朝哪裡、從上次之後走了幾步、離對方多遠。手機拿在身體前方，轉身時會
// 靠近或遠離對方；走路時差得更多。從不同位置量到的距離，只有某些位置能同時符合，那就是對方。
// 走過的路靠數步估計，越走越不準，所以越早的量測份量越輕。

import { norm180, norm360 } from "./geo.js";
import { median } from "./ranging.js";

const rad = (d) => (d * Math.PI) / 180;

const KEEP = 36; // 最多用最近幾次
const KEEP_MS = 90_000;
const MIN_POINTS = 5;
export const MAX_ERROR = 30; // 誤差範圍在這個角度內，才開始給方向
const ROUGH_ERROR = 80; // 還不到箭頭的程度，但在這個角度內，可以先說大概在哪一邊
const KEEP_ERROR = 40; // 給了之後，超過這個角度才收回，免得箭頭閃爍
const SAME = 40; // 連續兩次的方向相差幾度以內算一致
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

// 步數常常漏數，尤其是慢慢走的時候。走動造成的距離變化如果當成轉身，箭頭會指到完全不對的方向，
// 所以每種可能都再試：其實一直以 away（公尺／秒）變近或變遠，或朝手機的朝向以 walk 走著。chance 是各自有多可能
const HIDDEN = [
  { away: 0, walk: 0, chance: 0.5 },
  ...[0.12, -0.12, 0.3, -0.3].map((away) => ({ away, walk: 0, chance: 0.06 })),
  ...[0.25, 0.5, 0.8].map((walk) => ({ away: 0, walk, chance: 0.08 })),
];
const FIT = 0.65; // 幾成的量測要符合推算的位置。不到的話，代表中途走動過，淘汰較早的再算
const FIT_WITHIN = 0.2; // 差多少公尺以內算符合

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
  #path = []; // 每一步之後在哪裡：{ at, x, y, steps }
  #sure = false;
  #last = null; // 上一次算出的方向
  #good = false; // 上一次夠不夠準

  /** 走了一步。turn：手機的朝向，當作走的方向。at：什麼時候，毫秒 */
  step(turn, at) {
    this.#path.push({ at, x: this.#x, y: this.#y, steps: this.#steps }); // 走這一步之前
    if (this.#path.length > 40) this.#path.shift();
    this.#x += Math.sin(rad(turn));
    this.#y += Math.cos(rad(turn));
    this.#steps++;
  }

  get steps() {
    return this.#steps;
  }

  /**
   * 量到一次距離。at：發聲的時候，毫秒。等錄完、算完、對方回覆，通常已經過了一兩秒，
   * 所以用當時的位置，不是現在的
   */
  add({ turn, meters, blocked, at }) {
    // 如果一直朝手機的朝向走，每秒走 1 公尺，會走到哪裡
    const before = this.#points.at(-1);
    const seconds = before ? Math.min(3, Math.max(0, at - before.at) / 1000) : 0;
    const middle = before ? before.turn + norm180(turn - before.turn) / 2 : turn;
    const gx = (before?.gx ?? 0) + seconds * Math.sin(rad(middle));
    const gy = (before?.gy ?? 0) + seconds * Math.cos(rad(middle));
    const { x, y, steps } = this.#path.find((p) => p.at > at) ?? { x: this.#x, y: this.#y, steps: this.#steps };
    this.#points.push({ turn, meters, blocked, at, x, y, gx, gy, steps });
    if (this.#points.length > KEEP) this.#points.shift();
  }

  /**
   * 對方現在在哪裡：{ turn: 方向, error: 左右各可能差幾度, sure: 方向能不能用, meters: 離身體多遠 }。
   * 還不能用時，rough 表示大概在那一邊。方向和手機朝向用同一個起點。資料太少時是 null。
   */
  estimate(now) {
    this.#points = this.#points.filter((p) => now - p.at < KEEP_MS);
    let guess = null;
    while (this.#points.length >= MIN_POINTS) {
      guess = this.#solve(this.#points, now);
      if (guess.fit >= FIT) break;
      this.#points.splice(0, Math.ceil(this.#points.length / 3));
    }
    if (this.#points.length < MIN_POINTS) {
      this.#sure = false;
      this.#last = null;
      this.#good = false;
      return guess && { ...guess, sure: false, rough: false };
    }
    // 手機離身體最多一個手臂，推算的距離和剛量到的差太多，就是算錯了
    const clear = this.#points.findLast((p) => !p.blocked);
    const near = !clear || Math.abs(guess.meters - clear.meters) < REACH.at(-1) + FIT_WITHIN;
    const some = near && guess.error <= ROUGH_ERROR;
    const good = some && guess.error <= (this.#sure ? KEEP_ERROR : MAX_ERROR);
    // 連續兩次都指向差不多的方向才算數，走動時碰巧湊出來的不會連續
    const steady = this.#last !== null && Math.abs(norm180(guess.turn - this.#last)) < SAME;
    this.#sure = good && steady && this.#good;
    this.#good = good;
    this.#last = some ? guess.turn : null;
    return { ...guess, sure: this.#sure, rough: some && steady && !this.#sure };
  }

  /** 由這些量測算出最可能的方向。fit：幾成的量測符合 */
  #solve(points, now) {
    const recent = points.slice(-4).map((p) => p.meters);
    const low = Math.max(0.25, Math.min(...recent) - 1.5);
    const count = Math.ceil((Math.max(...recent) + 1.5 - low) / RANGE);
    const angles = 360 / ANGLE;
    // 沒有數到步時，步伐長短沒有差別。沒數到的走動，也不必再配上各種步伐
    const bodies = points[0].steps === this.#steps ? BODIES.filter((b) => b.stride === 0) : BODIES;
    // 有走和沒走各佔一半，不受各試了幾種步伐影響：原地轉身的踏步也常被數成步
    const still = bodies.filter((b) => !b.stride).length;
    const ways = bodies.flatMap((body) =>
      HIDDEN.filter((h) => !h.walk || !body.stride).map((h) => ({ ...body, ...h, chance: h.chance / (body.stride ? bodies.length - still : still) })),
    );
    const logs = new Float64Array(ways.length * angles * count);
    const steps = points.map((p) => this.#steps - p.steps);
    const ages = points.map((p) => Math.max(0, now - p.at) / 1000);
    const tables = points.map((p, n) => scores(p.blocked, PER_STEP * steps[n], PER_SECOND * ages[n]));

    const { gx, gy } = points.at(-1);
    /** 量的時候手機在哪裡，以身體現在的位置為原點 */
    const place = (p, { reach, stride, sin: ks, cos: kc, walk }) => {
      const [dx, dy] = [this.#x - p.x, this.#y - p.y];
      return [
        reach * Math.sin(rad(p.turn)) - stride * (dx * kc + dy * ks) - walk * (gx - p.gx),
        reach * Math.cos(rad(p.turn)) - stride * (dy * kc - dx * ks) - walk * (gy - p.gy),
      ];
    };

    ways.forEach((way, w) => {
      const from = w * angles * count;
      logs.fill(Math.log(way.chance), from, from + angles * count);
      points.forEach((p, n) => {
        const table = tables[n];
        const [px, py] = place(p, way);
        const square = px * px + py * py;
        const meters = p.meters + way.away * ages[n];
        let i = from;
        for (let a = 0; a < angles; a++) {
          const along = 2 * (px * SIN[a] + py * COS[a]);
          for (let k = 0; k < count; k++, i++) {
            const d = low + k * RANGE;
            const off = meters - Math.sqrt(Math.max(0, d * (d - along) + square));
            logs[i] += table[Math.max(0, Math.min(TABLE - 1, ((off - FROM) / FINE) | 0))];
          }
        }
      });
    });

    let best = 0;
    for (let i = 1; i < logs.length; i++) if (logs[i] > logs[best]) best = i;
    const chance = new Float64Array(angles);
    let total = 0;
    let meters = 0;
    logs.forEach((log, i) => {
      const value = Math.exp(log - logs[best]);
      const k = i % count;
      chance[Math.floor(i / count) % angles] += value;
      total += value;
      meters += value * (low + k * RANGE);
    });

    // 最可能的那一種，和實際量到的差多少
    const way = ways[Math.floor(best / count / angles)];
    const a = Math.floor(best / count) % angles;
    const d = low + (best % count) * RANGE;
    const offs = points.map((p, n) => {
      const [px, py] = place(p, way);
      return p.meters + way.away * ages[n] - Math.hypot(d * SIN[a] - px, d * COS[a] - py);
    });
    const middle = Math.max(-RANGE / 2, Math.min(RANGE / 2, median(offs))); // d 只試算到 RANGE 這麼細
    const good = points.filter((p, n) => Math.abs(offs[n] - middle) < (p.blocked ? 2 * BLOCKED_SPREAD : FIT_WITHIN) + PER_STEP * steps[n]);
    return { ...narrowest(chance, total), meters: meters / total, fit: Math.round((good.length / points.length) * 100) / 100 };
  }
}

const FROM = -1.5; // 查表的範圍和間隔，公尺
const FINE = 0.01;
const TABLE = Math.round((LATE - FROM) / FINE) + 1;

/** 一次量測和推算差多少公尺時，符合的程度（對數）。每一種可能都要算，所以先做成表 */
function scores(blocked, ...drift) {
  const spread = Math.hypot(blocked ? BLOCKED_SPREAD : SPREAD, ...drift);
  const wrong = blocked ? BLOCKED_WRONG : WRONG;
  const height = (1 - wrong) / (spread * Math.sqrt(2 * Math.PI));
  return Float64Array.from({ length: TABLE }, (_, i) => {
    const off = FROM + (i + 0.5) * FINE;
    // 量錯時只會偏遠，因為反射一定比直達慢
    const late = off > -spread && off < LATE ? wrong / LATE : 0;
    return WORTH * Math.log(height * Math.exp(-0.5 * (off / spread) ** 2) + late + 1e-4);
  });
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
