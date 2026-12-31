// 雙麥測試頁：這個瀏覽器能不能同時錄到兩支麥克風。只用一支手機，不連線，也不影響找人的功能。
import { compareChannels, findSnaps, judge, judgeSnaps, LISTEN_S, makeSweeps } from "./dual-mic.js";
import { VERSION } from "./version.js";

const TITLE = "雙麥測試 1";
const RAW = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };
const SNAP_S = 5;
const MAX_DEVICES = 3; // 除了預設，最多再試幾支
const KEEP = 60; // 最多留幾筆紀錄

const RESULTS = {
  mono: "只有一個聲道",
  two: "兩支麥克風",
  copy: "同一個聲音複製成兩份",
  silent: "其中一個聲道沒聲音",
  deaf: "聽不清楚自己的喇叭",
  unclear: "兩聲道不同，但不像兩個位置",
};

const canUseSound = Boolean(globalThis.AudioWorkletNode && globalThis.navigator?.mediaDevices?.getUserMedia);

/** 麥克風打不開的原因 */
const micProblem = (e) =>
  e.name === "NotAllowedError"
    ? "沒有麥克風權限。請在瀏覽器的網站設定允許麥克風，再按一次。"
    : `麥克風打不開（${e.name}：${e.message}）`;

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
$("version").textContent = `版本 ${VERSION}，${TITLE}`;

const log = loadLog();
let device = navigator.userAgent;
let busy = false;
let ctx;
let candidate; // 值得再用彈指確認的那一種
showLog();
describeDevice().then((text) => (device = text));

if (!canUseSound) {
  $("start").disabled = true;
  say("這個瀏覽器不能錄音，請換用 Chrome 或 Safari 試試。");
}
$("start").onclick = () => exclusive(runAll);
$("snap-go").onclick = () => exclusive(runSnaps);
$("copy-report").onclick = copyReport;

async function exclusive(task) {
  if (busy) return;
  busy = true;
  $("start").disabled = $("snap-go").disabled = true;
  let awake;
  try {
    // 要在點擊的當下建立，瀏覽器才准發聲
    if (!ctx) {
      ctx = new AudioContext({ latencyHint: "interactive" });
      ctx.ready = ctx.audioWorklet.addModule("/dual-recorder-worklet.js");
    }
    ctx.resume();
    navigator.wakeLock?.request("screen").then((lock) => (awake = lock), () => {});
    await task();
  } catch (e) {
    console.error(e);
    say(e.message);
    note({ failed: `${e.name}：${e.message}`, where: String(e.stack).slice(0, 300) });
  } finally {
    awake?.release().catch(() => {});
    $("progress").hidden = true;
    $("start").disabled = $("snap-go").disabled = false;
    $("start").textContent = "再測一次";
    busy = false;
  }
}

// ---- 打開麥克風 ----

