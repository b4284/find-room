// 兩台裝置用聲音量一次距離的過程。找人畫面和測試頁共用。
//
//   發起的一台              另一台
//   listen，同時發聲  →      開始錄音，等對方的聲音過去後發聲
//                   ←      heard（它量到的間隔）
//   算出距離
//
// 每次約 1.5 秒，測試頁用這種。找人時用 relay：兩台照時間表不停輪流發聲，平均每 0.67 秒量一次。
//
//   發起的一台              另一台
//   relay            →      照時間表開始發聲
//                   ←       gap（第 n 對，它量到的間隔）
//   （每一對算出一次距離，並且每隔幾秒再送一次 relay，另一台才會繼續）
import { CODE_BYTES, distance, makeSignals, makeTrain, measureGap, pathAround, TRAIN_S } from "./ranging.js";
import { Analyst } from "./sound-analyst.js";
import { deriveCode, newRoomKey } from "./secure.js";
import { SLOT_S, SoundRelay } from "./sound-relay.js";

export const REPLY_MS = 4000;
const NO_REPLY_MS = 2500; // 輪流發聲時，等對方量到的間隔多久
const MAX_METERS = 60;
const CLEAR_S = 0.2; // 對方的聲音放完後，等回音變小再發聲
const TAIL_S = [0.2, 0.3, 0.45]; // 放完後多錄多久。錄音比較慢的手機，錄不到自己的聲音就加長

const ASK_SLOTS = 12; // 一次請對方發到多遠之後，約 8 秒。斷線時對方就會自己停
const START_S = 0.15;
const GIVE_UP = 8; // 連續幾次量不到，就重新對時

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

/** 找人時只傳算距離需要的數字，加上清不清楚（snr，dB），回報問題時才知道是哪一台聽不到 */
const brief = ({ gap, error, own, other }) => ({
  gap,
  error,
  own: own?.snr,
  other: other && { clear: other.clear, rise: other.rise, snr: other.snr, speed: other.speed || undefined },
});

export class SoundLink {
  #waiting = new Map(); // 正在等的回覆
  #listening = null; // 對方發起的那一次
  #closed = false;
  #tail = 0;
  #analyst = new Analyst();
  #relay = null; // 正在輪流發聲的那一次：{ id, relay, take }

  /** tell(to, body)：送加密訊息。describe(量到的)：要傳給對方、也留在結果裡的內容 */
  constructor({ audio, roomKey, tell, describe = brief }) {
    Object.assign(this, { audio, roomKey, tell, describe });
  }

  /** 對方發起、正在進行的那一次的編號 */
  get listeningId() {
    return this.#listening?.id;
  }

  /** 量一次。回傳 { id, at, meters, blocked, around, mine, theirs }，量不到時有 error */
  async measure(to, extra = {}) {
    const id = newRoomKey();
    try {
      const { audio } = this;
      const signals = await this.#signals(id);
      const [own, other] = signals;
      const from = audio.now;
      const heard = this.#reply("heard", id);
      heard.catch(() => {}); // 下面才會處理
      await this.tell(to, { ...extra, kind: "listen", id, late: audio.latency });
      const started = Date.now() + audio.latency * 1000;
      audio.play(makeTrain(audio.rate, own));
      const theirs = cleanGap((await heard).mine);
      const mine = this.describe(measureGap(audio.since(from), audio.rate, own, other, true));
      const error = (mine.error && `first-${mine.error}`) ?? (theirs.error && `second-${theirs.error}`);
      if (error) return { id, error, mine, theirs };
      const at = started + (TRAIN_S + mine.gap) * 500; // 兩段聲音的中間
      return { id, at, ...combineGaps(mine, theirs, true), mine, theirs };
    } catch (e) {
      if (!["no-reply", "closed"].includes(e.message)) console.error(e);
      return { id, error: ["no-reply", "closed"].includes(e.message) ? e.message : String(e) };
    }
  }

