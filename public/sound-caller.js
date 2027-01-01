// 只發聲，不開麥克風：對方是 app 時，由 app 用兩支麥克風聽這裡的聲音，算出方向。
//
// 每一段的信號和 sound-relay.js 相同，但每一段都由這台發，第 n 段在開始後 n × 0.67 秒，中間不多停。
// 都用音訊的時鐘事先排好，所以網頁忙的時候間隔也不會變。app 不必和這台對時：先在自己的錄音裡找到一段，
// 就知道下一段什麼時候來。
import { makeTrain, V1 } from "./ranging.js";
import { signalsFor } from "./sound-link.js";
import { SLOT_S } from "./sound-relay.js";

/** 訊息裡的 band。ultra 是實測比較用的：大多數大人幾乎聽不到，但喇叭和麥克風在這裡都比較弱 */
export const BANDS = { v1: V1, ultra: { low: 15_000, high: 19_000, fade: 0.008 } };
const ULTRA_RATE = 44_100; // 取樣率比這低，就發不出 19 kHz
const START_S = 0.15; // 收到訊息多久後開始發第 0 段
const FADE_S = 3;
const READY_MS = 1000; // 這麼久還不能發聲，就是瀏覽器不准
const CHECK_MS = 500; // 多久看一次聲音是不是真的在放
/** 一次最多往後排幾段，約 32 秒。app 斷線時就會自己停 */
export const MOST_SLOTS = 48;

/** 第 slot 段的信號。每兩段用一個編號，第二段的方向和第一段相反 */
export async function signalAt(roomKey, id, slot) {
  return (await signalsFor(roomKey, `${id}|${slot >> 1}`))[slot % 2];
}

const Audio = globalThis.AudioContext ?? globalThis.webkitAudioContext;

export class SoundCaller {
  static supported = Boolean(Audio);
  #ctx = null;
  #volume = null;
  #run = null; // 正在發的那一次：{ id, band, start, next: 接下來排第幾段, limit, filling, sources: 排好還沒放完的，和各自的時間 }
  #playing = "quiet";
  #checking = null;
  #clock = null; // 上次看的時候，音訊的時鐘走到哪

  /** onChange()：開始或停止發聲 */
  constructor(roomKey, onChange) {
    Object.assign(this, { roomKey, onChange });
  }

  /** 瀏覽器規定使用者點過才能發聲，所以在點擊的當下呼叫 */
  prepare() {
    if (!Audio) return;
    this.#ctx ??= new Audio();
    this.#ctx.resume().catch(() => {});
  }

  /** 等到可以發聲。瀏覽器不准時是 false */
  async ready() {
    if (!this.#ctx) return false;
    // iPhone 開靜音時，網頁的聲音預設也會靜音
    if (navigator.audioSession) navigator.audioSession.type = "playback";
    if (this.#ctx.state !== "running") {
      await Promise.race([this.#ctx.resume().catch(() => {}), new Promise((ok) => setTimeout(ok, READY_MS))]);
    }
    return this.#ctx.state === "running";
  }

  /** 這台發不發得出 15–19 kHz */
  get canUltra() {
    return this.#ctx !== null && this.#ctx.sampleRate >= ULTRA_RATE;
  }

  /** 從現在開始的音量。gentle：沒有人按就開始時慢慢變大，對方可能正戴著耳機 */
  fade(gentle = false) {
    if (!this.#volume) {
      this.#volume = this.#ctx.createGain();
      this.#volume.connect(this.#ctx.destination);
    }
    const { gain } = this.#volume;
    const now = this.#ctx.currentTime;
    gain.cancelScheduledValues(now);
    gain.setValueAtTime(gentle ? 0.05 : 1, now);
    if (gentle) gain.exponentialRampToValueAtTime(1, now + FADE_S);
  }

  /** 有沒有正在發聲 */
  get sounding() {
    return this.#run !== null && (this.#run.filling || this.#run.sources.size > 0);
  }

  /**
   * 現在實際上有沒有聲音：on 正在放、blocked 應該要有，但瀏覽器或系統擋住了、quiet 沒有。
   * 看的是音訊的時鐘有沒有在走，不是 app 有沒有要求。音量被調成 0 時網頁看不出來
   */
  get playing() {
    return this.#playing;
  }

  /** 正在放第幾段，有小數。沒有真的在放時是 null */
  get beat() {
    return this.#playing === "on" ? (this.#ctx.currentTime - this.#run.start) / SLOT_S : null;
  }

  #check() {
    const was = this.#playing;
    const { state, currentTime: now } = this.#ctx;
    const moving = state === "running" && now !== this.#clock;
    this.#clock = now;
    if (!this.sounding) this.#playing = "quiet";
    else if (!moving) this.#playing = "blocked";
    // 兩段之間的空檔也算正在發聲
    else this.#playing = [...this.#run.sources.values()].some((at) => at - SLOT_S <= now) ? "on" : "quiet";
    if (this.#playing !== was) this.onChange();
  }

  /** 發到第 limit 段之前。同一個 id 就接著發，換了 id 就停掉舊的、從第 0 段開始，limit 是 0 就馬上安靜 */
  async play(id, limit, band) {
    if (limit <= 0) return this.hush();
    if (this.#run?.id !== id) {
      this.hush();
      this.#run = { id, band: BANDS[band], start: this.#ctx.currentTime + START_S, next: 0, limit: 0, filling: false, sources: new Map() };
      this.#clock = this.#ctx.currentTime;
      this.#checking = setInterval(() => this.#check(), CHECK_MS);
    }
    const run = this.#run;
    run.limit = Math.max(run.limit, limit);
    if (run.filling) return;
    run.filling = true;
    this.onChange();
    for (;;) {
      const now = (this.#ctx.currentTime - run.start) / SLOT_S;
      run.next = Math.max(run.next, Math.ceil(now)); // 太晚收到，錯過的就跳過，時間表不變
      if (run.next >= Math.min(run.limit, now + MOST_SLOTS)) break;
      const slot = run.next;
      const signal = await signalAt(this.roomKey, id, slot);
      if (run !== this.#run) return; // 等待期間停了或換了一組
      this.#queue(run, makeTrain(this.#ctx.sampleRate, signal, run.band), run.start + slot * SLOT_S);
      run.next = slot + 1;
    }
    run.filling = false;
    this.onChange();
  }

  #queue(run, train, at) {
    const buffer = this.#ctx.createBuffer(1, train.length, this.#ctx.sampleRate);
    buffer.copyToChannel(train, 0);
    const source = this.#ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(this.#volume ?? this.#ctx.destination);
    source.onended = () => {
      run.sources.delete(source);
      if (run === this.#run && !this.sounding) this.onChange();
    };
    run.sources.set(source, at);
    source.start(at);
  }

  /** 馬上安靜，但隨時可以再發 */
  hush() {
    if (!this.#run) return;
    for (const source of this.#run.sources.keys()) source.disconnect();
    for (const source of this.#run.sources.keys()) source.stop();
    clearInterval(this.#checking);
    this.#playing = "quiet";
    this.#run = null;
    this.onChange();
  }

  /** 這一次結束 */
  stop() {
    this.hush();
    if (navigator.audioSession) navigator.audioSession.type = "auto";
  }
}
