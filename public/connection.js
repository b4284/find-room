const PING_MS = 10_000;
const DEAD_MS = 25_000;
const RETRY_MS = [500, 1000, 2000, 4000, 8000];
// 這些原因重連也沒用，要讓使用者決定
export const FATAL = { 4000: "replaced", 4001: "full", 4002: "outdated" };

/** 會自動重連的房間連線。handlers：open()、message(msg)、down()、fatal(reason) */
export class Connection {
  #ws = null;
  #retries = 0;
  #timer = null;
  #pinger = null;
  #heardAt = 0;
  #stopped = false;
  #left = null;

  constructor(url, handlers) {
    this.url = url;
    this.handlers = handlers;
    this.#connect();
    this.#pinger = setInterval(() => this.check(), PING_MS);
    addEventListener("online", this.#onOnline);
  }

  get ready() {
    return this.#ws?.readyState === WebSocket.OPEN;
  }

  send(msg) {
    if (!this.ready) return false;
    this.#ws.send(JSON.stringify(msg));
    return true;
  }

  /** 送出心跳；太久沒有回音就重連。手機重新打開時也會呼叫。 */
  check() {
    if (this.#stopped) return;
    if (!this.#ws) return this.#connect();
    if (Date.now() - this.#heardAt > DEAD_MS) return this.#drop();
    if (this.ready) this.#ws.send("ping");
  }

  /** 離開房間，等伺服器確認。ms 內沒有確認就放棄，回傳 false */
  leave(ms) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.#left(false), ms);
      this.#left = (ok) => {
        clearTimeout(timer);
        this.close();
        resolve(ok);
      };
      this.send({ t: "leave" });
    });
  }

  close() {
    this.#stopped = true;
    clearTimeout(this.#timer);
    clearInterval(this.#pinger);
    removeEventListener("online", this.#onOnline);
    this.#ws?.close();
    this.#ws = null;
  }

  #onOnline = () => this.#drop();

  #connect() {
    clearTimeout(this.#timer);
    this.#heardAt = Date.now();
    const ws = (this.#ws = new WebSocket(this.url));
    // 換過連線後，舊連線遲來的事件一律忽略
    ws.onopen = () => {
      if (ws === this.#ws) this.handlers.open();
    };
    ws.onmessage = (e) => {
      if (ws !== this.#ws) return;
      this.#heardAt = Date.now();
      this.#retries = 0;
      if (e.data !== "pong") this.handlers.message(JSON.parse(e.data));
    };
    ws.onclose = (e) => {
      if (ws !== this.#ws) return;
      this.#ws = null;
      if (this.#left && e.code === 1000) return this.#left(true);
      if (FATAL[e.code]) {
        this.close();
        this.handlers.fatal(FATAL[e.code]);
        return;
      }
      this.handlers.down();
      const wait = RETRY_MS[Math.min(this.#retries++, RETRY_MS.length - 1)];
      this.#timer = setTimeout(() => this.#connect(), wait);
    };
  }

  /** 不等舊連線關完（斷網時可能要很久），直接換一條 */
  #drop() {
    if (this.#stopped) return;
    const old = this.#ws;
    this.#ws = null;
    old?.close();
    this.handlers.down();
    this.#connect();
  }
}
