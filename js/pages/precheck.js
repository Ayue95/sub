import { collectFilesFromDir, saveBlobToOriginalFolder, canSaveToFolder } from "../save.js?v=6";
import { downloadBlob } from "../pyodide-bridge.js";

const el = (id) => document.getElementById(id);

const VIDEO_EXT = /\.(mp4|mov|m4v|mkv|avi)$/i;
const NAMING_OK = /^\d{2}\.(mp4|mov)$/;
const SMALL_SIZE = 1024 * 1024;
const SHORT_SEC = 10;

let picked = [];
let result = null;
let sourceDirHandle = null;

/* ---------------- MP4 / MOV 头部解析 ---------------- */

function str4(dv, p) {
  return String.fromCharCode(dv.getUint8(p), dv.getUint8(p + 1), dv.getUint8(p + 2), dv.getUint8(p + 3));
}

function* boxes(dv, start, end) {
  let p = start;
  let guard = 0;
  while (p + 8 <= end && guard++ < 5000) {
    let size = dv.getUint32(p);
    const type = str4(dv, p + 4);
    let hl = 8;
    if (size === 1) {
      if (p + 16 > end) break;
      size = Number(dv.getBigUint64(p + 8));
      hl = 16;
    } else if (size === 0) {
      size = end - p;
    }
    if (size < hl || p + size > end) break;
    yield { type, start: p + hl, end: p + size };
    p += size;
  }
}

function parseMoov(dv) {
  const out = { width: 0, height: 0, fps: 0, duration: 0 };
  let mvTimescale = 0;
  let mvDuration = 0;
  const video = { handler: "", timescale: 0, samples: 0, delta: 0, width: 0, height: 0 };

  const readMvhd = (b) => {
    const v = dv.getUint8(b.start);
    if (v === 1) {
      mvTimescale = dv.getUint32(b.start + 20);
      mvDuration = Number(dv.getBigUint64(b.start + 24));
    } else {
      mvTimescale = dv.getUint32(b.start + 12);
      mvDuration = dv.getUint32(b.start + 16);
    }
  };

  const readTkhd = (b, ctx) => {
    const v = dv.getUint8(b.start);
    const wOff = v === 1 ? b.start + 88 : b.start + 76;
    if (wOff + 8 > b.end) return;
    const w = dv.getUint32(wOff) / 65536;
    const h = dv.getUint32(wOff + 4) / 65536;
    const mOff = v === 1 ? b.start + 52 : b.start + 40;
    let rotated = false;
    if (mOff + 20 <= b.end) {
      const a = dv.getInt32(mOff) / 65536;
      const d = dv.getInt32(mOff + 16) / 65536;
      rotated = Math.abs(a) < 0.01 && Math.abs(d) < 0.01;
    }
    if (w && h) {
      ctx.width = rotated ? h : w;
      ctx.height = rotated ? w : h;
    }
  };

  const readMdhd = (b, ctx) => {
    const v = dv.getUint8(b.start);
    ctx.timescale = v === 1 ? dv.getUint32(b.start + 20) : dv.getUint32(b.start + 12);
  };

  const readStts = (b, ctx) => {
    const n = dv.getUint32(b.start + 4);
    let samples = 0;
    let first = 0;
    for (let i = 0; i < n && i < 8192; i++) {
      const p = b.start + 8 + i * 8;
      if (p + 8 > b.end) break;
      if (i === 0) first = dv.getUint32(p + 4);
      samples += dv.getUint32(p);
    }
    ctx.samples = samples;
    ctx.delta = first;
  };

  function walk(start, end, ctx) {
    for (const b of boxes(dv, start, end)) {
      if (b.type === "mvhd") readMvhd(b);
      else if (b.type === "hdlr") ctx.handler = str4(dv, b.start + 8);
      else if (b.type === "tkhd") readTkhd(b, ctx);
      else if (b.type === "mdhd") readMdhd(b, ctx);
      else if (b.type === "stts") readStts(b, ctx);

      if (b.type === "moov" || b.type === "trak" || b.type === "mdia" || b.type === "minf" || b.type === "stbl") {
        const child =
          b.type === "trak" ? { handler: "", timescale: 0, samples: 0, delta: 0, width: 0, height: 0 } : ctx;
        walk(b.start, b.end, child);
        if (b.type === "trak" && child.handler === "vide" && !video.width) {
          video.timescale = child.timescale;
          video.samples = child.samples;
          video.delta = child.delta;
          video.width = child.width;
          video.height = child.height;
        }
      }
    }
  }

  walk(0, dv.byteLength, { handler: "", timescale: 0, samples: 0, delta: 0, width: 0, height: 0 });

  out.width = video.width;
  out.height = video.height;
  if (mvTimescale && mvDuration) out.duration = mvDuration / mvTimescale;
  if (video.timescale && video.delta) out.fps = video.timescale / video.delta;
  else if (video.samples && out.duration) out.fps = video.samples / out.duration;
  return out;
}

