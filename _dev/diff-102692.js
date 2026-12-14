// 以「原版」为锚点，按「文字 + 时间」双重匹配，对比「校对后」与人工稿「zh修改」
const fs = require("fs");
const path = require("path");

const BASE = "E:/阿月/技术员同志/测试/102692 I Loved Him Until That Winter/中英字幕";
const AUTO = path.join(BASE, "zh原版", "校对后");
const MANUAL = path.join(BASE, "zh修改");
const ORIG = path.join(BASE, "zh原版");

function parseSrt(text) {
  const clean = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const cues = [];
  for (const b of clean.split(/\n{2,}/)) {
    const lines = b.split("\n").filter((l) => l.trim() !== "");
    const ti = lines.findIndex((l) => /\d{2}:\d{2}:\d{2}[,.]\d{3}\s*-->/.test(l));
    if (ti < 0) continue;
    const m = lines[ti].match(/(\d{2}):(\d{2}):(\d{2})[,.](\d{3})\s*-->\s*(\d{2}):(\d{2}):(\d{2})[,.](\d{3})/);
    if (!m) continue;
    const ms = (h, mi, s, x) => (+h * 3600 + +mi * 60 + +s) * 1000 + +x;
    cues.push({
      start: ms(m[1], m[2], m[3], m[4]),
      end: ms(m[5], m[6], m[7], m[8]),
      text: lines.slice(ti + 1).join(" ").trim(),
    });
  }
  return cues;
}

