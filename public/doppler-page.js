// 都卜勒測試頁。借用房間的連線和加密，但用自己的房間，不影響找人的功能。
import { Connection } from "./connection.js";
import { approachSpeed, beam, compareMotion, forwardMotion, FRAME_RATE, makeTones, packSpeed, packWeight, TONES, unpackApproach } from "./doppler.js";
import { setupInvite } from "./invite.js";
import { newRoomCode, ROOM_CODE } from "./protocol.js";
import { isRoomKey, newRoomKey, SecureRoom } from "./secure.js";
import { ScreenAwake } from "./sensors.js";
import { canUseSound, micProblem, SoundAudio } from "./sound-audio.js";
import { VERSION } from "./version.js";

// 一次推拉：先不動，再推、拉各三次
const READY_S = 1.2;
const PHASE_S = 1.1; // 推或拉，加上停住
const MOVE_S = 0.6;
const PHASES = 6;
const TRIAL_S = READY_S + PHASES * PHASE_S + 0.8;
const COMPARE_S = 2; // 自己不發聲、小聲、大聲各聽幾秒
const SOFT = 0.25; // 小聲是 −12 dB
const SPARE_S = 1.2; // 另一支多響一會兒，訊息晚到時才不會太早停
const REPLY_MS = 6000;

const SIDES = { front: "前面", back: "後面" };
const WHY = {
  upright: "手機太直了。請螢幕朝上、放平一點再試。",
  still: "手機動得不夠。請推遠一點、快一點。",
  faint: "聽不清楚另一支的聲音。請調高音量，或靠近一點。",
  unclear: "音調的變化和手機的動作對不起來，可能是回音或身體擋住了。",
};

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const round = (v, digits = 2) => Math.round(v * 10 ** digits) / 10 ** digits;
$("version").textContent = `版本 ${VERSION}，都卜勒測試 3`;
addEventListener("hashchange", () => location.reload());

// 連結是 /doppler#<房間代碼>.<金鑰>
let [code, roomKey] = location.hash.slice(1).split(".");
const joined = Boolean(location.hash); // 掃 QR code 進來的，或重新整理
if (!joined) {
  code = newRoomCode();
  roomKey = newRoomKey();
}

if (!globalThis.crypto?.subtle || !canUseSound) {
  showProblem("這個瀏覽器不能測", "需要用 HTTPS 開啟，而且瀏覽器要支援麥克風。請換用 Chrome 或 Safari 試試。");
} else if (!ROOM_CODE.test(code) || !isRoomKey(roomKey)) {
  showProblem("連結不完整", "請重新掃描另一支手機上的 QR code。");
} else {
  history.replaceState(null, "", `/doppler#${code}.${roomKey}`);
  $("intro").hidden = false;
  $("start").onclick = start;
}

function showProblem(title, text) {
  for (const id of ["intro", "lab"]) $(id).hidden = true;
  $("problem").hidden = false;
  $("problem-title").textContent = title;
  $("problem-text").textContent = text;
}

/** 記下加速度感應器的每一筆 */
class MotionLog {
  #list = [];

