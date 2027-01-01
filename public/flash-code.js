// 發光的節奏。發光的手機照著閃，找人的手機用鏡頭認出同一個節奏。

/**
 * 每一格多久。最快兩格閃一次，所以兩次閃光至少隔 360 毫秒，任何一秒內最多 3 次。
 * 這是光敏性癲癇的安全上限（WCAG 2.3.1、ITU-R BT.1702），不要再調快。
 */
export const CHIP_MS = 180;

/**
 * 1 是亮、0 是暗，19 格一輪。同樣的亮度最多連續兩格，變化越密，越快認得出來。
 * 這一組是用程式挑的：只看其中 8 格，也不像別的 8 格，或方向燈那種固定節奏。
 */
export const CODE = [1, 0, 0, 1, 0, 1, 1, 0, 0, 1, 0, 1, 0, 1, 0, 0, 1, 1, 0];
export const PERIOD_MS = CHIP_MS * CODE.length;

/** 開始後第 ms 毫秒該不該亮 */
export const litAt = (ms) => CODE[Math.floor(ms / CHIP_MS) % CODE.length] === 1;
