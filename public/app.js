import { Beacon } from "./beacon.js";
import { Connection } from "./connection.js";
import { describeAge, describeDirection, describeDistance, formatMeters, FRESH_MS, POOR_ACC, relate } from "./geo.js";
import { setupInvite } from "./invite.js";
import { drawRadar } from "./radar.js";
import { Compass, Locator, ScreenAwake } from "./sensors.js";

const ALPHABET = "23456789abcdefghjkmnpqrstuvwxyz";
const CODE = /^[2-9a-hjkmnp-z]{8}$/;
const SEND_EVERY_MS = 2000;
const FORGET_MS = 30 * 60_000;
const CALL_WAIT_MS = 6000;
const CALL_AGAIN_MS = 2200; // 伺服器會忽略 2 秒內的重複呼叫
const COLORS = ["#c2410c", "#1d4ed8", "#7e22ce", "#0f766e", "#be185d", "#a16207", "#4d7c0f", "#475569"];

const $ = (id) => document.getElementById(id);
const showCode = (code) => `${code.slice(0, 4)}-${code.slice(4)}`.toUpperCase();

const code = location.pathname.match(/^\/r\/([^/]+)\/?$/)?.[1]?.toLowerCase();
if (code && CODE.test(code)) startJoin();
else startHome(code !== undefined);

// ---- 首頁 ----

function startHome(badCode) {
  $("home").hidden = false;
  $("code-error").hidden = !badCode;
  $("create").onclick = () => {
    // 字母表 31 個字，丟掉 248 以上的值，讓每個字機率相同
    let fresh = "";
    while (fresh.length < 8) {
      const [n] = crypto.getRandomValues(new Uint8Array(1));
      if (n < 248) fresh += ALPHABET[n % 31];
    }
    location.assign(`/r/${fresh}`);
  };
  $("code-form").onsubmit = (e) => {
    e.preventDefault();
    const typed = $("code").value.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (CODE.test(typed)) location.assign(`/r/${typed}`);
    else $("code-error").hidden = false;
  };
}

// ---- 加入 ----

