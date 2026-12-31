// 找人畫面的「用聲音找」：對方同意後，兩支手機輪流發出短音，轉一圈找出方向，再邊走邊看距離。
//
//   尋找的人                 對方
//   sound-ask       →       跳出詢問
//                   ←       sound-yes 或 sound-no（why：refused、mic、busy）
//   （用 SoundLink 量很多次）
//   sound-end       ↔       任一方停止
import { newRoomKey } from "./secure.js";
import { canUseSound, micProblem, SoundAudio } from "./sound-audio.js";
import { SoundLink } from "./sound-link.js";
import { Circle, TurnSensor } from "./sound-turn.js";
import { advice } from "./turning.js";

const ASK_MS = 45_000; // 等對方按同意
const IDLE_MS = 90_000; // 對方這麼久沒有發起量測，就關掉麥克風
const GAP_MS = 800; // 走動時，兩次量測之間隔多久
const LOST = 4; // 連續幾次沒有回應，就當作對方離開了

const REFUSED = {
  refused: (name) => `${name}沒有同意。`,
  mic: (name) => `${name}的手機打不開麥克風。`,
  busy: (name) => `${name}正在和別人用聲音找，等一下再試。`,
};
const ADVICE = {
  walk: "往箭頭走。走幾步停一下，距離才會更新。",
  close: "很近了，箭頭可能不準。看看四周，或再轉一圈。",
  here: "就在旁邊，看看四周。",
  away: "越走越遠了。請停下來，再轉一圈。",
  deaf: "聽不到對方。請停下來等一下，或走近一點。",
  distance: "走幾步停一下，看距離變近還是變遠。",
};

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

export class FindBySound {
  /** 進行中的這一次：{ role: "seek" | "help", phase: "mic" | "asking" | "asked" | "on" | "ended", id, partner, name, audio, link } */
  #now = null;
  #circle;
  #job = Promise.resolve();
  #timer;

  /** send(to, body)：送加密訊息給一個人。quiet()：量測前停掉別的聲音 */
  constructor({ compass, roomKey, send, quiet }) {
    this.quiet = quiet;
    this.roomKey = roomKey;
    this.send = send;
    this.#circle = new Circle(new TurnSensor(compass));
    $("sound-yes").onclick = () => this.#accept();
    $("sound-again").onclick = () => this.#again();
    $("sound-stop").onclick = () => this.stop();
    // Android 返回鍵或 Esc 也算停止
    $("sound").addEventListener("close", () => {
      if (!$("sound").open) this.stop();
    });
  }

  static supported = canUseSound;

  get active() {
    return this.#now !== null && this.#now.phase !== "ended";
  }

  /** 要在點擊的當下呼叫，瀏覽器才准發聲 */
  async seek(partner, name) {
    if (this.#now) return;
    const s = this.#begin({ role: "seek", phase: "mic", id: newRoomKey(), partner, name }, `用聲音找${name}`);
    this.#text("請允許使用麥克風。");
    if (!(await this.#openAudio(s))) return;
    if (s.crossed) return this.#help(Object.assign(s, { role: "help", id: s.crossed }));
    s.phase = "asking";
    this.#text(`等${name}在手機上按同意…`);
    this.send(partner, { kind: "sound-ask", id: s.id });
    this.#timer = setTimeout(() => this.#fail(s, `${name}沒有回應。請確認對方的手機開著這個網頁。`), ASK_MS);
  }

  /** 收到房間裡的人的訊息。不是這裡要處理的就忽略 */
  receive(from, name, body) {
    if (body.kind === "sound-ask") return this.#asked(from, name, String(body.id));
    const s = this.#now;
    // 同意之前，或不是同意的那個人，都不能讓這支手機發聲或分析錄音
    if (!s || s.partner !== from || s.phase === "ended") return;
    if (body.kind === "sound-yes" && body.id === s.id && s.phase === "asking") this.#start(s);
    else if (body.kind === "sound-no" && body.id === s.id) this.#fail(s, (REFUSED[body.why] ?? REFUSED.refused)(s.name));
    else if (body.kind === "sound-end" && body.id === s.id) {
      if (s.phase === "asked") this.#close();
      else this.#fail(s, `${s.name}停止了。`);
    } else if (s.phase === "on") {
      if (body.kind === "listen") this.#watch(s);
      s.link.receive(from, body);
    }
  }

  /** 對方離開了房間。只是斷線的話會自己重連，真的回不來時由逾時處理 */
  lost(id) {
    const s = this.#now;
    if (s?.partner !== id || s.phase === "ended") return;
    if (s.phase === "asked") this.#close();
    else this.#fail(s, `${s.name}離開了房間。`);
  }

  /** 停止並關掉畫面，也告訴對方 */
  stop() {
    const s = this.#now;
    if (!s) return;
    if (s.phase === "asked") this.send(s.partner, { kind: "sound-no", id: s.id, why: "refused" });
    else if (s.phase === "asking" || s.phase === "on") this.send(s.partner, { kind: "sound-end", id: s.id });
    this.#close();
  }

  // ---- 對方這一邊 ----

  #asked(from, name, id) {
    const s = this.#now;
    if (s && s.phase !== "ended") {
      // 兩個人同時找對方：編號小的那個去找，另一個幫忙
      if (s.phase === "asking" && s.partner === from) {
        if (id > s.id) return;
        clearTimeout(this.#timer);
        return this.#help(Object.assign(s, { role: "help", id }));
      }
      // 我還在等麥克風的允許，對方就先問了
      if (s.phase === "mic" && s.role === "seek" && s.partner === from) {
        s.crossed = id;
        return;
      }
      return this.send(from, { kind: "sound-no", id, why: "busy" });
    }
    if (document.visibilityState !== "visible") return;
    this.#close();
    const next = this.#begin({ role: "help", phase: "asked", id, partner: from, name }, `${name}想用聲音找你`);
    this.#text("同意後，兩支手機會輪流發出短音，用聲音走的時間算距離。錄音只在這支手機上分析，不會儲存或傳送。");
    $("sound-yes").hidden = false;
    $("sound-stop").textContent = "不要";
    navigator.vibrate?.([200, 100, 200]);
    this.#timer = setTimeout(() => next === this.#now && this.#close(), ASK_MS);
  }

  async #accept() {
    const s = this.#now;
    if (s?.phase !== "asked") return;
    s.phase = "mic";
    $("sound-yes").hidden = true;
    $("sound-stop").textContent = "停止";
    this.#text("請允許使用麥克風。");
    if (await this.#openAudio(s)) this.#help(s);
    else if (s === this.#now) this.send(s.partner, { kind: "sound-no", id: s.id, why: "mic" });
  }

  #help(s) {
    this.quiet();
    s.phase = "on";
    $("sound-title").textContent = `${s.name}正在用聲音找你`;
    this.#text("請站著不要動，音量調到最大，手不要遮住手機底部。");
    this.send(s.partner, { kind: "sound-yes", id: s.id });
    this.#watch(s);
  }

  /** 對方一直沒有發起量測時，不要讓麥克風一直開著 */
  #watch(s) {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.send(s.partner, { kind: "sound-end", id: s.id });
      this.#fail(s, `很久沒有收到${s.name}的聲音，已經關掉麥克風。`);
    }, IDLE_MS);
  }

