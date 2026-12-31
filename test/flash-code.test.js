import assert from "node:assert/strict";
import { test } from "node:test";
import { CHIP_MS, CODE, litAt, PERIOD_MS } from "../public/flash-code.js";

test("任何一秒內最多閃 3 次，兩次至少隔 360 毫秒（光敏性癲癇的安全上限）", () => {
  const rises = [];
  for (let ms = 0; ms < 3 * PERIOD_MS; ms += 10) if (litAt(ms) && ms && !litAt(ms - 10)) rises.push(ms);
  rises.forEach((t, i) => i && assert.ok(t - rises[i - 1] >= 350)); // 這裡每 10 毫秒看一次
  for (const from of rises) assert.ok(rises.filter((t) => t >= from && t < from + 1000).length <= 3);
});

test("只看 8 格，也不像別的 8 格", () => {
  const piece = (from) => Array.from({ length: 8 }, (_, i) => CODE[(from + i) % CODE.length]);
  const match = (a, b) => {
    const [ma, mb] = [a, b].map((v) => v.reduce((x, y) => x + y) / v.length);
    const sum = (f) => a.reduce((t, _, i) => t + f(a[i] - ma, b[i] - mb), 0);
    return sum((x, y) => x * y) / Math.sqrt(sum((x) => x * x) * sum((_, y) => y * y));
  };
  for (let i = 0; i < CODE.length; i++) {
    for (let j = 0; j < CODE.length; j++) if (i !== j) assert.ok(match(piece(i), piece(j)) < 0.6);
  }
  assert.equal(litAt(CHIP_MS * 0.5), true);
  assert.equal(litAt(CHIP_MS * 1.5), false);
});