function startJoin() {
  // 拿掉只給 LINE 看的參數
  history.replaceState(null, "", `/r/${code}`);
  document.title = `房間 ${showCode(code)}`;
  for (const el of document.querySelectorAll(".room-code")) el.textContent = showCode(code);
  $("join").hidden = false;
  $("name").value = localStorage.getItem("name") ?? "";
  $("join-form").onsubmit = (e) => {
    e.preventDefault();
    const name = $("name").value.trim();
    if (!name) return $("name").focus();
    localStorage.setItem("name", name);
    $("join").hidden = true;
    $("room").hidden = false;
    startRoom(name);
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

function startRoom(name) {
  const key = deviceKey();
  const peers = new Map();
  const startedAt = Date.now();
  let selected = null;
  let connected = false;
  let fatal = null;
  let sentFixAt = 0;
  let sentAt = 0;
  let connection;
  let call = null; // 我最近請誰發光：{ id, at, answered }

  // 指南針要最先呼叫：iPhone 只接受點擊當下的請求
  const compass = new Compass(scheduleRender);
  compass.start();
  const locator = new Locator(() => {
    sendPosition();
    scheduleRender();
  });
  const beacon = new Beacon((on) => connection.send({ t: "beacon", on }));
  beacon.prepare();
  const awake = new ScreenAwake();
  awake.acquire().then(scheduleRender);
  connect();

  function connect() {
    fatal = null;
    const scheme = location.protocol === "https:" ? "wss" : "ws";
    connection = new Connection(`${scheme}://${location.host}/ws/${code}`, {
      open() {
        connection.send({ t: "join", key, name });
      },
      message: receive,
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

  function receive(msg) {
    if (msg.t === "welcome") {
      connected = true;
      // 伺服器不認得的人，保留最後位置但標為斷線
      for (const p of peers.values()) p.online = false;
      msg.peers.forEach(upsert);
      // 要等伺服器確認加入後再送，否則會被忽略
      sendAway();
      if (beacon.active) connection.send({ t: "beacon", on: beacon.active });
      sentFixAt = 0;
      sentAt = 0;
      sendPosition();
    } else if (msg.t === "peer") {
      upsert(msg.peer);
      if (call?.id === msg.peer.id && msg.peer.beacon) call.answered = true;
    } else if (msg.t === "call") {
      // 螢幕關著時亮了也沒人看到，讓對方知道沒有回應比較好
      if (document.visibilityState === "visible") beacon.start(`${msg.from}在找你`, "called");
    } else if (msg.t === "hush") {
      if (beacon.active === "called") beacon.stop();
    } else if (msg.t === "gone") {
      peers.delete(msg.id);
      if (selected === msg.id) selected = null;
    }
    scheduleRender();
  }

  function upsert(p) {
    const old = peers.get(p.id);
    const now = Date.now();
    peers.set(p.id, {
      ...p,
      color: old?.color ?? freeColor(),
      pos: p.pos ? { ...p.pos, at: now - p.pos.age } : (old?.pos ?? null),
      seenAt: now,
    });
  }

  function freeColor() {
    const used = [...peers.values()].map((p) => p.color);
    return COLORS.find((c) => !used.includes(c)) ?? COLORS[peers.size % COLORS.length];
  }

  function sendPosition() {
    const { fix } = locator;
    const now = Date.now();
    if (!fix || fix.at === sentFixAt || now - sentAt < SEND_EVERY_MS) return;
    const { lat, lng, acc, at } = fix;
    if (connection?.send({ t: "pos", lat, lng, acc, age: Math.max(0, now - at) })) {
      sentFixAt = at;
      sentAt = now;
    }
  }

  function sendAway() {
    connection.send({ t: "away", away: document.visibilityState !== "visible" });
  }

  const ticker = setInterval(() => {
    const now = Date.now();
    if (document.visibilityState === "visible") locator.tick(now);
    sendPosition();
    for (const [id, p] of peers) {
      if (p.online || now - Math.max(p.pos?.at ?? 0, p.seenAt) < FORGET_MS) continue;
      peers.delete(id);
      if (selected === id) selected = null;
    }
    scheduleRender();
  }, 1000);

  document.addEventListener("visibilitychange", () => {
    if (fatal) return;
    sendAway();
    if (document.visibilityState !== "visible") return beacon.stop();
    beacon.prepare();
    // 重新打開：立刻重連、重新定位、重新保持螢幕開啟
    connection.check();
    locator.restart();
    awake.acquire().then(scheduleRender);
    scheduleRender();
  });

  $("leave").onclick = () => {
    clearInterval(ticker);
    beacon.stop();
    connection.send({ t: "leave" });
    connection.close();
    locator.stop();
    compass.stop();
    awake.release();
    location.assign("/");
  };

  setupInvite(code, showCode(code));

  $("here").onclick = () => beacon.start(`${name}在這裡`, "self");
  $("call").onclick = () => {
    const { id } = $("call").dataset;
    if (peers.get(id)?.beacon === "called") return connection.send({ t: "hush", to: id });
    if (connection.send({ t: "call", to: id })) call = { id, at: Date.now(), answered: false };
    scheduleRender();
  };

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
    const items = [...peers.values()].map((p) => ({
      ...p,
      letter: [...p.name][0],
      rel: fix && p.pos ? relate(fix, p.pos, now) : null,
      stale: !p.pos || now - p.pos.at >= FRESH_MS,
    }));
    items.sort((a, b) => (a.rel?.dist ?? Infinity) - (b.rel?.dist ?? Infinity));
    // 只有一個人時不用選
    const target = items.length === 1 ? items[0] : items.find((i) => i.id === selected);
    for (const i of items) i.selected = i === target;

    $("count").textContent = `${1 + items.filter((i) => i.online).length} 人在線`;
    renderNotices(now);
    renderTarget(target, items.length, heading, now);
    drawRadar(items.filter((i) => i.rel), heading, pick);
    renderPeople(items, heading, now);
  }

  function status(p, now, withAcc = p.pos?.acc > POOR_ACC) {
    let age = p.pos ? describeAge(now - p.pos.at) : "還沒有位置";
    if (p.pos && withAcc) age += `，定位誤差 ${formatMeters(p.pos.acc)}`;
    if (p.beacon) return `正在發光發聲，${age}`;
    if (!p.online) return `已斷線，${age}`;
    if (p.away) return `關了螢幕或切換 App，${age}`;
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
      detail = status(p, now, true);
      if (p.rel && !p.rel.fresh && !p.stale) detail = `你的位置是舊的，${describeAge(now - locator.fix.at)}`;
    }
    $("target-name").textContent = top;
    $("target-distance").textContent = main;
    $("target-detail").textContent = detail;
    renderCall(p, now);
    $("target").className = p?.rel && !p.rel.fresh ? "stale" : "";
  }

  /** 「請對方發光」和「請對方停止」共用的按鈕。對方關著螢幕時收不到，就不顯示 */
  function renderCall(p, now) {
    const button = $("call");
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
      list.push(["你已在另一個分頁或視窗進入這個房間。", "改用這裡", connect]);
    } else if (fatal === "full") {
      list.push(["房間已滿（最多 30 人）。", "再試一次", connect]);
    } else if (!connected && now - startedAt > 2000) {
      list.push(["連線中斷，正在重新連線。畫面上的位置不會更新。"]);
    }
    if (!isSecureContext) {
      list.push(["這個網址不是 HTTPS，瀏覽器不會提供定位。"]);
    } else if (locator.error === "denied") {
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
