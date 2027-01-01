import assert from "node:assert/strict";
import { test } from "node:test";
import * as g from "../public/geo.js";
import { cleanName, cleanPos, cleanState } from "../public/protocol.js";

const near = (a, b, tol) => assert.ok(Math.abs(a - b) <= tol, `${a} 應接近 ${b}`);
const taipei101 = { lat: 25.03396, lng: 121.56447 };
const mainStation = { lat: 25.04776, lng: 121.51706 };
const at = (lat, lng, acc, when) => ({ lat, lng, acc, at: when });
const NOW = 1_000_000_000;
const M = 1 / 111_195; // 1 公尺的緯度

test("距離與方位", () => {
  near(g.distance(taipei101, mainStation), 5017, 30);
  near(g.bearing(taipei101, mainStation), 287.8, 1);
  near(g.bearing({ lat: 25, lng: 121 }, { lat: 26, lng: 121 }), 0, 0.01);
  near(g.bearing({ lat: 25, lng: 121 }, { lat: 25, lng: 121.01 }), 90, 0.01);
});

test("角度跨過正北", () => {
  assert.equal(g.norm180(350), -10);
  assert.equal(g.norm180(-350), 10);
  assert.equal(g.norm360(-10), 350);
});

test("位置新且精準時給箭頭", () => {
  const r = g.relate(at(25, 121, 5, NOW), at(25 + 100 * M, 121, 5, NOW - 2000), NOW);
  assert.equal(r.mode, "arrow");
  assert.equal(g.describeDistance(r), "約 100 公尺");
  assert.equal(g.describeDirection(r, null), "北方");
  assert.equal(g.describeDirection(r, 90), "左邊");
});

test("一分鐘沒更新就多出 80 公尺誤差，且不給精確箭頭", () => {
  const r = g.relate(at(25, 121, 5, NOW), at(25 + 300 * M, 121, 5, NOW - 60_000), NOW);
  near(r.radius, 90, 0.01);
  assert.equal(r.mode, "sector");
  assert.equal(g.describeDistance(r), "210–390 公尺");
});

test("誤差大過距離時不說方向", () => {
  const r = g.relate(at(25, 121, 10, NOW), at(25 + 8 * M, 121, 10, NOW), NOW);
  assert.equal(r.mode, "near");
  assert.equal(g.describeDirection(r, 0), "就在附近");
});

test("定位很差（誤差幾百公尺）時，不給箭頭也不說就在附近", () => {
  const me = at(25, 121, 8, NOW);
  const near = g.relate(me, at(25 + 50 * M, 121, 400, NOW), NOW);
  assert.equal(near.mode, "near");
  assert.equal(g.describeDirection(near, 0), "方向不確定");
  assert.equal(g.describeDistance(near), "460 公尺內");
  const mid = g.relate(me, at(25 + 900 * M, 121, 400, NOW), NOW);
  assert.equal(mid.mode, "sector");
  assert.equal(g.describeDistance(mid), "490 公尺–1.3 公里");
  // 離得夠遠，幾百公尺的誤差就不影響方向
  assert.equal(g.relate(me, at(25 + 5000 * M, 121, 400, NOW), NOW).mode, "arrow");
});

test("自己的位置舊了，同樣不給精確箭頭", () => {
  const r = g.relate(at(25, 121, 5, NOW - 20_000), at(25 + 900 * M, 121, 5, NOW), NOW);
  assert.equal(r.mode, "sector");
});

test("指南針：平放、傾斜、直立都一致", () => {
  for (const heading of [0, 45, 90, 200, 359]) {
    for (const beta of [0, 40, 80, 90]) {
      near(g.norm180(g.headingFromOrientation(360 - heading, beta, 0) - heading), 0, 1e-6);
    }
  }
});

test("精準定位後忽略緊接的粗略定位", () => {
  const good = at(25, 121, 5, NOW);
  assert.equal(g.acceptFix(null, good), true);
  assert.equal(g.acceptFix(good, at(25, 121, 1500, NOW + 1000)), false);
  assert.equal(g.acceptFix(good, at(25, 121, 1500, NOW + 11_000)), true);
  assert.equal(g.acceptFix(good, at(25, 121, 12, NOW + 1000)), true);
  assert.equal(g.acceptFix(good, at(25, 121, 5, NOW - 1)), false);
});