/** 打開一種來源。asks 有一個是一般的錄音，有兩個是分開打開兩支麥克風 */
async function open(asks) {
  const streams = [];
  const close = () => streams.forEach((s) => s.getTracks().forEach((t) => t.stop()));
  try {
    for (const audio of asks) streams.push(await navigator.mediaDevices.getUserMedia({ audio }));
    await ctx.ready;
    if (ctx.state !== "running") await Promise.race([ctx.resume(), sleep(1500)]);
  } catch (e) {
    close();
    throw e;
  }
  const recorder = new AudioWorkletNode(ctx, "dual-recorder");
  const blocks = [];
  recorder.port.onmessage = ({ data }) => {
    blocks.push(data);
    if (blocks.length > (20 * ctx.sampleRate) / 2048) blocks.shift();
  };
  const sources = streams.map((s) => ctx.createMediaStreamSource(s));
  let into = recorder;
  if (sources.length > 1) {
    into = ctx.createChannelMerger(2);
    into.connect(recorder);
  }
  sources.forEach((s, i) => (sources.length > 1 ? s.connect(into, 0, i) : s.connect(into)));
  // 有些瀏覽器只執行有接到輸出的節點。recorder 不輸出聲音，所以不會有回授
  recorder.connect(ctx.destination);

  /** 錄從 at（ctx 的時鐘）開始的 seconds 秒 */
  async function record(at, seconds, each) {
    const from = Math.round(at * ctx.sampleRate);
    const length = Math.round(seconds * ctx.sampleRate);
    const limit = performance.now() + 1000 * (at - ctx.currentTime + seconds + 3);
    for (;;) {
      const last = blocks.at(-1);
      if (last && last.start + last.channels[0].length >= from + length) break;
      if (performance.now() > limit) throw new Error("錄音沒有進來。請重新整理再試。");
      each?.(Math.min(1, Math.max(0, (ctx.currentTime - at) / seconds)));
      await sleep(30);
    }
    const channels = [0, 1].map(() => new Float32Array(length));
    let count = 0;
    for (const b of blocks) {
      const to = b.start - from;
      if (to >= length || to + b.channels[0].length <= 0) continue;
      count = Math.max(count, b.count);
      b.channels.forEach((c, i) => channels[i].set(c.subarray(Math.max(0, -to), length - to), Math.max(0, to)));
    }
    return { channels, count };
  }

  return {
    tracks: streams.map((s) => s.getAudioTracks()[0]),
    record,
    close() {
      close();
      sources.forEach((s) => s.disconnect());
      into.disconnect();
      recorder.disconnect();
    },
  };
}

function playSweeps(at) {
  const sweeps = makeSweeps(ctx.sampleRate);
  const buffer = ctx.createBuffer(2, sweeps[0].length, ctx.sampleRate);
  sweeps.forEach((s, i) => buffer.copyToChannel(s, i));
  const source = ctx.createBufferSource();
  source.buffer = buffer;
  source.connect(ctx.destination);
  source.start(at);
}

// ---- 自動測試 ----

async function runAll() {
  for (const id of ["results", "snap", "snap-result"]) $(id).hidden = true;
  $("status").hidden = $("progress").hidden = false;
  $("progress").value = 0;
  candidate = undefined;
  const run = Date.now().toString(36);
  const done = [];
  const test = async (name, asks) => done.push(await attempt(run, name, asks));

  say("請允許麥克風…");
  await test("一般", [{ ...RAW, channelCount: { ideal: 2 } }]);
  if (done[0].denied) return say(done[0].failed);
  if (!["two", "unclear", "deaf"].includes(done[0].verdict)) await test("一定要雙聲道", [{ ...RAW, channelCount: { exact: 2 } }]);
  await test("開回音消除", [{ echoCancellation: true, channelCount: { ideal: 2 } }]);

  const devices = await otherDevices(run);
  for (const { deviceId, label } of devices) await test(label, [{ ...RAW, deviceId: { exact: deviceId }, channelCount: { ideal: 2 } }]);
  // 每次只給一個聲道時，看能不能分開打開兩支，再合起來
  if (!done.some((r) => r.verdict === "two")) {
    for (let i = 0; i < devices.length; i++) {
      for (let j = i + 1; j < devices.length; j++) {
        const pair = [devices[i], devices[j]];
        await test(pair.map((d) => d.label).join("＋"), pair.map((d) => ({ ...RAW, deviceId: { exact: d.deviceId } })));
      }
    }
  }
  $("status").hidden = true;
  showResults(done);
}

/** 除了預設以外的麥克風。藍牙的會切換耳機，不試 */
async function otherDevices(run) {
  const all = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "audioinput");
  note({ run, devices: all.map((d) => d.label || "（沒有名稱）") });
  const used = new Map();
  return all
    .filter((d) => d.deviceId && !["default", "communications"].includes(d.deviceId) && !/bluetooth|藍牙|藍芽/i.test(d.label))
    .slice(0, MAX_DEVICES)
    .map((d) => {
      const label = d.label || "麥克風";
      used.set(label, (used.get(label) ?? 0) + 1);
      return { deviceId: d.deviceId, label: used.get(label) > 1 ? `${label} ${used.get(label)}` : label };
    });
}

