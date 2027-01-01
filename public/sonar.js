// 正在發聲時，從圖上自己的位置擴散出去的淡色虛線波，像潛水艇的聲納

const R = 150; // 圖的外圈，見 radar.js
const FROM = 14; // 從「我」的箭頭外面開始
const EVERY = 2; // 每幾段聲音出一圈。每段都出會太密
const TRAVEL = 4; // 走到外圈要幾段的時間
const STILL = [0.35, 0.7]; // 減少動態效果時，不動的兩圈停在哪

/** 第 beat 段時，各圈走了幾成（0 剛出發，1 到外圈）。beat 可以有小數 */
export function waves(beat) {
  const list = [];
  for (let born = Math.floor(beat / EVERY) * EVERY; born >= 0 && beat - born < TRAVEL; born -= EVERY) list.push((beat - born) / TRAVEL);
  return list;
}

export class Sonar {
  #rings;
  #frame = null;
  #still = matchMedia("(prefers-reduced-motion: reduce)");

  /** beat()：現在發到第幾段，沒有真的在發聲時是 null */
  constructor(parent, beat) {
    this.beat = beat;
    this.#rings = Array.from({ length: TRAVEL / EVERY }, () => {
      const ring = document.createElementNS("http://www.w3.org/2000/svg", "circle");
      // pathLength 固定，虛線會跟著圈一起變大，不會繞著圈跑
      for (const [k, v] of Object.entries({ class: "sonar", cx: 180, cy: 180, pathLength: 96 })) ring.setAttribute(k, v);
      parent.append(ring);
      return ring;
    });
    this.#draw([]);
  }

  /** 狀況可能變了。正在發聲就開始動，停了會自己收掉 */
  update() {
    if (this.#frame === null) this.#step();
  }

  #step() {
    this.#frame = null;
    const beat = this.beat();
    if (beat === null) return this.#draw([]);
    if (this.#still.matches) return this.#draw(STILL);
    this.#draw(waves(beat));
    this.#frame = requestAnimationFrame(() => this.#step());
  }

  #draw(list) {
    this.#rings.forEach((ring, i) => {
      const far = list[i];
      ring.toggleAttribute("hidden", far === undefined);
      if (far === undefined) return;
      ring.setAttribute("r", (FROM + (R - FROM) * far).toFixed(1));
      ring.style.opacity = (0.75 * (1 - far) ** 0.7).toFixed(2); // 越遠越淡
    });
  }
}
