import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

// 只補上 FindBySound 用得到的瀏覽器功能
const elements = new Map();
const element = () => ({
  open: false,
  showModal() {
    this.open = true;
  },
  close() {
    this.open = false;
  },
  addEventListener() {},
});
let running = true;
let rate = 48_000;
const gains = [];
let clock = () => 0;
class FakeAudio {
  get currentTime() {
    return clock();
  }
  destination = {};
  sampleRate = rate;
  get state() {
    return running ? "running" : "suspended";
  }
  resume = async () => {};
  createBuffer = () => ({ copyToChannel() {} });
  createBufferSource = () => ({ connect() {}, disconnect() {}, start() {}, stop() {} });
  createGain() {
    const gain = { cancelScheduledValues() {}, setValueAtTime: (v) => gains.push(v), exponentialRampToValueAtTime() {} };
    return { gain, connect() {} };
  }
}
globalThis.AudioContext = FakeAudio;
globalThis.document = {
  visibilityState: "visible",
  addEventListener() {},
  getElementById: (id) => elements.get(id) ?? elements.set(id, element()).get(id),
};
globalThis.addEventListener ??= () => {};
globalThis.removeEventListener ??= () => {};
const { FindBySound } = await import("../public/find-by-sound.js");

let sent;
const settle = () => new Promise((ok) => setTimeout(ok, 5));
const dialog = () => elements.get("sound").open;
const last = () => sent.at(-1);
const made = [];

function start(options = {}) {
  const sound = new FindBySound({ compass: {}, roomKey: "AAECAwQFBgcICQoLDA0ODw", send: (to, body) => sent.push(body), quiet() {}, onChange() {}, ...options });
  sound.prepare();
  made.push(sound);
  return sound;
}
const ask = (sound, id, more = {}) => {
  sound.receive("a", "小安", { kind: "sound-ask", id, mode: "beacon", ...more });
  return settle();
};

beforeEach(() => {
  for (const s of made.splice(0)) s.stop(); // 不留計時器
  sent = [];
  gains.length = 0;
  running = true;
  clock = () => 0;
  rate = 48_000;
  elements.clear();
});

test("高頻直接答應，不跳出詢問，音量從小聲開始", async () => {
  const sound = start();
  await ask(sound, "1", { auto: true });
  assert.equal(dialog(), false);
  assert.deepEqual(last(), { kind: "sound-yes", id: "1", mode: "beacon", band: "ultra" });
  assert.equal(sound.speaker.high, true);
  assert.ok(gains[0] < 0.1);
  sound.stop();
});

test("聽得到的聲音每次都先問，按了同意才發", async () => {
  const sound = start({ ultra: false });
  for (const id of ["1", "2"]) {
    const before = sent.length;
    await ask(sound, id, { auto: true });
    assert.equal(dialog(), true);
    assert.equal(sent.length, before);
    elements.get("sound-yes").onclick();
    await settle();
    assert.equal(last().band, "v1");
    assert.equal(gains.at(-1), 1);
    sound.receive("a", "小安", { kind: "sound-end", id });
  }
});

test("發不出高頻時改用聽得到的聲音，所以也要先問", async () => {
  rate = 16_000;
  const sound = start();
  await ask(sound, "1");
  assert.equal(dialog(), true);
  sound.stop();
});

test("瀏覽器不准發聲時，請使用者點一下", async () => {
  running = false;
  const sound = start();
  const asking = ask(sound, "1");
  await new Promise((ok) => setTimeout(ok, 1100));
  await asking;
  assert.equal(dialog(), true);
  assert.equal(sent.length, 0);
  sound.stop();
});

test("自己停止之後，app 不能自動再開始；對方自己按的會再問", async () => {
  const sound = start();
  await ask(sound, "1", { auto: true });
  sound.mute();
  assert.deepEqual(last(), { kind: "sound-end", id: "1" });
  await ask(sound, "2", { auto: true });
  assert.deepEqual(last(), { kind: "sound-no", id: "2", why: "refused" });
  assert.equal(dialog(), false);
  await ask(sound, "3");
  assert.equal(dialog(), true);
  sound.mute();
});

test("關螢幕造成的停止不算拒絕", async () => {
  const sound = start();
  await ask(sound, "1", { auto: true });
  sound.stop();
  await ask(sound, "2", { auto: true });
  assert.equal(last().kind, "sound-yes");
  sound.stop();
  // 還在詢問時也一樣；按了不要才是拒絕
  sound.ultra = false;
  await ask(sound, "3", { auto: true });
  sound.stop();
  assert.deepEqual(last(), { kind: "sound-no", id: "3", why: "busy" });
  await ask(sound, "4", { auto: true });
  assert.equal(dialog(), true);
  elements.get("sound-no").onclick();
  assert.deepEqual(last(), { kind: "sound-no", id: "4", why: "refused" });
});

test("只收這一次的對象傳來的方向，太舊就不要", async () => {
  const sound = start();
  const dir = { kind: "sound-dir", id: "1", bearing: -90, err: 20, age: 1000 };
  sound.receive("a", "小安", dir);
  assert.equal(sound.direction("a"), null);
  await ask(sound, "1");
  sound.receive("b", "別人", dir);
  sound.receive("a", "小安", { ...dir, id: "0" });
  sound.receive("a", "小安", { ...dir, err: "20" });
  assert.equal(sound.direction("a"), null);
  sound.receive("a", "小安", dir);
  const d = sound.direction("a");
  assert.equal(d.bearing, 270);
  assert.ok(d.age >= 1000 && d.age < 1500);
  assert.equal(sound.direction("b"), null);
  assert.equal(sound.direction("a", Date.now() + 30_000), null);
  sound.stop();
});

test("只有喇叭真的在放時才算正在發聲", async () => {
  const sound = start();
  const wait = () => new Promise((ok) => setTimeout(ok, 600));
  clock = () => performance.now() / 1000;
  assert.deepEqual(sound.speaker, { playing: "quiet", high: false });
  await ask(sound, "1", { auto: true });
  await wait();
  assert.equal(sound.speaker.playing, "quiet"); // 連上了，但 app 還沒要求
  sound.receive("a", "小安", { kind: "relay", id: "r", limit: 20 });
  await wait();
  assert.deepEqual(sound.speaker, { playing: "on", high: true });
  assert.ok(sound.beat > 0 && sound.beat < 2);
  running = false;
  await wait();
  assert.equal(sound.speaker.playing, "blocked");
  assert.equal(sound.beat, null);
  running = true;
  const stuck = clock();
  clock = () => stuck; // 說是在放，時鐘卻沒有走
  await wait();
  await wait();
  assert.equal(sound.speaker.playing, "blocked");
  sound.receive("a", "小安", { kind: "relay", id: "r", limit: 0 });
  assert.equal(sound.speaker.playing, "quiet");
  sound.stop();
});
