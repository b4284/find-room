// 別人請這支手機發光發聲時，先問這支手機的使用者

const $ = (id) => document.getElementById(id);
const ASK_MS = 30_000; // 多久沒按就當作沒看到
/** 拒絕之後，多久內同一個人再請求就直接回拒絕，不再跳出詢問 */
export const REFUSED_MS = 10_000;

/**
 * 回給對方的訊息：`call-ask`（正在問）、`call-no`（why 是 refused 不要、busy 正在問別人的、timeout 沒人按）。
 * 允許之後不另外回，對方會看到這支手機的狀態變成正在發光。
 */
export class CallPrompt {
  #now = null; // 正在問誰的請求
  #timer = null;
  #refused = new Map(); // 拒絕過誰、什麼時候

  /** send(to, body)：送訊息給一個人。allow(from, name)：按了允許，還在點擊的當下 */
  constructor({ send, allow }) {
    this.send = send;
    $("flash-yes").onclick = () => {
      const from = this.#now;
      if (from === null) return;
      this.#close();
      this.#refused.delete(from.id);
      allow(from.id, from.name);
    };
    $("flash-no").onclick = () => this.#refuse();
    // Android 返回鍵或 Esc 也算不要
    $("flash-prompt").addEventListener("close", () => {
      if (!$("flash-prompt").open) this.#refuse();
    });
  }

  ask(id, name) {
    if (Date.now() - (this.#refused.get(id) ?? -Infinity) < REFUSED_MS) return this.send(id, { kind: "call-no", why: "refused" });
    if (this.#now && this.#now.id !== id) return this.send(id, { kind: "call-no", why: "busy" });
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.cancel(), ASK_MS);
    this.send(id, { kind: "call-ask" });
    if (this.#now) return;
    this.#now = { id, name };
    $("flash-title").textContent = `${name}想請這支手機閃光發聲`;
    $("flash-prompt").showModal();
    navigator.vibrate?.([200, 100, 200]);
  }

  /** 對方不找了。不是他的請求就不動 */
  withdraw(id) {
    if (this.#now?.id === id) this.#close();
  }

  /** 沒有人按，或關了螢幕 */
  cancel() {
    this.#answer("timeout");
  }

  #refuse() {
    if (this.#now) this.#refused.set(this.#now.id, Date.now());
    this.#answer("refused");
  }

  #answer(why) {
    if (!this.#now) return;
    const { id } = this.#now;
    this.#close();
    this.send(id, { kind: "call-no", why });
  }

  #close() {
    clearTimeout(this.#timer);
    this.#now = null;
    if ($("flash-prompt").open) $("flash-prompt").close();
  }
}
