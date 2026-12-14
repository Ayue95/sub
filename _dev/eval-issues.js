// 把每条判定与人工稿对齐，算各类型准确率（区分默认勾选 / 手动全选）
const fs = require("fs");
const path = require("path");

const BASE = "E:/阿月/技术员同志/测试/102692 I Loved Him Until That Winter/中英字幕";
const ORIG = path.join(BASE, "zh原版");
const MANUAL = path.join(BASE, "zh修改");
const ISSUES = JSON.parse(fs.readFileSync("E:/阿月/Sub网页/_dev/issues-102692.json", "utf8"));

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
    cues.push({ start: ms(m[1], m[2], m[3], m[4]), end: ms(m[5], m[6], m[7], m[8]), text: lines.slice(ti + 1).join(" ").trim() });
  }
  return cues;
}
const norm = (s) => (s || "").replace(/[\s\u200b]/g, "").replace(/[，。！？、；：“”‘’…—,.!?;:"'()（）《》]/g, "");

const orig = {}, manual = {};
for (const f of fs.readdirSync(ORIG)) if (/\.srt$/i.test(f)) orig[f.slice(0, 2)] = parseSrt(fs.readFileSync(path.join(ORIG, f), "utf8"));
for (const f of fs.readdirSync(MANUAL)) if (/\.srt$/i.test(f)) manual[f.slice(0, 2)] = parseSrt(fs.readFileSync(path.join(MANUAL, f), "utf8"));

// 人工稿里这条字幕的归宿：deleted / moved / kept
function humanOutcome(ep, cue) {
  const list = manual[ep] || [];
  const k = norm(cue.text);
  const same = list.filter((c) => norm(c.text) === k);
  if (!same.length) return { kind: "deleted" };
  // 找时间最近的同名条目
  let best = same[0];
  for (const c of same) if (Math.abs(c.start - cue.start) < Math.abs(best.start - cue.start)) best = c;
  const d = best.start - cue.start;
  if (Math.abs(d) > 200) return { kind: "moved", delta: d, cue: best };
  return { kind: "kept", cue: best };
}

const stat = {};
const detail = [];

for (const it of ISSUES.issues) {
  const ep = String(it.ep).padStart(2, "0");
  const list = orig[ep] || [];
  // 定位原版条目：时间最接近且文字一致（否则时间最近）
  let cue = null, bestD = 1e9;
  for (const c of list) {
    if (norm(c.text) !== norm(it.text)) continue;
    const d = Math.abs(c.start - it.time);
    if (d < bestD) { bestD = d; cue = c; }
  }
  if (!cue) {
    for (const c of list) {
      const d = Math.abs(c.start - it.time);
      if (d < bestD) { bestD = d; cue = c; }
    }
  }
  const h = cue ? humanOutcome(ep, cue) : { kind: "unknown" };

  let ok = null;
  if (it.type === "静音字幕" || it.type === "碎片/背景字") ok = h.kind === "deleted";
  else if (it.type === "时间轴错位") ok = h.kind === "moved" && Math.abs(h.delta) <= 600;
  else if (it.type === "闪帧" || it.type === "时间轴重叠") ok = h.kind !== "deleted";
  else if (it.type === "行内重复") ok = h.kind !== "deleted";
  else ok = null;

  const key = it.type + (it.auto ? "（默认勾）" : "（手动勾）");
  stat[key] = stat[key] || { n: 0, ok: 0, bad: 0, unknown: 0 };
  stat[key].n += 1;
  if (ok === true) stat[key].ok += 1;
  else if (ok === false) stat[key].bad += 1;
  else stat[key].unknown += 1;

  detail.push({ ...it, human: h.kind, delta: h.delta || 0, ok });
}

console.log("类型 / 勾选状态".padEnd(24), "条数", "正确", "错误", "命中率");
for (const [k, v] of Object.entries(stat).sort()) {
  const rate = v.n ? ((v.ok / (v.ok + v.bad)) * 100).toFixed(0) + "%" : "-";
  console.log(k.padEnd(24), String(v.n).padStart(4), String(v.ok).padStart(5), String(v.bad).padStart(5), rate.padStart(7));
}

const bad = detail.filter((d) => d.ok === false);
console.log("\n--- 判定错误明细（按类型）---");
for (const type of ["碎片/背景字", "静音字幕", "时间轴错位"]) {
  const list = bad.filter((d) => d.type === type);
  console.log(`\n【${type}】错误 ${list.length} 条`);
  list.forEach((d) => {
    const mark = d.auto ? "[默认勾]" : "[手动勾]";
    console.log(`  ${d.ep} ${mark} 「${d.text}」 人工：${d.human === "deleted" ? "删了" : d.human === "moved" ? "挪了" + (d.delta / 1000).toFixed(2) + "s" : "没动"} | ${d.reason}`);
  });
}
fs.writeFileSync("E:/阿月/Sub网页/_dev/eval-detail.json", JSON.stringify(detail, null, 1));
