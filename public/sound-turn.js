// 「轉一圈找方向」的畫面：帶使用者停在 6 個方向，各量一次距離，再畫出對方的方向。
// 誤差太大時，再補中間的 6 個。找人畫面和測試頁共用。
import { headingFromOrientation, norm180, norm360 } from "./geo.js";
import { findDirection, GOOD_ERROR, MAX_ERROR, MIN_POINTS } from "./turning.js";

const STOPS = 12;
const APART = 360 / STOPS;
const NEAR = 10; // 對準圓點差幾度內就開始量
const STILL = 4; // 半秒內轉動不超過幾度，才算停住
const MOVED = 20; // 量的時候轉動超過幾度，那次不算
const TRIES = 2; // 每個方向最多試幾次
const DEAF = 5; // 一開始連續幾次都量不到，就不必轉完

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const svg = (name, attributes) => {
  const e = document.createElementNS("http://www.w3.org/2000/svg", name);
  for (const [k, v] of Object.entries(attributes)) e.setAttribute(k, v);
  return e;
};
const point = (angle, r) => {
  const a = (angle * Math.PI) / 180;
  return `${(r * Math.sin(a)).toFixed(1)} ${(-r * Math.cos(a)).toFixed(1)}`;
};

/**
 * 手機轉到哪個朝向。陀螺儀的角度起點不固定，但不受室內磁場影響，所以優先用；
 * 只有指南針時用指南針。
 */
export class TurnSensor {
  #gyro = null;

  constructor(compass) {
    this.compass = compass;
    addEventListener("deviceorientation", (e) => {
      // iPhone 的 alpha 也是相對角度，指南針在另一個欄位
      if (e.alpha === null || e.absolute) return;
      this.#gyro = norm360(headingFromOrientation(e.alpha, e.beta, e.gamma) + (screen.orientation?.angle ?? 0));
    });
  }

  get source() {
    return this.#gyro !== null ? "gyro" : this.compass.heading !== null ? "compass" : null;
  }

  read(source) {
    return source === "gyro" ? this.#gyro : this.compass.heading;
  }
}

export class Circle {
  #source = null;
  #start = 0;
  #stops = []; // 每個圓點：{ state: "later" | "" | "now" | "done" | "failed", tries }
  #stop = false;
  found = null; // 夠準時才有，見 findDirection

