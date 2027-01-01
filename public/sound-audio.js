import { whilePrompting } from "./prompting.js";

export const canUseSound = Boolean(globalThis.AudioWorkletNode && globalThis.navigator?.mediaDevices?.getUserMedia);

/** 麥克風打不開的原因 */
export const micProblem = (e) =>
  e.name === "NotAllowedError"
    ? "沒有麥克風權限。請在瀏覽器的網站設定允許麥克風，再按一次。"
    : `麥克風打不開（${e.name}：${e.message}）`;

const KEEP_S = 15; // 只留最近幾秒的錄音，而且只在記憶體

/** 同時錄音和播放。錄音不會離開這台裝置 */
export class SoundAudio {
  #blocks = [];
  #end = 0;

  /** 要在使用者點擊的當下呼叫，瀏覽器才准發聲 */
  async open() {
    this.ctx = new AudioContext({ latencyHint: "interactive" });
    const resumed = this.ctx.resume();
    // 通話用的處理會把測距的聲音當成雜音或回音消掉，全部關閉
    const stream = await whilePrompting(
      navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
      }),
      "microphone",
    );
    this.track = stream.getAudioTracks()[0];
    // 等待允許的期間已經取消
    if (this.closed) return this.track.stop();
    await resumed;
    await this.ctx.audioWorklet.addModule("/recorder-worklet.js");
    const recorder = new AudioWorkletNode(this.ctx, "recorder", { channelCount: 1, channelCountMode: "explicit" });
    recorder.port.onmessage = ({ data }) => this.#keep(data);
    this.ctx.createMediaStreamSource(stream).connect(recorder);
    // 有些瀏覽器只執行有接到輸出的節點。recorder 不輸出聲音，所以不會有回授
    recorder.connect(this.ctx.destination);
  }

  get rate() {
    return this.ctx.sampleRate;
  }

  /** 錄到哪裡了 */
  get now() {
    return this.#end;
  }

  /** 錄到第幾秒了，和 time 用同一個時鐘 */
  get recorded() {
    return this.#end / this.rate;
  }

  /** 播放的時鐘，秒 */
  get time() {
    return this.ctx.currentTime;
  }

  get working() {
    return this.ctx.state === "running" && this.track.readyState === "live" && !this.track.muted;
  }

  /** 切到別的 App 再回來時，瀏覽器可能暫停了聲音 */
  resume() {
    this.ctx.resume().catch(() => {});
  }

  /** 關掉麥克風，丟掉錄音 */
  close() {
    this.closed = true;
    this.track?.stop();
    if (this.ctx && this.ctx.state !== "closed") this.ctx.close().catch(() => {});
    this.#blocks = [];
  }

  /** 從呼叫 play 到真的發出聲音，大約幾秒 */
  get latency() {
    return Math.min(this.ctx.outputLatency || 0.1, 1);
  }

  /** at：什麼時候（time 的時鐘），省略就是現在 */
  play(samples, at = 0) {
    const buffer = this.ctx.createBuffer(1, samples.length, this.rate);
    buffer.copyToChannel(samples, 0);
    const source = this.ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(this.ctx.destination);
    source.start(at);
  }

  /** 從 start 到現在的錄音 */
  since(start) {
    const out = new Float32Array(Math.max(0, this.#end - start));
    for (const b of this.#blocks) {
      if (b.start >= start) out.set(b.samples, b.start - start);
      else if (b.start + b.samples.length > start) out.set(b.samples.subarray(start - b.start), 0);
    }
    return out;
  }

  #keep(block) {
    this.#blocks.push(block);
    this.#end = block.start + block.samples.length;
    while (this.#blocks[0].start < this.#end - KEEP_S * this.rate) this.#blocks.shift();
  }
}
