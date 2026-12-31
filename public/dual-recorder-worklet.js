// 把麥克風的每個聲道原樣交給網頁，並附上位置和實際的聲道數
const BLOCK = 2048;

class DualRecorder extends AudioWorkletProcessor {
  #channels = [new Float32Array(BLOCK), new Float32Array(BLOCK)];
  #filled = 0;
  #count = 0;

  process([input]) {
    this.#count = Math.max(this.#count, input.length);
    for (const [c, samples] of input.slice(0, 2).entries()) this.#channels[c].set(samples, this.#filled);
    this.#filled += 128;
    if (this.#filled === BLOCK) {
      const channels = this.#channels;
      this.port.postMessage({ start: currentFrame + 128 - BLOCK, count: this.#count, channels }, channels.map((c) => c.buffer));
      this.#channels = [new Float32Array(BLOCK), new Float32Array(BLOCK)];
      this.#filled = 0;
      this.#count = 0;
    }
    return true;
  }
}

registerProcessor("dual-recorder", DualRecorder);
