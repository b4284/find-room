// 兩支手機不停輪流發聲：A、B、A、B…每段聲音都和前一段、後一段各配成一對，每一對量出一次距離。
// 不必等對方回覆就接著發下一段，所以平均每 0.67 秒就有一次，是一次一次量的兩倍多。
//
// 兩台跑同樣的程式：偶數段由發起的一台發，奇數段由另一台發。時間表是固定的，
// 只有另一台要對時：它收到訊息的時間不準，但聽得到發起的一台，差多少就調多少。
import { makeTrain, TRAIN_S } from "./ranging.js";

const CLEAR_S = 0.2; // 上一段放完後，等回音變小再發下一段
/** 每隔多久一段 */
export const SLOT_S = TRAIN_S + CLEAR_S;
const FIRST_REST_S = 0.3; // 前兩段後面多停一下，還沒對好時才不會撞在一起
const AHEAD_S = 0.15; // 提早多久排進播放
const BEFORE_S = 0.1; // 分析時，第一段聲音前面、最後一段後面各多取多少
const AFTER_S = 0.07;
const WIDE_S = 0.4; // 還不知道自己的聲音會在哪裡時，前後再多取多少
const EARLY_S = 1; // 第一次，對方的聲音最多比預計早多少

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const plan = (slot) => slot * SLOT_S + (slot >= 2 ? FIRST_REST_S : 0);

export class SoundRelay {
  #stopped = false;
  #sent = new Map(); // 第幾段 → { at: 排在什麼時候, shift: 當時調了多少 }
  #shift = 0;
  #loop = null; // 從排定的時間到錄到自己的聲音，幾秒
  #gap = null; // 上次量到對方晚自己幾秒
  limit = 0; // 發到第幾段之前

  /**
   * mine：發起的一台是 0，另一台是 1。start：第 0 段在這台的什麼時候（audio.time）。
   * signals(n)：第 n 組信號 [偶數段, 奇數段]。report(n, 量到的, 兩段聲音中間的時刻)。
   * analyst：在背景算 measureGap
   */
  constructor({ audio, analyst, mine, start, signals, report }) {
    Object.assign(this, { audio, analyst, mine, start, signals, report });
  }

  stop() {
    this.#stopped = true;
  }

  /** 一直到 limit 或 stop 才結束 */
  async run() {
    await Promise.all([this.#play(), this.#hear()]);
  }

  async #signal(slot) {
    return (await this.signals(slot >> 1))[slot % 2];
  }

  async #play() {
    const { audio } = this;
    for (let slot = this.mine; slot < this.limit; slot += 2) {
      const train = makeTrain(audio.rate, await this.#signal(slot));
      for (;;) {
        if (this.#stopped) return;
        const wait = this.start + plan(slot) + this.#shift - AHEAD_S - audio.time;
        if (wait <= 0) break;
        await sleep(Math.min(wait, 0.1) * 1000); // 對時可能會改，所以分小段等
      }
      const at = Math.max(audio.time, this.start + plan(slot) + this.#shift);
      audio.play(train, at);
      this.#sent.set(slot, { at, shift: this.#shift });
      this.#sent.delete(slot - 20);
    }
  }

  /**
   * 每次看自己的一段和緊接著的對方那一段。對方的這一段又和自己的下一段配成一對，
   * 所以分析一次就有兩個間隔
   */
  async #hear() {
    const { audio, mine } = this;
    let before = null; // 對方上一段在錄音的第幾秒：{ at, other }，沒找到時是 { error }
    if (mine === 1) await this.#hearFirst();
    for (let slot = mine; slot < this.limit; slot += 2) {
      const sent = await this.#when(slot);
      if (!sent) return;
      const apart = plan(slot + 1) - plan(slot);
      const most = plan(slot + 2) - plan(slot) - TRAIN_S - 0.02; // 再晚就會和自己的下一段撞在一起
      // 知道聲音會在哪裡時只看那一小段，算得快很多
      const known = this.#loop !== null && this.#gap !== null;
      const own = sent.at + (this.#loop ?? audio.latency);
      const margin = this.#loop === null ? WIDE_S : 0;
      const from = own - BEFORE_S - margin;
      const to = own + TRAIN_S + (known ? Math.min(most, this.#gap + AFTER_S) : most) + margin;
      if (!(await this.#recorded(to))) return;
      const at = this.#clock(sent.at);
      if (audio.recorded > to + 3 * SLOT_S) {
        // 這台算不過來，跳過
        if (before) this.report(slot - 1, { error: "slow" }, at);
        this.report(slot, { error: "slow" }, at);
        before = { error: "slow" };
        continue;
      }
      const m = await this.#measure(from, to, await this.#signal(slot), await this.#signal(slot + 1), true, most);
      if (this.#stopped) return;
      this.#loop = m.ownAt === null ? null : m.ownAt - sent.at;
      this.#gap = m.gap ?? null;
      if (before) this.report(slot - 1, this.#pairUp(before, m), at + 500 * (TRAIN_S - (before.at && m.ownAt ? m.ownAt - before.at : 0)));
      this.report(slot, m, at + 500 * (TRAIN_S + (m.gap ?? 0)));
      if (mine === 1 && m.gap) this.#shift = sent.shift + m.gap - apart;
      before = m.gap ? { at: m.ownAt + m.gap, other: m.other } : { error: m.error, other: m.other };
    }
  }

  /** 還沒對時的那一台，第一次找對方的聲音：訊息可能早到或晚到 */
  async #hearFirst() {
    const { audio } = this;
    const sent = await this.#when(1);
    const to = sent && sent.at + audio.latency + TRAIN_S + WIDE_S;
    if (!sent || !(await this.#recorded(to))) return;
    const m = await this.#measure(this.start - EARLY_S, to, await this.#signal(1), await this.#signal(0), false);
    if (this.#stopped) return;
    if (m.ownAt !== null) this.#loop = m.ownAt - sent.at;
    if (m.gap) this.#shift = sent.shift + SLOT_S - m.gap;
    this.report(0, m, this.#clock(sent.at) + 500 * (TRAIN_S - (m.gap ?? 0)));
  }

  async #measure(from, to, own, other, first, most) {
    const { audio } = this;
    const start = Math.max(0, Math.round(from * audio.rate));
    const samples = audio.since(start).slice(0, Math.round(to * audio.rate) - start);
    const m = await this.analyst.measure(samples, audio.rate, own, other, first, most);
    return { ...m, ownAt: m.own.at === undefined ? null : (start + m.own.at) / audio.rate };
  }

  /** 對方的上一段，配上自己剛找到的這一段 */
  #pairUp(before, { ownAt, own, error }) {
    if (ownAt === null) return { error, own };
    if (before.error) return { error: before.error.startsWith("own") ? "other" : before.error, own, other: before.other };
    return { gap: ownAt - before.at, own, other: before.other };
  }

  /** 排在 at 的聲音，真的發出來時是幾點 */
  #clock(at) {
    return Date.now() - (this.audio.time - at - this.audio.latency) * 1000;
  }

  /** 等第 slot 段排進播放。停止時是 null */
  async #when(slot) {
    while (!this.#sent.has(slot)) {
      if (this.#stopped) return null;
      await sleep(30);
    }
    return this.#sent.get(slot);
  }

  /** 等到錄完第 to 秒。停止時是 false */
  async #recorded(to) {
    while (!this.#stopped && this.audio.recorded < to) {
      await sleep(Math.max(10, Math.min(100, (to - this.audio.recorded) * 1000)));
    }
    return !this.#stopped;
  }
}