  /**
   * 和對方不停輪流發聲，每量完一對就呼叫 take({ at, meters, blocked, around, mine, theirs })，量不到時有 error。
   * 一直到 close，或連續很多次量不到才結束，這時再呼叫一次就會重新對時。
   */
  async follow(to, take) {
    if (this.#closed) return;
    const { audio } = this;
    const id = newRoomKey();
    const waiting = new Map(); // 第幾對 → { mine, at, timer }，等對方的
    const early = new Map(); // 對方的先到
    let failed = 0;
    const done = (result) => {
      failed = result.error ? failed + 1 : 0;
      if (failed >= GIVE_UP) relay.stop();
      take(result);
    };
    const finish = (n, theirs) => {
      const { mine, at, timer } = waiting.get(n);
      clearTimeout(timer);
      waiting.delete(n);
      const [first, second] = n % 2 ? [theirs, mine] : [mine, theirs];
      const error = (first.error && `first-${first.error}`) ?? (second.error && `second-${second.error}`);
      done({ at, ...(error ? { error } : combineGaps(mine, theirs, n % 2 === 0)), mine, theirs });
    };
    const relay = new SoundRelay({
      audio,
      analyst: this.#analyst,
      mine: 0,
      start: audio.time + START_S,
      signals: this.#many(id),
      report: (n, measured, at) => {
        if (this.#closed) return;
        const mine = this.describe(measured);
        const timer = setTimeout(() => {
          waiting.delete(n);
          if (!this.#closed && this.#relay?.relay === relay) done({ at, error: "no-reply", mine });
        }, NO_REPLY_MS);
        waiting.set(n, { mine, at, timer });
        if (early.has(n)) finish(n, early.get(n));
        early.delete(n);
      },
    });
    this.#relay = {
      id,
      relay,
      take: (n, theirs) => {
        if (waiting.has(n)) finish(n, theirs);
        else if (n < relay.limit) early.set(n, theirs);
      },
    };
    // 多排一輪，中間少一次訊息也不會斷
    const ask = () => {
      relay.limit += ASK_SLOTS;
      this.#say(to, { kind: "relay", id, late: START_S + audio.latency, limit: relay.limit });
    };
    relay.limit = ASK_SLOTS;
    ask();
    const again = setInterval(ask, ASK_SLOTS * SLOT_S * 1000);
    try {
      await relay.run();
    } finally {
      clearInterval(again);
      for (const { timer } of waiting.values()) clearTimeout(timer);
      if (this.#relay?.relay === relay) this.#relay = null;
    }
  }

  /** 收到對方的訊息。不會等到發聲完才回來 */
  receive(from, body) {
    if (this.#closed) return;
    if (body.kind === "relay") this.#join(from, body);
    else if (body.kind === "gap") {
      if (body.id === this.#relay?.id && Number.isInteger(body.n)) this.#relay.take?.(body.n, cleanGap(body.mine));
    } else if (body.kind === "listen") this.#listen(from, body).catch((e) => console.error(e));
    else this.#waiting.get(body.kind + body.id)?.ok(body);
  }

  /** 不再等對方發起的那一次 */
  forget() {
    this.#listening = null;
  }

  close() {
    this.#closed = true;
    this.#listening = null;
    this.#relay?.relay.stop();
    this.#analyst.close();
    for (const { no } of this.#waiting.values()) no(new Error("closed"));
  }

  /** 對方發起輪流發聲，或請這台繼續 */
  #join(to, { id, late, limit }) {
    if (typeof id !== "string" || !Number.isInteger(limit)) return;
    if (this.#relay?.id === id) {
      const { relay } = this.#relay;
      relay.limit = Math.max(relay.limit, Math.min(limit, relay.limit + 4 * ASK_SLOTS));
      return;
    }
    this.#relay?.relay.stop();
    const { audio } = this;
    const wait = Math.min(1, Math.max(0, Number(late) || 0)) - audio.latency;
    const relay = new SoundRelay({
      audio,
      analyst: this.#analyst,
      mine: 1,
      start: audio.time + wait,
      signals: this.#many(id),
      report: (n, measured) => {
        if (!this.#closed) this.#say(to, { kind: "gap", id, n, mine: this.describe(measured) });
      },
    });
    relay.limit = Math.min(limit, 4 * ASK_SLOTS);
    this.#relay = { id, relay };
    relay.run().catch((e) => console.error(e));
  }

  async #listen(to, { id, late }) {
    const { audio } = this;
    this.#listening = { id };
    const from = audio.now;
    const wait = sleep((TRAIN_S + CLEAR_S + Math.min(1, Math.max(0, Number(late) || 0))) * 1000);
    const [first, second] = await this.#signals(id);
    await wait;
    if (this.#closed) return;
    audio.play(makeTrain(audio.rate, second));
    await sleep((TRAIN_S + audio.latency + TAIL_S[this.#tail]) * 1000);
    if (this.#closed) return;
    const measured = measureGap(audio.since(from), audio.rate, second, first, false);
    if (measured.error === "own" && this.#tail < TAIL_S.length - 1) this.#tail++;
    await this.tell(to, { kind: "heard", id, mine: this.describe(measured) });
  }

  #reply(kind, id) {
    if (this.#closed) return Promise.reject(new Error("closed"));
    return new Promise((ok, no) => {
      const end = (then) => (value) => {
        clearTimeout(timer);
        this.#waiting.delete(kind + id);
        then(value);
      };
      const timer = setTimeout(() => this.#waiting.get(kind + id)?.no(new Error("no-reply")), REPLY_MS);
      this.#waiting.set(kind + id, { ok: end(ok), no: end(no) });
    });
  }

  /** 送出後不等結果。送不出去就當作少一次 */
  async #say(to, body) {
    try {
      await this.tell(to, body);
    } catch (e) {
      console.error(e);
    }
  }

  /** 不停輪流發聲時，第 n 組的信號 */
  #many(id) {
    const made = new Map();
    return (n) => {
      if (!made.has(n)) made.set(n, this.#signals(`${id}|${n}`));
      made.delete(n - 10);
      return made.get(n);
    };
  }

  /** 這一次先發聲和後發聲的信號，由房間金鑰和編號算出，每次都不同 */
  #signals(id) {
    return signalsFor(this.roomKey, id);
  }
}

/** 由房間金鑰和編號算出 [先發聲的, 後發聲的] 信號。兩邊算出來一樣，外人猜不到 */
export async function signalsFor(roomKey, id) {
  return makeSignals(await deriveCode(roomKey, `find-room sound|${id}`, CODE_BYTES));
}

/** 對方送來的內容格式不對時，當作沒量到 */
function cleanGap(raw) {
  const ok = raw && typeof raw === "object" && (raw.error || Number.isFinite(raw.gap));
  return ok ? raw : { error: "own" };
}

/** 兩台量到的間隔算出距離。first：mine 是不是先發聲的 */
function combineGaps(mine, theirs, first) {
  const meters = first ? distance(mine.gap, theirs.gap) : distance(theirs.gap, mine.gap);
  if (meters < -0.5 || meters > MAX_METERS) return { error: "range" };
  const blocked = !(mine.other.clear && theirs.other?.clear);
  const around = blocked ? pathAround(meters, mine.other.rise, Number(theirs.other?.rise) || 0) : undefined;
  return { meters: Math.round(meters * 1000) / 1000, blocked, around };
}
