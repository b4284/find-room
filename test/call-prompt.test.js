import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";

// 只補上 CallPrompt 用得到的瀏覽器功能
const elements = new Map();
const element = () => ({
  open: false,
  handlers: [],
  showModal() {
    this.open = true;
  },
  close() {
    this.open = false;
    for (const run of this.handlers) run();
  },
  addEventListener(_, run) {
    this.handlers.push(run);
  },
});
globalThis.document = { getElementById: (id) => elements.get(id) ?? elements.set(id, element()).get(id) };
const { CallPrompt, REFUSED_MS } = await import("../public/call-prompt.js");
mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });

let sent, allowed, prompt;
const shown = () => elements.get("flash-prompt").open;
const press = (id) => elements.get(id).onclick();
beforeEach(() => {
  elements.clear();
  [sent, allowed] = [[], []];
  prompt = new CallPrompt({ send: (to, body) => sent.push([to, body.kind, body.why]), allow: (from) => allowed.push(from) });
});

test("先問，按了允許才開始", () => {
  prompt.ask("a", "小安");
  assert.ok(shown());
  assert.deepEqual(allowed, []);
  assert.deepEqual(sent, [["a", "call-ask", undefined]]);
  press("flash-yes");
  assert.deepEqual(allowed, ["a"]);
  assert.ok(!shown());
  assert.equal(sent.length, 1); // 允許不會同時回拒絕
});

test("拒絕或按返回鍵都回 refused，10 秒內不再跳出詢問", () => {
  prompt.ask("a", "小安");
  press("flash-no");
  prompt.ask("a", "小安");
  assert.ok(!shown());
  assert.deepEqual(sent.slice(1), [["a", "call-no", "refused"], ["a", "call-no", "refused"]]);
  mock.timers.tick(REFUSED_MS);
  prompt.ask("a", "小安");
  assert.ok(shown());
  elements.get("flash-prompt").close();
  assert.deepEqual(sent.at(-1), ["a", "call-no", "refused"]);
  assert.deepEqual(allowed, []);
});

test("沒有人按：30 秒後收起來，不會開始", () => {
  prompt.ask("a", "小安");
  mock.timers.tick(30_000);
  assert.ok(!shown());
  assert.deepEqual(sent.at(-1), ["a", "call-no", "timeout"]);
  assert.deepEqual(allowed, []);
});

test("正在問時，別人的請求回忙碌；只有同一個人能收回", () => {
  prompt.ask("a", "小安");
  prompt.ask("b", "小白");
  assert.deepEqual(sent.at(-1), ["b", "call-no", "busy"]);
  prompt.withdraw("b");
  assert.ok(shown());
  prompt.withdraw("a");
  assert.ok(!shown());
  assert.equal(sent.length, 2);
});
