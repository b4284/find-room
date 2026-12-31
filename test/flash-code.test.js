import assert from "node:assert/strict";
import { test } from "node:test";
import { CHIP_MS, CODE, litAt, PERIOD_MS } from "../public/flash-code.js";

test("任何一秒內最多閃 2 次（每秒超過 3 次可能誘發癲癇）", () => {
  const rises = [];
  for (let ms = 0; ms < 3 * PERIOD_MS; ms += 10) if (litAt(ms) && ms && !litAt(ms - 10)) rises.push(ms);
  for (const from of rises) assert.ok(rises.filter((t) => t >= from && t < from + 1000).length <= 2);
});

test("錯開任何幾格，或亮暗顛倒，都不像原本的節奏", () => {
  const signs = CODE.map((c) => 2 * c - 1);
  for (let shift = 0; shift < CODE.length; shift++) {
    const match = signs.reduce((a, s, i) => a + s * signs[(i + shift) % CODE.length], 0) / CODE.length;
    if (shift) assert.ok(Math.abs(match) < 0.1);
    assert.ok(-match < 0.1);
  }
  assert.equal(litAt(CHIP_MS * 0.5), true);
  assert.equal(litAt(CHIP_MS * 1.5), false);
});