/** 試一種方式。一開始就記下來，失敗也會留在紀錄裡 */
async function attempt(run, name, asks) {
  const separate = asks.length > 1;
  const entry = note({ run, name, separate: separate || undefined, state: "started" });
  say(`測試中：${name}`);
  $("progress").value = 0;
  let mic;
  try {
    mic = await open(asks);
    save(entry, { tracks: mic.tracks.map(describeTrack) });
    await sleep(500); // 剛打開時音量還不穩
    let count = 2;
    if (!separate) {
      const first = await mic.record(ctx.currentTime, 0.4);
      count = first.count;
      const { same, left } = compareChannels(first.channels);
      // Chrome 會把單聲道的麥克風複製成兩份再交給網頁，每一點都一樣就不用再測
      const said = mic.tracks[0].getSettings().channelCount;
      if (count < 2 || (same && left > -100)) return save(entry, { state: "done", count, said, verdict: count < 2 || said === 1 ? "mono" : "copy" });
    }
    const at = ctx.currentTime + 0.15;
    playSweeps(at);
    const { channels } = await mic.record(at, LISTEN_S, (part) => ($("progress").value = part));
    save(entry, { state: "done", count, ...judge(channels, ctx.sampleRate, { separate }) });
    if (!separate && ["two", "unclear", "deaf"].includes(entry.verdict) && (!candidate || (entry.verdict === "two" && candidate.verdict !== "two"))) {
      candidate = { name, asks, verdict: entry.verdict };
    }
  } catch (e) {
    const refused = e.name === "OverconstrainedError" || e.name === "NotFoundError";
    save(entry, { state: "failed", denied: e.name === "NotAllowedError" || undefined, failed: refused ? `瀏覽器不提供（${e.name} ${e.constraint ?? ""}）` : micFailure(e) });
  } finally {
    mic?.close();
    await sleep(200);
  }
  return entry;
}

const micFailure = (e) => (e.name === "Error" ? e.message : micProblem(e));

// ---- 彈指確認 ----

async function runSnaps() {
  const { name, asks } = candidate;
  const entry = note({ snap: name, state: "started" });
  $("status").hidden = $("progress").hidden = false;
  $("snap-result").hidden = true;
  $("status").scrollIntoView({ block: "center" });
  let mic;
  try {
    mic = await open(asks);
    const heard = [];
    for (const [place, key] of [["頂部", "top"], ["底部", "bottom"]]) {
      for (let s = 3; s > 0; s--) {
        say(`準備在${place}外彈指：${s}`);
        await sleep(1000);
      }
      say(`現在在${place}外彈指`);
      const { channels } = await mic.record(ctx.currentTime, SNAP_S, (part) => ($("progress").value = part));
      heard.push(findSnaps(channels, ctx.sampleRate));
      save(entry, { [key]: heard.at(-1) });
    }
    const result = judgeSnaps(...heard);
    save(entry, { state: "done", ...result });
    $("snap-result").textContent = {
      two: "確認了，兩個聲道來自兩支不同位置的麥克風。",
      unclear: "換邊彈指時，兩聲道的時間差沒有明顯改變，不像兩支分開的麥克風。",
      few: "聽到的彈指太少，請彈大聲一點再試一次。",
    }[result.verdict];
  } catch (e) {
    save(entry, { state: "failed", failed: micFailure(e) });
    $("snap-result").textContent = `這次沒有測成：${micFailure(e)}`;
  } finally {
    mic?.close();
  }
  $("status").hidden = true;
  $("snap-result").hidden = false;
  $("snap-result").scrollIntoView({ block: "center" });
}

// ---- 畫面 ----

function say(text) {
  $("status").hidden = false;
  $("status").textContent = text;
}

