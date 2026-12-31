// 由最近量到的距離，看出正在變近還是變遠，再告訴尋找的人下一步怎麼走。純計算，不碰畫面。
//
// 只靠距離也走得到：變近就繼續，走過最近的地方就往旁邊轉，一開始就變遠就轉身。每轉一次都更近。
import { norm180 } from "./geo.js";

const LOOK_MS = 4500; // 和多久以內的量測比
const CHANGE_M = 0.3; // 差多少公尺才算有變
// 手機拿在身體前方，光是轉身，距離也會變。轉半圈最多差這麼多公尺，要扣掉
const TURNING_M = 0.7;
const FRESH_MS = 6000; // 這麼久沒有新的量測，就不再說變近或變遠
const TURNED = 60; // 變遠之後轉了幾度，就當作換了方向，重新比
const BLIND_MS = 3000; // 沒有方向感應器時，過這麼久就當作轉好了
const PASSED_M = 0.5; // 變近超過幾公尺後又變遠，是走過頭了，不是走反了

export class Trend {
  #raw = [];
  #points = [];
  #way = null; // "closer"、"farther"，看不出來時是 null
  #turn = null; // 說變遠的時候，手機朝哪裡
  #said = 0; // 什麼時候開始說的
  #from = null; // 這一趟走近之前有多遠
  #passed = false;

  /** 量到一次距離。turn：手機的朝向，沒有感應器時是 null。at：發聲的時候，毫秒 */
  add({ at, turn, meters }) {
    // 偶爾會量到反射而突然變遠，所以取最近三次的中間值
    this.#raw = [...this.#raw, { at, turn, meters }].slice(-3);
    const now = [...this.#raw].sort((a, b) => a.meters - b.meters)[(this.#raw.length - 1) >> 1];
    this.#points = this.#points.filter((p) => at - p.at < LOOK_MS);
    if (this.#way === "farther" && (turn === null ? at - this.#said > BLIND_MS : turned(turn, this.#turn) > TURNED)) {
      this.#raw = this.#raw.slice(-1);
      this.#points = [];
      this.#way = null;
    }
    if (this.#raw.length < 2) return; // 只有一次時，不知道是不是反射
    // 和最近一次明顯不同的比，這樣掉頭後很快就會改口
    const before = this.#points.findLast((p) => Math.abs(p.meters - now.meters) > CHANGE_M + TURNING_M * Math.sin((turned(now.turn, p.turn) * Math.PI) / 360));
    this.#points.push(now);
    this.#set(!before ? null : now.meters < before.meters ? "closer" : "farther", now);
  }

  #set(way, now) {
    if (way === "farther" && this.#way !== "farther") {
      this.#passed = this.#from !== null && this.#from - Math.min(...this.#points.map((p) => p.meters)) > PASSED_M;
      this.#turn = now.turn;
      this.#said = now.at;
      this.#from = null;
    }
    if (way === "closer") this.#from = Math.max(this.#from ?? 0, ...this.#points.map((p) => p.meters));
    this.#way = way;
  }

  /** { way, passed }。turn：手機現在的朝向。at：現在，毫秒。passed：剛才有變近，現在走過頭了 */
  now(turn, at) {
    const stale = !this.#raw.length || at - this.#raw.at(-1).at > FRESH_MS;
    // 已經照著提示轉了，新的方向還沒量到
    const obeyed = this.#way === "farther" && turned(turn, this.#turn) > TURNED;
    if (stale || obeyed) return { way: null, passed: false };
    return { way: this.#way, passed: this.#way === "farther" && this.#passed };
  }
}

const TURN_TO = { right: "往右轉", left: "往左轉", back: "轉身往回走" };

/**
 * 下一步怎麼走。trend：Trend.now()。side：對方最可能在哪一邊，沒有把握時是 null。
 * shown：畫面上有沒有方向，"arrow"、"sector" 或 null
 */
export function advise({ way, passed }, side, shown) {
  if (way === "closer") return "正在變近，繼續走";
  if (way === "farther") return `正在變遠，${TURN_TO[side] ?? (passed ? "走過頭了，往左或往右轉" : TURN_TO.back)}`;
  if (shown) return shown === "arrow" ? "往箭頭的方向走" : "大概在這一邊，走幾步看看";
  return "往前走幾步，看是變近還是變遠";
}

/** 兩個朝向差幾度。不知道朝向時當作沒有轉 */
function turned(a, b) {
  return a === null || b === null ? 0 : Math.abs(norm180(a - b));
}
