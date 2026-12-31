// 房間代碼：8 碼，去掉容易看錯的 0 1 i l o（約 40 bits，無法用猜的）
export const ROOM_CODE = /^[2-9a-hjkmnp-z]{8}$/;

const MAX_AGE_MS = 60 * 60_000;

export function cleanName(name) {
  const text = typeof name === "string" ? name.replace(/\p{C}/gu, "").trim() : "";
  return [...text].slice(0, 16).join("") || "訪客";
}

export function cleanPos({ lat, lng, acc, age }, now) {
  if (![lat, lng, acc, age].every(Number.isFinite)) return null;
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180 || acc < 0) return null;
  return { lat, lng, acc: Math.min(acc, 100_000), at: now - Math.min(Math.max(age, 0), MAX_AGE_MS) };
}
