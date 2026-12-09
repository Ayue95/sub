/* 译前校对：听声音对齐字幕，标出「没人在说话却有字幕」与可疑碎片 */

import { saveBlobToOriginalFolder } from "../save.js?v=5";

const el = (id) => document.getElementById(id);

const SR = 16000;
const WIN = 512;      // Silero VAD 每帧 512 采样（32ms）
const CTX = 64;       // v5 需要额外 64 采样上下文
const STEP = (WIN / SR) * 1000;
const ORT_VER = "1.20.0";
const ORT_BASE = `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_VER}/dist/`;
const MODEL_URL = "assets/silero_vad.onnx";

const VIDEO_EXT = /\.(mp4|mov|m4v|mkv|avi)$/i;
const PUNCT = "，。！？、；：“”‘’…—,.!?;:\"'()（）《》";
const TAIL_CHARS = "未完待续";

const state = {
  videos: [],
  subs: [],
  videoDir: null,
  subDir: null,
  pairs: [],
  issues: [],
  stats: null,
};

let session = null;
let ortLib = null;

/* ---------------- 工具 ---------------- */

const pad2 = (n) => String(n).padStart(2, "0");

function fmtMs(ms) {
  const total = Math.round(ms);
  const m = Math.floor(total / 60000);
  const s = Math.floor((total % 60000) / 1000);
  const ms3 = total % 1000;
  return `${pad2(m)}:${pad2(s)}.${String(ms3).padStart(3, "0")}`;
}

function numOf(name) {
  const m = name.match(/(\d+)/);
  return m ? parseInt(m[1], 10) : null;
}

function log(msg) {
  const box = el("pfLog");
  box.closest(".log-card").hidden = false;
  const line = document.createElement("div");
  line.textContent = msg;
  box.appendChild(line);
  box.scrollTop = box.scrollHeight;
}

function clearLog() {
  el("pfLog").innerHTML = "";
  el("pfLog").closest(".log-card").hidden = true;
}

function setNote(text, cls) {
  const note = el("pfNote");
  note.textContent = text || "";
  note.className = "run-note" + (cls ? " " + cls : "");
}

/* ---------------- SRT ---------------- */

function parseSrt(text) {
  const out = [];
  const blocks = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").split(/\n\s*\n/);
  for (const block of blocks) {
    const lines = block.split("\n").filter((l) => l.trim());
    if (lines.length < 2) continue;
    const first = lines[0].trim();
    const idx = /^\d+$/.test(first) ? 1 : 0;
    const m = (lines[idx] || "").trim().match(
      /(\d+):(\d+):(\d+)[,.](\d+)\s*-->\s*(\d+):(\d+):(\d+)[,.](\d+)/
    );
    if (!m) continue;
    const g = m.slice(1).map(Number);
    const start = ((g[0] * 3600 + g[1] * 60 + g[2]) * 1000 + g[3]) * 1000;
    const end = ((g[4] * 3600 + g[5] * 60 + g[6]) * 1000 + g[7]) * 1000;
    const body = lines.slice(idx + 1).map((l) => l.trim()).join("\n").trim();
    if (!body) continue;
    out.push({ start, end: Math.max(end, start + 100000), text: body });
  }
  return out;
}

/* ---------------- 音频 ---------------- */

async function decodeTo16k(file) {
  const buf = await file.arrayBuffer();
  const probe = new OfflineAudioContext(1, 1, 44100);
  const audio = await probe.decodeAudioData(buf);
  const len = Math.max(1, Math.ceil(audio.duration * SR));
  const off = new OfflineAudioContext(1, len, SR);
  const src = off.createBufferSource();
  src.buffer = audio;
  src.connect(off.destination);
  src.start();
  const rendered = await off.startRendering();
  return rendered.getChannelData(0);
}

