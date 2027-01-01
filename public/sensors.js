import { acceptFix, headingFromOrientation, norm180, norm360 } from "./geo.js";

const POLL_AFTER_MS = 6000;

/** 持續定位。有些手機靜止時不會主動回報，所以太久沒消息就主動問一次。 */
export class Locator {
  fix = null;
  error = null; // "denied" | "unavailable"
  #watch = null;
  #stopped = false;
  #polling = false;
  #askedAt = 0;

  constructor(onChange) {
    this.onChange = onChange;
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
    if (this.#stopped) return;
    if (e.code === e.PERMISSION_DENIED) this.error = "denied";
    else if (!this.fix) this.error = "unavailable";
    this.onChange();
  };
}

/** 指南針。heading 為 null 表示沒有（或還沒有）可用的方向。 */
export class Compass {
  heading = null;
  denied = false;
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
      this.denied = (await ask.call(DeviceOrientationEvent, true)) !== "granted";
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
