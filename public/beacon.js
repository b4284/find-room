// 「我在這裡」：螢幕閃爍、發出聲音、背面 LED 一起亮，讓附近的人用眼睛和耳朵找到你。

import { CHIP_MS, litAt } from "./flash-code.js";
import { whilePrompting } from "./prompting.js";

const $ = (id) => document.getElementById(id);
const STOP_AFTER_MS = 30_000;

/** 背面 LED。網頁只能透過相機開燈，所以需要相機權限；畫面不會顯示、儲存或傳送。 */
class Torch {
  #track = null;
  #session = 0;
  #want = false;
  #busy = false;

  get on() {
    return this.#track !== null;
  }

  /** 回傳 "ok"、"denied"、"none"，或 "cancelled"（等待期間已經停止） */
  async open() {
    if (!navigator.mediaDevices?.getUserMedia) return "none";
    const session = ++this.#session;
    try {
      const tried = new Set();
      let track = await this.#camera({ facingMode: "environment" }, tried);
      if (!track && session === this.#session) {
        // 有些手機有好幾個後鏡頭，只有其中一個能開燈
        for (const d of await navigator.mediaDevices.enumerateDevices()) {
          if (d.kind !== "videoinput" || tried.has(d.deviceId) || session !== this.#session) continue;
          track = await this.#camera({ deviceId: { exact: d.deviceId } }, tried);
          if (track) break;
        }
      }
      if (session !== this.#session) {
        track?.stop();
        return "cancelled";
      }
      this.#track = track;
      return track ? "ok" : "none";
    } catch (e) {
      if (session !== this.#session) return "cancelled";
      return e.name === "NotAllowedError" ? "denied" : "none";
    }
  }

  async #camera(video, tried) {
    const stream = await navigator.mediaDevices.getUserMedia({ video });
    const [track] = stream.getVideoTracks();
    tried.add(track.getSettings().deviceId);
    // 相機啟動後，有些手機要等一下才回報有沒有燈
    for (let i = 0; i < 5; i++) {
      if (track.getCapabilities?.().torch) return track;
      await new Promise((r) => setTimeout(r, 100));
    }
    track.stop();
    return null;
  }

  /** 開關一次要花一點時間。還沒做完又要換時，做完馬上補上，節奏才不會亂 */
  async set(lit) {
    this.#want = lit;
    if (!this.#track || this.#busy) return;
    this.#busy = true;
    let now = null;
    while (this.#track && now !== this.#want) {
      now = this.#want;
      try {
        await this.#track.applyConstraints({ advanced: [{ torch: now }] });
      } catch {
        // 這一下沒亮就算了，下一次再試
      }
    }
    this.#busy = false;
  }

  close() {
    this.#session++;
    this.#track?.stop(); // 相機關閉，燈也會熄
    this.#track = null;
  }
}

export class Beacon {
  active = false; // false、"self"（自己按的）、"called"（別人叫的）
  #torch = new Torch();
  #audio = null;
  #timer = null;
  #until = 0;
  #began = 0;

  /** onChange(active)：開始或停止時通知 */
  constructor(onChange) {
    this.onChange = onChange;
    $("beacon-stop").onclick = () => this.stop();
    $("beacon-led").onclick = () => this.#openTorch();
    // Android 返回鍵或 Esc 也算停止。這個事件會晚一點才到，若已重新開始就不理它
    $("beacon").addEventListener("close", () => {
      if (!$("beacon").open) this.stop();
    });
  }

  /** 瀏覽器規定使用者點過才能發聲，所以進房間時先準備好 */
  prepare() {
    const Audio = globalThis.AudioContext ?? globalThis.webkitAudioContext;
    if (!Audio) return;
    this.#audio ??= new Audio();
    this.#audio.resume().catch(() => {});
  }

  /** 節奏已經走了幾毫秒 */
  get passed() {
    return performance.now() - this.#began;
  }

  start(title, by) {
    $("beacon-title").textContent = title;
    this.#until = Date.now() + STOP_AFTER_MS; // 已經在發光時，再叫一次就會延長
    if (this.active) return;
    this.active = by;
    this.prepare();
    this.#ledMessage("");
    $("beacon-led").hidden = false;
    $("beacon").showModal();

    this.#began = performance.now();
    let lit = false;
    const beat = () => {
      if (Date.now() > this.#until) return this.stop();
      // 每次都對準開始的時間，計時器慢了也不會越差越多
      const passed = this.passed;
      this.#timer = setTimeout(beat, CHIP_MS - (passed % CHIP_MS) + 1);
      if (litAt(passed) === lit) return;
      lit = !lit;
      $("beacon").classList.toggle("lit", lit);
      this.#torch.set(lit);
      if (lit) {
        this.#chirp();
        navigator.vibrate?.(200);
      }
    };
    beat();
    this.onChange(by);
    this.#openTorchIfAllowed();
  }

  stop() {
    if (!this.active) return;
    this.active = false;
    clearTimeout(this.#timer);
    this.#torch.close();
    navigator.vibrate?.(0);
    $("beacon").close();
    this.onChange(false);
  }

  /** 以前允許過相機就直接開燈，沒有的話等使用者自己按 */
  async #openTorchIfAllowed() {
    try {
      const { state } = await navigator.permissions.query({ name: "camera" });
      if (state === "granted" && this.active) this.#openTorch();
    } catch {
      // 不支援查詢，就留著按鈕
    }
  }

  async #openTorch() {
    $("beacon-led").hidden = true;
    this.#ledMessage("正在開啟背面的燈…");
    const result = await whilePrompting(this.#torch.open(), "camera");
    if (result === "cancelled") return;
    this.#ledMessage(
      {
        ok: "背面的燈也在閃，把手機背面朝向對方。",
        denied: "沒有相機權限，背面的燈開不了。螢幕和聲音仍會繼續。",
        none: "這台裝置的瀏覽器不能控制背面的燈。螢幕和聲音仍會繼續。",
      }[result],
    );
  }

  #ledMessage(text) {
    $("beacon-note").textContent = text || "網頁要透過相機才能開燈，所以會詢問相機權限。不會拍照，也不會傳送畫面。";
  }

  /** 由低到高的短音，比單一音高容易聽出方向 */
  #chirp() {
    const ctx = this.#audio;
    if (ctx?.state !== "running") return;
    const t = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "square";
    osc.frequency.setValueAtTime(1000, t);
    osc.frequency.exponentialRampToValueAtTime(3000, t + 0.25);
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(0.6, t + 0.02);
    gain.gain.setValueAtTime(0.6, t + 0.22);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.28);
    osc.connect(gain).connect(ctx.destination);
    osc.start(t);
    osc.stop(t + 0.3);
  }
}