async function loadOrt() {
  if (ortLib) return ortLib;
  await new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = ORT_BASE + "ort.min.js";
    s.onload = resolve;
    s.onerror = () => reject(new Error("语音检测引擎加载失败，请检查网络后重试"));
    document.head.appendChild(s);
  });
  ortLib = window.ort;
  ortLib.env.wasm.wasmPaths = ORT_BASE;
  ortLib.env.wasm.numThreads = 1;
  return ortLib;
}

async function getSession() {
  if (session) return session;
  const ort = await loadOrt();
  session = await ort.InferenceSession.create(MODEL_URL, {
    executionProviders: ["wasm"],
  });
  return session;
}

/* 返回每 32ms 一帧的人声概率 */
async function vadProbs(pcm, onProgress) {
  const ort = await loadOrt();
  const sess = await getSession();
  const n = Math.floor(pcm.length / WIN);
  const probs = new Float32Array(n);
  let stateT = new ort.Tensor("float32", new Float32Array(2 * 128), [2, 1, 128]);
  let ctx = new Float32Array(CTX);
  const srT = new ort.Tensor("int64", BigInt64Array.from([BigInt(SR)]), []);
  const inp = new Float32Array(WIN + CTX);

  for (let k = 0; k < n; k++) {
    const start = k * WIN;
    const end = Math.min(start + WIN, pcm.length);
    inp.fill(0);
    inp.set(ctx, 0);
    inp.set(pcm.subarray(start, end), CTX);
    const out = await sess.run({
      input: new ort.Tensor("float32", inp, [1, WIN + CTX]),
      state: stateT,
      sr: srT,
    });
    probs[k] = out.output.data[0];
    stateT = out.stateN;
    for (let i = 0; i < CTX; i++) ctx[i] = inp[WIN + i - CTX] || 0;
    if (onProgress && k % 400 === 0) onProgress(k / n);
  }
  if (onProgress) onProgress(1);
  return probs;
}

function probIn(probs, aUs, bUs) {
  const i = Math.max(0, Math.floor(aUs / 1000 / STEP));
  const j = Math.min(probs.length, Math.ceil(bUs / 1000 / STEP));
  if (j <= i) return 0;
  let sum = 0;
  for (let k = i; k < j; k++) sum += probs[k];
  return sum / (j - i);
}

/* ---------------- 检查 ---------------- */

