// 兩台裝置共用的空氣：照真的時間走，每次 play 都把聲音經過房間加到兩份錄音裡
import { convolve, device, gaussian, random, room, SELF } from "./acoustics.js";

const RATE = 48000;

class FakeAudio {
  latency = 0.04; // 播放延遲
  #start = performance.now();
  heard = new Float32Array(40 * RATE);

  constructor(air, me, floor) {
    Object.assign(this, { air, me, rate: RATE });
    const rnd = random(me + 5);
    for (let i = 0; i < this.heard.length; i++) this.heard[i] = floor * gaussian(rnd);
  }
  get time() {
    return (performance.now() - this.#start) / 1000;
  }
  get recorded() {
    return Math.max(0, this.time - 0.06); // 錄音晚一點才交給網頁
  }
  get now() {
    return Math.floor(this.recorded * RATE);
  }
  play(samples, at = 0) {
    this.air.spread(this, samples, Math.max(at, this.time) + this.latency);
  }
  since(start) {
    return this.heard.slice(start, this.now);
  }
}

export class FakeAir {
  constructor(meters, { direct = 0.6, wall = false, seed = 1 } = {}) {
    this.a = new FakeAudio(this, 0, 0.0004);
    this.b = new FakeAudio(this, 1, 0.002);
    const rnd = random(seed * 7919);
    // 每個喇叭到每支麥克風的回音，[喇叭][麥克風]
    this.paths = [0, 1].map((from) =>
      [0, 1].map((to) => {
        const own = from === to;
        const h = room(rnd, RATE, own ? SELF : meters, own ? 1 : direct, wall && !own);
        const gain = own ? [0.7, 0.08][to] * SELF : [0.012, 0.06][to]; // 平板的喇叭比手機小聲
        return convolve(h, device(random(seed * 100 + from + 1), RATE)).map((v) => v * gain);
      }),
    );
  }

  spread(from, samples, at) {
    for (const to of [this.a, this.b]) {
      const sound = convolve(samples, this.paths[from.me][to.me]);
      const first = Math.round(at * RATE);
      for (let i = 0; i < sound.length && first + i < to.heard.length; i++) to.heard[first + i] += sound[i];
    }
  }
}
