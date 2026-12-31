// 兩台裝置用聲音量一次距離的過程。找人畫面和測試頁共用。
//
//   發起的一台              另一台
//   listen，同時發聲  →      開始錄音，等對方的聲音過去後發聲
//                   ←      heard（它量到的間隔）
//   算出距離
//
// 每次約 1.5 秒，可以一直量。
import { CODE_BYTES, distance, makeSignals, makeTrain, measureGap, pathAround, TRAIN_S } from "./ranging.js";
import { deriveCode, newRoomKey } from "./secure.js";

export const REPLY_MS = 4000;
const MAX_METERS = 60;
const CLEAR_S = 0.2; // 對方的聲音放完後，等回音變小再發聲
const TAIL_S = [0.2, 0.3, 0.45]; // 放完後多錄多久。錄音比較慢的手機，錄不到自己的聲音就加長

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

/** 找人時只傳算距離需要的數字 */
const brief = ({ gap, error, other }) => ({ gap, error, other: other && { clear: other.clear, rise: other.rise } });

export class SoundLink {
  #waiting = new Map(); // 正在等的回覆
  #listening = null; // 對方發起的那一次
  #closed = false;
  #tail = 0;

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
      const meters = distance(mine.gap, theirs.gap);
      if (meters < -0.5 || meters > MAX_METERS) return { id, error: "range", mine, theirs };
      const blocked = !(mine.other.clear && theirs.other?.clear);
      const around = blocked ? pathAround(meters, mine.other.rise, Number(theirs.other?.rise) || 0) : undefined;
      const at = started + (TRAIN_S + mine.gap) * 500; // 兩段聲音的中間
      return { id, at, meters: Math.round(meters * 1000) / 1000, blocked, around, mine, theirs };
    } catch (e) {
      if (!["no-reply", "closed"].includes(e.message)) console.error(e);
      return { id, error: ["no-reply", "closed"].includes(e.message) ? e.message : String(e) };
    }
  }

  /** 收到對方的訊息。不會等到發聲完才回來 */
  receive(from, body) {
    if (this.#closed) return;
    if (body.kind === "listen") this.#listen(from, body).catch((e) => console.error(e));
    else this.#waiting.get(body.kind + body.id)?.ok(body);
  }

  /** 不再等對方發起的那一次 */
  forget() {
    this.#listening = null;
  }

  close() {
    this.#closed = true;
    this.#listening = null;
    for (const { no } of this.#waiting.values()) no(new Error("closed"));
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

  /** 這一次先發聲和後發聲的信號，由房間金鑰和編號算出，每次都不同 */
  async #signals(id) {
    return makeSignals(await deriveCode(this.roomKey, `find-room sound|${id}`, CODE_BYTES));
  }
}

/** 對方送來的內容格式不對時，當作沒量到 */
function cleanGap(raw) {
  const ok = raw && typeof raw === "object" && (raw.error || Number.isFinite(raw.gap));
  return ok ? raw : { error: "own" };
}