function checkEpisode(cues, probs, ep) {
  const RANK = {
    "静音字幕": 0, "片尾残字": 1, "碎片组": 2,
    "闪帧": 3, "时间轴重叠": 4, "过长": 5, "行内重复": 6,
  };
  const best = new Map(); // 字幕序号 → 一条问题（同一条只报最要紧的）
  const loose = [];       // 不属于某一条字幕的问题（漏句）

  const put = (idx, type, level, reason) => {
    const old = best.get(idx);
    if (old && RANK[old.type] <= RANK[type]) return;
    best.set(idx, { ep, type, level, time: cues[idx].start, text: cues[idx].text, reason });
  };

  // 1. 没人在说话却有字幕
  for (let i = 0; i < cues.length; i++) {
    const c = cues[i];
    const p = probIn(probs, c.start, c.end);
    if (p < 0.3) put(i, "静音字幕", "danger", `该处人声概率 ${p.toFixed(2)}`);
  }

  for (let i = 0; i < cues.length; i++) {
    const c = cues[i];
    const dur = (c.end - c.start) / 1000;
    const txt = c.text.replace(/\s/g, "");

    if (dur < 150) put(i, "闪帧", "warn", `时长仅 ${Math.round(dur)}ms`);
    if (txt.length > 18) put(i, "过长", "info", `${txt.length} 字，建议断句`);

    if (i + 1 < cues.length && cues[i + 1].start < c.end) {
      const ov = Math.round((c.end - cues[i + 1].start) / 1000);
      put(i, "时间轴重叠", "warn", `与下一条重叠 ${ov}ms`);
    }

    // 只抓整词重复（恭喜恭喜），叠词（谢谢、婆婆）不算
    const rep = txt.match(/(.{2,4})\1$/);
    if (rep && txt.length <= 8) put(i, "行内重复", "info", `「${rep[1]}」重复出现`);
  }

  // 2. 碎片组：连续 >=2 条极短、无标点、彼此紧贴
  let i = 0;
  while (i < cues.length) {
    const c = cues[i];
    const txt = c.text.replace(/\s/g, "");
    const short =
      txt.length <= 3 &&
      ![...PUNCT].some((p) => c.text.includes(p)) &&
      c.end - c.start < 900000;
    if (!short) { i++; continue; }
    let j = i;
    while (j + 1 < cues.length) {
      const nx = cues[j + 1];
      const nt = nx.text.replace(/\s/g, "");
      if (
        nt.length <= 3 &&
        ![...PUNCT].some((p) => nx.text.includes(p)) &&
        nx.start - cues[j].end < 250000
      ) j++;
      else break;
    }
    const count = j - i + 1;
    if (count >= 2) {
      const joined = cues.slice(i, j + 1).map((x) => x.text.replace(/\s/g, "")).join("");
      const isTail = [...joined].every((ch) => TAIL_CHARS.includes(ch));
      // 只报「未完待续」这类固定话术被切碎的情况；
      // 普通短句连在一起是正常对白，报了反而添乱
      if (isTail) {
        for (let k = i; k <= j; k++) {
          put(k, "片尾残字", "danger", `「未完待续」被切碎，共 ${count} 条`);
        }
      }
    }
    i = j + 1;
  }

  // 3. 有人说话却没有字幕
  const covered = new Uint8Array(probs.length);
  for (const c of cues) {
    const a = Math.max(0, Math.floor(c.start / 1000 / STEP));
    const b = Math.min(probs.length, Math.ceil(c.end / 1000 / STEP));
    for (let k = a; k < b; k++) covered[k] = 1;
  }
  let runStart = -1;
  for (let k = 0; k <= probs.length; k++) {
    const voiced = k < probs.length && probs[k] > 0.85 && !covered[k];
    if (voiced && runStart < 0) runStart = k;
    else if (!voiced && runStart >= 0) {
      const ms = (k - runStart) * STEP;
      if (ms >= 800) {
        loose.push({
          ep, type: "疑似漏句", level: "danger",
          time: runStart * STEP * 1000, text: "（无字幕）",
          reason: `有人说话 ${Math.round(ms)}ms 但字幕空缺`,
        });
      }
      runStart = -1;
    }
  }

  return [...best.values(), ...loose].sort((a, b) => a.time - b.time);
}

/* ---------------- 渲染 ---------------- */

const LEVEL_LABEL = { danger: "高", warn: "中", info: "低" };

function render() {
  const issues = state.issues;
  const total = state.stats.cues;
  el("pfWorkspace").hidden = false;

  const byType = {};
  for (const it of issues) byType[it.type] = (byType[it.type] || 0) + 1;
  const order = ["静音字幕", "片尾残字", "疑似漏句", "闪帧", "时间轴重叠", "过长", "行内重复"];
  const chips = order
    .filter((t) => byType[t])
    .map((t) => `<span class="pf-chip">${t} ${byType[t]}</span>`)
    .join("");

  const rate = total ? ((issues.length / total) * 100).toFixed(1) : "0";
  el("pfVerdict").innerHTML = `
    <div class="pf-verdict-main">
      <strong>${issues.length}</strong> 处待看
      <span class="pf-verdict-sub">共 ${total} 条字幕，占 ${rate}%</span>
    </div>
    <div class="pf-chips">${chips || '<span class="pf-chip is-ok">未发现问题</span>'}</div>`;

  el("pfCountNote").textContent = issues.length ? `按集排列，共 ${issues.length} 条` : "";

  el("pfRows").innerHTML = issues
    .map(
      (it) => `<tr>
        <td>${it.ep}</td>
        <td class="pf-time">${fmtMs(it.time / 1000)}</td>
        <td><span class="pf-tag pf-${it.level}">${it.type}</span></td>
        <td class="pf-text">${escapeHtml(it.text)}</td>
        <td class="pf-reason">${escapeHtml(it.reason)}</td>
      </tr>`
    )
    .join("");

  el("pfStats").textContent =
    `已校对 ${state.stats.eps} 集 · ${state.stats.cues} 条字幕 · 标出 ${issues.length} 处`;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
}

