import assert from "node:assert/strict";
import { test } from "node:test";
import { makeTrain, V1 } from "../public/ranging.js";
import { BANDS, signalAt } from "../public/sound-caller.js";
import { waves } from "../public/sonar.js";

const RATE = 48000;
const KEY = "AAECAwQFBgcICQoLDA0ODw"; // 00 01 02 … 0f
const ID = "EBESExQVFhcYGRobHB0eHw"; // 10 11 12 … 1f
const show = (signal) => signal.map(({ at, rising }) => `${at.toFixed(6)} ${rising ? "上" : "下"}`);

// README「只發聲」附了同一組數字，讓 app 核對。改了這裡，app 就聽不到了
test("由金鑰、編號和第幾段算出的信號固定不變", async () => {
  assert.deepEqual(show(await signalAt(KEY, ID, 0)), ["0.000000 上", "0.103762 上", "0.228202 下", "0.349373 下"]);
  assert.deepEqual(show(await signalAt(KEY, ID, 1)), ["0.000000 下", "0.133224 下", "0.233602 上", "0.354664 上"]);
  assert.deepEqual(show(await signalAt(KEY, ID, 2)), ["0.000000 上", "0.114420 下", "0.218047 下", "0.327094 上"]);
});

/** 某個頻率範圍的平均強度，dB */
function level(samples, from, to) {
  let sum = 0;
  let n = 0;
  for (let hz = from; hz < to; hz += 173, n++) {
    let [re, im] = [0, 0];
    samples.forEach((v, i) => {
      re += v * Math.cos((2 * Math.PI * hz * i) / RATE);
      im += v * Math.sin((2 * Math.PI * hz * i) / RATE);
    });
    sum += re * re + im * im;
  }
  return 10 * Math.log10(sum / n);
}

test("高頻只有 15–19 kHz，沒有漏到聽得到的頻段", async () => {
  const signal = await signalAt(KEY, ID, 0);
  const high = makeTrain(RATE, signal, BANDS.ultra);
  assert.ok(level(high, 15_500, 18_500) - level(high, 1000, 13_000) > 40);
  assert.deepEqual(makeTrain(RATE, signal, V1), makeTrain(RATE, signal));
});

test("聲納波：每兩段出一圈，四段走到外圈", () => {
  assert.deepEqual(waves(0), [0]);
  assert.deepEqual(waves(1), [0.25]);
  assert.deepEqual(waves(3), [0.25, 0.75]);
  assert.deepEqual(waves(4), [0, 0.5]);
  assert.deepEqual(waves(-0.1), []);
});
