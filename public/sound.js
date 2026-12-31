// 聲音測距的測試頁。借用房間的連線和加密，但用自己的房間，不影響找人的功能。
import { Connection } from "./connection.js";
import { setupInvite } from "./invite.js";
import { newRoomCode, ROOM_CODE } from "./protocol.js";
import { chirps, CODE_BYTES, coded, distance, makeTrain, measureGap, median } from "./ranging.js";
import { deriveCode, isRoomKey, newRoomKey, SecureRoom } from "./secure.js";
import { Compass, ScreenAwake } from "./sensors.js";
import { SoundAudio } from "./sound-audio.js";
import { VERSION } from "./version.js";

const ROUNDS = 6; // 固定音和隨機音輪流，各 3 次
const REPLY_MS = 4000;
const MAX_METERS = 60;

const $ = (id) => document.getElementById(id);
$("version").textContent = `版本 ${VERSION}`;
addEventListener("hashchange", () => location.reload());

// 連結是 /sound#<房間代碼>.<金鑰>
let [code, roomKey] = location.hash.slice(1).split(".");
const joined = Boolean(location.hash); // 掃 QR code 進來的，或重新整理
if (!joined) {
  code = newRoomCode();
  roomKey = newRoomKey();
}

if (!globalThis.crypto?.subtle || !navigator.mediaDevices || !globalThis.AudioWorkletNode) {
  showProblem("這個瀏覽器不能測", "需要用 HTTPS 開啟，而且瀏覽器要支援麥克風。請換用 Chrome 或 Safari 試試。");
} else if (!ROOM_CODE.test(code) || !isRoomKey(roomKey)) {
  showProblem("連結不完整", "請重新掃描另一台裝置上的 QR code。");
} else {
  history.replaceState(null, "", `/sound#${code}.${roomKey}`);
  $("intro").hidden = false;
  $("start").onclick = start;
}

function showProblem(title, text) {
  for (const id of ["intro", "lab"]) $(id).hidden = true;
  $("problem").hidden = false;
  $("problem-title").textContent = title;
  $("problem-text").textContent = text;
}

const compass = new Compass(showCompass);

/** 手機上緣朝向哪裡，0 是北。沒有指南針或被瀏覽器擋住時是 null */
const heading = () => (compass.heading === null ? null : Math.round(compass.heading) % 360);

function showCompass() {
  $("compass").textContent =
    heading() === null ? "沒有指南針資料，這台不會記錄方向。" : `會一併記錄指南針方向，現在是 ${heading()}°。`;
}