/* ---------------- 运行 ---------------- */

function pairUp() {
  const subMap = new Map();
  for (const f of state.subs) {
    const n = numOf(f.name);
    if (n !== null) subMap.set(n, f);
  }
  const pairs = [];
  for (const v of state.videos) {
    const n = numOf(v.name);
    const sub = n !== null ? subMap.get(n) : null;
    if (sub) pairs.push({ video: v, sub });
  }
  pairs.sort((a, b) => (numOf(a.video.name) || 0) - (numOf(b.video.name) || 0));
  return pairs;
}

async function run() {
  const pairs = pairUp();
  if (!pairs.length) {
    setNote("视频和字幕没配上对，请确认文件名里的集数一致", "is-bad");
    return;
  }

  el("pfRun").disabled = true;
  el("pfWorkspace").hidden = true;
  clearLog();
  state.issues = [];
  state.stats = { cues: 0, eps: 0 };

  setNote("准备语音检测引擎…");
  try {
    await getSession();
  } catch (err) {
    setNote("语音检测引擎加载失败：" + (err.message || err), "is-bad");
    el("pfRun").disabled = false;
    return;
  }

  for (let i = 0; i < pairs.length; i++) {
    const { video, sub } = pairs[i];
    const epName = video.name.replace(/\.[^.]+$/, "");
    setNote(`校对中 ${i + 1}/${pairs.length} · ${epName}`);
    log(`第 ${epName} 集：读取字幕`);

    let cues = [];
    try {
      cues = parseSrt(await sub.text());
    } catch {
      log(`  字幕读取失败，跳过`);
      continue;
    }
    if (!cues.length) {
      log(`  字幕为空，跳过`);
      continue;
    }

    let probs = null;
    try {
      const pcm = await decodeTo16k(video);
      log(`  音轨 ${(pcm.length / SR).toFixed(1)} 秒，开始听声音`);
      probs = await vadProbs(pcm, (p) => {
        setNote(`校对中 ${i + 1}/${pairs.length} · ${epName} · ${Math.round(p * 100)}%`);
      });
    } catch (err) {
      log(`  音轨无法解码（${err.message || err}），只做文字检查`);
    }

    const found = probs
      ? checkEpisode(cues, probs, epName)
      : checkEpisode(cues, new Float32Array(Math.ceil((cues[cues.length - 1].end / 1000 / STEP))).fill(1), epName)
          .filter((x) => x.type !== "静音字幕" && x.type !== "疑似漏句");

    state.issues.push(...found);
    state.stats.cues += cues.length;
    state.stats.eps += 1;
    log(`  完成：${cues.length} 条字幕，标出 ${found.length} 处`);
  }

  render();
  setNote("");
  el("pfRun").disabled = false;
  log(`全部完成`);
}

/* ---------------- 导出 ---------------- */

