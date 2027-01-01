// 主畫面的聲音定位：打開之後，兩支手機不停輪流發出短音，在背景一直量。量到新的距離、算出方向時，
// 才由 app.js 疊到原本的方向儀上。
//
//   尋找的人                 對方
//   sound-ask       →       第一次會跳出詢問，同意過就不再問
//                   ←       sound-yes 或 sound-no（why：refused、mic、busy）
//   （用 SoundLink 的 follow，不停輪流發聲）
//   sound-end       ↔       任一方關掉
//
// 對方是 app 時只發聲（oneWay，訊息裡是 mode: "beacon"，和 beacon.js 的發光發聲無關）：
// 不管誰找誰，都由網頁發聲、app 聽，箭頭顯示在 app 上。網頁不開麥克風。
//
//   app 找網頁                                     網頁找 app
//   app → 網頁  sound-ask { mode }                 網頁 → app  sound-ask { mode, band }
//   網頁 → app  sound-yes { mode, band }           app → 網頁  sound-yes { mode }
//   之後都一樣，何時響、何時停由 app 決定：
//   app → 網頁  relay { id, limit }                發到第 limit 段之前；limit 是 0 就安靜，但還連著
//   不需要聲音時，app 也要每隔一陣子送 limit: 0，網頁 30 秒沒收到 relay 就結束
//   app → 網頁  sound-dir { id, bearing, err, age } app 聽出方向之後，告訴網頁 app 在哪個方位
//
// 15–19 kHz 大多數人幾乎聽不到，所以直接答應；2–10 kHz 聽得到，每次都先問。
// 走到多近才開始由 app 決定，網頁不會自己發起（app 自動送的 sound-ask 有 auto: true）。
import { cleanDirection, norm180 } from "./geo.js";
import { median } from "./ranging.js";
import { newRoomKey } from "./secure.js";
import { StepCounter, TurnSensor } from "./sensors.js";
import { canUseSound, micProblem, SoundAudio } from "./sound-audio.js";
import { SoundCaller } from "./sound-caller.js";
import { SoundLink } from "./sound-link.js";
import { Tracker } from "./tracking.js";

const ASK_MS = 45_000; // 等對方按同意
const IDLE_MS = 30_000; // 這麼久沒有收到對方的量測，就關掉麥克風
const ONE_WAY = "beacon"; // 訊息裡的 mode
const LOST_MS = 20_000; // 這麼久沒有回應，就當作對方離開了
const DEAF = 6; // 連續幾次量不到，就提醒
const FRESH_MS = 8000; // 量到的東西顯示多久
const BESIDE_M = 1.5; // 這麼近時，走一步方向就差很多，不給箭頭
const TREND_MS = 4000; // 看最近多久的距離變化
const TREND_M = 0.5; // 至少變多少才說
const TREND_TURN = 45; // 這段時間手機最多轉幾度
const NOTE_MS = 10_000; // 結束的原因顯示多久
const STEP_MS = 500; // 走一步的時間裡
const STEP_TURN = 25; // 轉了超過幾度，就當作在轉身
const KEEP_LOG = 400;
const DIR_MS = 30_000; // app 傳來的方向，過了多久就不再顯示

const REFUSED = {
  refused: (name) => `${name}沒有同意`,
  mic: (name) => `${name}的手機打不開麥克風`,
  busy: (name) => `${name}正在和別人用聲音找，等一下再試`,
};

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

export class FindBySound {
  /** 能不能錄音，兩邊都要發聲時才需要 */
  static supported = canUseSound;
  /** 能不能只發聲 */
  static canCall = SoundCaller.supported;

