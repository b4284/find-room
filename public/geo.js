// 純計算，不碰畫面，之後改做 App 也能沿用。

export const FRESH_MS = 15_000;
/** 誤差超過這個值（公尺）就要提醒，手機在戶外通常是 5 到 20 */
export const POOR_ACC = 50;
const WALK_M_PER_S = 80 / 60; // 步行每分鐘約 80 公尺
const EARTH_M = 6_371_000;
const rad = (d) => (d * Math.PI) / 180;
const deg = (r) => (r * 180) / Math.PI;

export const norm360 = (d) => ((d % 360) + 360) % 360;
/** 轉到 -180..180 */
export const norm180 = (d) => norm360(d + 180) - 180;

export function distance(a, b) {
  const s =
    Math.sin(rad(b.lat - a.lat) / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 2 * EARTH_M * Math.asin(Math.min(1, Math.sqrt(s)));
}

/** 從 a 看 b 的方位，正北 0、正東 90 */
export function bearing(a, b) {
  const dLng = rad(b.lng - a.lng);
  const y = Math.sin(dLng) * Math.cos(rad(b.lat));
  const x =
    Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) -
    Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(dLng);
  return norm360(deg(Math.atan2(y, x)));
}

/** 超過 15 秒沒更新，就把這段時間可能走的距離算進誤差 */
export const drift = (ageMs) => (ageMs < FRESH_MS ? 0 : (ageMs / 1000) * WALK_M_PER_S);

/**
 * 我和對方的關係。mode：
 * - arrow：兩邊的位置都新，方向可信。誤差大時，要離得夠遠（誤差在距離兩成內）才算
 * - sector：只知道大概方向，spread 是左右各幾度
 * - near：誤差範圍已經蓋到我，方向沒有意義
 */
export function relate(me, them, now) {
  const myAge = now - me.at;
  const age = now - them.at;
  const fresh = age < FRESH_MS && myAge < FRESH_MS;
  const dist = distance(me, them);
  const radius = me.acc + them.acc + drift(myAge) + drift(age);
  const base = { dist, radius, fresh, bearing: bearing(me, them) };
  if (radius >= dist) return { ...base, mode: "near", spread: 180 };
  const spread = deg(Math.asin(radius / dist));
  const limit = radius > POOR_ACC ? 12 : 35;
  return { ...base, mode: fresh && spread <= limit ? "arrow" : "sector", spread };
}

/**
 * 把聲音量到的疊到 GPS 算出的關係上。gps：relate() 的結果，可以是 null；sound：FindBySound.view() 的結果。
 * 聲音還沒有距離時照舊。有距離沒方向時，GPS 的誤差比這個距離小才沿用 GPS 的方向，否則是 ring：在這個距離的圈上，不知道哪一邊。
 * 聲音的方向是相對於手機的，沒有指南針也能用，這時 bearing 是和手機頂部的夾角，relative 是 true。
 */
export function addSound(gps, sound, heading) {
  if (!sound || sound.meters === null) return gps;
  const dist = sound.meters;
  const base = { dist, fresh: true, sound: true };
  if (sound.angle !== null) {
    const spread = sound.error;
    return { ...base, mode: sound.rough ? "sector" : "arrow", spread, radius: sound.rough ? 0.3 : Math.max(0.3, dist * Math.sin(rad(spread))), bearing: norm360((heading ?? 0) + sound.angle), relative: heading === null };
  }
  // 對方就在 GPS 的誤差範圍內時，GPS 的方向可能完全相反
  if (gps && gps.mode !== "near" && gps.fresh && gps.radius < dist) {
    const spread = deg(Math.asin(gps.radius / dist));
    return { ...gps, ...base, mode: spread <= 35 ? gps.mode : "sector", spread, radius: 0.5 };
  }
  return { ...base, mode: "ring", spread: 180, radius: 0, bearing: 0 };
}

/** 別支手機傳來的方向。格式不對就是 null */
export function cleanDirection({ bearing, err, age }) {
  if (![bearing, err, age].every(Number.isFinite) || err < 0 || err > 180 || age < 0) return null;
  return { bearing: norm360(bearing), error: err, age };
}