async function mp4Meta(file) {
  let pos = 0;
  let guard = 0;
  while (pos < file.size && guard++ < 400) {
    const head = await file.slice(pos, pos + 16).arrayBuffer();
    if (head.byteLength < 8) break;
    const dv = new DataView(head);
    let size = dv.getUint32(0);
    const type = str4(dv, 4);
    let hl = 8;
    if (size === 1) {
      if (head.byteLength < 16) break;
      size = Number(dv.getBigUint64(8));
      hl = 16;
    } else if (size === 0) {
      size = file.size - pos;
    }
    if (size < hl) break;
    if (type === "moov") {
      const len = Math.min(size - hl, 48 * 1024 * 1024);
      const buf = await file.slice(pos + hl, pos + hl + len).arrayBuffer();
      return parseMoov(new DataView(buf));
    }
    pos += size;
  }
  return null;
}

function videoMeta(file) {
  return new Promise((resolve) => {
    const v = document.createElement("video");
    v.preload = "metadata";
    v.muted = true;
    const url = URL.createObjectURL(file);
    let done = false;
    const finish = (r) => {
      if (done) return;
      done = true;
      URL.revokeObjectURL(url);
      v.removeAttribute("src");
      resolve(r);
    };
    v.onloadedmetadata = () =>
      finish({ width: v.videoWidth || 0, height: v.videoHeight || 0, duration: v.duration || 0, fps: 0 });
    v.onerror = () => finish(null);
    v.src = url;
    setTimeout(() => finish(null), 8000);
  });
}

/* ---------------- 体检规则 ---------------- */

const fmtSize = (b) =>
  b >= 1e9 ? (b / 1e9).toFixed(2) + " GB" : b >= 1e6 ? (b / 1e6).toFixed(0) + " MB" : (b / 1e3).toFixed(0) + " KB";

const fmtDur = (s) => {
  if (!s) return "—";
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = Math.round(s % 60);
  return (h ? h + ":" + String(m).padStart(2, "0") : String(m)) + ":" + String(ss).padStart(2, "0");
};

const fmtFps = (f) => {
  if (!f || !isFinite(f)) return "—";
  if (Math.abs(f - 23.976) < 0.05) return "23.976";
  if (Math.abs(f - 29.97) < 0.05) return "29.97";
  if (Math.abs(f - 59.94) < 0.05) return "59.94";
  return String(Math.round(f * 100) / 100);
};

function namingReason(name) {
  const m = name.match(/^([^.]+)(\.[^.]+)?$/);
  const base = m ? m[1] : name;
  const ext = m && m[2] ? m[2] : "";
  if (!/^\d{2}$/.test(base)) {
    if (/^\d+$/.test(base)) return "集号要两位（01 而不是 " + base + "）";
    if (/[\u4e00-\u9fa5]/.test(base)) return "文件名含中文";
    if (/\s/.test(base)) return "文件名含空格";
    return "应为 01.mp4 这种纯数字";
  }
  if (ext !== ext.toLowerCase()) return "扩展名要小写 " + ext.toLowerCase();
  return "扩展名应为 .mp4";
}

