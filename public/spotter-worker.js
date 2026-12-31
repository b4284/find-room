// 在背景執行 spotter.js，畫面才不會卡住
import { Spotter } from "./spotter.js";

const SEARCH_EVERY_MS = 300;
let spotter = null;
let result = null;
let searchedAt = 0;

/** 收到 { w, h, gray, t, tilt }，回傳 { tooFast, state, x, y, inside, angle, unseen } */
onmessage = ({ data: { w, h, gray, t, tilt } }) => {
  // 手機轉成橫的，畫面大小會變
  if (spotter?.w !== w || spotter?.h !== h) {
    spotter = new Spotter(w, h);
    result = null;
  }
  const ok = spotter.push(gray, t, tilt);
  if (!ok) result = null;
  if (t - searchedAt >= SEARCH_EVERY_MS) {
    result = spotter.search();
    searchedAt = t;
  }
  postMessage({
    tooFast: !ok,
    state: result?.state ?? null,
    ...(result && spotter.locate(result)),
    unseen: result?.state === "found" ? t - result.seenAt : 0,
  });
};
