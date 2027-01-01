// 「用鏡頭找」：開後鏡頭，圈出照著節奏閃的手機。影像只在這支手機上分析。
import { PERIOD_MS } from "./flash-code.js";
import { whilePrompting } from "./prompting.js";
import { cameraTilt } from "./spotter.js";
import { VERSION } from "./version.js";

const $ = (id) => document.getElementById(id);
const LONG_SIDE = 320; // 分析用的畫面，長邊幾格
const FRAME_MS = 60; // 每秒最多分析約 15 張
const LOST_MS = 3000; // 該看到卻這麼久沒看到，就說看不到了
const TIRED_MS = 40_000;
// 對方亮起來到鏡頭拍到，中間的延遲：螢幕約幾十毫秒，背面的燈更久
const LAG_MS = 100;
const LAG_SLACK_MS = 120;
const WORST_TRIP_MS = 700; // 來回比這久的對時不準，不用
const PATIENT_MS = 3000; // 對過時卻這麼久沒找到，可能延遲比預期大，慢慢放寬

export class FindByCamera {
  static supported = Boolean(navigator.mediaDevices?.getUserMedia && globalThis.Worker);

  id = null; // 正在找誰
  #name = "";
  #again;
  #tick;
  #closed;
  #stream = null;
  #worker = null;
  #busy = 0; // 送去分析還沒回來的張數
  #lastAt = 0;
  #canvases = [];
  #tilts = []; // 最近的姿態：[時間, 矩陣]
  #problem = "";
  #ready = false;
  #searchingFrom = 0;
  #fastAt = -Infinity;
  #peer = { flashing: false, state: "sent", again: false, reachable: true };
  #seen = null; // 最近一次分析結果
  #sync = null; // 對時：{ origin 對方的節奏從我的什麼時間開始, trip 來回幾毫秒 }
  #tickedAt = 0;
  #log = [];

  /** again()：再請對方發光。tick(t)：問對方節奏走到哪，回答交給 tock()。closed(id)：關掉鏡頭時通知 */
  constructor({ again, tick, closed }) {
    this.#again = again;
    this.#tick = tick;
    this.#closed = closed;
    $("camera-close").onclick = () => this.close();
    $("camera-again").onclick = () => this.#again();
    $("camera-log").onclick = () => this.#copyLog();
    // Android 返回鍵或 Esc
    $("camera").addEventListener("close", () => {
      if (!$("camera").open) this.close();
    });
  }

