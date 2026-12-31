// 在背景分析錄音，畫面才不會卡住，下一段聲音也才能準時發出
import { measureGap } from "./ranging.js";

onmessage = ({ data: { id, args } }) => postMessage({ id, measured: measureGap(...args) });
