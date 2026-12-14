// 对比：新规则自动生成（校对后）vs 人工修改稿（zh修改），一对一严格对齐
const fs = require("fs");
const path = require("path");

const BASE = "E:/阿月/技术员同志/测试/102692 I Loved Him Until That Winter/中英字幕";
const SRC = BASE + "/zh原版";
const AUTO = SRC + "/校对后";
const HUMAN = BASE + "/zh修改";

function parse(file) {
  let c = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const out = [];
  for (const blk of c.split(/\n{2,}/)) {
    const L = blk.split("\n").filter((x) => x.trim());
    const ti = L.findIndex((x) => /-->/.test(x));
    if (ti < 0) continue;
    const m = L[ti].match(/(\d+):(\d+):(\d+)[,.](\d+) --> (\d+):(\d+):(\d+)[,.](\d+)/);
    if (!m) continue;
    const ms = (h, mi, s, x) => (+h * 3600 + +mi * 60 + +s) * 1000 + +x;
    out.push({
      s: ms(m[1], m[2], m[3], m[4]),
      e: ms(m[5], m[6], m[7], m[8]),
      t: L.slice(ti + 1).join(" ").trim(),
    });
  }
  return out;
}

const norm = (s) =>
  (s || "")
    .replace(/[\s\u200b\uFEFF]/g, "")
    .replace(/[，。！？、；：“”‘’…—,.!?;:"'()（）《》【】\-_~·]/g, "");

// 字符级相似度（LCS 比）
function sim(a, b) {
  if (!a && !b) return 1;
  if (!a || !b) return 0;
  if (a === b) return 1;
  const m = a.length, n = b.length;
  const dp = new Array(n + 1).fill(0);
  for (let i = 1; i <= m; i += 1) {
    let prev = 0;
    for (let j = 1; j <= n; j += 1) {
      const tmp = dp[j];
      dp[j] = a[i - 1] === b[j - 1] ? prev + 1 : Math.max(dp[j], dp[j - 1]);
      prev = tmp;
    }
  }
  return (2 * dp[n]) / (m + n);
}

// 一对一匹配：返回 { matched: Map(srcIdx -> listIdx) }
function align(src, list) {
  const pairs = [];
  for (let i = 0; i < src.length; i += 1) {
    const a = src[i];
    for (let j = 0; j < list.length; j += 1) {
      const b = list[j];
      const ov = Math.min(a.e, b.e) - Math.max(a.s, b.s);
      const durMin = Math.min(a.e - a.s, b.e - b.s);
      const ovr = durMin > 0 ? ov / durMin : 0;
      const dt = Math.abs(a.s - b.s);
      const tx = sim(norm(a.t), norm(b.t));
      if (tx < 0.5 && !(dt <= 120 && ovr > 0.5)) continue;
      const score = tx * 100 + (dt <= 120 ? 40 : 0) + ovr * 20 - dt / 500;
      pairs.push({ i, j, score, tx, dt, ovr });
    }
  }
  pairs.sort((x, y) => y.score - x.score);
  const usedI = new Set(), usedJ = new Set(), matched = new Map();
  for (const p of pairs) {
    if (usedI.has(p.i) || usedJ.has(p.j)) continue;
    usedI.add(p.i); usedJ.add(p.j);
    matched.set(p.i, p.j);
  }
  return matched;
}

const files = fs.readdirSync(SRC).filter((f) => /^\d+.*\.srt$/i.test(f)).sort();
const S = {
  eps: 0, src: 0, auto: 0, human: 0,
  autoDel: [], humanDel: [], bothDel: 0,
  autoDelWrong: [], humanDelMissed: [],
  textChanged: [], timeMoved: [],
  autoAdded: 0, humanAdded: 0,
};

for (const f of files) {
  const ep = f.slice(0, 2);
  const src = parse(path.join(SRC, f));
  const autoF = path.join(AUTO, f), humF = path.join(HUMAN, f);
  if (!fs.existsSync(autoF) || !fs.existsSync(humF)) continue;
  const auto = parse(autoF), human = parse(humF);
  S.eps += 1; S.src += src.length; S.auto += auto.length; S.human += human.length;

  const ma = align(src, auto), mh = align(src, human);
  S.autoAdded += auto.length - ma.size;
  S.humanAdded += human.length - mh.size;

  for (let i = 0; i < src.length; i += 1) {
    const cue = src[i];
    const inA = ma.has(i), inH = mh.has(i);
    if (!inA) S.autoDel.push({ ep, text: cue.t, dur: (cue.e - cue.s) / 1000 });
    if (!inH) S.humanDel.push({ ep, text: cue.t, dur: (cue.e - cue.s) / 1000 });
    if (!inA && !inH) S.bothDel += 1;
    if (!inA && inH) S.autoDelWrong.push({ ep, text: cue.t, dur: (cue.e - cue.s) / 1000, human: human[mh.get(i)].t });
    if (inA && !inH) S.humanDelMissed.push({ ep, text: cue.t, dur: (cue.e - cue.s) / 1000 });
    if (inA && inH) {
      const a = auto[ma.get(i)], h = human[mh.get(i)];
      if (norm(a.t) !== norm(h.t)) S.textChanged.push({ ep, src: cue.t, auto: a.t, human: h.t });
      else if (Math.abs(a.s - h.s) > 200 || Math.abs(a.e - h.e) > 200) S.timeMoved.push({ ep, text: cue.t, a: a.s, h: h.s });
    }
  }
}

const pct = (a, b) => (b ? ((a / b) * 100).toFixed(1) : "0.0") + "%";
console.log("=== 总量 ===");
console.log(`集数 ${S.eps}｜原版 ${S.src}｜自动 ${S.auto}｜人工 ${S.human}`);
console.log(`自动删 ${S.autoDel.length}｜人工删 ${S.humanDel.length}｜两边都删 ${S.bothDel}`);
console.log(`自动删的命中率 ${S.bothDel}/${S.autoDel.length} = ${pct(S.bothDel, S.autoDel.length)}`);
console.log(`人工删的召回率 ${S.bothDel}/${S.humanDel.length} = ${pct(S.bothDel, S.humanDel.length)}`);
console.log(`自动误删 ${S.autoDelWrong.length}｜人工删漏掉 ${S.humanDelMissed.length}`);
console.log(`文字不同 ${S.textChanged.length}｜时间不同 ${S.timeMoved.length}｜自动新增 ${S.autoAdded}｜人工新增 ${S.humanAdded}`);

console.log("\n=== 自动误删（人工保留）===");
S.autoDelWrong.forEach((x) => console.log(`  ${x.ep} ${x.dur.toFixed(2)}s ${JSON.stringify(x.text)} → 人工: ${JSON.stringify(x.human)}`));

console.log("\n=== 人工删了、自动没删 ===");
S.humanDelMissed.forEach((x) => console.log(`  ${x.ep} ${x.dur.toFixed(2)}s ${JSON.stringify(x.text)}`));

console.log("\n=== 文字差异（前 40）===");
S.textChanged.slice(0, 40).forEach((x) => console.log(`  ${x.ep} 原:${JSON.stringify(x.src)}\n      自动:${JSON.stringify(x.auto)}\n      人工:${JSON.stringify(x.human)}`));

console.log("\n=== 时间差异（前 20）===");
S.timeMoved.slice(0, 20).forEach((x) => console.log(`  ${x.ep} ${JSON.stringify(x.text)} 自动 ${(x.a / 1000).toFixed(2)}s 人工 ${(x.h / 1000).toFixed(2)}s`));

fs.writeFileSync("_dev/compare-102692.json", JSON.stringify(S, null, 1));