  async open(id, name) {
    if (this.id) return;
    this.id = id;
    this.#name = name;
    this.#problem = "";
    this.#ready = false;
    this.#seen = null;
    this.#busy = 0;
    this.#tilts = [];
    this.#sync = null;
    this.#log = [];
    this.#peer = { flashing: false, state: "sent", again: false, reachable: true };
    $("camera-title").textContent = `用鏡頭找${name}`;
    $("camera").showModal();
    this.#draw();
    addEventListener("deviceorientation", this.#onTilt);

    const mine = (this.#worker = new Worker("/spotter-worker.js", { type: "module" }));
    mine.onmessage = ({ data }) => {
      if (mine !== this.#worker) return;
      this.#busy--;
      // 鏡頭剛打開時亮度還在調整，跟不上不代表轉太快
      if (data.tooFast && performance.now() - this.#searchingFrom > 2000) this.#fastAt = performance.now();
      this.#seen = data;
      if (data.searched || data.tooFast) this.#note(data);
      this.#draw();
    };
    mine.onerror = () => this.#fail("這個瀏覽器不能分析畫面，請更新瀏覽器。");
    try {
      const stream = await whilePrompting(
        navigator.mediaDevices.getUserMedia({
          video: { facingMode: "environment", width: { ideal: 1280 }, height: { ideal: 960 }, frameRate: { ideal: 30 } },
        }),
        "camera",
      );
      if (mine !== this.#worker) return stream.getTracks().forEach((t) => t.stop()); // 等待期間已經關掉
      this.#stream = stream;
      stream.getVideoTracks()[0].onended = () => this.#fail("鏡頭被別的 App 或系統關掉了，請關閉後再試一次。");
      const video = $("camera-video");
      video.srcObject = stream;
      await video.play();
    } catch (e) {
      if (mine !== this.#worker) return;
      return this.#fail(
        e.name === "NotAllowedError"
          ? "沒有相機權限。請在瀏覽器設定允許這個網站使用相機，再試一次。"
          : "打不開鏡頭，可能正被別的 App 使用。",
      );
    }
    if (mine !== this.#worker) return;
    this.#ready = true;
    this.#searchingFrom = performance.now();
    this.#draw();
    this.#next(mine);
  }

  close() {
    if (!this.id) return;
    const { id } = this;
    this.id = null;
    this.#worker?.terminate();
    this.#worker = null;
    this.#stop();
    removeEventListener("deviceorientation", this.#onTilt);
    if ($("camera").open) $("camera").close();
    this.#closed(id);
  }

  /** peer：{ flashing 正在發光, steady 螢幕不會閃, state 請對方發光的進度, again 能不能再請一次, reachable 連得到, others 還有別人在發光 } */
  update(peer) {
    if (peer.flashing && !this.#peer.flashing) this.#searchingFrom = performance.now();
    if (!peer.flashing) this.#sync = null; // 下次會從頭開始閃
    this.#peer = peer;
    this.#draw();
  }

  /**
   * 對方回答節奏走到哪了。回答在路上花的時間不知道，當作去和回各一半，最多差來回的一半。
   * 來回越快越準，所以只留最快的一次。
   */
  tock({ t, passed }) {
    const now = performance.now();
    const trip = now - t;
    if (!Number.isFinite(passed) || !(trip >= 0) || trip > WORST_TRIP_MS) return;
    const origin = t + trip / 2 - passed;
    const old = this.#sync;
    // 差太多代表對方重新開始閃了
    const restarted = old && Math.abs(origin - old.origin) > (trip + old.trip) / 2 + 50;
    if (!old || restarted || trip < old.trip) this.#sync = { origin, trip };
  }

  /** 還沒對好時每秒問幾次，好了就久久問一次，看對方有沒有重新開始 */
  #askTime(now) {
    if (!this.#peer.flashing || now - this.#tickedAt < (this.#sync?.trip < 250 ? 3000 : 400)) return;
    this.#tickedAt = now;
    this.#tick(now);
  }

  /** 節奏應該走到哪，給 Spotter.search() 用。還沒對時就是 null */
  #expect(now) {
    if (!this.#sync) return null;
    const { origin, trip } = this.#sync;
    const late = this.#seen?.state === "found" ? 0 : Math.max(0, now - this.#searchingFrom - PATIENT_MS);
    const slack = LAG_SLACK_MS + trip / 2 + 0.15 * late;
    if (slack >= PERIOD_MS / 2) return null;
    return { phase: (((-origin - LAG_MS) % PERIOD_MS) + PERIOD_MS) % PERIOD_MS, slack };
  }

  /** 回報問題用的紀錄。只有數字，沒有影像和名字 */
  #note({ t, tooFast, state, x, y, inside, searched }) {
    const short = (v) => (v === undefined ? undefined : Math.round(v * 100) / 100);
    const lag = searched?.phase === undefined || !this.#sync ? undefined : Math.round((((-searched.phase - this.#sync.origin) % PERIOD_MS) + PERIOD_MS) % PERIOD_MS);
    this.#log.push({
      t: Math.round(t - this.#searchingFrom), tooFast: tooFast || undefined, state, inside, x: short(x), y: short(y),
      match: short(searched?.match), swing: short(searched?.swing), lag, cost: searched?.cost,
      trip: this.#sync ? Math.round(this.#sync.trip) : null, gyro: this.#tilts.length > 0, flashing: this.#peer.flashing,
    });
    if (this.#log.length > 600) this.#log.shift();
  }

  async #copyLog() {
    const video = $("camera-video");
    const head = `用鏡頭找 ${VERSION} ${navigator.userAgent} ${video.videoWidth}x${video.videoHeight}`;
    let done = "已複製";
    try {
      await navigator.clipboard.writeText([head, ...this.#log.map((r) => JSON.stringify(r))].join("\n"));
    } catch {
      done = "瀏覽器不允許複製";
    }
    $("camera-log").textContent = done;
    setTimeout(() => ($("camera-log").textContent = "複製鏡頭紀錄（回報問題用）"), 2000);
  }

  #stop() {
    this.#stream?.getTracks().forEach((t) => t.stop());
    this.#stream = null;
    $("camera-video").srcObject = null;
  }

  #fail(text) {
    this.#problem = text;
    this.#stop();
    this.#draw();
  }

  #onTilt = (e) => {
    if (e.alpha === null) return;
    this.#tilts.push([e.timeStamp, cameraTilt(e.alpha, e.beta, e.gamma, screen.orientation?.angle ?? 0)]);
    if (this.#tilts.length > 60) this.#tilts.shift();
  };

  /** 等下一張新的畫面 */
  #next(mine) {
    const video = $("camera-video");
    const go = (now, info) => {
      if (mine !== this.#worker || !this.#stream) return;
      // 拍下的時間最準；有些瀏覽器不提供，就用收到的時間
      const shot = info?.captureTime;
      this.#askTime(performance.now());
      this.#analyse(video, shot && Math.abs(now - shot) < 1000 ? shot : now);
      this.#next(mine);
    };
    if (video.requestVideoFrameCallback) video.requestVideoFrameCallback(go);
    else requestAnimationFrame(go);
  }

  #analyse(video, t) {
    const { videoWidth: vw, videoHeight: vh } = video;
    if (!vw || t - this.#lastAt < FRAME_MS || this.#busy > 1) return; // 來不及分析就跳過
    this.#lastAt = t;
    $("camera-view").style.aspectRatio = `${vw} / ${vh}`;
    const scale = LONG_SIDE / Math.max(vw, vh);
    const [w, h] = [Math.round(vw * scale), Math.round(vh * scale)];

    // 一次最多縮小一半，否則遠處的小光點可能剛好落在取樣點之間
    let from = video;
    let [cw, ch] = [vw, vh];
    let step = 0;
    let ctx;
    do {
      [cw, ch] = [Math.max(w, Math.ceil(cw / 2)), Math.max(h, Math.ceil(ch / 2))];
      const last = cw === w && ch === h;
      const canvas = (this.#canvases[step] ??= document.createElement("canvas"));
      if (canvas.width !== cw || canvas.height !== ch) [canvas.width, canvas.height] = [cw, ch];
      ctx = canvas.getContext("2d", { willReadFrequently: last, alpha: false });
      ctx.drawImage(from, 0, 0, cw, ch);
      from = canvas;
      step++;
    } while (cw !== w || ch !== h);

    const { data } = ctx.getImageData(0, 0, w, h);
    const gray = new Uint8Array(w * h);
    for (let i = 0, j = 0; i < gray.length; i++, j += 4) gray[i] = (77 * data[j] + 150 * data[j + 1] + 29 * data[j + 2]) >> 8;
    this.#busy++;
    this.#worker.postMessage({ w, h, gray, t, tilt: this.#tiltAt(t), expect: this.#expect(t) }, [gray.buffer]);
  }

  /** 沒有陀螺儀（或太舊）時是 null，只靠畫面 */
  #tiltAt(t) {
    let best = null;
    for (const s of this.#tilts) if (!best || Math.abs(s[0] - t) < Math.abs(best[0] - t)) best = s;
    return best && Math.abs(best[0] - t) < 100 ? best[1] : null;
  }

  #draw() {
    if (!this.id) return;
    const seen = this.#ready && !this.#problem ? this.#seen : null;
    const found = seen?.state === "found";
    const mark = $("camera-mark");
    const arrow = $("camera-arrow");
    const maybe = seen?.state === "maybe";
    mark.hidden = !((found || maybe) && seen.inside);
    arrow.toggleAttribute("hidden", !(found && !seen.inside));
    if (!mark.hidden) {
      mark.style.left = `${100 * seen.x}%`;
      mark.style.top = `${100 * seen.y}%`;
      mark.className = maybe ? "maybe" : seen.unseen > LOST_MS ? "faint" : "";
    } else if (found) arrow.style.transform = `rotate(${seen.angle.toFixed(0)}deg)`;

    const text = this.#text(seen);
    if ($("camera-status").textContent !== text) $("camera-status").textContent = text;
    const { flashing, again, reachable } = this.#peer;
    $("camera-again").hidden = Boolean(this.#problem) || flashing || !again || !reachable;
  }

  #text(seen) {
    const name = this.#name;
    const { flashing, steady, state, reachable, others } = this.#peer;
    const now = performance.now();
    if (this.#problem) return this.#problem;
    if (!reachable) return `連不到${name}的手機，可能關了螢幕。`;
    if (!this.#ready) return "正在打開鏡頭…";
    if (!flashing) {
      if (state === "sent") return `正在請${name}的手機閃光…`;
      if (state === "asking") return `等${name}在手機上按「允許」…`;
      if (state === "refused") return `${name}拒絕了閃光。`;
      if (state === "busy") return `${name}的手機正在忙，等一下再試。`;
      return state === "silent" ? `${name}沒有回應。` : `${name}的手機沒有在閃。`;
    }
    if (seen?.state === "found") {
      if (!seen.inside) return seen.angle < 45 || seen.angle > 315 ? "在上面，鏡頭往上抬" : seen.angle < 135 ? "在右邊，往右轉" : seen.angle < 225 ? "在下面，鏡頭往下" : "在左邊，往左轉";
      if (seen.unseen > LOST_MS) return "剛才在這裡，現在看不到閃光。可能被擋住了。";
      return others && !this.#sync ? "圈起來的地方在閃。有別人也在發光，可能不是同一個人。" : `找到了，${name}在圈起來的地方`;
    }
    if (now - this.#fastAt < 2000) return "轉太快了，慢一點";
    if (seen?.state === "maybe") return "可能是這裡，再對著一下";
    if (steady) return `${name}的手機設定了減少動態效果，螢幕不會閃。請對方按「一起開背面的燈」，把背面朝向你。`;
    if (now - this.#searchingFrom > TIRED_MS) return "還沒看到。可能被擋住、太遠或陽光太強。試著走近，或請對方開背面的燈朝向你。";
    return "慢慢掃過四周，不用停。每個地方在畫面裡留兩秒就夠";
  }
}