test("雷達範圍", () => {
  assert.deepEqual([0, 21, 130, 501, 7000].map((m) => g.niceRange(m)), [20, 50, 200, 1000, 10000]);
  assert.deepEqual([1, 5.1, 12].map((m) => g.niceRange(m, 5)), [5, 10, 20]);
});

test("擋掉不合理的位置和狀態", () => {
  assert.equal(cleanPos({ lat: 91, lng: 0, acc: 1, age: 0 }), null);
  assert.equal(cleanPos({ lat: "25", lng: 0, acc: 1, age: 0 }), null);
  assert.equal(cleanPos({ lat: 25, lng: 121, acc: 1, age: 3000 }).age, 3000);
  assert.equal(cleanPos({ lat: 25, lng: 121, acc: 1, age: -5 }).age, 0);
  assert.deepEqual(cleanState(null), { seq: 0, name: "訪客", away: false, flashCode: false, steady: false, beacon: false, soundOk: false, app: false, pos: null });
  assert.equal(cleanState({ app: true }).app, true);
  assert.equal(cleanState({ app: "yes" }).app, false);
  assert.equal(cleanState({ beacon: "x" }).beacon, false);
  assert.equal(cleanName("  小\u0000明 "), "小明");
  assert.equal(cleanName(undefined), "訪客");
});

test("聲音的距離和方向疊到 GPS 上", () => {
  const gps = { dist: 12, radius: 16, fresh: true, mode: "near", spread: 180, bearing: 40 };
  assert.equal(g.addSound(gps, null, 90), gps);
  assert.equal(g.addSound(gps, { meters: null, angle: null }, 90), gps);
  // 只有距離：不沿用 GPS 不可信的方向
  assert.equal(g.addSound(gps, { meters: 4.2, angle: null }, 90).mode, "ring");
  assert.equal(g.addSound(null, { meters: 4.2, angle: null }, 90).dist, 4.2);
  const far = { ...gps, dist: 30, radius: 10, mode: "arrow", spread: 20 };
  assert.equal(g.addSound(far, { meters: 25, angle: null }, 90).bearing, 40);
  assert.equal(g.addSound(far, { meters: 12, angle: null }, 90).mode, "sector");
  // 比 GPS 的誤差還近，GPS 的方向可能相反
  assert.equal(g.addSound(far, { meters: 4.2, angle: null }, 90).mode, "ring");
  // 有方向：相對於手機的角度，加上手機的朝向
  const both = g.addSound(gps, { meters: 4.2, angle: -100, error: 20 }, 90);
  assert.deepEqual([both.mode, both.bearing, both.dist], ["arrow", 350, 4.2]);
  const rough = g.addSound(gps, { meters: 4.2, angle: 90, error: 60, rough: true }, 0);
  assert.deepEqual([rough.mode, g.describeDistance(rough), g.describeDirection(rough, 0)], ["sector", "約 4 公尺", "大約右邊"]);
  // 沒有指南針時，仍然知道在手機的哪一邊
  const blind = g.addSound(null, { meters: 4.2, angle: -90, error: 20 }, null);
  assert.equal(g.describeDirection(blind, null), "左邊");
});

test("app 傳來的方向畫成扇形，距離照舊是 GPS 的", () => {
  const close = g.relate(at(25, 121, 15, NOW), at(25 + 20 * M, 121, 15, NOW), NOW);
  assert.equal(close.mode, "near");
  const r = g.addDirection(close, { bearing: 90, error: 20, age: 2000 });
  assert.equal(r.mode, "sector");
  assert.equal(r.bearing, 90);
  near(r.spread, 25, 0.01);
  assert.equal(r.old, false);
  assert.equal(g.describeDirection(r, 0), "大約右邊");
  assert.equal(g.describeDistance(r), g.describeDistance(close));
  assert.equal(g.addDirection(close, { bearing: 90, error: 20, age: 12_000 }).old, true);
});

test("GPS 的方向比較準，或沒有資料時，不用 app 傳來的方向", () => {
  const far = g.relate(at(25, 121, 5, NOW), at(25 + 100 * M, 121, 5, NOW), NOW);
  assert.equal(g.addDirection(far, { bearing: 90, error: 20, age: 0 }), far);
  assert.equal(g.addDirection(null, { bearing: 90, error: 20, age: 0 }), null);
  assert.equal(g.addDirection(far, null), far);
});
