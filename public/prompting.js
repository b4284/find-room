const pending = new Set();

/**
 * 包住可能跳出權限詢問的呼叫，直到有結果。name 是 Permissions API 的名稱：
 * 已經允許或拒絕過就不會跳出詢問，不算。查不到的瀏覽器當作正在詢問。
 */
export async function whilePrompting(asking, name) {
  const me = {};
  pending.add(me);
  globalThis.navigator?.permissions
    ?.query({ name })
    .then(({ state }) => state !== "prompt" && pending.delete(me))
    .catch(() => {});
  try {
    return await asking;
  } finally {
    pending.delete(me);
  }
}

/** 是不是正在跳出權限詢問 */
export const prompting = () => pending.size > 0;
