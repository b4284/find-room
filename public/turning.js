// 轉一圈找方向：手伸直拿著手機原地轉，手機離對方時近時遠，最近的那一側就是對方的方向。
// 純計算，畫面在 sound-turn.js。

import { norm180, norm360 } from "./geo.js";

const rad = (d) => (d * Math.PI) / 180;

const STEP = 3; // 試算方向的間隔，度
// 手機離轉動中心多遠，公尺。每個人不同，所以一起估計。0 代表看不出有轉圈，用來避免硬湊出方向
const REACH = [0, 0.35, 0.45, 0.55, 0.65, 0.75];
const SPREAD = 0.1; // 直達聲的誤差：量測本身、手沒有完全伸直、腳步移動
const BLOCKED_SPREAD = 0.3; // 直達聲被身體擋住時
const LATE = 3; // 錯把反射當成直達時，最多多算幾公尺
const WRONG = 0.1; // 直達聲仍然量錯的機會
const BLOCKED_WRONG = 0.5;
const SURE = 0.9; // 誤差範圍要涵蓋的機會
export const MAX_ERROR = 30; // 誤差範圍超過這個角度，就不給方向
export const GOOD_ERROR = 20; // 先量 6 個方向，誤差範圍在這個角度內就夠了，否則再補 6 個
export const MIN_POINTS = 6;

/** 手機在 turn 方向時離對方多遠。center：轉動中心離對方多遠 */
export const reachDistance = (center, reach, angle) =>
  Math.sqrt(center * center + reach * reach - 2 * center * reach * Math.cos(rad(angle)));

/**
 * points：[{ turn: 手機朝向（度）, meters, blocked }]
 * 回傳 { turn: 對方在哪個朝向, error: 左右各可能差幾度, meters: 站的位置離對方多遠 }，資料太少時是 null。
 */
export function findDirection(points) {
  if (points.length < MIN_POINTS) return null;
  const sorted = points.map((p) => p.meters).sort((a, b) => a - b);
  const low = Math.max(0.2, sorted[0] - 0.3);
  const high = sorted[Math.floor(sorted.length / 2)] + 1;

  const chance = new Float64Array(360 / STEP);
  let total = 0;
  let meters = 0;
  for (const reach of REACH)
    for (let center = low; center <= high; center += 0.05) {
      const table = chance.map((_, i) => reachDistance(center, reach, i * STEP));
      for (let i = 0; i < chance.length; i++) {
        let log = 0;
        for (const p of points) log += Math.log(likelihood(p, lookUp(table, p.turn - i * STEP)));
        const value = Math.exp(log);
        chance[i] += value;
        total += value;
        meters += value * center;
      }
    }

  let x = 0;
  let y = 0;
  chance.forEach((c, i) => {
    x += c * Math.cos(rad(i * STEP));
    y += c * Math.sin(rad(i * STEP));
  });
  const turn = norm360((Math.atan2(y, x) * 180) / Math.PI);
  return { turn, error: halfWidth(chance, total, turn), meters: meters / total };
}

function lookUp(table, angle) {
  const at = norm360(angle) / STEP;
  const i = Math.floor(at);
  return table[i % table.length] * (1 - at + i) + table[(i + 1) % table.length] * (at - i);
}

/** 量到的值落在這裡的機會。量錯時只會偏遠，因為反射一定比直達慢 */
function likelihood({ meters, blocked }, expected) {
  const spread = blocked ? BLOCKED_SPREAD : SPREAD;
  const wrong = blocked ? BLOCKED_WRONG : WRONG;
  const off = meters - expected;
  const right = Math.exp(-0.5 * (off / spread) ** 2) / (spread * Math.sqrt(2 * Math.PI));
  return (1 - wrong) * right + (off > 0 && off < LATE ? wrong / LATE : 0) + 1e-4;
}

/** 以 turn 為中心，左右各要張開幾度才涵蓋 SURE 的機會 */
function halfWidth(chance, total, turn) {
  const byDistance = [...chance].map((c, i) => [Math.abs(norm180(i * STEP - turn)), c]).sort((a, b) => a[0] - b[0]);
  let sum = 0;
  for (const [away, c] of byDistance) if ((sum += c) >= SURE * total) return Math.ceil(away + STEP / 2);
  return 180;
}

/**
 * 找到方向後往箭頭走，依目前的距離決定要說什麼。start：轉圈時的距離；nearest：之後量到最近的距離。
 * 箭頭指的是從轉圈的位置看過去的方向，走近之後同樣的偏差會變成更大的角度。
 */
export function advice(start, nearest, meters) {
  if (meters <= 1.5) return "here";
  if (meters > Math.min(start, nearest) + 1.5) return "away";
  return meters < start * 0.4 ? "close" : "walk";
}
