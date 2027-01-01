import { Beacon } from "./beacon.js";
import { Connection } from "./connection.js";
import { FindByCamera } from "./find-by-camera.js";
import { FindBySound } from "./find-by-sound.js";
import { addDirection, addSound, describeAge, describeDirection, describeDistance, formatMeters, FRESH_MS, POOR_ACC, relate } from "./geo.js";
import { setupInvite } from "./invite.js";
import { cleanState, newRoomCode, ROOM_CODE } from "./protocol.js";
import { prompting } from "./prompting.js";
import { drawRadar } from "./radar.js";
import { isRoomKey, newRoomKey, SecureRoom } from "./secure.js";
import { Compass, Locator, ScreenAwake } from "./sensors.js";
import { StopPrompt } from "./stop-prompt.js";
import { VERSION } from "./version.js";

const SEND_EVERY_MS = 2000;
const CALL_AGAIN_MIN_MS = 2000; // 防止有人連續呼叫，讓螢幕閃得太快
const FORGET_MS = 30 * 60_000;
const CALL_WAIT_MS = 6000;
const LEAVE_WAIT_MS = 5000;
const PROMPT_MS = 30_000; // 跳出權限詢問時，最多等多久才當作切走
const SOUND_METERS = 15; // 聲音量得到的距離。GPS 算起來可能在這個範圍內，才顯示聲音的按鈕
// 兩邊都是網頁時不用聲音：只有一支麥克風，方向不夠準。改成 true 就恢復成網頁之間也能用
const SOUND_BETWEEN_WEB = false;
const soundWith = (peer) => SOUND_BETWEEN_WEB || peer.app;
// 對方是 app 時，網頁只發聲、不開麥克風，由 app 用兩支麥克風測方向。改成 false 就恢復成兩邊輪流發聲測距離
const APP_LISTENS = true;
const canSound = APP_LISTENS ? FindBySound.canCall : FindBySound.supported;
const CALL_AGAIN_MS = 2200; // 對方會忽略 2 秒內的重複呼叫
const WATCHED_MS = 8000; // 鏡頭每 3 秒對時一次，這麼久沒有就當作沒在看了
const CALL_RENEW_MS = 12_000; // 用鏡頭找的時候，對方 30 秒會自動停，所以要一直續
const COLORS = ["#c2410c", "#1d4ed8", "#7e22ce", "#0f766e", "#be185d", "#a16207", "#4d7c0f", "#475569"];

const $ = (id) => document.getElementById(id);
const showCode = (code) => `${code.slice(0, 4)}-${code.slice(4)}`.toUpperCase();

const code = location.pathname.match(/^\/r\/([^/]+)\/?$/)?.[1]?.toLowerCase();
const roomKey = location.hash.slice(1);
// 同一頁貼上另一個房間的連結時，瀏覽器只會換掉 #，要自己重新載入
addEventListener("hashchange", () => location.reload());

$("version").textContent = `版本 ${VERSION}`;

if (!globalThis.crypto?.subtle) showProblem("需要 HTTPS", "這個網址不是 HTTPS，瀏覽器不會提供定位，也無法加密。請改用 https:// 開頭的網址。");
else if (code === undefined) startHome();
else if (!ROOM_CODE.test(code)) showProblem("連結不正確", "房間代碼有誤，請向房間裡的人重新要一次連結或 QR code。");
else if (!isRoomKey(roomKey)) {
  showProblem("連結少了金鑰", "房間內容有加密，金鑰在邀請連結 # 後面的那一段。請向房間裡的人要完整的連結，或掃描 QR code。");
} else startJoin();

function showProblem(title, text) {
  $("problem").hidden = false;
  $("problem-title").textContent = title;
  $("problem-text").textContent = text;
}

// ---- 首頁 ----