  constructor(sensor) {
    this.sensor = sensor;
    $("circle-stop").onclick = () => this.stop();
    addEventListener("deviceorientation", () => this.#draw());
    addEventListener("deviceorientationabsolute", () => this.#draw());
  }

  /** 陀螺儀或指南針有資料才能轉 */
  get possible() {
    return this.sensor.source !== null;
  }

  get turn() {
    return this.sensor.read(this.#source);
  }

  /** 提早結束，用已經量到的計算 */
  stop() {
    this.#stop = true;
  }

  /**
   * measureOnce()：量一次，回傳 { meters, blocked } 或 { error }。每次的結果連同角度交給 record。
   * 回傳 { points, direction, silent }。direction 是算出的方向，不夠準時 this.found 仍是 null。
   */
  async run(measureOnce, record = () => {}) {
    this.#source = this.sensor.source;
    this.#start = this.turn;
    this.#stops = Array.from({ length: STOPS }, (_, i) => ({ state: i % 2 ? "later" : "", tries: 0 }));
    this.found = null;
    this.#stop = false;
    $("circle-stop").hidden = false;
    this.#draw();

    const points = [];
    let direction = null;
    let silent = 0; // 連續幾次對方沒有回應
    let failed = 0;
    let note = "";
    while (!this.#stop && silent < 2 && !(failed >= DEAF && !points.length)) {
      if (!this.#stops.some((s) => !s.state)) {
        direction = findDirection(points);
        if (direction?.error <= GOOD_ERROR || !this.#stops.some((s) => s.state === "later")) break;
        for (const s of this.#stops) if (s.state === "later") s.state = "";
        note = "還不夠準，再補中間的圓點";
        this.#draw();
      }
      this.#say(note || "慢慢轉到下一個空心圓點，停住");
      const stop = await this.#steady();
      if (!stop) break;
      stop.state = "now";
      this.#say("停住，正在量");
      this.#draw();
      const before = this.turn;
      const result = await measureOnce();
      const moved = Math.round(norm180(this.turn - before));
      const turn = Math.round(norm360(before + moved / 2));
      record({ ...result, turn, moved, source: this.#source });
      silent = result.error === "no-reply" ? silent + 1 : 0;
      stop.tries++;
      const good = !result.error && Math.abs(moved) <= MOVED;
      if (good) points.push({ turn, meters: result.meters, blocked: result.blocked });
      else failed++;
      stop.state = good ? "done" : stop.tries >= TRIES ? "failed" : "";
      note = good ? "" : stop.state ? "這個方向量不到，轉到下一個" : result.error ? "沒量到，停住再量一次" : "量的時候轉動了，停住再量一次";
      if (good) navigator.vibrate?.(60);
      this.#draw();
    }
    direction = findDirection(points);
    $("circle-stop").hidden = true;
    if (direction?.error <= MAX_ERROR) this.found = direction;
    this.#say(this.#outcome(points.length, silent >= 2));
    this.#draw();
    return { points, direction, silent: silent >= 2 };
  }

  #outcome(count, silent) {
    if (this.found) {
      return `對方在箭頭方向，左右可能差 ${this.found.error} 度，離你約 ${this.found.meters.toFixed(1)} 公尺`;
    }
    if (silent) return "另一台沒有回應，請確認它的網頁開在最上層";
    if (!count) return "聽不到對方的聲音。請把兩台的音量調到最大，或走近一點再試";
    if (count < MIN_POINTS) return `只量到 ${count} 個方向，不夠算出方向`;
    return "看不出方向。手要伸直，站在原地轉，再試一次";
  }

  /** 等手機停在還沒量過的圓點上。中途按結束時回傳 undefined */
  async #steady() {
    let recent = [];
    while (!this.#stop) {
      await sleep(100);
      const { turn } = this;
      recent = [...recent, turn].slice(-6);
      const away = norm360(turn - this.#start);
      const i = Math.round(away / APART) % STOPS;
      const still = recent.length === 6 && recent.every((t) => Math.abs(norm180(t - turn)) <= STILL);
      if (still && !this.#stops[i].state && Math.abs(norm180(away - i * APART)) <= NEAR) return this.#stops[i];
    }
  }

  #say(text) {
    if ($("circle-text").textContent !== text) $("circle-text").textContent = text;
  }

  /** 上方是手機現在的朝向，圓點和箭頭跟著轉 */
  #draw() {
    if ($("circle").hidden || !this.#source) return;
    const now = norm360(this.turn - this.#start);
    const parts = this.#stops.flatMap((s, i) => {
      if (s.state === "later") return [];
      const [cx, cy] = point(i * APART - now, 84).split(" ");
      return svg("circle", { cx, cy, r: 9, class: `stop ${s.state}` });
    });
    if (this.found) {
      const { turn, error } = this.found;
      const at = norm360(turn - this.turn);
      parts.push(
        svg("path", { class: "range", d: `M0 0L${point(at - error, 68)}A68 68 0 0 1 ${point(at + error, 68)}Z` }),
        svg("path", { class: "arrow", d: "M0 -66L20 -22L0 -32L-20 -22Z", transform: `rotate(${at.toFixed(1)})` }),
      );
    }
    $("dial-live").replaceChildren(...parts);
    const count = (...states) => this.#stops.filter((s) => states.includes(s.state)).length;
    $("dial-count").textContent = this.found ? "" : `${count("done")}/${STOPS - count("later")}`;
  }
}
