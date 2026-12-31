// 兩台裝置用聲音量一次距離的過程。找人畫面和測試頁共用。
//
//   發起的一台              另一台
//   listen          →      開始錄音
//                   ←      listening
//   發聲，turn      →      發聲
//                   ←      heard（它量到的間隔）
//   算出距離
import { CODE_BYTES, distance, makeSignals, makeTrain, measureGap, pathAround } from "./ranging.js";
import { deriveCode, newRoomKey } from "./secure.js";

export const REPLY_MS = 4000;
const MAX_METERS = 60;

/** 找人時只傳算距離需要的數字 */
const brief = ({ gap, error, other }) => ({ gap, error, other: other && { clear: other.clear, rise: other.rise } });

export class SoundLink {
  #waiting = new Map(); // 正在等的回覆
  #listening = null; // 對方發起的那一次
  #closed = false;

  /** tell(to, body)：送加密訊息。describe(量到的)：要傳給對方、也留在結果裡的內容 */
  constructor({ audio, roomKey, tell, describe = brief }) {
    Object.assign(this, { audio, roomKey, tell, describe });
  }

  /** 對方發起、正在進行的那一次的編號 */
  get listeningId() {
    return this.#listening?.id;
  }

  /** 量一次。回傳 { id, meters, blocked, around, mine, theirs }，量不到時有 error */
  async measure(to, extra = {}) {
    const id = newRoomKey();
    try {
      const { audio } = this;
      const from = audio.now;
      const [own, other] = await this.#signals(id);
      const ready = this.#reply("listening", id);
      await this.tell(to, { ...extra, kind: "listen", id });
      await ready;
      await audio.play(makeTrain(audio.rate, own));
      const heard = this.#reply("heard", id);
      await this.tell(to, { kind: "turn", id });
      const theirs = cleanGap((await heard).mine);
      const mine = this.describe(measureGap(audio.since(from), audio.rate, own, other, true));
      const error = (mine.error && `first-${mine.error}`) ?? (theirs.error && `second-${theirs.error}`);
      if (error) return { id, error, mine, theirs };
      const meters = distance(mine.gap, theirs.gap);
      if (meters < -0.5 || meters > MAX_METERS) return { id, error: "range", mine, theirs };
      const blocked = !(mine.other.clear && theirs.other?.clear);
      const around = blocked ? pathAround(meters, mine.other.rise, Number(theirs.other?.rise) || 0) : undefined;
      return { id, meters: Math.round(meters * 1000) / 1000, blocked, around, mine, theirs };
    } catch (e) {
      if (!["no-reply", "closed"].includes(e.message)) console.error(e);
      return { id, error: ["no-reply", "closed"].includes(e.message) ? e.message : String(e) };
    }
  }

  /** 收到對方的訊息。不會等到發聲完才回來 */
  receive(from, body) {
    if (this.#closed) return;
    if (body.kind === "listen") this.#listen(from, body).catch((e) => console.error(e));
    else if (body.kind === "turn") this.#answer(from, body).catch((e) => console.error(e));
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

  async #listen(from, { id }) {
    const round = (this.#listening = { id, from: this.audio.now, signals: this.#signals(id) });
    await round.signals;
    await this.tell(from, { kind: "listening", id });
  }

  async #answer(from, { id }) {
    const round = this.#listening;
    if (round?.id !== id || round.answered) return;
    round.answered = true;
    const { audio } = this;
    const [first, second] = await round.signals;
    await audio.play(makeTrain(audio.rate, second));
    if (this.#closed) return;
    await this.tell(from, { kind: "heard", id, mine: this.describe(measureGap(audio.since(round.from), audio.rate, second, first, false)) });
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