const COMPASS_ERROR = 15; // 手機指南針平常的誤差，這台的要自己算進去
const DIRECTION_FRESH_MS = 10_000;

/**
 * 把 app 聽出來的方向疊上去。direction：{ bearing, error, age }，從我這裡看過去、以北方為準。
 * 它經過兩支手機的指南針，所以一律畫成扇形。距離仍然是 GPS 的，GPS 的方向比較準時就不用它。
 * old：方向是一陣子以前的，fresh 仍然是指 GPS 的位置。
 */
export function addDirection(rel, direction) {
  if (!rel || rel.sound || !direction) return rel;
  const spread = Math.hypot(direction.error, COMPASS_ERROR);
  if (spread > 90 || (rel.mode !== "near" && rel.fresh && rel.spread <= spread)) return rel;
  return { ...rel, mode: "sector", spread, bearing: direction.bearing, heard: true, old: direction.age >= DIRECTION_FRESH_MS };
}

/** 剛拿到精準定位後，忽略緊接著來的粗略定位（例如只靠基地台） */
export function acceptFix(old, next) {
  if (!old) return true;
  const dt = (next.at - old.at) / 1000;
  if (dt < 0) return false;
  return dt > 10 || next.acc <= 3 * (old.acc + 2 * dt) + 10;
}

/**
 * 由手機姿態算出面向的方位。把「手機上緣」和「螢幕背面」兩個方向的水平分量相加，
 * 平放和直立拿著都能用。
 */
export function headingFromOrientation(alpha, beta, gamma) {
  const [a, b, g] = [rad(alpha), rad(beta), rad(gamma)];
  const east =
    -Math.sin(a) * Math.cos(b) - Math.cos(a) * Math.sin(g) - Math.sin(a) * Math.sin(b) * Math.cos(g);
  const north =
    Math.cos(a) * Math.cos(b) - Math.sin(a) * Math.sin(g) + Math.cos(a) * Math.sin(b) * Math.cos(g);
  return norm360(deg(Math.atan2(east, north)));
}

const STEPS = [1, 2, 5];
/** 雷達外圈代表的距離：20、50、100、200……。least：最小要多大 */
export function niceRange(meters, least = 20) {
  for (let p = 1; ; p *= 10) {
    for (const s of STEPS) if (s * p >= Math.max(least, meters)) return s * p;
  }
}

export function formatMeters(m) {
  if (m < 100) return `${Math.max(1, Math.round(m))} 公尺`;
  if (m < 995) return `${Math.round(m / 10) * 10} 公尺`;
  if (m < 9950) return `${(m / 1000).toFixed(1)} 公里`;
  return `${Math.round(m / 1000)} 公里`;
}

export function describeDistance(r) {
  if (r.mode === "near" || (r.heard && r.radius >= r.dist)) return `${formatMeters(r.dist + r.radius)}內`;
  if (r.mode === "arrow" || r.mode === "ring" || r.sound) return `約 ${formatMeters(r.dist)}`;
  const from = formatMeters(r.dist - r.radius);
  const to = formatMeters(r.dist + r.radius);
  if (from === to) return `約 ${to}`;
  const unit = to.slice(-2);
  return `${from.endsWith(unit) ? from.slice(0, -3) : from}–${to}`;
}

const COMPASS = ["北", "東北", "東", "東南", "南", "西南", "西", "西北"];
const RELATIVE = ["正前方", "右前方", "右邊", "右後方", "正後方", "左後方", "左邊", "左前方"];

/** heading 為 null 表示沒有指南針，改說東南西北 */
export function describeDirection(r, heading) {
  if (r.mode === "ring") return "方向還不知道";
  if (r.mode === "near") return r.radius > POOR_ACC ? "方向不確定" : "就在附近";
  if (r.relative) heading = 0;
  const words = heading === null ? COMPASS : RELATIVE;
  const word = words[Math.round(norm360(r.bearing - (heading ?? 0)) / 45) % 8];
  if (r.mode === "arrow") return heading === null ? `${word}方` : word;
  return `大約${heading === null ? `${word}方` : word}`;
}

export function describeAge(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 5) return "剛剛更新";
  if (s < 60) return `${s} 秒前更新`;
  return `${Math.floor(s / 60)} 分鐘前更新`;
}
