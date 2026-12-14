// 综合试算五条候选规则，统计命中/误伤/剩余漏删
const fs = require("fs");
const path = require("path");

const BASE = "E:/阿月/技术员同志/测试/102692 I Loved Him Until That Winter/中英字幕";
const HUMAN = BASE + "/zh修改";
const d = JSON.parse(fs.readFileSync("_dev/applied-102692.json", "utf8"));

const norm = (s) => (s || "").replace(/[\s\u200b\uFEFF]/g, "").replace(/[，。！？、；：“”‘’…—,.!?;:"'()（）《》【】\-_~·]/g, "");
const CJK = /[\u4e00-\u9fa5]/;
const LAT = /[A-Za-z]/;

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
    out.push({ s: ms(m[1], m[2], m[3], m[4]), e: ms(m[5], m[6], m[7], m[8]), t: L.slice(ti + 1).join(" ").trim() });
  }
  return out;
}

function sim(a, b) {
  if (!a && !b) return 1;
  if (!a || !b) return 0;
  if (a === b) return 1;
  const m = a.length, n = b.length;
  const dp = new Array(n + 1).fill(0);
  for (let i = 1; i <= m; i += 1) {
    let prev = 0;
    for (let j = 1; j <= n; j += 1) { const tmp = dp[j]; dp[j] = a[i - 1] === b[j - 1] ? prev + 1 : Math.max(dp[j], dp[j - 1]); prev = tmp; }
  }
  return (2 * dp[n]) / (m + n);
}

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
      pairs.push({ i, j, score: tx * 100 + (dt <= 120 ? 40 : 0) + ovr * 20 - dt / 500 });
    }
  }
  pairs.sort((x, y) => y.score - x.score);
  const ui = new Set(), uj = new Set(), m = new Map();
  for (const p of pairs) { if (ui.has(p.i) || uj.has(p.j)) continue; ui.add(p.i); uj.add(p.j); m.set(p.i, p.j); }
  return m;
}

const eps = d.eps.map((ep) => {
  const human = parse(path.join(HUMAN, ep.name));
  const mh = align(ep.cues.map((c) => ({ s: c.start / 1000, e: c.end / 1000, t: c.text })), human);
  return { ep: ep.ep, name: ep.name, cues: ep.cues, kept: new Set([...mh.keys()]) };
});

const hits = [], wrongs = [];

function mark(ep, idx, rule, why) {
  const kept = ep.kept.has(idx);
  const rec = { ep: ep.ep, text: ep.cues[idx].text, dur: (ep.cues[idx].end - ep.cues[idx].start) / 1e6, rule, why, kept };
  if (kept) wrongs.push(rec); else hits.push(rec);
}