function analyze(rows) {
  const entries = rows
    .map((r) => ({ ...r, num: parseInt((r.name.match(/^(\d+)/) || [])[1] || "0", 10) }))
    .sort((a, b) => (a.num || 9999) - (b.num || 9999) || a.name.localeCompare(b.name));

  const issues = { missing: [], empty: [], dup: [], naming: [] };

  const nums = entries.map((e) => e.num).filter((n) => n > 0);
  const max = nums.length ? Math.max(...nums) : 0;
  const have = new Set(nums);
  for (let i = 1; i <= max; i++) if (!have.has(i)) issues.missing.push(i);

  const byKey = new Map();
  entries.forEach((e) => {
    if (!e.size) return;
    const key = e.size + "|" + Math.round(e.duration || 0);
    if (byKey.has(key)) issues.dup.push([byKey.get(key), e]);
    else byKey.set(key, e);
  });

  entries.forEach((e) => {
    if (e.size < SMALL_SIZE) issues.empty.push({ entry: e, why: "文件极小" });
    else if (e.duration && e.duration < SHORT_SEC) issues.empty.push({ entry: e, why: "时长不足 10 秒" });
    if (!NAMING_OK.test(e.name)) issues.naming.push({ entry: e, why: namingReason(e.name) });
  });

  // 分辨率分布：找出全剧占比最高的那个，其余算少数派
  const resCount = new Map();
  entries.forEach((e) => {
    if (!e.width || !e.height) return;
    const k = e.width + "x" + e.height;
    resCount.set(k, (resCount.get(k) || 0) + 1);
  });
  const resList = [...resCount.entries()]
    .map(([key, count]) => ({ key, count, width: +key.split("x")[0], height: +key.split("x")[1] }))
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
  const mainRes = resList.length && resList[0].count > 1 ? resList[0] : null;
  const oddRes = mainRes
    ? entries.filter((e) => e.width && e.height && e.width + "x" + e.height !== mainRes.key)
    : [];

  return { entries, issues, max, resList, mainRes, oddRes };
}

/* ---------------- 渲染 ---------------- */

// 报告里用的简短标签
function badgeFor(entry, issues) {
  const tags = [];
  if (issues.empty.some((x) => x.entry === entry)) tags.push(["空集", "danger"]);
  if (issues.dup.some(([a, b]) => a === entry || b === entry)) tags.push(["重复", "warn"]);
  if (issues.naming.some((x) => x.entry === entry)) tags.push(["命名", "warn"]);
  return tags;
}

// 一集可能同时有几类问题（如命名不规范 + 分辨率不一致），按顺序列出来
function issuesFor(entry, issues, mainRes) {
  const out = [];
  const empty = issues.empty.find((x) => x.entry === entry);
  if (empty) out.push(["danger", "空集", empty.why]);
  const dup = issues.dup.find(([a, b]) => a === entry || b === entry);
  if (dup) {
    const other = dup[0] === entry ? dup[1] : dup[0];
    out.push(["warn", "重复", `与 ${other.name} 大小和时长完全相同`]);
  }
  const naming = issues.naming.find((x) => x.entry === entry);
  if (naming) out.push(["warn", "命名不规范", naming.why]);
  if (mainRes && entry.width && entry.height) {
    const rk = entry.width + "x" + entry.height;
    if (rk !== mainRes.key) {
      out.push(["warn", "分辨率不一致", `全剧主流是 ${mainRes.width} × ${mainRes.height}（${mainRes.count} 集）`]);
    }
  }
  return out;
}

