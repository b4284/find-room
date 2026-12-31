// 發光的節奏。發光的手機照著閃，找人的手機用鏡頭認出同一個節奏。

/** 每一格多久。最快也要兩格才閃一次，所以每秒最多閃 2 次。每秒超過 3 次可能誘發癲癇，不要調快 */
export const CHIP_MS = 250;

/**
 * 1 是亮、0 是暗，15 格一輪。這是 m-sequence：和自己錯開任何幾格、或亮暗顛倒，都不像原本的節奏，
 * 所以方向燈、招牌這類固定節奏的閃光，以及相機跟著變暗的背景，都不容易被誤認。
 */
export const CODE = [1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 1, 0, 1, 1, 1];
export const PERIOD_MS = CHIP_MS * CODE.length;

/** 開始後第 ms 毫秒該不該亮 */
export const litAt = (ms) => CODE[Math.floor(ms / CHIP_MS) % CODE.length] === 1;
