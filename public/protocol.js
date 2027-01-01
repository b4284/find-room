// 網頁和伺服器共用的規則

// 房間代碼：8 碼，去掉容易看錯的 0 1 i l o。只用來找到房間，不是金鑰
export const ROOM_CODE = /^[2-9a-hjkmnp-z]{8}$/;
const ALPHABET = "23456789abcdefghjkmnpqrstuvwxyz";

export function newRoomCode() {
  // 字母表 31 個字，丟掉 248 以上的值，讓每個字機率相同
  let code = "";
  while (code.length < 8) {
    const [n] = crypto.getRandomValues(new Uint8Array(1));
    if (n < 248) code += ALPHABET[n % 31];
  }
  return code;
}

const MAX_AGE_MS = 60 * 60_000;

/** 別人的狀態解密後也不能照單全收，格式不對的欄位要擋掉 */
export function cleanState(raw) {
  return {
    seq: Number.isFinite(raw?.seq) ? raw.seq : 0,
    name: cleanName(raw?.name),
    away: raw?.away === true,
    flashCode: raw?.flashCode === true, // 發光時照著 flash-code.js 的節奏，鏡頭才認得出來
    steady: raw?.steady === true, // 設定了減少動態效果，螢幕不會閃
    beacon: ["self", "called"].includes(raw?.beacon) ? raw.beacon : false,
    soundOk: raw?.soundOk === true, // 按「用聲音找」時，能不能回應
    app: raw?.app === true, // Android app 才會送，網頁不送
    pos: cleanPos(raw?.pos),
  };
}

export function cleanName(name) {
  const text = typeof name === "string" ? name.replace(/\p{C}/gu, "").trim() : "";
  return [...text].slice(0, 16).join("") || "訪客";
}

export function cleanPos(pos) {
  const { lat, lng, acc, age } = pos ?? {};
  if (![lat, lng, acc, age].every(Number.isFinite)) return null;
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180 || acc < 0) return null;
  return { lat, lng, acc: Math.min(acc, 100_000), age: Math.min(Math.max(age, 0), MAX_AGE_MS) };
}