function render(res) {
  const { entries, issues, mainRes, oddRes } = res;
  const total =
    issues.missing.length + issues.empty.length + issues.dup.length + issues.naming.length + oddRes.length;

  el("preWorkspace").hidden = false;

  const verdict = el("preVerdict");
  verdict.className = "pre-verdict" + (total ? " is-bad" : " is-good");
  verdict.innerHTML = total
    ? `<b>${entries.length}</b> 集 · 发现 <b>${total}</b> 个问题`
    : `<b>${entries.length}</b> 集 · 全部正常`;

  // 问题已经合并进下面的每集参数表，不再单独列分类卡片
  const box = el("preIssues");
  box.innerHTML = "";
  box.hidden = true;

  const note = el("preResNote");
  if (note) {
    if (mainRes) {
      note.textContent = oddRes.length
        ? `主流 ${mainRes.width} × ${mainRes.height}（${mainRes.count} 集）· ${oddRes.length} 集不同`
        : `全部一致 ${mainRes.width} × ${mainRes.height}`;
      note.className = "pre-res-note" + (oddRes.length ? " is-warn" : "");
    } else {
      note.textContent = "";
      note.className = "pre-res-note";
    }
  }

  // 按集号顺序排：有文件的列出来，缺的集插在对应位置；没有集号的排在最后
  const byNum = new Map();
  const others = [];
  entries.forEach((e) => {
    if (e.num > 0) {
      if (!byNum.has(e.num)) byNum.set(e.num, []);
      byNum.get(e.num).push(e);
    } else {
      others.push(e);
    }
  });
  const seq = [];
  for (let n = 1; n <= res.max; n++) {
    if (byNum.has(n)) byNum.get(n).forEach((e) => seq.push({ entry: e }));
    else seq.push({ missing: true, num: n });
  }
  others.forEach((e) => seq.push({ entry: e }));

  const tbody = el("preRows");
  tbody.innerHTML = "";
  seq.forEach((item) => {
    const tr = document.createElement("tr");
    if (item.missing) {
      tr.className = "is-danger";
      tr.innerHTML =
        `<td class="mono">${String(item.num).padStart(2, "0")}</td>` +
        `<td class="pre-name">—</td>` +
        `<td class="mono">—</td>` +
        `<td class="res-cell">—</td>` +
        `<td class="mono">—</td>` +
        `<td class="mono">—</td>` +
        `<td class="pre-status"><span class="pre-tag danger">缺集</span><span class="pre-why">文件夹里没有这一集</span></td>`;
      tbody.appendChild(tr);
      return;
    }
    const e = item.entry;
    const list = issuesFor(e, issues, mainRes);
    if (list.some(([c]) => c === "danger")) tr.className = "is-danger";
    else if (list.length) tr.className = "is-warn";

    const rk = e.width && e.height ? e.width + "x" + e.height : "";
    const isOdd = mainRes && rk && rk !== mainRes.key;
    const resCls = isOdd ? " is-odd" : rk ? " is-main" : "";
    const resTxt = e.width ? `${e.width}<span class="res-x">×</span>${e.height}` : "—";
    const status = list.length
      ? list
          .map(([c, tag, why]) => `<span class="pre-tag ${c}">${tag}</span><span class="pre-why">${why}</span>`)
          .join("<br>")
      : '<span class="pre-tag ok">正常</span>';
    tr.innerHTML =
      `<td class="mono">${e.num ? String(e.num).padStart(2, "0") : "—"}</td>` +
      `<td class="pre-name">${e.name}</td>` +
      `<td class="mono">${fmtSize(e.size)}</td>` +
      `<td class="res-cell${resCls}">${resTxt}</td>` +
      `<td class="mono">${fmtFps(e.fps)}</td>` +
      `<td class="mono">${fmtDur(e.duration)}</td>` +
      `<td class="pre-status">${status}</td>`;
    tbody.appendChild(tr);
  });

  el("preStats").textContent = total ? `共 ${total} 个问题需要处理` : "没有发现问题";
}

/* ---------------- 报告 ---------------- */

