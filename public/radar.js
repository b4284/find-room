import { niceRange, norm360, POOR_ACC } from "./geo.js";

const C = 180; // 中心
const R = 150; // 外圈半徑
const $ = (id) => document.getElementById(id);

function svg(tag, cls, parent) {
  const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
  el.setAttribute("class", cls);
  parent.append(el);
  return el;
}
const set = (el, attrs) => {
  for (const k in attrs) el.setAttribute(k, attrs[k]);
};
const at = (angle, r) => {
  const a = (angle * Math.PI) / 180;
  return [C + r * Math.sin(a), C - r * Math.cos(a)];
};
const xy = (p) => p.map((n) => n.toFixed(1)).join(" ");

const marks = new Map();
let lastRange = 20;

function makeMark(id, onPick) {
  const dot = svg("g", "dot", $("dots"));
  dot.addEventListener("click", () => onPick(id));
  const hit = svg("circle", "", dot);
  set(hit, { r: 15 });
  return {
    blur: svg("circle", "blur", $("blurs")),
    pointer: svg("path", "", $("pointers")),
    dot,
    letter: svg("text", "", dot),
  };
}

/** items：[{ id, letter, color, rel, selected }]，rel 是 geo.relate() 的結果 */
export function drawRadar(items, heading, onPick) {
  const focus = items.find((i) => i.selected);
  // 誤差蓋過我時，放大範圍讓整個誤差圈看得到
  const extent = ({ rel }) => Math.max(1.1 * rel.dist, rel.mode === "near" ? rel.dist + rel.radius : 0);
  const wanted = focus ? extent(focus) : Math.max(0, ...items.map(extent));
  // 聲音量得比較準，可以放大到 5 公尺。剛好在邊界時不要一直切換
  const close = focus?.rel.sound;
  const range = close && lastRange <= 20 && wanted <= lastRange && wanted > lastRange * 0.4 ? lastRange : niceRange(wanted, close ? 5 : 20);
  lastRange = range;
  $("range-half").textContent = label(range / 2);
  $("range-full").textContent = label(range);
  const [nx, ny] = at(-(heading ?? 0), R + 15);
  $("north").toggleAttribute("hidden", Boolean(focus?.rel.relative)); // 上方是手機的前方，不是北方
  $("north").setAttribute("transform", `translate(${nx.toFixed(1)} ${ny.toFixed(1)})`);

  const seen = new Set();
  for (const { id, letter, color, rel, selected } of items) {
    seen.add(id);
    if (!marks.has(id)) marks.set(id, makeMark(id, onPick));
    const m = marks.get(id);
    const angle = norm360(rel.bearing - (heading ?? 0));
    // 超出範圍的人停在外圈
    const r = Math.min(rel.dist / range, 1) * R;
    const [x, y] = at(angle, r);
    const stale = rel.fresh ? "" : " stale";

    const [bx, by] = at(angle, (rel.dist / range) * R);
    set(m.blur, { cx: bx.toFixed(1), cy: by.toFixed(1), r: ((rel.radius / range) * R).toFixed(1) });
    m.blur.setAttribute("class", `blur${stale}`);
    m.blur.style.setProperty("--c", color);

    let d = "";
    let cls = "pointer";
    const ring = rel.mode === "ring";
    if (ring) {
      // 只知道距離，不知道哪一邊
      cls = "distance-ring";
      const q = Math.max(r, 16);
      d = `M${C} ${C - q} A${q} ${q} 0 1 1 ${C - 0.01} ${C - q}`;
    } else if (selected && rel.mode === "arrow" && r > 50) {
      const tip = at(angle, r - 21);
      const back = r - 33;
      d = `M${xy(at(angle, 24))} L${xy(tip)} M${xy(at(angle - 420 / back, back))} L${xy(tip)} L${xy(at(angle + 420 / back, back))}`;
    } else if (selected && rel.mode === "sector") {
      cls = "wedge";
      const big = rel.spread > 90 ? 1 : 0;
      d = `M${C} ${C} L${xy(at(angle - rel.spread, R))} A${R} ${R} 0 ${big} 1 ${xy(at(angle + rel.spread, R))} Z`;
    }
    m.pointer.setAttribute("d", d);
    m.pointer.setAttribute("class", cls + (rel.old ? " stale" : stale));
    m.pointer.style.setProperty("--c", color);

    m.dot.setAttribute("transform", `translate(${x.toFixed(1)} ${y.toFixed(1)})`);
    const vague = rel.mode === "near" && rel.radius > POOR_ACC ? " vague" : "";
    m.dot.setAttribute("class", `dot${stale}${vague}`);
    m.dot.style.setProperty("--c", color);
    m.letter.textContent = letter;
    m.dot.style.display = m.blur.style.display = ring ? "none" : "";
  }
  for (const [id, m] of marks) {
    if (seen.has(id)) continue;
    m.blur.remove();
    m.pointer.remove();
    m.dot.remove();
    marks.delete(id);
  }
}

const label = (m) => (m < 1000 ? `${m} 公尺` : `${m / 1000} 公里`);