  /** iPhone 規定要在點擊的當下詢問 */
  start() {
    globalThis.DeviceMotionEvent?.requestPermission?.().catch(() => {});
    addEventListener("devicemotion", ({ accelerationIncludingGravity: a, acceleration: b, timeStamp }) => {
      if (!a || a.x === null) return;
      const now = performance.now();
      const at = Math.abs(now - timeStamp) < 1000 ? timeStamp : now;
      this.#list.push({ at, all: [a.x, a.y, a.z], own: b && b.x !== null ? [b.x, b.y, b.z] : null });
      while (now - this.#list[0].at > 15_000) this.#list.shift();
    });
  }

  /** 現在收得到資料嗎。瀏覽器擋住時不會有任何錯誤，只是一直沒有資料 */
  get working() {
    return this.#list.length > 0 && performance.now() - this.#list.at(-1).at < 1000;
  }

  /** 從 start（performance.now 的時鐘）開始 seconds 秒，t 從 0 起算 */
  since(start, seconds) {
    return this.#list
      .map(({ at, ...rest }) => ({ t: (at - start) / 1000, ...rest }))
      .filter(({ t }) => t >= 0 && t <= seconds);
  }
}

const motion = new MotionLog();

async function start() {
  $("start").disabled = true;
  $("intro-error").hidden = true;
  const audio = new SoundAudio();
  motion.start();
  try {
    await audio.open();
  } catch (e) {
    audio.close();
    $("start").disabled = false;
    $("intro-error").hidden = false;
    $("intro-error").textContent = micProblem(e);
    return;
  }
  $("intro").hidden = true;
  $("lab").hidden = false;
  startLab(audio, await SecureRoom.open(code, roomKey, deviceKey()));
}

/** 和主程式共用同一個裝置密鑰 */
function deviceKey() {
  let key = localStorage.getItem("key");
  if (!key) {
    key = newRoomKey();
    localStorage.setItem("key", key);
  }
  return key;
}

function startLab(audio, room) {
  const peers = new Map(); // id → { info, seq }，只有連線中的
  const log = loadLog(); // 兩支手機的紀錄都在裡面
  const unsent = new Set(log.filter((r) => r.key.startsWith(room.id))); // 還沒傳給另一支的
  const parts = new Map(); // 正在收的紀錄
  const waiting = new Map(); // 在等對方的哪個回覆 → resolve
  let connected = false;
  let busy = false;

  // 沒有動作感應器就不能推拉，一開始就說清楚
  const checkMotion = () => {
    $("no-motion").hidden = motion.working;
    if (!motion.working) $("no-motion").textContent = noMotion();
  };
  setTimeout(checkMotion, 1000);
  setInterval(checkMotion, 2000);

  const awake = new ScreenAwake();
  awake.acquire();
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    awake.acquire();
    audio.resume();
    connection.check();
  });

  setupInvite("/doppler", `${code}.${roomKey}`, "都卜勒前後測試");
  $("front").onclick = () => run((entry) => trial("front", entry), { facing: "front" });
  $("back").onclick = () => run((entry) => trial("back", entry), { facing: "back" });
  $("compare").onclick = () => run(compareOwn, { compare: "own" });
  $("copy-report").onclick = copyReport;

  // ---- 連線 ----

  const info = deviceInfo(audio);
  const scheme = location.protocol === "https:" ? "wss" : "ws";
  const connection = new Connection(`${scheme}://${location.host}/ws/${code}`, {
    async open() {
      connection.send({ t: "join", v: 2, key: room.memberKey, data: await room.sealState({ info }) });
    },
    message: (msg) => (queue = queue.then(() => receive(msg)).catch((e) => console.error(e))),
    down() {
      connected = false;
      showStatus();
    },
    fatal(reason) {
      showProblem(
        "測試中斷",
        { replaced: "這支手機在另一個分頁開了同一個測試。", full: "人數已滿。" }[reason] ?? "網頁有新版本，請重新整理。",
      );
    },
  });
  let queue = Promise.resolve();
  showStatus();
  if (log.length) {
    showCount();
    showTable();
  }
  if (!joined) $("invite").showModal();

  async function receive(msg) {
    if (msg.t === "welcome") {
      connected = true;
      peers.clear();
      for (const p of msg.peers) await updatePeer(p);
    } else if (msg.t === "peer") await updatePeer(msg.peer);
    else if (msg.t === "gone") peers.delete(msg.id);
    else if (msg.t === "msg") {
      const peer = peers.get(msg.from);
      const body = peer && (await room.openMessage(msg.data, msg.from));
      if (!body || !(body.seq > peer.seq)) return; // 解不開，或是舊訊息重播
      peer.seq = body.seq;
      if (body.kind === "go") help(msg.from, body);
      else if (body.kind === "log") receiveLog(body);
      else waiting.get(`${body.kind} ${body.id}`)?.(body);
      return;
    }
    if (peers.size) $("invite").close();
    showStatus();
    if (!busy) shareLog();
  }

  async function updatePeer(p) {
    const state = p.online && (await room.openState(p.data, p.id));
    if (!state) return peers.delete(p.id);
    peers.set(p.id, { info: String(state.info ?? "").slice(0, 400), seq: peers.get(p.id)?.seq ?? 0 });
  }

  async function tell(to, body) {
    connection.send({ t: "send", to, data: await room.sealMessage(body, to) });
  }

  /** 等對方的某個回覆，太久沒來就是 null */
  function reply(kind, id, ms) {
    return new Promise((resolve) => {
      const key = `${kind} ${id}`;
      const done = (body) => {
        clearTimeout(timer);
        waiting.delete(key);
        resolve(body);
      };
      const timer = setTimeout(done, ms, null);
      waiting.set(key, done);
    });
  }

  // ---- 紀錄：一有變化就存起來，並傳給另一支。重新載入、中途失敗，或從哪一支複製，都不會少 ----

  function save(entry, more = {}) {
    Object.assign(entry, more);
    if (!log.includes(entry)) log.push(entry);
    try {
      localStorage.setItem("doppler-log", JSON.stringify({ code, log }));
    } catch {
      // 存不下時，至少這個網頁裡還有
    }
    showCount();
  }

  async function shareLog() {
    const [to] = peers.keys();
    if (!to || peers.size !== 1 || !connection.ready) return;
    for (const entry of unsent) {
      unsent.delete(entry);
      // 一則訊息最多 1200 個字，加密前要切成小段。中文先換成 \u 的寫法，長度才算得準
      const text = JSON.stringify(entry).replace(/[^ -~]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
      const pieces = text.match(/.{1,450}/g);
      for (const [i, piece] of pieces.entries()) await tell(to, { kind: "log", key: entry.key, i, of: pieces.length, piece });
    }
  }

  function receiveLog({ key, i, of, piece }) {
    if (typeof key !== "string" || typeof piece !== "string" || !(of > 0 && of <= 20) || !(i >= 0 && i < of)) return;
    if (i === 0) parts.set(key, []);
    const got = parts.get(key);
    if (got?.push(piece) !== of) return;
    parts.delete(key);
    const entry = JSON.parse(got.join(""));
    if (entry.key !== key || key.startsWith(room.id)) return;
    save(log.find((r) => r.key === key) ?? entry, entry);
    showTable();
    showStatus();
  }

  // ---- 錄音 ----

  /** 錄 seconds 秒，回傳錄音和開始的時間（performance.now 的時鐘） */
  async function record(seconds, each) {
    const start = performance.now();
    // 錄音一段一段送來，收到的時間會忽早忽晚，取最早的當作兩個時鐘的差距
    let ahead = Infinity;
    for (let t = 0; t < seconds || start / 1000 - ahead + seconds > audio.recorded; t = (performance.now() - start) / 1000) {
      ahead = Math.min(ahead, performance.now() / 1000 - audio.recorded);
      each?.(t);
      if (t > seconds + 2) throw new Error("錄音中斷了，請重新整理。");
      await sleep(15);
    }
    const from = Math.round((start / 1000 - ahead) * audio.rate);
    return { start, samples: audio.since(from).slice(0, Math.round(seconds * audio.rate)) };
  }

  /** 錄到的最大值，接近 1 代表麥克風飽和 */
  const peakOf = (samples) => round(samples.reduce((a, b) => Math.max(a, Math.abs(b)), 0), 3);

  // ---- 不動的那一支 ----

  async function help(to, { id, seconds, report }) {
    if (busy || !(seconds > 0 && seconds < 12)) return;
    setBusy(true);
    $("status").textContent = "對方正在測。請不要移動這支，也不要遮住它。";
    const end = performance.now() + 1000 * (seconds + SPARE_S + audio.latency);
    try {
      audio.play(makeTones(audio.rate, TONES.still, seconds + SPARE_S));
      await sleep(1000 * audio.latency + 100);
      await tell(to, { kind: "ready", id });
      const { samples } = await record(seconds);
      if (report) {
        const { speed, weight, snr, level } = approachSpeed(samples, audio.rate, TONES.mover);
        await tell(to, { kind: "report", id, speed: packSpeed(speed), weight: packWeight(weight), snr, level, peak: peakOf(samples) });
      }
    } catch (e) {
      save({ key: `${room.id}-${Date.now()}`, phone: phoneName(), helping: true, failed: e.message });
    }
    await sleep(end - performance.now()); // 聲音停了才能接下一次
    setBusy(false);
    showStatus();
  }

  // ---- 推拉的那一支 ----

  async function run(test, what) {
    if (busy) return;
    setBusy(true);
    // 一按就先記下來，之後不管發生什麼事，都看得出按過
    const entry = { key: `${room.id}-${Date.now()}`, at: new Date().toISOString().slice(11, 19), phone: phoneName(), ...what, state: "started" };
    save(entry);
    $("setup").hidden = $("results").hidden = true;
    $("moving").hidden = false;
    $("progress").value = 0;
    cue("準備");
    $("status").textContent = "等另一支開始發聲…";
    try {
      await test(entry);
      save(entry, { state: "done" });
    } catch (e) {
      // 沒測成也要留在紀錄裡，不然看起來像沒按過
      const where = e.name === "Error" ? undefined : String(e.stack).slice(0, 300); // 程式出錯時才需要
      save(entry, { state: "failed", failed: e.message, where, motion: motion.working });
      $("plot").hidden = true;
      $("verdict").textContent = "這次沒有測成";
      $("detail").textContent = e.message;
    }
    showTable();
    $("moving").hidden = true;
    $("setup").hidden = $("results").hidden = false;
    $("results").scrollIntoView({ block: "start" });
    setBusy(false);
    showStatus();
    unsent.add(entry);
    shareLog().catch((e) => console.error(e));
  }

  /** 請對方開始發聲，等它準備好 */
  async function callPeer(seconds, report) {
    const [to] = peers.keys();
    const id = crypto.randomUUID().slice(0, 8);
    const ready = reply("ready", id, REPLY_MS);
    await tell(to, { kind: "go", id, seconds, report });
    if (!(await ready)) throw new Error("另一支沒有回應。請確認它的網頁開在最上層，剛測完要等幾秒。");
    return id;
  }

  async function trial(facing, entry) {
    if (!motion.working) throw new Error(noMotion());
    const own = $("own").checked;
    const id = await callPeer(TRIAL_S, own);
    const reported = own ? reply("report", id, 1000 * TRIAL_S + REPLY_MS) : null;
    if (own) audio.play(makeTones(audio.rate, TONES.mover, TRIAL_S));
    $("status").textContent = "看著畫面，往前推、停住，再拉回來、停住。";
    const { start, samples } = await record(TRIAL_S, showCue);
    cue("計算中");
    await sleep(30); // 讓畫面先更新

    const moved = motion.since(start, TRIAL_S);
    if (moved.length < 10 * TRIAL_S) throw new Error(noMotion());
    const moves = forwardMotion(moved);
    const heard = approachSpeed(samples, audio.rate, TONES.still);
    const mine = compareMotion(moves, heard);
    const answer = await reported;
    let theirs;
    if (answer) {
      // 訊息要時間傳送，所以兩支開始錄音的時間差比較多
      theirs = { ...compareMotion(moves, unpackApproach(answer.speed, answer.weight), [-0.5, 0.4]), snr: answer.snr, level: answer.level, peak: answer.peak };
    }
    // 先用自己聽到的，分不出來時才用對方聽到的
    const by = !mine.side && theirs?.side ? "theirs" : "mine";
    const { side, why } = by === "mine" ? mine : theirs;
    const brief = (r) =>
      r && { side: r.side, why: r.why, match: round(r.match), slope: round(r.slope), lag: r.lag, clear: round(r.clear), snr: r.snr, level: r.level, peak: r.peak };
    save(entry, {
      side,
      by,
      meters: Number($("meters").value),
      own,
      mine: brief({ ...mine, snr: heard.snr, level: heard.level, peak: peakOf(samples) }),
      theirs: brief(theirs),
      move: round(mine.move),
      flat: round(moves.flat),
      sign: moves.sign,
      sensor: `${Math.round(moved.length / TRIAL_S)} Hz${moved[0].own ? "" : " raw"}`,
      beam: beam(heard, mine.front, mine.why ? 0.12 : mine.lag),
      front: packSpeed(mine.front),
      right: packSpeed(mine.right),
      heard: packSpeed(mine.heard),
      heardTheirs: theirs && packSpeed(theirs.heard),
    });

    const right = side === facing;
    $("verdict").textContent = side ? `判斷：另一支在${SIDES[side]}` : "分不出前後";
    $("detail").textContent = !side ? WHY[why] : right ? "和實際相符。" : `和實際不符，實際在${SIDES[facing]}。`;
    drawChart(mine.front, by === "mine" ? mine.heard : theirs.heard, by === "mine" ? mine.lag : theirs.lag);
  }

  /** 不動，比較自己不發聲、小聲、大聲時，對方的聲音有多清楚 */
  async function compareOwn(entry) {
    await callPeer(3 * (COMPARE_S + 0.6), false);
    $("status").textContent = "請不要移動，也不要說話。";
    cue("不要動");
    const volumes = [0, SOFT, 1];
    const heard = [];
    for (const [k, volume] of volumes.entries()) {
      if (volume) {
        audio.play(makeTones(audio.rate, TONES.mover, COMPARE_S + 0.3).map((v) => v * volume));
        await sleep(1000 * audio.latency + 100);
      }
      const { samples } = await record(COMPARE_S, (t) => ($("progress").value = (k + t / COMPARE_S) / volumes.length));
      // 開頭另外看：剛發聲時常常會先滿一下，手機才把麥克風調小
      const steady = samples.slice(Math.round(0.5 * audio.rate));
      const { snr, level } = approachSpeed(steady, audio.rate, TONES.still);
      const self = approachSpeed(steady, audio.rate, TONES.mover).level; // 自己的聲音。大聲應該比小聲多 12 dB，少於這個就是被壓低了
      heard.push({ volume, snr, level, self, first: peakOf(samples), peak: peakOf(steady), full: round(steady.filter((v) => Math.abs(v) > 0.98).length / steady.length, 4) });
      await sleep(350); // 等這一段播完
    }
    save(entry, { meters: Number($("meters").value), heard });

    const [quiet, soft, loud] = heard.map(({ snr }) => Math.round(snr.reduce((a, b) => a + b, 0) / snr.length));
    $("plot").hidden = true;
    $("verdict").textContent = quiet < 10 ? "聽不清楚另一支，沒辦法比較" : quiet - loud >= 6 ? "自己發聲會蓋掉一些" : "自己發聲影響不大";
    $("detail").textContent =
      `另一支的聲音比雜音大：這支不發聲時 ${quiet} dB，小聲時 ${soft} dB，大聲時 ${loud} dB。` + (quiet < 10 ? "請調高音量或靠近一點再比。" : "");
  }

  // ---- 畫面 ----

  function cue(text, kind = "") {
    $("cue").textContent = text;
    $("cue").className = kind;
  }

  function showCue(t) {
    $("progress").value = t / TRIAL_S;
    const phase = Math.floor((t - READY_S) / PHASE_S);
    if (t < READY_S) return cue("準備");
    if (phase >= PHASES) return cue("停住");
    if ((t - READY_S) % PHASE_S > MOVE_S) return cue("停住");
    if (phase % 2) cue("拉回來", "pull");
    else cue("往前推", "push");
  }

  function setBusy(value) {
    busy = value;
    for (const id of ["front", "back", "compare"]) $(id).disabled = busy || !connected || peers.size !== 1;
  }

  function showStatus() {
    setBusy(busy);
    if (busy) return;
    $("results").hidden = !log.length; // 忙的時候可能收到了另一支的紀錄
    $("status").textContent = !connected
      ? "連線中…"
      : peers.size === 0
        ? "等另一支手機加入。按「邀請」顯示 QR code。"
        : peers.size > 1
          ? "有超過兩支在這裡，請關掉多的。"
          : "兩支都準備好了。";
  }

  /** 複製前就看得出紀錄裡有沒有少 */
  function showCount() {
    const pushes = log.filter((r) => r.facing);
    const failed = pushes.filter((r) => r.state !== "done").length;
    const compares = log.filter((r) => r.compare).length;
    $("count").textContent =
      `紀錄裡有推拉 ${pushes.length} 次${failed ? `（其中 ${failed} 次沒測成）` : ""}、比較 ${compares} 次。兩支手機的都會放在一起，從哪一支複製都可以。`;
  }

  function showTable() {
    const trials = log.filter((r) => r.facing && r.state === "done");
    $("table").hidden = !trials.length;
    $("rows").replaceChildren(
      ...Object.keys(SIDES).map((facing) => {
        const mine = trials.filter((r) => r.facing === facing);
        const right = mine.filter((r) => r.side === facing).length;
        const none = mine.filter((r) => !r.side).length;
        const row = document.createElement("tr");
        for (const text of [`在${SIDES[facing]}`, right, mine.length - right - none, none]) row.insertCell().textContent = text;
        return row;
      }),
    );
  }

  function drawChart(moved, heard, lag) {
    $("plot").hidden = false;
    const top = Math.max(0.5, ...moved.map(Math.abs), ...heard.map(Math.abs));
    const y = (v) => 65 - (58 * v) / top;
    const line = (values, shift, name) => {
      const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
      let d = "";
      for (let f = 0; f + shift < values.length; f += 2) {
        if (f + shift < 0) continue;
        d += `${d ? "L" : "M"}${((320 * f) / values.length).toFixed(1)} ${y(values[f + shift]).toFixed(1)}`;
      }
      path.setAttribute("d", d);
      path.setAttribute("class", name);
      return path;
    };
    const axis = document.createElementNS("http://www.w3.org/2000/svg", "line");
    for (const [k, v] of Object.entries({ x1: 0, x2: 320, y1: 65, y2: 65 })) axis.setAttribute(k, v);
    const label = (text, at) => {
      const node = document.createElementNS("http://www.w3.org/2000/svg", "text");
      node.setAttribute("y", at);
      node.textContent = text;
      return node;
    };
    const most = `每秒 ${top.toFixed(1)} 公尺`;
    $("chart").replaceChildren(
      axis,
      line(moved, 0, "moved"),
      line(heard, Math.round(lag * FRAME_RATE), "heard"),
      label(`往前／靠近，最上面是${most}`, 9),
      label("往後／遠離", 128),
    );
  }

  async function copyReport() {
    const [peer] = peers.values();
    const text = [
      `都卜勒測試 3 ${VERSION} ${new Date().toISOString()}`,
      "phone 是拿來推拉的那一支，facing 是實際方向，side 是判斷，mine 是推拉的一支聽到的，theirs 是另一支聽到的。match 是兩條線多像，slope 是往前 1 公尺靠近幾公尺，snr、level 是 4 個頻率的 dB，peak 是錄音最大值",
      "volume 是自己的音量，self 是錄到自己的 dB，first 是含開頭的最大值，full 是滿載的比例，failed 是沒測成的原因",
      "front、right 是手機的速度，heard 是靠近對方的速度，每秒 20 筆，兩個字一筆，36 進位，減 648 後是公分／秒",
      `頻率 ${JSON.stringify(TONES)}`,
      `本機 ${deviceInfo(audio)} | motion ${motion.working}`,
      `對方 ${peer?.info ?? "已離線"}`,
      ...log.map(({ key, ...r }) => JSON.stringify(r)),
    ].join("\n");
    $("report").value = text;
    $("report").hidden = false;
    let done = "已複製";
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      done = "無法自動複製，請從下面選取";
      $("report").select();
    }
    $("copy-report").textContent = done;
    setTimeout(() => ($("copy-report").textContent = "複製完整紀錄"), 2000);
  }
}