function buildReportHtml(res) {
  const { entries, issues, mainRes, oddRes } = res;
  const total =
    issues.missing.length + issues.empty.length + issues.dup.length + issues.naming.length + oddRes.length;
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

  const issueBlocks = [];
  const push = (title, cls, items, text) => {
    if (!items.length) return;
    issueBlocks.push(
      `<div class="issue ${cls}"><div class="issue-title">${title}<span>${items.length}</span></div>` +
        items.map((it) => `<div class="issue-row">${text(it)}</div>`).join("") +
        "</div>"
    );
  };
  push("缺集", "danger", issues.missing, (n) => `<b>第 ${n} 集</b>　文件夹里没有这一集`);
  push("空集 / 异常短", "danger", issues.empty, (x) => `<b>${esc(x.entry.name)}</b>　${x.why} · ${fmtSize(x.entry.size)} · ${fmtDur(x.entry.duration)}`);
  push("重复集", "warn", issues.dup, ([a, b]) => `<b>${esc(a.name)}</b> 与 <b>${esc(b.name)}</b>　大小和时长完全相同`);
  push("命名不规范", "warn", issues.naming, (x) => `<b>${esc(x.entry.name)}</b>　${x.why}`);
  if (mainRes) {
    push(
      "分辨率不一致",
      "warn",
      oddRes,
      (e) => `<b>${esc(e.name)}</b>　${e.width} × ${e.height}，全剧主流是 ${mainRes.width} × ${mainRes.height}（${mainRes.count} 集）`
    );
  }

  const rows = entries
    .map((e) => {
      const tags = badgeFor(e, issues);
      const status = tags.length
        ? tags.map(([t, c]) => `<span class="tag ${c}">${t}</span>`).join("")
        : '<span class="tag ok">正常</span>';
      const rk = e.width && e.height ? e.width + "x" + e.height : "";
      const isOdd = mainRes && rk && rk !== mainRes.key;
      const resCls = isOdd ? "res-odd" : rk ? "res-main" : "";
      const resTxt = e.width ? `${e.width}<span class="res-x">×</span>${e.height}` : "—";
      return `<tr><td class="mono">${e.num ? String(e.num).padStart(2, "0") : "—"}</td><td>${esc(e.name)}</td><td class="mono">${fmtSize(e.size)}</td><td class="res-cell ${resCls}">${resTxt}</td><td class="mono">${fmtFps(e.fps)}</td><td class="mono">${fmtDur(e.duration)}</td><td>${status}</td></tr>`;
    })
    .join("");

  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>原剧体检报告</title>
<style>
body { font-family: "Microsoft YaHei", "PingFang SC", sans-serif; max-width: 900px; margin: 40px auto; padding: 0 24px; color: #333; background: #f6f7f9; line-height: 1.6; }
.header { display: flex; align-items: center; gap: 12px; margin-bottom: 18px; flex-wrap: wrap; }
.header h1 { font-size: 20px; margin: 0; font-weight: 600; }
.target { background: #e6f1fb; color: #185fa5; font-size: 13px; padding: 3px 14px; border-radius: 99px; }
.overview { display: flex; gap: 10px; margin-bottom: 18px; flex-wrap: wrap; }
.ov { flex: 1 1 110px; background: #fff; border: 1px solid #eceef1; border-radius: 12px; padding: 14px 20px; min-width: 110px; }
.ov b { display: block; font-size: 22px; font-weight: 600; line-height: 1.25; }
.ov span { font-size: 12px; color: #8a8f98; }
.ov.is-bad b { color: #d84a3a; }
.issue { background: #fff; border: 1px solid #eceef1; border-radius: 12px; padding: 16px 20px; margin-bottom: 12px; }
.issue-title { font-size: 14px; font-weight: 600; margin-bottom: 8px; }
.issue-title span { font-size: 12px; font-weight: 400; color: #8a8f98; margin-left: 6px; }
.issue.danger .issue-title { color: #a32d2d; }
.issue.warn .issue-title { color: #854f0b; }
.issue-row { font-size: 13.5px; padding: 5px 0; border-top: 1px solid #f4f5f7; }
.issue-row:first-of-type { border-top: none; }
.card { background: #fff; border: 1px solid #eceef1; border-radius: 12px; padding: 18px 22px; }
.card-title { font-size: 14px; font-weight: 600; margin-bottom: 10px; }
.res-note { font-size: 12px; font-weight: 400; color: #8a8f98; margin-left: 8px; }
table { width: 100%; border-collapse: collapse; }
th { font-size: 12px; color: #8a8f98; font-weight: 400; text-align: left; padding: 6px 8px; border-bottom: 1px solid #eceef1; }
td { font-size: 13px; padding: 8px; border-bottom: 1px solid #f4f5f7; }
tr:last-child td { border-bottom: none; }
.mono { font-family: Consolas, Menlo, monospace; color: #5f5e5a; }
.res-cell { font-family: inherit; color: #3a3a38; font-variant-numeric: tabular-nums; }
.res-cell .res-x { display: inline-block; padding: 0 7px; color: #b9bfc7; font-weight: 400; }
.res-odd { color: #d97706; font-weight: 600; }
.res-odd .res-x { color: #e5b072; }
.tag { font-size: 11.5px; padding: 1px 8px; border-radius: 99px; margin-right: 4px; white-space: nowrap; }
.tag.ok { background: #eaf3de; color: #3b6d11; }
.tag.danger { background: #fcebeb; color: #a32d2d; }
.tag.warn { background: #faeeda; color: #854f0b; }
.empty { color: #999; text-align: center; padding: 40px 0; font-size: 15px; }
</style></head>
<body>
<div class="header"><h1>原剧体检报告</h1><span class="target">共 ${entries.length} 集</span></div>
<div class="overview">
  <div class="ov"><b>${entries.length}</b><span>视频文件</span></div>
  <div class="ov${issues.missing.length ? " is-bad" : ""}"><b>${issues.missing.length}</b><span>缺集</span></div>
  <div class="ov${issues.empty.length ? " is-bad" : ""}"><b>${issues.empty.length}</b><span>空集</span></div>
  <div class="ov${issues.dup.length ? " is-bad" : ""}"><b>${issues.dup.length}</b><span>重复集</span></div>
  <div class="ov${issues.naming.length ? " is-bad" : ""}"><b>${issues.naming.length}</b><span>命名不规范</span></div>
  <div class="ov${oddRes.length ? " is-bad" : ""}"><b>${oddRes.length}</b><span>分辨率不一致</span></div>
</div>
${issueBlocks.length ? issueBlocks.join("") : '<div class="issue"><div class="issue-title">没有发现问题</div><div class="issue-row">缺集、空集、重复集、命名四项检查全部通过。</div></div>'}
<div class="card"><div class="card-title">每集参数${
    mainRes
      ? `<span class="res-note">${
          oddRes.length
            ? `主流 ${mainRes.width} × ${mainRes.height}（${mainRes.count} 集）· ${oddRes.length} 集不同`
            : `全部一致 ${mainRes.width} × ${mainRes.height}`
        }</span>`
      : ""
  }</div>
<table><thead><tr><th>集</th><th>文件名</th><th>大小</th><th>分辨率</th><th>帧率</th><th>时长</th><th>状态</th></tr></thead>
<tbody>${rows}</tbody></table></div>
</body></html>`;
}

/* ---------------- 交互 ---------------- */

function updatePicked() {
  const info = el("preInfo");
  if (!picked.length) {
    info.textContent = "";
    el("preClear").hidden = true;
  } else {
    // 从文件夹进来的能拿到文件夹名，单个选文件时就没有
    const rel = picked[0].webkitRelativePath || "";
    const folder = rel ? rel.split("/")[0] : "";
    const name = folder || picked.slice(0, 2).map((f) => f.name).join("、");
    info.textContent = `${name} · ${picked.length} 个视频`;
    el("preClear").hidden = false;
  }
  el("runPrecheck").disabled = !picked.length;
}

function addFiles(files, sourceDir = null) {
  if (sourceDir) picked = [];
  sourceDirHandle = sourceDir;
  const seen = new Set(picked.map((f) => f.name + "|" + f.size));
  files.forEach((f) => {
    if (!VIDEO_EXT.test(f.name)) return;
    const key = f.name + "|" + f.size;
    if (seen.has(key)) return;
    seen.add(key);
    picked.push(f);
  });
  updatePicked();
}

function clearAll() {
  picked = [];
  result = null;
  sourceDirHandle = null;
  el("preWorkspace").hidden = true;
  el("preNote").textContent = "";
  updatePicked();
}

async function readEntry(entry, out) {
  if (entry.isFile) {
    const f = await new Promise((res, rej) => entry.file(res, rej));
    out.push(f);
  } else if (entry.isDirectory) {
    const reader = entry.createReader();
    const entries = await new Promise((res) => reader.readEntries(res));
    for (const e of entries) await readEntry(e, out);
  }
}

async function run() {
  el("runPrecheck").disabled = true;
  el("preWorkspace").hidden = true;
  el("preNote").textContent = "读取中…";

  const rows = [];
  for (let i = 0; i < picked.length; i++) {
    const f = picked[i];
    el("preNote").textContent = `读取中… ${i + 1}/${picked.length}`;
    let meta = null;
    if (/\.(mp4|mov|m4v)$/i.test(f.name)) {
      try {
        meta = await mp4Meta(f);
      } catch {
        meta = null;
      }
    }
    if (!meta || !meta.width) {
      const v = await videoMeta(f);
      if (v) {
        meta = {
          width: (meta && meta.width) || v.width,
          height: (meta && meta.height) || v.height,
          duration: (meta && meta.duration) || v.duration,
          fps: (meta && meta.fps) || 0,
        };
      }
    }
    rows.push({
      file: f,
      name: f.name,
      size: f.size,
      width: meta ? meta.width : 0,
      height: meta ? meta.height : 0,
      duration: meta ? meta.duration : 0,
      fps: meta ? meta.fps : 0,
    });
  }

  result = analyze(rows);
  render(result);
  el("preNote").textContent = "";
  el("runPrecheck").disabled = false;
}

async function saveReport() {
  if (!result) return;
  const html = buildReportHtml(result);
  const blob = new Blob([html], { type: "text/html;charset=utf-8" });
  const button = el("preSaveReport");

  // 没有选文件夹（逐个选的文件）或浏览器不能写文件夹时，直接下载——和旧版一致，不弹选文件夹。
  if (!canSaveToFolder() || !sourceDirHandle) {
    downloadBlob(blob, "原剧体检报告.html");
    el("preNote").textContent = "已下载「原剧体检报告.html」到浏览器下载文件夹。";
    return;
  }

  button.disabled = true;
  const oldText = button.textContent;
  button.textContent = "正在保存…";
  try {
    const saved = await saveBlobToOriginalFolder(
      "原剧体检报告.html",
      blob,
      sourceDirHandle,
      "sub-precheck-report",
    );
    el("preNote").textContent = "已保存到「" + saved.path + "」。";
  } catch (error) {
    if (error && error.name === "AbortError") {
      el("preNote").textContent = "已取消，未生成报告。";
    } else {
      // 写入失败也不能让报告丢掉，直接下载一份。
      downloadBlob(blob, "原剧体检报告.html");
      el("preNote").textContent =
        "写入文件夹失败（" + String((error && error.message) || error) + "），已改为下载到浏览器下载文件夹。";
    }
  } finally {
    button.disabled = false;
    button.textContent = oldText;
  }
}

export function initPrecheck() {
  el("prePickFiles").addEventListener("click", () => el("preFilePicker").click());
  el("prePickFolder").addEventListener("click", async () => {
    if (typeof window.showDirectoryPicker !== "function") {
      el("preFolderPicker").click();
      return;
    }
    try {
      const dir = await window.showDirectoryPicker({ mode: "readwrite", id: "sub-precheck-source" });
      const files = await collectFilesFromDir(dir, (name) => VIDEO_EXT.test(name));
      addFiles(files, dir);
    } catch (error) {
      if (!error || error.name !== "AbortError") {
        el("preNote").textContent = "读取文件夹失败：" + String((error && error.message) || error);
      }
    }
  });

  el("preFilePicker").addEventListener("change", (e) => {
    addFiles([...e.target.files]);
    e.target.value = "";
  });
  el("preFolderPicker").addEventListener("change", (e) => {
    addFiles([...e.target.files]);
    e.target.value = "";
  });

  el("preClear").addEventListener("click", clearAll);
  el("runPrecheck").addEventListener("click", run);
  el("preSaveReport").addEventListener("click", saveReport);

  const drop = el("preDrop");
  drop.addEventListener("dragover", (e) => {
    e.preventDefault();
    drop.classList.add("is-over");
  });
  drop.addEventListener("dragleave", () => drop.classList.remove("is-over"));
  drop.addEventListener("drop", async (e) => {
    e.preventDefault();
    drop.classList.remove("is-over");
    const items = [...(e.dataTransfer.items || [])];
    if (items.length) {
      const out = [];
      for (const it of items) {
        const entry = it.webkitGetAsEntry && it.webkitGetAsEntry();
        if (entry) await readEntry(entry, out);
      }
      addFiles(out);
    } else {
      addFiles([...e.dataTransfer.files]);
    }
  });

  // 供自动化测试注入数据，不影响正常使用
  window.__pre = { analyze, render };
}