function startHome() {
  $("home").hidden = false;
  $("create").onclick = () => location.assign(`/r/${newRoomCode()}#${newRoomKey()}`);
  $("link-form").onsubmit = (e) => {
    e.preventDefault();
    // 從聊天軟體複製時，前後可能夾著別的字
    const [, path, key] = $("link").value.match(/(\/r\/[^\s/?#]+)[^\s#]*#([\w-]+)/) ?? [];
    if (key && isRoomKey(key)) location.assign(`${path}#${key}`);
    else $("link-error").hidden = false;
  };
}

// ---- 加入 ----

function startJoin() {
  // 拿掉只給 LINE 看的參數，留著金鑰才能重新整理
  history.replaceState(null, "", `/r/${code}#${roomKey}`);
  const opening = SecureRoom.open(code, roomKey, deviceKey());
  document.title = `房間 ${showCode(code)}`;
  for (const el of document.querySelectorAll(".room-code")) el.textContent = showCode(code);
  const closed = sessionStorage.getItem("closed");
  sessionStorage.removeItem("closed");
  if (closed) {
    $("closed").hidden = false;
    $("closed").textContent =
      closed === "left"
        ? "已關閉位置分享，房間裡的人看不到你了。想再分享時，從這裡重新進入。"
        : "已停止分享，但沒有連上網路。房間裡的人可能還看得到你先前的位置，最多 30 分鐘。";
  }
  $("join").hidden = false;
  $("name").value = localStorage.getItem("name") ?? "";
  $("join-form").onsubmit = (e) => {
    e.preventDefault();
    const name = $("name").value.trim();
    if (!name) return $("name").focus();
    localStorage.setItem("name", name);
    $("join").hidden = true;
    $("room").hidden = false;
    startRoom(name, opening);
  };
}

/** 這支手機的密鑰，重新整理後仍是同一個人 */
function deviceKey() {
  let key = localStorage.getItem("key");
  if (!key) {
    key = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
    localStorage.setItem("key", key);
  }
  return key;
}

// ---- 房間 ----

/** opening：正在準備金鑰的 SecureRoom */
function startRoom(name, opening) {
  let room;
  const peers = new Map();
  const locked = new Set(); // 解不開的人：用了不同的金鑰
  const startedAt = Date.now();
  let selected = null;
  let connected = false;
  let fatal = null;
  let sentFixAt = 0;
  let sentAt = 0;
  let connection;
  let paused = false; // 關了螢幕或切到別的 App，到使用者按「繼續」為止都不分享
  let company = false; // 房間裡有過別人。還沒有人來過就不用問要不要關閉
  let leaving = false;
  let calledAt = 0; // 上次被別人叫是什麼時候
  let watchedAt = 0; // 上次有鏡頭來對時是什麼時候
  let call = null; // 我最近請誰發光：{ id, at, answered }

  // 指南針要最先呼叫：iPhone 只接受點擊當下的請求
  const compass = new Compass(scheduleRender);
  compass.start();
  const locator = new Locator(() => {
    sendPosition();
    scheduleRender();
  });
  const beacon = new Beacon((active) => {
    // 剛按停止時，可能還有一則續發的呼叫在路上，不要又閃起來
    if (!active) calledAt = Date.now();
    sendState();
  });
  beacon.prepare();
  const camera = new FindByCamera({
    again: () => callPeer(camera.id),
    tick: (t) => sendMessage(camera.id, { kind: "tick", t }),
    closed: cameraClosed,
  });
  const bySound = new FindBySound({ compass, roomKey, send: sendMessage, quiet: () => beacon.stop(), onChange: scheduleRender, ultra: localStorage.getItem("ultra") !== "off" });
  bySound.prepare();
  const awake = new ScreenAwake();
  awake.acquire().then(scheduleRender);
  opening.then((opened) => {
    room = opened;
    if (!leaving) connect();
  });

  function connect() {
    fatal = null;
    const scheme = location.protocol === "https:" ? "wss" : "ws";
    connection = new Connection(`${scheme}://${location.host}/ws/${code}`, {
      async open() {
        connection.send({ t: "join", v: 2, key: room.memberKey, data: await room.sealState(myState()) });
      },
      message: (msg) => inOrder(() => receive(msg)),
      down() {
        connected = false;
        scheduleRender();
      },
      fatal(reason) {
        connected = false;
        fatal = reason;
        scheduleRender();
      },
    });
  }

  // 加解密都是非同步的，排隊執行才不會前後顛倒
  let queue = Promise.resolve();
  function inOrder(job) {
    queue = queue.then(job).catch((e) => console.error(e));
  }

  async function receive(msg) {
    if (msg.t === "welcome") {
      connected = true;
      // 要離開時剛好斷線，重新連上後才離開得了
      if (leaving) return connection.send({ t: "leave" });
      // 伺服器不認得的人，保留最後位置但標為斷線
      for (const p of peers.values()) p.online = false;
      locked.clear();
      for (const p of msg.peers) await upsert(p);
      // 加入期間狀態可能變了，再送一次
      sendState();
    } else if (msg.t === "peer") {
      await upsert(msg.peer);
      if (call?.id === msg.peer.id && peers.get(call.id)?.beacon) call.answered = true;
    } else if (msg.t === "msg") {
      await receiveMessage(msg);
    } else if (msg.t === "gone") {
      peers.delete(msg.id);
      bySound.lost(msg.id);
      locked.delete(msg.id);
      if (selected === msg.id) selected = null;
    }
    scheduleRender();
  }

  async function receiveMessage({ from, data }) {
    const sender = peers.get(from);
    const msg = sender && (await room.openMessage(data, from));
    if (!msg || !(msg.seq > (sender.msgSeq ?? 0))) return;
    sender.msgSeq = msg.seq;
    // 還沒決定要不要繼續分享時，也不發聲讓人找到，和關著螢幕時一樣不回應
    if (paused && msg.kind === "sound-ask") return;
    // 對方的鏡頭要知道節奏走到哪。原樣送回 t，對方就能算出來回花了多久
    if (msg.kind === "tick") {
      if (!beacon.active || !Number.isFinite(msg.t)) return;
      watchedAt = Date.now();
      return sendMessage(from, { kind: "tock", t: msg.t, passed: beacon.passed });
    }
    if (msg.kind === "tock") {
      if (from === camera.id) camera.tock(msg);
      return;
    }
    // 有人正用鏡頭看著這支手機閃。app 自動要求發聲會把閃光停掉，先不要
    if (msg.kind === "sound-ask" && msg.auto === true && beacon.active && Date.now() - watchedAt < WATCHED_MS) {
      return sendMessage(from, { kind: "sound-no", id: String(msg.id), why: "busy" });
    }
    // 已經走到附近，改用看的
    if (msg.kind === "call") bySound.rest();
    // 用聲音找的時候不發光發聲，兩種聲音會互相干擾
    if (msg.kind === "sound-ask" && !soundWith(sender)) {
      sendMessage(from, { kind: "sound-no", id: String(msg.id), why: "web" });
    } else if (bySound.active || String(msg.kind).startsWith("sound-")) {
      bySound.receive(from, sender.name, msg);
    } else if (msg.kind === "hush") {
      if (beacon.active === "called") beacon.stop();
    } else if (msg.kind === "call") {
      // 螢幕關著時亮了也沒人看到，讓對方知道沒有回應比較好
      const now = Date.now();
      // 正在用鏡頭找人時也不亮，會蓋住畫面，也會搶走鏡頭
      if (paused || document.visibilityState !== "visible" || camera.id || now - calledAt < CALL_AGAIN_MIN_MS) return;
      calledAt = now;
      beacon.start(`${sender.name}在找你`, "called");
    }
  }

  async function upsert({ id, online, data, age }) {
    const old = peers.get(id);
    const opened = await room.openState(data, id);
    if (!opened) {
      if (online) locked.add(id);
      else locked.delete(id);
      // 本來看得到的人不會突然換金鑰，保留最後位置但不再當成在線
      if (old) old.online = false;
      return;
    }
    locked.delete(id);
    company = true;
    const state = cleanState(opened);
    if (old && state.seq < old.seq) return; // 舊訊息重播
    const now = Date.now();
    peers.set(id, {
      ...old,
      ...state,
      id,
      online,
      beacon: online && state.beacon,
      color: old?.color ?? freeColor(),
      // 總共多舊：送出時已經多舊，加上在伺服器放了多久
      pos: state.pos ? { ...state.pos, at: now - state.pos.age - age } : (old?.pos ?? null),
      seenAt: now,
    });
  }

  function freeColor() {
    const used = [...peers.values()].map((p) => p.color);
    return COLORS.find((c) => !used.includes(c)) ?? COLORS[peers.size % COLORS.length];
  }

  function myState() {
    const { fix } = locator;
    const now = Date.now();
    sentFixAt = fix?.at ?? 0;
    sentAt = now;
    return {
      name,
      away: paused,
      beacon: beacon.active,
      flashCode: true,
      steady: matchMedia("(prefers-reduced-motion: reduce)").matches,
      soundOk: canSound,
      pos: fix && { lat: fix.lat, lng: fix.lng, acc: fix.acc, age: Math.max(0, now - fix.at) },
    };
  }

  /** 名字、位置、是否離開畫面、是否在發光，整包加密後送出 */
  function sendState() {
    if (!connected) return;
    const sealing = room.sealState(myState());
    outOrder(async () => connection.send({ t: "state", data: await sealing }));
  }

  let outbox = Promise.resolve();
  function outOrder(job) {
    outbox = outbox.then(job).catch((e) => console.error(e));
  }

  function sendMessage(to, body) {
    if (!connected) return false;
    const sealing = room.sealMessage(body, to);
    outOrder(async () => connection.send({ t: "send", to, data: await sealing }));
    return true;
  }

  function sendPosition() {
    const { fix } = locator;
    if (!paused && fix && fix.at !== sentFixAt && Date.now() - sentAt >= SEND_EVERY_MS) sendState();
  }

  const ticker = setInterval(() => {
    const now = Date.now();
    if (!paused) locator.tick(now);
    sendPosition();
    if (camera.id && peers.get(camera.id)?.beacon && now - (call?.at ?? 0) > CALL_RENEW_MS) callPeer(camera.id);
    for (const [id, p] of peers) {
      // 暫停很久的人，最後的位置已經沒有用處，不再顯示
      if (p.away && p.pos && now - p.pos.at > FORGET_MS) p.pos = null;
      if (p.online || now - Math.max(p.pos?.at ?? 0, p.seenAt) < FORGET_MS) continue;
      peers.delete(id);
      if (selected === id) selected = null;
    }
    scheduleRender();
  }, 1000);

  let hiddenAt = 0;
  let waiting;
  document.addEventListener("visibilitychange", () => {
    clearTimeout(waiting);
    if (fatal || leaving) return;
    if (document.visibilityState !== "visible") {
      // 有些手機跳出權限詢問時，網頁也會變成看不到。這不是切走，先等一下
      if (paused || !prompting()) return pause();
      hiddenAt = Date.now();
      waiting = setTimeout(pause, PROMPT_MS);
      return;
    }
    // 看不到的期間計時器可能停住，回來時補算
    if (!paused && hiddenAt && Date.now() - hiddenAt > PROMPT_MS) pause();
    hiddenAt = 0;
    // 重新打開：立刻重連，看得到別人；自己的位置要等使用者決定
    connection?.check();
    if (paused && company) prompt.ask();
    else resume();
    scheduleRender();
  });

  /** 網頁分不出關螢幕和切到別的 App，所以都停止分享。別人仍看得到最後的位置 */
  function pause() {
    paused = true;
    locator.stop();
    camera.close();
    beacon.stop();
    bySound.stop(); // 瀏覽器會暫停錄音，量不到了
    sendState();
  }

  function resume() {
    paused = false;
    beacon.prepare();
    locator.restart();
    awake.acquire().then(scheduleRender);
    sendState();
    scheduleRender();
  }

  /** 使用者自己按了要在這裡用，就不再停在暫停 */
  function reconnect() {
    resume();
    connect();
  }

  const prompt = new StopPrompt({
    resume,
    async stop() {
      sessionStorage.setItem("closed", (await quit()) ? "left" : "unsure");
      // 回到這個房間的進入畫面，按錯了還能馬上回來
      location.reload();
    },
  });

  /** 離開房間。true：伺服器已經移除我的位置 */
  async function quit() {
    leaving = true;
    clearInterval(ticker);
    camera.close();
    beacon.stop();
    bySound.stop();
    locator.stop();
    compass.stop();
    awake.release();
    return !connection || fatal ? true : connection.leave(LEAVE_WAIT_MS);
  }

  $("leave").onclick = async () => {
    $("leave").disabled = true;
    await quit();
    location.assign("/");
  };

  setupInvite(`/r/${code}`, roomKey, `加入房間 ${showCode(code)}`);

  $("here").onclick = () => beacon.start(`${name}在這裡`, "self");
  $("call").onclick = () => {
    const { id } = $("call").dataset;
    if (peers.get(id)?.beacon === "called") return sendMessage(id, { kind: "hush" });
    callPeer(id);
  };
  $("by-camera").onclick = () => {
    const p = peers.get($("by-camera").dataset.id);
    if (!p) return;
    beacon.stop();
    camera.open(p.id, p.name);
    callPeer(p.id);
  };

  function callPeer(id) {
    if (sendMessage(id, { kind: "call" })) call = { id, at: Date.now(), answered: Boolean(peers.get(id)?.beacon) };
    scheduleRender();
  }

  /** 不找了，就讓對方的手機也停下來。對方自己開的不要動 */
  function cameraClosed(id) {
    if (peers.get(id)?.beacon === "called") sendMessage(id, { kind: "hush" });
    scheduleRender();
  }

  $("by-sound").onclick = () => {
    const p = peers.get($("by-sound").dataset.id);
    if (p) bySound.toggle(p.id, p.name, APP_LISTENS && p.app);
  };
  $("sound-log").onclick = async () => {
    const lines = [`用聲音找 ${VERSION} ${navigator.userAgent}`, ...bySound.log.map((r) => JSON.stringify(r))];
    let done = "已複製";
    try {
      await navigator.clipboard.writeText(lines.join("\n"));
    } catch {
      done = "瀏覽器不允許複製";
    }
    $("sound-log").textContent = done;
    setTimeout(() => ($("sound-log").textContent = "複製聲音紀錄（回報問題用）"), 2000);
  };

  // 預設開著，關掉會記住
  $("ultra-box").hidden = !canSound;
  $("ultra").checked = bySound.ultra;
  const explainUltra = () => {
    $("ultra-note").textContent = !bySound.ultra
      ? "已關閉。對方的 app 要用聲音找你時，會改用聽得到的聲音，每次都先問你。"
      : bySound.canUltra
        ? "用 app 的人走到你附近約 50 公尺時，這支手機會自動發聲，讓他找到你。多數大人幾乎聽不到，有些年輕人和寵物聽得到。"
        : "這支手機現在發不出高頻，可能是接著藍牙耳機。對方要用聲音找你時，會改用聽得到的聲音，每次都先問你。";
  };
  $("ultra").onchange = () => {
    bySound.ultra = $("ultra").checked;
    localStorage.setItem("ultra", bySound.ultra ? "on" : "off");
    explainUltra();
    scheduleRender();
  };
  explainUltra();

  // ---- 畫面 ----

  function pick(id) {
    selected = selected === id ? null : id;
    scheduleRender();
  }

  let queued = false;
  function scheduleRender() {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      render();
    });
  }

  function render() {
    const now = Date.now();
    const { fix } = locator;
    const { heading } = compass;
    const items = [...peers.values()].map((p) => {
      const gps = fix && p.pos ? relate(fix, p.pos, now) : null;
      const sound = bySound.view(p.id, now);
      const heard = sound !== null && sound.meters !== null;
      const rel = addDirection(addSound(gps, sound, heading), bySound.direction(p.id, now));
      return {
        ...p,
        letter: [...p.name][0],
        gps,
        sound,
        rel,
        stale: !heard && (!p.pos || now - p.pos.at >= FRESH_MS),
      };
    });
    items.sort((a, b) => (a.rel?.dist ?? Infinity) - (b.rel?.dist ?? Infinity));
    // 只有一個人時不用選
    const target = items.length === 1 ? items[0] : items.find((i) => i.id === selected);
    for (const i of items) i.selected = i === target;

    $("count").textContent = `${1 + items.filter((i) => i.online).length} 人在線`;
    renderNotices(now);
    renderTarget(target, items.length, heading, now);
    drawRadar(items.filter((i) => i.rel), heading, pick);
    renderPeople(items, heading, now);
    if (camera.id) renderCamera(now);
  }

  function renderCamera(now) {
    const p = peers.get(camera.id);
    const waiting = !call?.answered && now - (call?.at ?? 0) < CALL_WAIT_MS;
    camera.update({
      flashing: Boolean(p?.beacon),
      steady: Boolean(p?.steady),
      waiting,
      reachable: connected && Boolean(p?.online) && !p.away,
      // 房間裡還有別人也在發光。沒有對時就分不出是誰
      others: [...peers.values()].some((o) => o.id !== camera.id && o.beacon),
    });
  }

  function status(p, now, withAcc = p.pos?.acc > POOR_ACC) {
    let age = p.pos ? describeAge(now - p.pos.at) : "還沒有位置";
    if (p.pos && withAcc) age += `，定位誤差 ${formatMeters(p.pos.acc)}`;
    if (p.beacon) return `正在發光發聲，${age}`;
    if (!p.online) return `已斷線，${age}`;
    if (p.away) return p.pos ? `已暫停分享，${age}` : "已暫停分享";
    return age;
  }

  function renderTarget(p, total, heading, now) {
    let top, main, detail;
    if (!p) {
      top = total ? "點一個人，看怎麼走過去" : "房間裡還沒有其他人";
      main = "";
      detail = total ? "" : "按「邀請」，讓朋友掃 QR code 進來";
    } else {
      top = p.rel ? `${p.name}，${describeDirection(p.rel, heading)}` : p.name;
      main = p.rel ? describeDistance(p.rel) : "等待定位…";
      if (p.rel?.sound) main = p.sound.blocked ? `繞過來約 ${Math.round(p.rel.dist)} 公尺` : `約 ${p.rel.dist.toFixed(1)} 公尺`;
      detail = status(p, now, true);
      if (p.rel && !p.rel.fresh && !p.stale) detail = `你的位置是舊的，${describeAge(now - locator.fix.at)}`;
    }
    $("target-name").textContent = top;
    $("target-distance").textContent = main;
    $("target-detail").textContent = detail;
    renderCall(p, now);
    renderSound(p);
    $("target").className = p?.rel && !p.rel.fresh ? "stale" : "";
  }

  /** 聲音的開關。量到什麼、還缺什麼，寫在按鈕上方 */
  function renderSound(p) {
    const button = $("by-sound");
    const on = Boolean(p) && bySound.seeking === p.id;
    const near = !p?.gps || p.gps.dist - p.gps.radius <= SOUND_METERS;
    const usable = p?.online && !p.away && p.soundOk && soundWith(p) && connected && canSound && near && !bySound.helping;
    button.hidden = !on && !usable;
    if (p) button.dataset.id = p.id;
    button.setAttribute("aria-pressed", on);
    const oneWay = APP_LISTENS && p?.app;
    button.textContent = on ? "關掉聲音" : oneWay ? `發出聲音，讓${p.name}找到你` : "用聲音找（15 公尺內）";
    const text = p?.rel?.heard
      ? `${p.name}的 app 聽到你的聲音，傳來的方向。左右可能差 ${Math.round(p.rel.spread)} 度${p.rel.old ? "，是一陣子以前的" : ""}`
      : (p?.sound?.text ?? "");
    $("sound-status").hidden = !text;
    if ($("sound-status").textContent !== text) $("sound-status").textContent = text;
    $("sound-log").hidden = !bySound.log.length;
  }

  /** 「請對方發光」和「請對方停止」共用的按鈕。對方關著螢幕時收不到，就不顯示 */
  function renderCall(p, now) {
    const button = $("call");
    $("by-camera").hidden = !p || !p.online || p.away || !connected || !p.flashCode || !FindByCamera.supported;
    if (p) $("by-camera").dataset.id = p.id;
    button.hidden = !p || !p.online || p.away || !connected;
    if (button.hidden) return;
    button.dataset.id = p.id;
    const waiting = call?.id === p.id && !call.answered && now - call.at < CALL_WAIT_MS;
    const failed = call?.id === p.id && !call.answered && !waiting && now - call.at < 2 * CALL_WAIT_MS;
    const tooSoon = call?.id === p.id && now - call.at < CALL_AGAIN_MS;
    button.disabled = p.beacon === "self" || (!p.beacon && (waiting || tooSoon));
    button.textContent = p.beacon
      ? p.beacon === "called"
        ? `請${p.name}的手機停止`
        : `${p.name}正在發光發聲`
      : waiting
        ? "已送出，等對方的手機回應…"
        : failed
          ? "沒有回應，再試一次"
          : `請${p.name}的手機發光發聲`;
  }

  const rows = new Map();
  function renderPeople(items, heading, now) {
    for (const p of items) {
      let row = rows.get(p.id);
      if (!row) rows.set(p.id, (row = makeRow(p.id)));
      row.button.setAttribute("aria-pressed", p.selected);
      row.avatar.className = p.stale ? "avatar stale" : "avatar";
      row.avatar.style.setProperty("--c", p.color);
      row.avatar.textContent = p.letter;
      row.name.textContent = p.name;
      row.status.textContent = status(p, now);
      row.where.className = p.rel && !p.rel.fresh ? "where stale" : "where";
      row.distance.textContent = p.rel ? describeDistance(p.rel) : "—";
      row.direction.textContent = p.rel ? describeDirection(p.rel, heading) : "";
    }
    for (const [id, row] of rows) {
      if (peers.has(id)) continue;
      row.li.remove();
      rows.delete(id);
    }
    // 順序真的變了才搬動，否則會打斷點擊
    const wanted = items.map((p) => rows.get(p.id).li);
    if (wanted.some((li, i) => $("people").children[i] !== li)) $("people").append(...wanted);
  }

  function makeRow(id) {
    const el = (tag, parent) => parent.appendChild(document.createElement(tag));
    const li = document.createElement("li");
    const button = el("button", li);
    button.onclick = () => pick(id);
    const avatar = el("span", button);
    const who = el("span", button);
    who.className = "who";
    const where = el("span", button);
    return {
      li, button, avatar, where,
      name: el("b", who), status: el("small", who),
      distance: el("b", where), direction: el("small", where),
    };
  }

  function compassNotice() {
    const reload = ["重新整理", () => location.reload()];
    // Android 不會跳出詢問，只能到瀏覽器設定開啟。Brave 預設就是封鎖
    if (/Android/.test(navigator.userAgent) && (compass.denied || navigator.brave)) {
      const who = navigator.brave ? "Brave 預設封鎖了" : "瀏覽器封鎖了";
      return [`${who}動作感應器，圖不會跟著手機轉。請到瀏覽器的「設定 → 網站設定 → 動作感應器（Motion sensors）」開啟，再回來重新整理。`, ...reload];
    }
    if (compass.denied && /iPhone|iPad|Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 0) {
      if (compass.asked < 2) return ["沒有方向權限，圖的上方是北方。", "允許", () => compass.start()];
      return ["方向權限仍被拒絕。如果沒有跳出詢問，請完全關閉瀏覽器，再重新開啟這個網頁。", ...reload];
    }
    return ["這台裝置沒有提供指南針，圖的上方是北方。"];
  }

  let shownNotices = "";
  function renderNotices(now) {
    const list = [];
    if (fatal === "replaced") {
      list.push(["你已在另一個分頁或視窗進入這個房間。", "改用這裡", reconnect]);
    } else if (fatal === "full") {
      list.push(["房間已滿（最多 30 人）。", "再試一次", reconnect]);
    } else if (fatal === "outdated") {
      list.push(["網頁有新版本，請重新整理。", "重新整理", () => location.reload()]);
    } else if (!connected && now - startedAt > 2000) {
      list.push(["連線中斷，正在重新連線。畫面上的位置不會更新。"]);
    }
    if (bySound.helping) {
      const what = bySound.silent
        ? `${bySound.helping}靠近了。這支手機正在發出幾乎聽不到的聲音，讓${bySound.helping}找到你。請把音量調到最大，戴著耳機請先拿掉。`
        : `${bySound.helping}正在用聲音找你。請站著不要動，音量調到最大。`;
      list.push([what, "停止", () => bySound.mute()]);
    }
    if (locked.size) {
      list.push([`有 ${locked.size} 個人用不同的金鑰進來，你們看不到彼此。請讓對方重新掃描 QR code。`]);
    }
    if (locator.error === "denied") {
      list.push(["定位權限被拒絕，所以別人看不到你，也算不出距離。請在瀏覽器或系統設定允許定位後重新整理。", "重新整理", () => location.reload()]);
    } else if (locator.error === "unavailable") {
      list.push(["暫時抓不到位置，請確認手機已開啟定位，或移到戶外。"]);
    } else if (!locator.fix && now - startedAt > 3000) {
      list.push(["正在取得你的位置…"]);
    }
    if (locator.fix?.acc > POOR_ACC) {
      const why = /Android|iPhone|iPad/.test(navigator.userAgent)
        ? "移到戶外或窗邊會比較準。"
        : "電腦多半靠 Wi-Fi 估計位置，用手機會準很多。";
      list.push([`你的定位誤差約 ${formatMeters(locator.fix.acc)}，別人看到的你也會偏掉。${why}`]);
    }
    if (compass.heading === null && (compass.denied || now - startedAt > 3000)) list.push(compassNotice());
    if (!awake.ok) list.push(["無法讓螢幕保持開啟，請留意不要讓它自動熄滅。"]);

    const text = list.map(([t]) => t).join("\n");
    if (text === shownNotices) return;
    shownNotices = text;
    $("notices").replaceChildren(
      ...list.map(([t, action, run]) => {
        const div = document.createElement("div");
        div.className = "notice";
        div.appendChild(document.createElement("span")).textContent = t;
        if (action) {
          const b = div.appendChild(document.createElement("button"));
          b.textContent = action;
          b.onclick = run;
        }
        return div;
      }),
    );
  }
}