async function exportList() {
  if (!state.issues.length) return;
  const head = ["集", "时间", "类型", "字幕", "依据"];
  const rows = state.issues.map((it) => [
    it.ep,
    fmtMs(it.time / 1000),
    it.type,
    it.text.replace(/"/g, '""'),
    it.reason,
  ]);
  const csv = [head, ...rows].map((r) => r.map((c) => `"${c}"`).join(",")).join("\r\n");
  const blob = new Blob(["\uFEFF" + csv], { type: "text/csv;charset=utf-8" });
  const btn = el("pfSave");
  btn.disabled = true;
  try {
    const saved = await saveBlobToOriginalFolder(
      "译前校对问题清单.csv",
      blob,
      state.subDir,
      "sub-proofread-out"
    );
    setNote("已保存到「" + saved.path + "」。");
  } catch (err) {
    setNote(err && err.name === "AbortError" ? "已取消。" : "保存失败：" + (err.message || err), "is-bad");
  } finally {
    btn.disabled = false;
  }
}

/* ---------------- 选择文件 ---------------- */

function refreshRun() {
  el("pfRun").disabled = !(state.videos.length && state.subs.length);
}

async function pickDir(kind) {
  const isVideo = kind === "video";
  if (typeof window.showDirectoryPicker !== "function") {
    el(isVideo ? "pfVideoPicker" : "pfSubPicker").click();
    return;
  }
  try {
    const dir = await window.showDirectoryPicker({ mode: "readwrite", id: "pf-" + kind });
    const list = [];
    for await (const entry of dir.values()) {
      if (entry.kind !== "file") continue;
      const name = entry.name;
      if (isVideo ? VIDEO_EXT.test(name) : /\.srt$/i.test(name)) {
        list.push(await entry.getFile());
      }
    }
    if (isVideo) {
      state.videos = list;
      state.videoDir = dir;
      el("pfVideoInfo").textContent = `${dir.name} · ${list.length} 个视频`;
      el("pfClearVideo").hidden = false;
    } else {
      state.subs = list;
      state.subDir = dir;
      el("pfSubInfo").textContent = `${dir.name} · ${list.length} 个字幕`;
      el("pfClearSub").hidden = false;
    }
    refreshRun();
  } catch (err) {
    if (err && err.name !== "AbortError") {
      setNote("读取文件夹失败：" + (err.message || err), "is-bad");
    }
  }
}

function addFiles(files, kind) {
  const isVideo = kind === "video";
  const list = files.filter((f) => (isVideo ? VIDEO_EXT.test(f.name) : /\.srt$/i.test(f.name)));
  if (!list.length) return;
  if (isVideo) {
    state.videos = list;
    el("pfVideoInfo").textContent = `${list.length} 个视频`;
    el("pfClearVideo").hidden = false;
  } else {
    state.subs = list;
    el("pfSubInfo").textContent = `${list.length} 个字幕`;
    el("pfClearSub").hidden = false;
  }
  refreshRun();
}

function clearKind(kind) {
  const isVideo = kind === "video";
  if (isVideo) {
    state.videos = [];
    state.videoDir = null;
    el("pfVideoInfo").textContent = "";
    el("pfClearVideo").hidden = true;
  } else {
    state.subs = [];
    state.subDir = null;
    el("pfSubInfo").textContent = "";
    el("pfClearSub").hidden = true;
  }
  el("pfWorkspace").hidden = true;
  refreshRun();
}

function bindDrop(id, kind) {
  const box = el(id);
  box.addEventListener("dragover", (e) => {
    e.preventDefault();
    box.classList.add("is-over");
  });
  box.addEventListener("dragleave", () => box.classList.remove("is-over"));
  box.addEventListener("drop", (e) => {
    e.preventDefault();
    box.classList.remove("is-over");
    addFiles([...(e.dataTransfer.files || [])], kind);
  });
}

/* ---------------- 初始化 ---------------- */

export function initProofread() {
  el("pfPickVideo").addEventListener("click", () => pickDir("video"));
  el("pfPickSub").addEventListener("click", () => pickDir("sub"));
  el("pfClearVideo").addEventListener("click", () => clearKind("video"));
  el("pfClearSub").addEventListener("click", () => clearKind("sub"));

  el("pfVideoPicker").addEventListener("change", (e) => {
    addFiles([...e.target.files], "video");
    e.target.value = "";
  });
  el("pfSubPicker").addEventListener("change", (e) => {
    addFiles([...e.target.files], "sub");
    e.target.value = "";
  });

  bindDrop("pfVideoDrop", "video");
  bindDrop("pfSubDrop", "sub");

  el("pfRun").addEventListener("click", run);
  el("pfSave").addEventListener("click", exportList);

  window.__pf = { checkEpisode, parseSrt, state };
}