  // ---- 尋找的一邊 ----

  #start(s) {
    clearTimeout(this.#timer);
    s.phase = "on";
    // 前一次可能還在收尾，等它結束再用同一個圓盤
    this.#job = this.#job.then(() => this.#hunt(s)).catch((e) => console.error(e));
  }

  async #hunt(s) {
    const live = () => s === this.#now && s.phase === "on";
    let silent = 0;
    let far = 0;
    let deaf = 0;
    let nearest = Infinity;
    s.again = this.#circle.possible;
    if (!s.again) this.#text(ADVICE.distance);
    while (live()) {
      if (s.again) {
        s.again = false;
        nearest = Infinity;
        far = 0;
        $("sound-again").hidden = true;
        $("sound-distance").textContent = "";
        $("circle").hidden = false;
        this.#text("手機平放，頂部朝外，手伸直，站在原地轉。兩支手機的音量都調到最大。");
        await this.#circle.run(() => s.link.measure(s.partner));
        if (!live()) return;
        $("sound-again").hidden = false;
        this.#text(this.#circle.found ? ADVICE.walk : ADVICE.distance);
      }
      const r = await s.link.measure(s.partner);
      if (!live()) return;
      silent = r.error === "no-reply" ? silent + 1 : 0;
      if (silent >= LOST) {
        this.send(s.partner, { kind: "sound-end", id: s.id });
        return this.#fail(s, `${s.name}沒有回應了。`);
      }
      deaf = r.error ? deaf + 1 : 0;
      if (deaf >= 3) this.#text(ADVICE.deaf); // 走動中偶爾量不到很正常
      if (!r.error && !s.again) {
        const meters = Math.max(0, r.meters);
        $("sound-distance").textContent = r.blocked ? `繞過來約 ${Math.round(r.around)} 公尺` : `約 ${meters.toFixed(1)} 公尺`;
        const start = this.#circle.found?.meters;
        if (start !== undefined) {
          const next = advice(start, nearest, meters);
          // 單獨一次變遠可能是量到反射，連續兩次才算
          far = next === "away" ? far + 1 : 0;
          this.#text(ADVICE[far === 1 ? "distance" : next]);
        } else this.#text(ADVICE.distance);
        nearest = Math.min(nearest, meters);
      }
      for (let t = 0; t < GAP_MS && live() && !s.again; t += 100) await sleep(100);
    }
  }

  #again() {
    const s = this.#now;
    if (s?.phase !== "on") return;
    s.again = true;
    $("sound-again").hidden = true;
  }

  // ---- 共用 ----

  #begin(s, title) {
    this.#now = s;
    $("sound-title").textContent = title;
    $("sound-distance").textContent = "";
    $("sound-stop").textContent = "停止";
    for (const id of ["circle", "sound-yes", "sound-again"]) $(id).hidden = true;
    if (!$("sound").open) $("sound").showModal();
    return s;
  }

  async #openAudio(s) {
    s.audio = new SoundAudio();
    try {
      await s.audio.open();
    } catch (e) {
      if (s === this.#now) this.#fail(s, micProblem(e));
      return false;
    }
    if (s !== this.#now) {
      s.audio.close();
      return false;
    }
    s.link = new SoundLink({ audio: s.audio, roomKey: this.roomKey, tell: this.send });
    return true;
  }

  /** 結束，但留著畫面說明原因 */
  #fail(s, text) {
    if (s !== this.#now) return;
    this.#release(s);
    $("circle").hidden = $("sound-yes").hidden = $("sound-again").hidden = true;
    $("sound-distance").textContent = "";
    $("sound-stop").textContent = "關閉";
    this.#text(text);
  }

  #close() {
    const s = this.#now;
    if (!s) return;
    this.#release(s);
    this.#now = null;
    $("sound").close();
  }

  #release(s) {
    s.phase = "ended";
    clearTimeout(this.#timer);
    this.#circle.stop();
    s.link?.close();
    s.audio?.close();
  }

  #text(text) {
    if ($("sound-text").textContent !== text) $("sound-text").textContent = text;
  }
}