const norm = (s) => (s || "").replace(/[\s\u200b]/g, "").replace(/[，。！？、；：“”‘’…—,.!?;:"'()（）《》]/g, "");

function readDir(dir) {
  const out = {};
  for (const f of fs.readdirSync(dir)) {
    if (!/\.srt$/i.test(f)) continue;
    out[f] = parseSrt(fs.readFileSync(path.join(dir, f), "utf8"));
  }
  return out;
}

// 每个原版条目 → 另一份里的对应条目（或 deleted / changed）
function match(orig, other) {
  const used = new Set();
  const res = new Array(orig.length).fill(null);
  const O = orig.map((c) => norm(c.text));
  const P = other.map((c) => norm(c.text));

  // 1) 文字相同 + 时间接近
  for (let i = 0; i < orig.length; i += 1) {
    let best = -1, bestD = 1e9;
    for (let j = 0; j < other.length; j += 1) {
      if (used.has(j) || P[j] !== O[i]) continue;
      const d = Math.abs(other[j].start - orig[i].start);
      if (d <= 400 && d < bestD) { best = j; bestD = d; }
    }
    if (best >= 0) { used.add(best); res[i] = { kind: "kept", cue: other[best] }; }
  }
  // 2) 文字相同但时间差很远（被挪过）
  for (let i = 0; i < orig.length; i += 1) {
    if (res[i]) continue;
    let best = -1, bestD = 1e9;
    for (let j = 0; j < other.length; j += 1) {
      if (used.has(j) || P[j] !== O[i]) continue;
      const d = Math.abs(other[j].start - orig[i].start);
      if (d < bestD) { best = j; bestD = d; }
    }
    if (best >= 0 && bestD <= 3000) { used.add(best); res[i] = { kind: "moved", cue: other[best] }; }
  }
  // 3) 时间接近但文字不同（人工改写）
  for (let i = 0; i < orig.length; i += 1) {
    if (res[i]) continue;
    let best = -1, bestD = 1e9;
    for (let j = 0; j < other.length; j += 1) {
      if (used.has(j)) continue;
      const d = Math.abs(other[j].start - orig[i].start);
      if (d <= 200 && d < bestD) { best = j; bestD = d; }
    }
    if (best >= 0) { used.add(best); res[i] = { kind: "changed", cue: other[best] }; }
  }
  // 4) 其余为删除
  for (let i = 0; i < orig.length; i += 1) if (!res[i]) res[i] = { kind: "deleted" };
  return res;
}

const auto = readDir(AUTO);
const manual = readDir(MANUAL);
const orig = readDir(ORIG);

const R = {
  delOk: [], delWrong: [], missedDel: [],
  moveOk: [], moveWrong: [], moveMissed: [],
  extOnly: [], rewrite: [], clean: 0,
};
const perEp = {};

let total = 0;
for (const name of Object.keys(orig).filter((n) => n.endsWith(".srt")).sort()) {
  const o = orig[name];
  const a = match(o, auto[name] || []);
  const h = match(o, manual[name] || []);
  total += o.length;
  const ep = name.slice(0, 2);
  perEp[ep] = perEp[ep] || { total: 0, delWrong: 0, delOk: 0, moveWrong: 0 };

  for (let k = 0; k < o.length; k += 1) {
    const base = o[k], sa = a[k], sh = h[k];
    perEp[ep].total += 1;

    // 人工怎么处理这条
    const hDel = sh.kind === "deleted";
    const hMoved = (sh.kind === "kept" || sh.kind === "moved") &&
      Math.abs(sh.cue.start - base.start) > 200;
    const hExtOnly = sh.kind === "kept" && Math.abs(sh.cue.end - base.end) > 200 && !hMoved;

    // 自动怎么处理
    const aDel = sa.kind === "deleted";
    const aMoved = sa.kind === "moved" && Math.abs(sa.cue.start - base.start) > 200;
    const aExtOnly = sa.kind === "kept" && Math.abs(sa.cue.end - base.end) > 200;

    if (aDel && hDel) R.delOk.push({ ep, text: base.text });
    else if (aDel && !hDel) { R.delWrong.push({ ep, text: base.text, human: sh.kind }); perEp[ep].delWrong += 1; }
    else if (!aDel && hDel) R.missedDel.push({ ep, text: base.text });
    else if (aMoved && hMoved) R.moveOk.push({ ep, text: base.text, base, auto: sa.cue, human: sh.cue });
    else if (aMoved && !hMoved) R.moveWrong.push({ ep, text: base.text, base, auto: sa.cue, human: sh.cue });
    else if (!aMoved && hMoved) R.moveMissed.push({ ep, text: base.text, base, human: sh.cue });
    else if (aExtOnly && !hExtOnly) R.extOnly.push({ ep, text: base.text, base, auto: sa.cue });
    else if (sa.kind === "changed") R.rewrite.push({ ep, text: base.text, auto: sa.cue.text });
    else R.clean += 1;
  }
}

const p = (n) => `${n} (${((n / total) * 100).toFixed(1)}%)`;
console.log("原版总条数:", total);
console.log("删对:", p(R.delOk.length));
console.log("误删（人工保留）:", p(R.delWrong.length));
console.log("漏删（人工删了自动留）:", p(R.missedDel.length));
console.log("挪对:", p(R.moveOk.length));
console.log("误挪（人工没挪）:", p(R.moveWrong.length));
console.log("漏挪（人工挪了自动没动）:", p(R.moveMissed.length));
console.log("只改结尾（人工没改）:", p(R.extOnly.length));
console.log("两边都没动:", p(R.clean));

console.log("\n--- 误删，按集分布（前 12）---");
Object.entries(perEp).sort((a, b) => b[1].delWrong - a[1].delWrong).slice(0, 12)
  .forEach(([ep, v]) => console.log(`  ${ep} 集：${v.delWrong} / ${v.total} 条`));

console.log("\n--- 误删明细（全部）---");
R.delWrong.forEach((x) => console.log(`  ${x.ep} 「${x.text}」${x.human === "changed" ? " (人工改了文字)" : ""}`));

console.log("\n--- 误挪明细（前 30，含挪动幅度）---");
R.moveWrong.slice(0, 30).forEach((x) => {
  const d = (x.auto.start - x.base.start) / 1000;
  console.log(`  ${x.ep} 「${x.text}」 原 ${(x.base.start/1000).toFixed(2)} → 自动 ${(x.auto.start/1000).toFixed(2)} (${d>0?'+':''}${d.toFixed(2)}s) 人工 ${(x.human.start/1000).toFixed(2)}`);
});
console.log("\n--- 挪对明细 ---");
R.moveOk.forEach((x) => {
  console.log(`  ${x.ep} 「${x.text}」 原 ${(x.base.start/1000).toFixed(2)} → 自动 ${(x.auto.start/1000).toFixed(2)} 人工 ${(x.human.start/1000).toFixed(2)}`);
});
console.log("\n--- 漏挪明细 ---");
R.moveMissed.forEach((x) => console.log(`  ${x.ep} 「${x.text}」 原 ${(x.base.start/1000).toFixed(2)} 人工 ${(x.human.start/1000).toFixed(2)}`));
