import { measureGap } from "./ranging.js";

/** 在背景執行 measureGap。瀏覽器不支援或開不起來時，就直接算 */
export class Analyst {
  #worker = null;
  #waiting = new Map(); // 編號 → { args, ok }
  #next = 0;

  constructor() {
    if (!globalThis.Worker) return;
    try {
      this.#worker = new Worker("/sound-worker.js", { type: "module" });
    } catch {
      return;
    }
    this.#worker.onmessage = ({ data }) => {
      this.#waiting.get(data.id)?.ok(data.measured);
      this.#waiting.delete(data.id);
    };
    this.#worker.onerror = (e) => {
      console.error(e.message);
      this.#drop();
    };
  }

  /** 參數和 measureGap 一樣 */
  measure(...args) {
    if (!this.#worker) return Promise.resolve(measureGap(...args));
    const id = this.#next++;
    return new Promise((ok) => {
      this.#waiting.set(id, { args, ok });
      this.#worker.postMessage({ id, args });
    });
  }

  /** 不再需要結果 */
  close() {
    this.#worker?.terminate();
    this.#worker = null;
    for (const { ok } of this.#waiting.values()) ok({ error: "own", own: {} });
    this.#waiting.clear();
  }

  /** 背景的那一個壞了，還沒算完的改成直接算 */
  #drop() {
    this.#worker?.terminate();
    this.#worker = null;
    for (const { args, ok } of this.#waiting.values()) ok(measureGap(...args));
    this.#waiting.clear();
  }
}