/** 上次留下的紀錄。只留同一個測試的，開新的測試就清空 */
function loadLog() {
  try {
    const saved = JSON.parse(localStorage.getItem("doppler-log"));
    return saved.code === code ? saved.log : [];
  } catch {
    return [];
  }
}

const phoneName = () => navigator.userAgent.match(/iPhone|iPad|Android|Windows|Mac/)?.[0] ?? "其他";

/** 收不到動作感應器時，要怎麼辦 */
function noMotion() {
  const how = navigator.brave
    ? "Brave 預設會擋住。請改用 Chrome 重新開這個網址，或到 Brave 的「設定 → 網站設定 → 動作感應器」開啟，再重新整理。"
    : globalThis.DeviceMotionEvent?.requestPermission
      ? "請重新整理，按開始後允許「動作與方向」。"
      : "請確認這是手機，並到瀏覽器的「設定 → 網站設定 → 動作感應器」開啟，再重新整理。";
  return `收不到這支的動作感應器，不能推拉。${how}`;
}

function deviceInfo(audio) {
  const s = audio.track.getSettings();
  const flags = `ec=${s.echoCancellation} ns=${s.noiseSuppression} agc=${s.autoGainControl}`;
  const latency = Math.round((audio.ctx.outputLatency || 0) * 1000);
  return `${navigator.userAgent}${navigator.brave ? " Brave" : ""} | ${audio.rate} Hz | ${flags} | out ${latency} ms`;
}
