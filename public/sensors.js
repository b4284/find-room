import { acceptFix, headingFromOrientation, norm180, norm360 } from "./geo.js";
import { whilePrompting } from "./prompting.js";

const POLL_AFTER_MS = 6000;

/** 持續定位。有些手機靜止時不會主動回報，所以太久沒消息就主動問一次。 */
export class Locator {
  fix = null;
  error = null; // "denied" | "unavailable"
  #watch = null;
  #stopped = false;
  #polling = false;
  #askedAt = 0;
  #answered;

  constructor(onChange) {
    this.onChange = onChange;
    whilePrompting(new Promise((ok) => (this.#answered = ok)), "geolocation");
    this.restart();
  }

  /** 手機重新打開時呼叫：背景中的 watch 可能已經停了 */
  restart() {
    this.#stopped = false;
    if (this.#watch !== null) navigator.geolocation.clearWatch(this.#watch);
    this.#watch = navigator.geolocation.watchPosition(this.#ok, this.#fail, {
      enableHighAccuracy: true,
      maximumAge: 0,
      timeout: 20_000,
    });
    this.#poll();
  }

  tick(now) {
    if (this.error === "denied") return;
    if (now - Math.max(this.fix?.at ?? 0, this.#askedAt) > POLL_AFTER_MS) this.#poll();
  }

  /** 停止後，還在路上的定位結果也不採用 */
  stop() {
    this.#stopped = true;
    navigator.geolocation.clearWatch(this.#watch);
  }

  #poll() {
    if (this.#polling) return;
    this.#polling = true;
    this.#askedAt = Date.now();
    const done = (fn) => (arg) => {
      this.#polling = false;
      fn(arg);
    };
    navigator.geolocation.getCurrentPosition(done(this.#ok), done(this.#fail), {
      enableHighAccuracy: true,
      maximumAge: 0,
      timeout: 10_000,
    });
  }

  #ok = ({ coords, timestamp }) => {
    this.#answered();
    if (this.#stopped) return;
    const now = Date.now();
    const age = now - timestamp;
    const fix = {
      lat: coords.latitude,
      lng: coords.longitude,
      acc: coords.accuracy,
      // 少數瀏覽器的 timestamp 不可靠，離譜時改用收到的時間
      at: age >= 0 && age < 3_600_000 ? timestamp : now,
    };
    this.error = null;
    if (acceptFix(this.fix, fix)) this.fix = fix;
    this.onChange();
  };

  #fail = (e) => {
    this.#answered();
    if (this.#stopped) return;
    if (e.code === e.PERMISSION_DENIED) this.error = "denied";
    else if (!this.fix) this.error = "unavailable";
    this.onChange();
  };
}

/** 最近幾秒的角度。量測的結果要一兩秒後才知道，那時要用發聲當時的朝向 */
class Recent {
  #list = []; // [時間, 角度]

  push(angle) {
    const now = Date.now();
    this.#list.push([now, angle]);
    while (now - this.#list[0][0] > 8000) this.#list.shift();
  }

  /** 沒有那麼早的紀錄時是 undefined */
  at(time) {
    return this.#list.findLast(([t]) => t <= time)?.[1];
  }
}

/** 指南針。heading 為 null 表示沒有（或還沒有）可用的方向。 */
export class Compass {
  heading = null;
  denied = false;
  recent = new Recent();
  asked = 0; // 問過幾次。問了又被拒，代表瀏覽器不會再跳出詢問

  constructor(onChange) {
    this.onChange = onChange;
    // 不管詢問結果如何都先聽著，有資料進來就用
    addEventListener("deviceorientationabsolute", this.#on);
    addEventListener("deviceorientation", this.#on);
  }

  /** iPhone 規定要在使用者點擊的當下呼叫 */
  async start() {
    const ask = globalThis.DeviceOrientationEvent?.requestPermission;
    if (!ask) return;
    try {
      // true：連同磁力計一起要求，才有絕對方位（Safari 會忽略這個參數）
      this.denied = (await whilePrompting(ask.call(DeviceOrientationEvent, true), "magnetometer")) !== "granted";
    } catch {
      this.denied = true;
    }
    this.asked++;
    this.onChange();
  }

  stop() {
    removeEventListener("deviceorientationabsolute", this.#on);
    removeEventListener("deviceorientation", this.#on);
  }

  #on = (e) => {
    let raw;
    if (typeof e.webkitCompassHeading === "number") {
      if (e.webkitCompassAccuracy < 0) return; // 尚未校正
      raw = e.webkitCompassHeading;
    } else if (e.absolute && e.alpha !== null) {
      raw = headingFromOrientation(e.alpha, e.beta, e.gamma);
    } else return;
    this.denied = false;
    raw += screen.orientation?.angle ?? 0;
    // 平滑化，避免指針抖動
    this.heading =
      this.heading === null ? norm360(raw) : norm360(this.heading + 0.25 * norm180(raw - this.heading));
    this.recent.push(this.heading);
    this.onChange();
  };
}

/** 網頁開著時不讓螢幕自動熄滅 */
export class ScreenAwake {
  ok = true;
  #lock = null;

  async acquire() {
    if (document.visibilityState !== "visible" || (this.#lock && !this.#lock.released)) return;
    try {
      this.#lock = await navigator.wakeLock.request("screen");
      this.ok = true;
    } catch {
      this.ok = false;
    }
  }

  release() {
    this.#lock?.release();
  }
}

/**
 * 手機轉到哪個朝向。陀螺儀的角度起點不固定，但不受室內磁場影響，所以優先用；
 * 只有指南針時用指南針。
 */
export class TurnSensor {
  #gyro = null;
  #recent = new Recent();

  constructor(compass) {
    this.compass = compass;
    addEventListener("deviceorientation", (e) => {
      // iPhone 的 alpha 也是相對角度，指南針在另一個欄位
      if (e.alpha === null || e.absolute) return;
      this.#gyro = norm360(headingFromOrientation(e.alpha, e.beta, e.gamma) + (screen.orientation?.angle ?? 0));
      this.#recent.push(this.#gyro);
    });
  }

  get source() {
    return this.#gyro !== null ? "gyro" : this.compass.heading !== null ? "compass" : null;
  }

  /** at：要哪個時間的角度，預設是現在 */
  read(source, at) {
    const [now, recent] = source === "gyro" ? [this.#gyro, this.#recent] : [this.compass.heading, this.compass.recent];
    return (at && recent.at(at)) ?? now;
  }

  /** 最近 ms 毫秒轉了幾度 */
  turned(source, ms) {
    return Math.abs(norm180(this.read(source) - this.read(source, Date.now() - ms)));
  }
}

const STEP_GAP_MS = 300; // 兩步之間至少隔多久
const STEP_UP = 1.2; // 晃動超過重力多少（m/s²）算抬起
const STEP_DOWN = -0.5; // 之後要低於多少才算下一步

/** 由加速度的大小找出每一步 */
export class StepFilter {
  #level = null; // 慢慢跟上的平均值，大約就是重力
  #smooth = 0;
  #ready = true;
  #last = -Infinity;
  /** 最近晃得多大（m/s²），用來看步數是不是漏數 */
  shake = 0;

  /** size：加速度的大小，含重力。at：毫秒。這一刻剛好走了一步時回傳 true */
  push(size, at) {
    this.#level ??= size;
    this.#level += 0.02 * (size - this.#level);
    this.#smooth += 0.3 * (size - this.#level - this.#smooth);
    this.shake += 0.02 * (Math.abs(this.#smooth) - this.shake);
    if (this.#smooth < STEP_DOWN) this.#ready = true;
    if (!this.#ready || this.#smooth < STEP_UP || at - this.#last < STEP_GAP_MS) return false;
    this.#ready = false;
    this.#last = at;
    return true;
  }
}

/** 數步。沒有加速度感應器或沒有權限時，就一直沒有步數 */
export class StepCounter {
  #filter = new StepFilter();
  #heard = false;

  constructor(onStep) {
    this.onStep = onStep;
  }

  /** 還沒收到加速度感應器的資料時是 null */
  get shake() {
    return this.#heard ? Math.round(this.#filter.shake * 100) / 100 : null;
  }

  /** iPhone 規定要在點擊的當下詢問 */
  start() {
    globalThis.DeviceMotionEvent?.requestPermission?.().catch(() => {});
    this.#filter = new StepFilter();
    addEventListener("devicemotion", this.#on);
  }

  stop() {
    removeEventListener("devicemotion", this.#on);
  }

  #on = ({ accelerationIncludingGravity: a }) => {
    if (!a || a.x === null) return;
    this.#heard = true;
    if (this.#filter.push(Math.hypot(a.x, a.y, a.z), Date.now())) this.onStep();
  };
}
