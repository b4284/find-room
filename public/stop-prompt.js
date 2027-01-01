const $ = (id) => document.getElementById(id);
const AGAIN_MS = 3000;

/**
 * 螢幕關掉又回來時問「是否關閉位置分享？」。
 * 「關閉」是預設，按一下就好；「繼續」要在 3 秒內按兩下，避免從口袋拿出來時誤觸。
 */
export class StopPrompt {
  #timer = null;
  #answered = true;

  /** stop()：按了關閉。resume()：確定要繼續 */
  constructor({ stop, resume }) {
    $("stop-sharing").onclick = () => {
      this.#answered = true;
      this.#disarm();
      $("stop-sharing").disabled = $("keep-sharing").disabled = true;
      $("stop-sharing").textContent = "正在關閉…";
      stop();
    };
    $("keep-sharing").onclick = () => {
      if (this.#timer === null) return this.#arm();
      this.#answered = true;
      this.#disarm();
      $("stop-prompt").close();
      resume();
    };
    // Android 返回鍵或 Esc 不算回答，繼續問。這段期間不會分享
    $("stop-prompt").addEventListener("close", () => {
      if (!this.#answered) $("stop-prompt").showModal();
    });
  }

  ask() {
    this.#disarm();
    this.#answered = false;
    if (!$("stop-prompt").open) $("stop-prompt").showModal();
    $("stop-sharing").focus();
  }

  #arm() {
    $("keep-sharing").textContent = "再按一次，繼續分享";
    $("keep-sharing").classList.add("armed");
    this.#timer = setTimeout(() => this.#disarm(), AGAIN_MS);
  }

  #disarm() {
    clearTimeout(this.#timer);
    this.#timer = null;
    $("keep-sharing").textContent = "繼續分享（按兩下）";
    $("keep-sharing").classList.remove("armed");
  }
}