async function start() {
  $("start").disabled = true;
  $("intro-error").hidden = true;
  const audio = new SoundAudio();
  // iPhone 規定要在點擊的當下詢問
  compass.start();
  try {
    await audio.open();
  } catch (e) {
    audio.ctx?.close();
    $("start").disabled = false;
    $("intro-error").hidden = false;
    $("intro-error").textContent =
      e.name === "NotAllowedError"
        ? "沒有麥克風權限。請在瀏覽器的網站設定允許麥克風，再按一次。"
        : `麥克風打不開（${e.name}：${e.message}）`;
    return;
  }
  $("intro").hidden = true;
  $("lab").hidden = false;
  showCompass();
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
  const waiting = new Map(); // 正在等的回覆
  const log = [];
  let connected = false;
  let busy = false;
  let listening = null; // 對方發起的那一輪

  const awake = new ScreenAwake();
  awake.acquire();
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    awake.acquire();
    audio.resume();
    connection.check();
  });

  setupInvite("/sound", `${code}.${roomKey}`, "聲音測距測試");
  for (const b of document.querySelectorAll(".preset")) b.onclick = () => ($("actual").value = b.textContent);
  $("measure").onsubmit = (e) => {
    e.preventDefault();
    measure(Number($("actual").value));
  };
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
        { replaced: "這台裝置在另一個分頁開了同一個測試。", full: "人數已滿。" }[reason] ?? "網頁有新版本，請重新整理。",
      );
    },
  });
  let queue = Promise.resolve();
  showStatus();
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
      handle(msg.from, body);
      return;
    }
    if (peers.size) $("invite").close();
    if (!busy) showStatus();
  }

  async function updatePeer(p) {
    const state = p.online && (await room.openState(p.data, p.id));
    if (!state) return peers.delete(p.id);
    peers.set(p.id, { info: String(state.info ?? "").slice(0, 400), seq: peers.get(p.id)?.seq ?? 0 });
  }

  async function tell(to, body) {
    connection.send({ t: "send", to, data: await room.sealMessage(body, to) });
  }

  function reply(kind, id) {
    return new Promise((ok, no) => {
      const timer = setTimeout(() => {
        waiting.delete(kind + id);
        no(new Error("no-reply"));
      }, REPLY_MS);
      waiting.set(kind + id, (body) => {
        clearTimeout(timer);
        waiting.delete(kind + id);
        ok(body);
      });
    });
  }

  function handle(from, body) {
    if (body.kind === "listen") listen(from, body);
    else if (body.kind === "turn") answer(from, body);
    else if (body.kind === "result") {
      if (body.id !== listening?.id) return;
      record(cleanResult(body.result));
      if (body.last) finish();
    } else waiting.get(body.kind + body.id)?.(body);
  }

  // ---- 量測：按下按鈕的一台 ----

  async function measure(actual) {
    const [to] = peers.keys();
    if (busy || !to) return;
    setBusy(true);
    for (let i = 0; i < ROUNDS; i++) {
      $("status").textContent = `量測中，第 ${i + 1} 次，共 ${ROUNDS} 次。請保持安靜，不要移動。`;
      const id = newRoomKey();
      const random = i % 2 === 1;
      const result = { actual, random, ...(await oneRound(to, id, random)) };
      record(result);
      await tell(to, { kind: "result", id, result, last: i === ROUNDS - 1 || result.error === "no-reply" });
      if (result.error === "no-reply") break;
    }
    finish();
  }

  async function oneRound(to, id, random) {
    try {
      const from = audio.now;
      const [own, other] = await signals(id, random);
      const ready = reply("listening", id);
      await tell(to, { kind: "listen", id, random });
      await ready;
      await audio.play(makeTrain(audio.rate, own));
      const heard = reply("heard", id);
      await tell(to, { kind: "turn", id });
      const theirs = cleanGap((await heard).mine);
      const mine = summary(audio, measureGap(audio.since(from), audio.rate, own, other, true));
      const error = (mine.error && `first-${mine.error}`) ?? (theirs.error && `second-${theirs.error}`);
      if (error) return { error, mine, theirs };
      const meters = distance(mine.gap, theirs.gap);
      if (meters < -0.5 || meters > MAX_METERS) return { error: "range", mine, theirs };
      return { meters: Math.round(meters * 1000) / 1000, mine, theirs };
    } catch (e) {
      if (e.message !== "no-reply") console.error(e);
      return { error: e.message === "no-reply" ? "no-reply" : String(e) };
    }
  }

  // ---- 量測：另一台 ----

  async function listen(from, { id, random }) {
    if (busy && !listening) return; // 自己正在發起量測
    setBusy(true);
    $("status").textContent = "量測中。請保持安靜，不要移動。";
    listening = { id, from: audio.now, signals: signals(id, random === true) };
    clearTimeout(listen.timer);
    listen.timer = setTimeout(finish, 4 * REPLY_MS); // 對方中途離開時恢復
    await listening.signals;
    await tell(from, { kind: "listening", id });
  }

  async function answer(from, { id }) {
    const round = listening;
    if (round?.id !== id || round.answered) return;
    round.answered = true;
    const [first, second] = await round.signals;
    await audio.play(makeTrain(audio.rate, second));
    const mine = summary(audio, measureGap(audio.since(round.from), audio.rate, second, first, false));
    await tell(from, { kind: "heard", id, mine });
  }

  /** 這一輪先發聲和後發聲的信號。隨機音由房間金鑰和這一輪的編號算出，每次都不同 */
  async function signals(id, random) {
    if (!random) return [chirps(true), chirps(false)];
    const code = (order) => deriveCode(roomKey, `find-room sound|${id}|${order}`, CODE_BYTES);
    return [coded(await code("first")), coded(await code("second"))];
  }

  // ---- 畫面 ----

  function setBusy(value) {
    busy = value;
    $("go").disabled = busy || !connected || peers.size !== 1;
  }

  function finish() {
    clearTimeout(listen.timer);
    listening = null;
    setBusy(false);
    showStatus();
  }

  function showStatus() {
    setBusy(busy);
    const last = log.at(-1);
    $("status").textContent = !connected
      ? "連線中…"
      : peers.size === 0
        ? "等另一台裝置加入。按「邀請」顯示 QR code。"
        : peers.size > 1
          ? "有超過兩台裝置在這裡，請關掉多的。"
          : last?.error
            ? `上一次沒有量到：${explain(last)}`
            : "兩台都準備好了。";
  }

  function record(result) {
    log.push(result);
    $("results").hidden = false;
    $("rows").replaceChildren(
      ...[...new Set(log.map((r) => r.actual))]
        .sort((a, b) => a - b)
        .map((actual) => {
          const row = document.createElement("tr");
          const head = document.createElement("td");
          head.textContent = `${actual} m`;
          row.append(head, ...[false, true].map((random) => cell(log.filter((r) => r.actual === actual && r.random === random))));
          return row;
        }),
    );
  }

  function cell(rounds) {
    const td = document.createElement("td");
    const got = rounds.filter((r) => !r.error).map((r) => r.meters);
    const big = document.createElement("b");
    big.textContent = got.length ? median(got).toFixed(2) : "–";
    const small = document.createElement("small");
    small.textContent = rounds.map((r) => (r.error ? "✕" : r.meters.toFixed(2))).join("、");
    td.append(big, small);
    return td;
  }

  async function copyReport() {
    const [peer] = peers.values();
    const text = [
      `聲音測距 ${VERSION} ${new Date().toISOString()}`,
      "mine 是發起量測的一台，theirs 是另一台。own／other 是收到自己／對方的聲音，level 是音量 dB，heading 是指南針角度",
      `本機 ${deviceInfo(audio)}`,
      `對方 ${peer?.info ?? "已離線"}`,
      ...log.map((r) => JSON.stringify(r)),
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

function explain({ error, theirs, mine }) {
  if (error === "no-reply") return "另一台沒有回應。請確認它的網頁開在最上層。";
  if (error === "range") return "算出來的距離不合理。";
  if (mine?.working === false || theirs?.working === false) return "其中一台的麥克風或聲音被系統暫停了，請重新整理。";
  if (error.endsWith("-broken")) return "聲音不連續，可能是錄音中斷，或旁邊有別的聲音。請再量一次。";
  if (error.endsWith("-own")) return "其中一台錄不到自己的聲音。請調高音量，或換瀏覽器試試。";
  if (error.endsWith("-other")) return "錄不到另一台的聲音。請調高音量或靠近一點。";
  return error;
}

/** 一台量到的結果，連同方向、音量和判斷原因要用的數字 */
function summary(audio, { gap, error, own, other }) {
  const brief = (t) => t && { level: t.level, snr: t.snr, agree: t.agree };
  return { gap, error, own: brief(own), other: brief(other), heading: heading(), rate: audio.rate, working: audio.working };
}

/** 對方送來的內容格式不對時，當作沒量到 */
function cleanGap(raw) {
  const ok = raw && typeof raw === "object" && (raw.error || Number.isFinite(raw.gap));
  return ok ? raw : { error: "own" };
}

function cleanResult(raw) {
  const error = raw?.error ? String(raw.error) : Number.isFinite(raw?.meters) ? undefined : "range";
  return { ...raw, error, actual: Number(raw?.actual) || 0, random: raw?.random === true };
}

function deviceInfo(audio) {
  const s = audio.track.getSettings();
  const flags = `ec=${s.echoCancellation} ns=${s.noiseSuppression} agc=${s.autoGainControl}`;
  const latency = Math.round((audio.ctx.outputLatency || 0) * 1000);
  return `${navigator.userAgent}${navigator.brave ? " Brave" : ""} | ${audio.rate} Hz | ${flags} | out ${latency} ms`;
}