  /**
   * 進行中的這一次：
   * { role: "seek" | "help", phase: "mic" | "asking" | "asked" | "ready" | "on", id, partner, name, audio, link, … }
   * oneWay：這台只發聲，由對方聽
   */
  #now = null;
  #allowed = new Set(); // 輪流發聲時，同意過誰
  #muted = new Set(); // 自己關掉或拒絕過誰：app 不能再自動開始
  #direction = null; // app 傳來的：{ partner, bearing, error, at }
  #note = null; // 上一次為什麼結束：{ partner, text, at }
  #timer;
  #turns;
  #steps;
  #caller;
  /** 想不想用 15–19 kHz。裝置發不出來時仍會用 2–10 kHz */
  #ultra = true;
  log = []; // 每次量測的紀錄，只留在這支手機，使用者自己複製才會帶走

  /** send(to, body)：送加密訊息給一個人。quiet()：量測前停掉別的聲音。onChange()：有新東西要顯示 */
  constructor({ compass, roomKey, send, quiet, onChange, ultra = true }) {
    Object.assign(this, { compass, roomKey, send, quiet, onChange });
    this.#ultra = ultra;
    this.#caller = new SoundCaller(roomKey, onChange);
    this.#turns = new TurnSensor(compass);
    this.#steps = new StepCounter(() => this.#step());
    $("sound-yes").onclick = () => this.#accept();
    $("sound-no").onclick = () => this.mute();
    // Android 返回鍵或 Esc 也算不要
    $("sound").addEventListener("close", () => {
      if (!$("sound").open && this.#now?.phase === "asked") this.mute();
    });
  }

  /** 進房間的那一下點擊時呼叫，之後才能自動發聲 */
  prepare() {
    this.#caller.prepare();
  }

  /** 這台正在只發聲給 app 聽 */
  get calling() {
    return this.#now?.phase === "on" && this.#now.oneWay === true;
  }

  /** 正在用聲音，或正在等麥克風和對方 */
  get active() {
    return this.#now !== null && this.#now.phase !== "asked";
  }

  /** 我正在找誰 */
  get seeking() {
    return this.#now?.role === "seek" ? this.#now.partner : null;
  }

  /** 誰正在找我 */
  get helping() {
    return this.#now?.role === "help" && this.#now.phase === "on" ? this.#now.name : null;
  }

  /** 按鈕：打開、關掉，或改找另一個人。要在點擊的當下呼叫，瀏覽器才准發聲。oneWay：只發聲，由對方聽 */
  async toggle(partner, name, oneWay = false) {
    if (this.seeking === partner) return this.mute();
    this.stop();
    this.#muted.delete(partner);
    this.#note = null;
    if (oneWay) {
      this.#caller.prepare();
      const s = (this.#now = { role: "seek", phase: "asking", id: newRoomKey(), partner, name, oneWay, band: this.band });
      this.send(partner, { kind: "sound-ask", id: s.id, mode: ONE_WAY, band: s.band });
      this.#timer = setTimeout(() => this.#end(s, `${name}沒有回應，請確認對方開著 app`), ASK_MS);
      return this.onChange();
    }
    const s = (this.#now = { role: "seek", phase: "mic", id: newRoomKey(), partner, name });
    this.#steps.start();
    this.onChange();
    if (!(await this.#openAudio(s))) return;
    if (s.crossed) return this.#help(Object.assign(s, { role: "help", id: s.crossed }));
    s.phase = "asking";
    this.send(partner, { kind: "sound-ask", id: s.id });
    this.#timer = setTimeout(() => this.#end(s, `${name}沒有回應，請確認對方的手機開著這個網頁`), ASK_MS);
    this.onChange();
  }

  /** 收到房間裡的人的訊息。不是這裡要處理的就忽略 */
  receive(from, name, body) {
    if (body.kind === "sound-ask") return this.#asked(from, name, String(body.id), body.mode === ONE_WAY, body.auto === true);
    const s = this.#now;
    // 同意之前，或不是同意的那個人，都不能讓這支手機發聲或分析錄音
    if (!s || s.partner !== from) return;
    if (body.kind === "relay" && s.oneWay && s.phase === "ready") s.early = body; // app 可能在這台準備好之前就請它發聲
    else if (body.kind === "sound-yes" && body.id === s.id && s.phase === "asking") {
      if (!s.oneWay) this.#seek(s);
      else if (body.mode === ONE_WAY) this.#call(s);
      else this.#end(s, `${s.name}的 app 需要更新`);
    } else if (body.kind === "sound-no" && body.id === s.id) this.#end(s, (REFUSED[body.why] ?? REFUSED.refused)(s.name));
    else if (body.kind === "sound-end" && body.id === s.id) this.#end(s, `${s.name}關掉了聲音`);
    else if (s.phase === "on" && s.oneWay) {
      if (body.kind === "relay") this.#sound(s, body);
      else if (body.kind === "sound-dir" && body.id === s.id) this.#heardFrom(s, body);
    } else if (s.phase === "on") {
      if (body.kind === "relay") this.#watch(s);
      s.link.receive(from, body);
    }
  }

  /** 對方離開了房間。只是斷線的話會自己重連，真的回不來時由逾時處理 */
  lost(id) {
    if (this.#now?.partner === id) this.#end(this.#now, `${this.#now.name}離開了房間`);
  }

  /** 只發聲時用不用 15–19 kHz。正在用聲音就先結束，下一次才用新的 */
  get ultra() {
    return this.#ultra;
  }
  set ultra(on) {
    this.#ultra = on;
    if (on) this.#muted.clear();
    this.rest();
  }

  /** 現在會用哪個頻段 */
  get band() {
    return this.#ultra && this.canUltra ? "ultra" : "v1";
  }

  /** 這台發不發得出 15–19 kHz */
  get canUltra() {
    return this.#caller.canUltra;
  }

  /**
   * 這支手機的喇叭現在的狀況，只算給 app 聽的聲音：on 正在放、blocked 被瀏覽器擋住、quiet 沒有聲音。
   * high：用的是 15–19 kHz
   */
  get speaker() {
    return { playing: this.calling ? this.#caller.playing : "quiet", high: this.calling && this.#now.band === "ultra" };
  }

  /** 正在放第幾段聲音給 app 聽，沒有真的在放時是 null */
  get beat() {
    return this.calling ? this.#caller.beat : null;
  }

  /** 使用者自己關掉或拒絕。之後 app 不能自動開始，要對方再按一次才會問 */
  mute() {
    if (!this.#now) return;
    this.#muted.add(this.#now.partner);
    if (this.#now.phase === "asked") this.#refuse("refused");
    else this.stop();
  }

  /** app 聽出來的：它在這台的哪個方位。{ bearing, error, age }，沒有或太舊時是 null */
  direction(partner, now = Date.now()) {
    const d = this.#direction;
    if (d?.partner !== partner || now - d.at > DIR_MS) return null;
    return { bearing: d.bearing, error: d.error, age: now - d.at };
  }

  /** 先停止只發聲，讓這台改做別的事 */
  rest() {
    const s = this.#now;
    if (!s?.oneWay || s.phase === "asked") return;
    this.send(s.partner, { kind: "sound-end", id: s.id });
    this.#end(s);
  }

  /** 關掉，也告訴對方 */
  stop() {
    const s = this.#now;
    if (!s) return;
    if (s.phase === "asked") return this.#refuse("busy"); // 例如關了螢幕，還沒決定，不是拒絕
    if (s.role === "help" || s.oneWay) this.#allowed.delete(s.partner); // 自己關掉的，下次要重新問
    if (s.phase !== "mic") this.send(s.partner, { kind: "sound-end", id: s.id });
    this.#end(s);
  }

  /**
   * 要顯示在方向儀上的東西。沒有開聲音，也沒有剛結束的原因時是 null。
   * { text, meters, blocked, angle, error }：meters 是量到的距離；angle 是相對於手機現在的朝向，
   * error 是左右可能差幾度，rough 表示只知道大概在那一邊。沒有把握的欄位就是 null。
   */
  view(partner, now = Date.now()) {
    const s = this.#now;
    if (this.seeking !== partner) {
      return this.#note?.partner === partner && now - this.#note.at < NOTE_MS ? { text: this.#note.text, meters: null, angle: null } : null;
    }
    const nothing = { meters: null, blocked: false, angle: null, error: null };
    if (s.phase === "mic") return { ...nothing, text: "請允許使用麥克風" };
    if (s.phase === "asking" || s.phase === "ready") return { ...nothing, text: s.oneWay ? `等${s.name}的 app 回應…` : `等${s.name}在手機上按同意…` };
    if (s.oneWay) {
      const text = this.#caller.playing === "on"
        ? `正在發出聲音，${s.name}的 app 會指出你在哪裡。請在原地等，音量調到最大`
        : `已連上${s.name}的 app，它需要時會請這支手機發出聲音。請在原地等`;
      return { ...nothing, text };
    }
    const deaf = s.failed >= DEAF;
    if (!s.last || now - s.last.at > FRESH_MS) {
      return { ...nothing, text: deaf ? `聽不到${s.name}的手機。兩支都調到最大聲，停一下，或走近一點` : `正在聽${s.name}的手機…` };
    }
    const seen = { ...nothing, meters: s.last.meters, blocked: s.last.blocked };
    if (s.last.meters < BESIDE_M) return { ...seen, text: "就在旁邊，看看四周" };
    if (!s.source) return { ...seen, text: "聲音量到的距離。這台沒有方向感應器，算不出方向" };
    const trend = this.#trend(s);
    if (!s.found) return { ...seen, text: trend || (s.hadFound ? "方向不夠準了。站在原地，慢慢轉一圈" : "站在原地，慢慢轉一圈，就能看出方向") };
    return {
      ...seen,
      angle: norm180(s.found.turn - this.#turns.read(s.source)),
      error: s.found.error,
      rough: s.found.rough,
      text: trend + (s.found.rough ? "大概在這一邊，再慢慢轉一轉會更準" : `聲音量到的，方向左右可能差 ${s.found.error} 度`),
    };
  }

  // ---- 尋找的一邊 ----

  async #seek(s) {
    clearTimeout(this.#timer);
    Object.assign(s, { phase: "on", tracker: new Tracker(), source: this.#turns.source, failed: 0, last: null, found: null, trail: [] });
    this.onChange();
    let heard = Date.now();
    while (s === this.#now) {
      await s.link.follow(s.partner, ({ at, ...r }) => {
        if (s !== this.#now) return;
        if (r.error !== "no-reply") heard = Date.now();
        this.#take(s, r, at);
      });
      if (s !== this.#now) return;
      if (Date.now() - heard > LOST_MS) {
        this.send(s.partner, { kind: "sound-end", id: s.id });
        return this.#end(s, `${s.name}沒有回應了`);
      }
      await sleep(300); // 等空中的聲音過去再重新對時
    }
  }

  /** 收下一次量測。at：兩段聲音中間的那一刻 */
  #take(s, r, at) {
    const now = Date.now();
    s.source ??= this.#turns.source; // 感應器可能晚一點才有資料
    const turn = s.source && this.#turns.read(s.source, at);
    s.failed = r.error ? s.failed + 1 : 0;
    if (!r.error && s.source) s.tracker.add({ turn, meters: r.meters, blocked: r.blocked, at });
    const guess = s.source ? s.tracker.estimate() : null;
    s.found = guess?.sure || guess?.rough ? guess : null;
    s.hadFound ||= Boolean(guess?.sure);
    if (!r.error) {
      // 推算的距離比較穩，但走動時會慢半拍。量到的只會偏遠不會偏近，所以剛量到更近的就相信它
      const meters = r.blocked ? r.around : Math.min(guess?.meters ?? Infinity, r.meters + 0.3);
      s.last = { at: now, blocked: r.blocked, meters: Math.max(0, meters) };
      if (!r.blocked) s.trail = [...s.trail.filter((p) => at - p.at < TREND_MS), { at, turn, meters: r.meters }];
    }
    const short = (g) => g && { turn: Math.round(g.turn), error: g.error, meters: Math.round(g.meters * 10) / 10, sure: g.sure || undefined, rough: g.rough || undefined, moving: g.moving };
    this.log.push({ t: now, turn: turn === null ? null : Math.round(turn), source: s.source, heading: this.compass.heading && Math.round(this.compass.heading), steps: s.tracker.steps, shake: this.#steps.shake, ...r, guess: short(guess) });
    if (this.log.length > KEEP_LOG) this.log.shift();
    this.onChange();
  }

  /** 最近幾秒是變近還是變遠。手機轉了很多時，距離本來就會變，不算 */
  #trend({ trail }) {
    const [first] = trail;
    const last = trail.at(-1);
    if (trail.length < 4 || last.at - first.at < TREND_MS / 2) return "";
    if (trail.some((p) => p.turn !== null && Math.abs(norm180(p.turn - first.turn)) > TREND_TURN)) return "";
    const change = median(trail.slice(-2).map((p) => p.meters)) - median(trail.slice(0, 2).map((p) => p.meters));
    return Math.abs(change) < TREND_M ? "" : change < 0 ? "正在變近。" : "正在變遠。";
  }

  #step() {
    const s = this.#now;
    if (s?.role !== "seek" || s.phase !== "on" || !s.source) return;
    if (this.#turns.turned(s.source, STEP_MS) > STEP_TURN) return; // 原地轉身的踏步，沒有往前走
    s.tracker.step(Date.now());
  }

  // ---- 對方這一邊 ----

  #asked(from, name, id, oneWay, auto) {
    const s = this.#now;
    if (s) {
      // app 的使用者也按了找我。我已經按過找他，不必再問
      if (oneWay && s.oneWay && s.partner === from && s.phase !== "asked") {
        clearTimeout(this.#timer);
        return this.#call(Object.assign(s, { role: "help", id }));
      }
      // 兩個人同時找對方：編號小的那個去找，另一個幫忙
      if (s.role === "seek" && s.partner === from && s.phase === "asking") {
        if (id > s.id) return;
        clearTimeout(this.#timer);
        return this.#help(Object.assign(s, { role: "help", id }));
      }
      // 我還在等麥克風的允許，對方就先問了
      if (s.role === "seek" && s.partner === from && s.phase === "mic") {
        s.crossed = id;
        return;
      }
      // 同一個人重新整理後再問一次，換成新的
      if (s.partner !== from) return this.send(from, { kind: "sound-no", id, why: "busy" });
      this.#end(s);
    }
    if (document.visibilityState !== "visible") return;
    const muted = oneWay && this.#muted.has(from);
    if (muted && auto) return this.send(from, { kind: "sound-no", id, why: "refused" });
    const asked = (this.#now = { role: "help", phase: "asked", id, partner: from, name, oneWay, band: this.band });
    if (oneWay ? muted || asked.band !== "ultra" : !this.#allowed.has(from)) return this.#show(asked);
    if (!oneWay) return this.#accept();
    // 沒有新的點擊時，瀏覽器不一定准發聲。不准就再問一次
    this.#timer = setTimeout(() => this.#end(asked), ASK_MS);
    this.#caller.ready().then((ok) => {
      if (this.#now !== asked || asked.phase !== "asked") return;
      clearTimeout(this.#timer);
      if (!ok) return this.#show(asked);
      asked.gentle = true;
      navigator.vibrate?.(200);
      this.#accept();
    });
  }

  /** 跳出詢問 */
  #show(asked) {
    const { name, oneWay, band } = asked;
    $("sound-how").textContent = oneWay
      ? `同意後，這支手機會一直發出${band === "ultra" ? "大多數人幾乎聽不到的" : "聽得到的"}短音，對方的 app 聽聲音就知道你在哪裡。不會用到麥克風。`
      : "同意後，兩支手機會輪流發出短音，用聲音走的時間算距離。按一次就好，之後照常使用。";
    $("sound-privacy").hidden = oneWay;
    $("sound-yes").textContent = oneWay ? "同意，開始發出聲音" : "同意，並允許麥克風";
    $("sound-title").textContent = `${name}想用聲音找你`;
    $("sound").showModal();
    navigator.vibrate?.([200, 100, 200]);
    this.#timer = setTimeout(() => this.#end(asked), ASK_MS);
  }

  #refuse(why) {
    const s = this.#now;
    if (s?.phase !== "asked") return;
    this.send(s.partner, { kind: "sound-no", id: s.id, why });
    this.#end(s);
  }

  async #accept() {
    const s = this.#now;
    if (s?.phase !== "asked") return;
    clearTimeout(this.#timer);
    this.#muted.delete(s.partner);
    if (s.oneWay) this.#caller.prepare(); // 趁點擊的當下
    s.phase = s.oneWay ? "ready" : "mic";
    if ($("sound").open) $("sound").close();
    if (s.oneWay) return this.#call(s);
    if (await this.#openAudio(s)) {
      this.#allowed.add(s.partner);
      this.#help(s);
    }
  }

  #help(s) {
    this.quiet();
    s.phase = "on";
    this.send(s.partner, { kind: "sound-yes", id: s.id });
    this.#watch(s);
    this.onChange();
  }

  /** 對方一直沒有發起量測時，不要讓麥克風或聲音一直開著 */
  #watch(s) {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.send(s.partner, { kind: "sound-end", id: s.id });
      this.#end(s, s.role === "seek" ? `${s.name}沒有回應了` : undefined);
    }, IDLE_MS);
  }

  // ---- 只發聲，由 app 聽 ----

  /** 準備好，等 app 送 relay 才發聲 */
  async #call(s) {
    const { id } = s;
    this.#caller.hush();
    s.phase = "ready";
    const ok = await this.#caller.ready();
    if (s !== this.#now || s.id !== id) return;
    if (!ok) {
      this.send(s.partner, s.role === "help" ? { kind: "sound-no", id, why: "speaker" } : { kind: "sound-end", id });
      return this.#end(s, "瀏覽器不准發出聲音，請再按一次");
    }
    this.quiet();
    s.phase = "on";
    this.#caller.fade(s.gentle);
    if (s.role === "help") this.send(s.partner, { kind: "sound-yes", id, mode: ONE_WAY, band: s.band });
    this.#watch(s);
    this.onChange();
    if (s.early) this.receive(s.partner, s.name, s.early);
    s.early = null;
  }

  /** app 請這台發聲、繼續或安靜 */
  #sound(s, { id, limit }) {
    if (typeof id !== "string" || !Number.isInteger(limit)) return;
    this.#watch(s);
    this.#caller.play(id, limit, s.band).catch((e) => console.error(e));
  }

  /** app 聽到這台的聲音，算出方向後傳來的 */
  #heardFrom(s, body) {
    const d = cleanDirection(body);
    if (!d) return;
    this.#direction = { partner: s.partner, bearing: d.bearing, error: d.error, at: Date.now() - d.age };
    this.onChange();
  }

  // ---- 共用 ----

  async #openAudio(s) {
    s.audio = new SoundAudio();
    try {
      await s.audio.open();
    } catch (e) {
      if (s === this.#now) {
        if (s.role === "help") this.send(s.partner, { kind: "sound-no", id: s.id, why: "mic" });
        this.#end(s, micProblem(e));
      }
      return false;
    }
    if (s !== this.#now) {
      s.audio.close();
      return false;
    }
    s.link = new SoundLink({ audio: s.audio, roomKey: this.roomKey, tell: this.send });
    return true;
  }

  /** 收掉麥克風。text：要告訴使用者的原因 */
  #end(s, text) {
    if (s !== this.#now) return;
    this.#now = null;
    clearTimeout(this.#timer);
    this.#steps.stop();
    if (s.oneWay) this.#caller.stop();
    s.link?.close();
    s.audio?.close();
    if ($("sound").open) $("sound").close();
    if (text) this.#note = { partner: s.partner, text, at: Date.now() };
    this.onChange();
  }
}