function showResults(done) {
  const got = done.filter((r) => r.state === "done");
  // 分開打開的兩支，常常其實是同一支，那就等於只有一個聲道
  const has = (verdict) => got.find((r) => r.verdict === verdict && !(r.separate && verdict === "unclear"));
  const two = has("two");
  let title = "這個瀏覽器只給一個聲道";
  let detail = "同時只能錄到一支麥克風，所以網頁不能用雙麥測方向。";
  if (!got.length) [title, detail] = ["這次沒有測成", "請看下面的原因，重新整理再試一次。"];
  else if (two) [title, detail] = ["可以，錄到兩支麥克風", `用「${two.name}」打開時，換喇叭發聲，兩聲道的時間差跟著改變。`];
  else if (has("deaf")) [title, detail] = ["還不能判斷", "聽不清楚自己的喇叭。請調高媒體音量再測一次。"];
  else if (has("unclear")) [title, detail] = ["還不能確定", "有兩個不同的聲道，但不像來自兩個位置。"];
  else if (has("copy")) [title, detail] = ["不行，兩個聲道是同一個聲音", "瀏覽器把一個聲音複製成兩份，沒有方向資訊。"];
  else if (has("silent")) [title, detail] = ["不行，只有一個聲道有聲音", "另一個聲道是空的，沒有方向資訊。"];
  $("verdict").textContent = title;
  $("detail").textContent = detail;
  $("rows").replaceChildren(
    ...done.map((r) => {
      const row = document.createElement("tr");
      for (const text of [r.name, r.separate ? "1＋1" : r.verdict === "mono" ? 1 : (r.count ?? "–"), r.failed ?? (r.separate && r.verdict === "unclear" ? "像是同一支麥克風" : RESULTS[r.verdict])]) row.insertCell().textContent = text;
      return row;
    }),
  );
  $("results").hidden = false;
  $("snap").hidden = !candidate;
  $("verdict").scrollIntoView({ block: "center" });
}

// ---- 紀錄：一有變化就存起來，重新載入也不會少 ----

function note(entry) {
  log.push({ at: new Date().toISOString().slice(0, 19), ...entry });
  while (log.length > KEEP) log.shift();
  return save(log.at(-1));
}

function save(entry, more = {}) {
  Object.assign(entry, more);
  try {
    localStorage.setItem("dual-mic-log", JSON.stringify(log));
  } catch {
    // 存不下時，至少這個網頁裡還有
  }
  showLog();
  return entry;
}

function loadLog() {
  try {
    const saved = JSON.parse(localStorage.getItem("dual-mic-log"));
    return Array.isArray(saved) ? saved : [];
  } catch {
    return [];
  }
}

function showLog() {
  const runs = new Set(log.map((r) => r.run).filter(Boolean)).size;
  const snaps = log.filter((r) => r.snap).length;
  $("log").hidden = !log.length;
  $("log-count").textContent = `紀錄裡有自動測試 ${runs} 次、彈指 ${snaps} 次。`;
}

function describeTrack(track) {
  const s = track.getSettings();
  const most = track.getCapabilities?.().channelCount?.max;
  return `${track.label}｜ch=${s.channelCount} max=${most} ec=${s.echoCancellation} ns=${s.noiseSuppression} agc=${s.autoGainControl} ${s.sampleRate} Hz`;
}

/** Chrome 的 userAgent 不寫型號和完整版本，要另外問 */
async function describeDevice() {
  const more = await navigator.userAgentData?.getHighEntropyValues(["model", "platformVersion", "fullVersionList"]).catch(() => null);
  const versions = more?.fullVersionList?.map((b) => `${b.brand} ${b.version}`).join(", ");
  return [navigator.userAgent, more && `${more.model} ${more.platform} ${more.platformVersion} ${versions}`, navigator.brave && "Brave"].filter(Boolean).join(" | ");
}

async function copyReport() {
  const text = [
    `${TITLE} ${VERSION} ${new Date().toISOString()}`,
    "ch、said 是瀏覽器說的聲道數，count 是網頁收到的（單聲道也可能被複製成 2）。rest 是左聲道縮放後減掉，右聲道剩多少 dB（很小代表複製）",
    "slots 是每次發聲：speaker 0 左 1 右，us 是右聲道比左聲道晚幾微秒，snr、level 是 dB。shift 是換喇叭時 us 差多少，兩支麥克風約 500 到 1000",
    `本機 ${device}`,
    `播放 ${ctx ? `${ctx.sampleRate} Hz out ${Math.round((ctx.outputLatency || 0) * 1000)} ms 最多 ${ctx.destination.maxChannelCount} 聲道` : "還沒開始"}`,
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
