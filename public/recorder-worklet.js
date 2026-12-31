// 在音訊執行緒把麥克風的聲音交給網頁，並附上位置，才知道每一段是什麼時候錄的
const BLOCK = 2048;

class Recorder extends AudioWorkletProcessor {
  #block = new Float32Array(BLOCK);
  #filled = 0;

  process([input]) {
    // 沒有輸入時補零，後面的位置才不會往前移
    if (input[0]) this.#block.set(input[0], this.#filled);
    this.#filled += 128;
    if (this.#filled === BLOCK) {
      const end = currentFrame + 128;
      this.port.postMessage({ start: end - BLOCK, samples: this.#block }, [this.#block.buffer]);
      this.#block = new Float32Array(BLOCK);
      this.#filled = 0;
    }
    return true;
  }
}

registerProcessor("recorder", Recorder);
