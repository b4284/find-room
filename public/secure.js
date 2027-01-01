// 端對端加密。金鑰在邀請連結的 # 後面，瀏覽器不會把這一段送給伺服器。

const KEY = /^[A-Za-z0-9_-]{22}$/; // 128 bits 的 base64url
const utf8 = new TextEncoder();

const toBase64 = (bytes) => btoa(String.fromCharCode(...bytes));
const fromBase64 = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

export const isRoomKey = (text) => KEY.test(text);
const keyBytes = (roomKey) => fromBase64(roomKey.replaceAll("-", "+").replaceAll("_", "/"));

export function newRoomKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return toBase64(bytes).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

const hex = (buffer) => [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");
const sha256 = async (text) => hex(await crypto.subtle.digest("SHA-256", utf8.encode(text)));

/** 和伺服器用同一個算法，由 memberKey 得到公開的 id */
export const publicId = async (memberKey) => (await sha256(memberKey)).slice(0, 16);

/** 由房間金鑰和用途算出 length 個 byte 的隨機碼。知道金鑰的人算出來都一樣，外人猜不到 */
export async function deriveCode(roomKey, purpose, length) {
  const base = await crypto.subtle.importKey("raw", keyBytes(roomKey), "HKDF", false, ["deriveBits"]);
  const params = { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: utf8.encode(purpose) };
  return new Uint8Array(await crypto.subtle.deriveBits(params, base, length * 8));
}

export class SecureRoom {
  #aes;
  #seq = 0;

  /**
   * code：房間代碼；roomKey：連結裡的金鑰；deviceKey：這支手機的密鑰。
   * memberKey 每個房間都不同，伺服器無法看出同一支手機進過哪些房間。
   */
  static async open(code, roomKey, deviceKey) {
    const room = new SecureRoom();
    room.code = code;
    room.memberKey = await sha256(`${deviceKey}:${code}`);
    room.id = await publicId(room.memberKey);
    const base = await crypto.subtle.importKey("raw", keyBytes(roomKey), "HKDF", false, ["deriveKey"]);
    room.#aes = await crypto.subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt: utf8.encode(code), info: utf8.encode("find-room v2") },
      base,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    );
    return room;
  }

  /** 給全房間看的狀態 */
  sealState = (state) => this.#seal(state, `state|${this.id}`);
  openState = (data, from) => this.#open(data, `state|${from}`);

  /** 只給一個人的訊息 */
  sealMessage = (msg, to) => this.#seal(msg, `msg|${this.id}|${to}`);
  openMessage = (data, from) => this.#open(data, `msg|${from}|${this.id}`);

  // context 把密文綁定寄件人、收件人和房間，伺服器不能把一個人的位置換成另一個人的。
  // seq 只會變大，收到比較小的就是舊訊息重播。
  async #seal(body, context) {
    this.#seq = Math.max(this.#seq + 1, Date.now());
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const plain = utf8.encode(JSON.stringify({ ...body, seq: this.#seq }));
    const sealed = await crypto.subtle.encrypt(this.#params(iv, context), this.#aes, plain);
    return toBase64(new Uint8Array([...iv, ...new Uint8Array(sealed)]));
  }

  /** 金鑰不同或內容被改過時回傳 null */
  async #open(data, context) {
    try {
      const bytes = fromBase64(data);
      const params = this.#params(bytes.subarray(0, 12), context);
      const plain = await crypto.subtle.decrypt(params, this.#aes, bytes.subarray(12));
      return JSON.parse(new TextDecoder().decode(plain));
    } catch {
      return null;
    }
  }

  #params(iv, context) {
    return { name: "AES-GCM", iv, additionalData: utf8.encode(`${this.code}|${context}`) };
  }
}