for (const e of eps) {
  const n = e.cues.length;
  const textCnt = new Map();
  for (const c of e.cues) { const k = norm(c.text); textCnt.set(k, (textCnt.get(k) || 0) + 1); }
  const decided = new Set();

  // A. 起止时间完全相同的组
  const buckets = new Map();
  e.cues.forEach((c, i) => {
    const k = Math.round(c.start / 60000) + "|" + Math.round(c.end / 60000);
    if (!buckets.has(k)) buckets.set(k, []);
    buckets.get(k).push(i);
  });
  for (const [, idxs] of buckets) {
    if (idxs.length < 2) continue;
    // 先删本集重复出现的背景字
    const rest = [];
    for (const i of idxs) {
      const k = norm(e.cues[i].text);
      if ((textCnt.get(k) || 0) >= 2) { mark(e, i, "A", `同时刻 ${idxs.length} 条，本句本集出现 ${textCnt.get(k)} 次`); decided.add(i); }
      else rest.push(i);
    }
    // 剩下若 ≥2 条：只保留一条纯中文且 ≥4 字的最长者，其余删
    if (rest.length >= 2) {
      const pool = rest.filter((i) => { const t = norm(e.cues[i].text); return CJK.test(t) && !LAT.test(t) && t.length >= 4; });
      pool.sort((a, b) => norm(e.cues[b].text).length - norm(e.cues[a].text).length);
      const keep = pool.length ? pool[0] : -1;
      for (const i of rest) { if (i === keep) continue; mark(e, i, "A", `同时刻 ${idxs.length} 条，其余是背景字`); decided.add(i); }
    }
  }

  // B. 同句 1.2 秒内重复，其中一条 <400ms
  const byText = new Map();
  e.cues.forEach((c, i) => { const k = norm(c.text); if (!k) return; if (!byText.has(k)) byText.set(k, []); byText.get(k).push(i); });
  for (const [, idxs] of byText) {
    for (let a = 0; a < idxs.length; a += 1) {
      for (let b = a + 1; b < idxs.length; b += 1) {
        const A = e.cues[idxs[a]], B = e.cues[idxs[b]];
        if (Math.abs(B.start - A.start) > 1200000) continue;
        const dA = A.end - A.start, dB = B.end - B.start;
        const shortIdx = dA < dB ? idxs[a] : idxs[b];
        if (Math.min(dA, dB) >= 400000) continue;
        if (decided.has(shortIdx)) continue;
        mark(e, shortIdx, "B", `同一句 1 秒内重复，这条只有 ${((Math.min(dA, dB)) / 1e6).toFixed(2)}s`);
        decided.add(shortIdx);
      }
    }
  }

  // C. 单字中文，本集重复 ≥2 次，且都不长
  for (const [k, cnt] of textCnt) {
    if (k.length !== 1 || !CJK.test(k) || cnt < 2) continue;
    const idxs = e.cues.map((c, i) => (norm(c.text) === k ? i : -1)).filter((i) => i >= 0);
    const allShort = idxs.every((i) => e.cues[i].end - e.cues[i].start < 900000);
    if (!allShort) continue;
    for (const i of idxs) { if (decided.has(i)) continue; mark(e, i, "C", `单字「${k}」本集出现 ${cnt} 次`); decided.add(i); }
  }

  // D. 极短却塞了很多字（OCR 一闪而过）
  e.cues.forEach((c, i) => {
    if (decided.has(i)) return;
    const dur = c.end - c.start;
    const t = norm(c.text);
    if (dur < 200000 && t.length >= 6) { mark(e, i, "D", `${(dur / 1000).toFixed(0)}ms 塞了 ${t.length} 个字`); decided.add(i); }
  });

  // E. 片头 3 秒内的单字/双字
  e.cues.forEach((c, i) => {
    if (decided.has(i)) return;
    const t = norm(c.text);
    if (c.start < 3000000 && t.length <= 2 && CJK.test(t)) { mark(e, i, "E", `片头 ${(c.start / 1e6).toFixed(1)}s 的短字`); decided.add(i); }
  });
}

const byRule = {};
for (const h of hits) byRule[h.rule] = byRule[h.rule] || { hit: 0, wrong: 0 };
for (const h of hits) byRule[h.rule].hit += 1;
for (const w of wrongs) { byRule[w.rule] = byRule[w.rule] || { hit: 0, wrong: 0 }; byRule[w.rule].wrong += 1; }

console.log("=== 各规则命中/误伤 ===");
for (const [k, v] of Object.entries(byRule)) console.log(`  规则${k}: 命中 ${v.hit}｜误伤 ${v.wrong}`);
console.log(`合计命中 ${hits.length}｜误伤 ${wrongs.length}`);

console.log("\n=== 误伤明细 ===");
wrongs.forEach((w) => console.log(`  ${w.ep} ${w.dur.toFixed(2)}s ${JSON.stringify(w.text)} | 规则${w.rule} ${w.why}`));

console.log("\n=== 命中明细（按规则）===");
for (const r of ["A", "B", "C", "D", "E"]) {
  const list = hits.filter((h) => h.rule === r);
  if (!list.length) continue;
  console.log(`-- 规则${r} (${list.length}) --`);
  list.forEach((h) => console.log(`  ${h.ep} ${h.dur.toFixed(2)}s ${JSON.stringify(h.text)} | ${h.why}`));
}
