// 在背景執行 spotter.js，畫面才不會卡住
import { Spotter } from "./spotter.js";

const SEARCH_EVERY_MS = 200;
let spotter = null;
let result = null;
let searchedAt = 0;
let cost = 0; // 上次找一次花多久

/** 收到 { w, h, gray, t, tilt, expect }，回傳 { tooFast, state, x, y, inside, angle, unseen }，剛找過一次時另有 searched */
onmessage = ({ data: { w, h, gray, t, tilt, expect } }) => {
  // 手機轉成橫的，畫面大小會變
  if (spotter?.w !== w || spotter?.h !== h) {
    spotter = new Spotter(w, h);
    result = null;
  }
  const ok = spotter.push(gray, t, tilt);
  if (!ok) result = null;
  let searched = null;
  // 慢的手機少找幾次，留時間給新的畫面
  if (t - searchedAt >= Math.max(SEARCH_EVERY_MS, 3 * cost)) {
    const from = performance.now();
    result = spotter.search(expect);
    cost = performance.now() - from;
    searchedAt = t;
    searched = { cost: Math.round(cost), match: result?.match, swing: result?.swing, phase: result?.phase };
  }
  postMessage({
    tooFast: !ok,
    t,
    searched,
    state: result?.state ?? null,
    ...(result && spotter.locate(result)),
    unseen: result?.state === "found" ? t - result.seenAt : 0,
  });
};
