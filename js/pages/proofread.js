/* 译前校对：听声音对齐字幕，逐条给出处理方式，勾选后一键生成校对后的字幕 */

import { saveBlobToOriginalFolder, canSaveToFolder } from "../save.js?v=6";
import { downloadBlob } from "../pyodide-bridge.js";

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

const MIN_DUR_MS = 800;   // 一条字幕最短显示时长
const MAX_CHARS = 18;     // 单条超过这个字数就建议断句
const SPLIT_AT = 14;      // 拆分时每段的目标字数
const GAP_MS = 40;        // 相邻字幕之间留的最小空隙
const VOICE_THR = 0.3;    // 低于这个概率认为「这里基本没人在说话」

const ACTION_LABEL = {
  delete: "删除",
  align: "挪到有人说话处",
  extend: "延长到 0.8 秒",
  trim: "结尾提前避让",
  split: "拆成两条",
  dedupe: "去掉重复",
  manual: "需你补写",
};

const state = {
  videos: [],
  subs: [],
  videoDir: null,
  subDir: null,
  episodes: [],   // { ep, fileName, cues, issues }
  issues: [],
  stats: null,
  picked: new Set(),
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

function fmtSrtTime(us) {
  const t = Math.max(0, Math.round(us / 1000));
  const h = Math.floor(t / 3600000);
  const m = Math.floor((t % 3600000) / 60000);
  const s = Math.floor((t % 60000) / 1000);
  const ms = t % 1000;
  return `${pad2(h)}:${pad2(m)}:${pad2(s)},${String(ms).padStart(3, "0")}`;
}

function numOf(name) {
  const m = name.match(/(\d+)/);
  return m ? parseInt(m[1], 10) : null;
}

function log(msg) {
  const box = el("pfLog");
  const card = box.closest(".log-card");
  if (card) card.hidden = false;
  const line = document.createElement("div");
  line.textContent = msg;
  box.appendChild(line);
  box.scrollTop = box.scrollHeight;
}

function clearLog() {
  const box = el("pfLog");
  box.innerHTML = "";
  const card = box.closest(".log-card");
  if (card) card.hidden = true;
}

function setNote(text, cls) {
  const note = el("pfNote");
  note.textContent = text || "";
  note.className = "run-note" + (cls ? " " + cls : "");
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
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

function buildSrt(cues) {
  const body = cues
    .map((c, i) => `${i + 1}\n${fmtSrtTime(c.start)} --> ${fmtSrtTime(c.end)}\n${c.text}`)
    .join("\n\n");
  return body + "\n";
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
    // 下一帧的上下文是本次输入的最后 64 个采样（chunk 末尾），不是 chunk 中部
    for (let i = 0; i < CTX; i++) ctx[i] = inp[WIN + i] || 0;
    if (onProgress && k % 400 === 0) onProgress(k / n);
  }
  if (onProgress) onProgress(1);
  return probs;
}

// 一句话里只有一部分时间在说话，取平均会把概率压到很低；改为取峰值（90 分位）。
function probIn(probs, aUs, bUs) {
  const i = Math.max(0, Math.floor(aUs / 1000 / STEP));
  const j = Math.min(probs.length, Math.ceil(bUs / 1000 / STEP));
  if (j <= i) return 0;
  const slice = [];
  for (let k = i; k < j; k++) slice.push(probs[k]);
  slice.sort((a, b) => a - b);
  return slice[Math.min(slice.length - 1, Math.floor(slice.length * 0.9))];
}

/* 把概率序列切成一段段「有人说话」的区间（毫秒） */
function voicedSegments(probs, thr = 0.5, minMs = 200) {
  const segs = [];
  let start = -1;
  for (let k = 0; k <= probs.length; k++) {
    const on = k < probs.length && probs[k] > thr;
    if (on && start < 0) start = k;
    else if (!on && start >= 0) {
      const s = start * STEP;
      const e = k * STEP;
      if (e - s >= minMs) {
        const last = segs[segs.length - 1];
        if (last && s - last.end < 200) last.end = e;
        else segs.push({ start: s, end: e });
      }
      start = -1;
    }
  }
  return segs;
}

/* 找离这段字幕最近的一段人声；gap=0 表示人声就落在这条字幕范围内 */
function nearestVoice(segs, aMs, bMs, maxGapMs = 1200) {
  let best = null;
  for (const s of segs) {
    let gap;
    if (s.end <= aMs) gap = aMs - s.end;
    else if (s.start >= bMs) gap = s.start - bMs;
    else gap = 0;
    if (gap > maxGapMs) continue;
    if (!best || gap < best.gap) best = { seg: s, gap };
  }
  return best;
}

/* 按标点把长句拆成两段；找不到合适标点就按字数对半分 */
function splitText(text, target = SPLIT_AT) {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= target) return [clean];
  const marks = [...PUNCT];
  const mid = clean.length / 2;
  let best = -1;
  let bestD = Infinity;
  for (let i = 0; i < clean.length; i++) {
    if (marks.includes(clean[i])) {
      const d = Math.abs(i - mid);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
  }
  if (best >= 0 && bestD <= clean.length * 0.4 && best < clean.length - 1) {
    const a = clean.slice(0, best + 1).trim();
    const b = clean.slice(best + 1).trim();
    if (a && b) return [a, b];
  }
  const half = Math.ceil(clean.length / 2);
  return [clean.slice(0, half).trim(), clean.slice(half).trim()].filter(Boolean);
}

/* ---------------- 检查 ---------------- */

const RANK = {
  "片尾残字": 0,
  "碎片/背景字": 1,
  "静音字幕": 2,
  "时间轴错位": 3,
  "闪帧": 4,
  "时间轴重叠": 5,
  "过长": 6,
  "行内重复": 7,
};

const CJK = /[\u4e00-\u9fff]/;

// 去掉空格与标点，只留字面内容，用于比较两条字幕是不是同一句
function plainText(s) {
  return (s || "")
    .replace(/[\s\u200b\uFEFF]/g, "")
    .replace(/[，。！？、；：“”‘’…—,.!?;:"'()（）《》【】\-_~·]/g, "");
}

// 文字碎片：OCR 残留、背景字、被切碎的字。人工校对时真正会删的就是这类。
// 只认两类高把握的：整条没有中文（背景英文字、界面文字、乱码）、极短的闪帧。
// 单字/双字的中文短句一律不动——「看」「对」「来」「念念」这类都是真台词。
function isFragment(cue) {
  const raw = (cue.text || "").trim();
  const txt = raw.replace(/\s/g, "");
  if (!txt) return false;
  const dur = (cue.end - cue.start) / 1000;
  const bare = txt.replace(/[，。！？、；：“”‘’…—,.!?;:"'()（）《》\-_~·]/g, "");
  if (!bare) return false;

  const hasCJK = CJK.test(bare);
  const hasLower = /[a-z]/.test(bare);

  if (!hasCJK) {
    // 全大写英文/数字/符号：键位标签、界面文字、乱码（HRU、TUV、D2、PARTICIPATION）
    if (!hasLower) return true;
    // 夹着符号或空格的英文串（PgH ht! =dn）
    if (/[^A-Za-z0-9]/.test(bare) || /\s/.test(raw.trim())) return true;
    // 其余英文名（Sue 这类）保留
    return false;
  }
  // 很短的闪帧，且文字也很短（长句塞进 0.2 秒是时间问题，不是碎片）
  if (dur < 200 && bare.length <= 4) return true;
  return false;
}

function checkEpisode(cues, probs, ep) {
  const best = new Map(); // 字幕序号 → 一条问题（同一条只报最要紧的）
  const loose = [];       // 不属于某一条字幕的问题（漏句）
  const segs = voicedSegments(probs);

  const put = (idx, type, level, reason, action, auto, preview, extra) => {
    const old = best.get(idx);
    if (old && RANK[old.type] <= RANK[type]) return;
    best.set(idx, {
      ep,
      key: `${ep}#${idx}`,
      idx,
      type,
      level,
      time: cues[idx].start,
      text: cues[idx].text,
      reason,
      action,
      auto,
      preview: preview || "",
      ...(extra || {}),
    });
  };

  // 1. 文字碎片：OCR 残留、背景字、被切碎的字 → 默认勾选删除
  const textCount = new Map();
  for (const c of cues) {
    const k = plainText(c.text);
    textCount.set(k, (textCount.get(k) || 0) + 1);
  }

  // 1.1 画面文字被重复抓取：同一时刻并排出现多条
  //     画面上挂着牌子（手术室 / 岗位职责 / 林薇薇），OCR 会一次抓出好几条，时间完全一样。
  //     处理：本集反复出现的先删；剩下只留最像台词的一条（纯中文、4 字以上、最长）；
  //     几条一样长分不出主次时只标出来，交给人工判断。
  const rangeGroups = new Map();
  cues.forEach((c, i) => {
    const r = Math.round(c.start / 60000) + "|" + Math.round(c.end / 60000);
    if (!rangeGroups.has(r)) rangeGroups.set(r, []);
    rangeGroups.get(r).push(i);
  });
  for (const [, idxs] of rangeGroups) {
    if (idxs.length < 2) continue;
    const rest = [];
    for (const i of idxs) {
      const k = plainText(cues[i].text);
      const n = textCount.get(k) || 1;
      if (n >= 2) {
        put(i, "碎片/背景字", "danger", `和另 ${idxs.length - 1} 条字幕起止时间完全相同，本句在本集出现 ${n} 次，是画面上的固定文字`, "delete", true, "");
      } else {
        rest.push(i);
      }
    }
    if (rest.length < 2) continue;
    const pool = rest.filter((i) => {
      const t = plainText(cues[i].text);
      return CJK.test(t) && !/[A-Za-z]/.test(t) && t.length >= 4;
    });
    pool.sort((a, b) => plainText(cues[b].text).length - plainText(cues[a].text).length);
    if (!pool.length) {
      // 没有一条像台词（都是键位、界面字、人名牌），分不出该留哪条 → 只标不勾
      for (const i of rest) {
        put(i, "碎片/背景字", "warn", `和另 ${idxs.length - 1} 条字幕起止时间完全相同，多半是画面上的固定文字，请自己确认`, "delete", false, "");
      }
    } else if (pool.length === 1) {
      const keep = pool[0];
      for (const i of rest) {
        if (i === keep) continue;
        put(i, "碎片/背景字", "danger", `和「${cues[keep].text}」同时出现，是画面上的固定文字`, "delete", true, "");
      }
    } else {
      // 分不出哪条是台词，只标不勾
      for (const i of rest) {
        put(i, "碎片/背景字", "warn", `和另 ${rest.length - 1} 条字幕起止时间完全相同，分不清哪条是台词，请自己确认`, "delete", false, "");
      }
    }
  }

  // 1.2 同一句被切碎后紧挨着重复一次（OCR 把一句话切成两段）
  //     两条文字相同、间隔不到 1.2 秒、其中一条短得装不下这句话 → 删短的那条
  const byText = new Map();
  cues.forEach((c, i) => {
    const key = plainText(c.text);
    if (!key) return;
    if (!byText.has(key)) byText.set(key, []);
    byText.get(key).push(i);
  });
  for (const [, idxs] of byText) {
    if (idxs.length < 2) continue;
    for (let a = 0; a < idxs.length; a += 1) {
      for (let b = a + 1; b < idxs.length; b += 1) {
        const A = cues[idxs[a]], B = cues[idxs[b]];
        if (Math.abs(B.start - A.start) > 1200000) continue;
        const dA = A.end - A.start, dB = B.end - B.start;
        const shortIdx = dA < dB ? idxs[a] : idxs[b];
        const shortDur = Math.min(dA, dB);
        if (shortDur >= 400000) continue;
        put(shortIdx, "碎片/背景字", "danger", `同一句在 ${(Math.abs(B.start - A.start) / 1e6).toFixed(1)} 秒内重复出现，这条只有 ${(shortDur / 1e6).toFixed(2)} 秒，是切碎的残片`, "delete", true, "");
      }
    }
  }

  for (let i = 0; i < cues.length; i += 1) {
    const c = cues[i];
    const dur = Math.round((c.end - c.start) / 1000);
    if (isFragment(c)) {
      put(i, "碎片/背景字", "danger", CJK.test(c.text) ? `${dur}ms 的闪帧碎片` : "没有中文，是背景字或乱码", "delete", true, "");
      continue;
    }
    // 一闪而过却塞了很多字：不可能念完，是 OCR 扫过画面
    const t = plainText(c.text);
    if (c.end - c.start < 200000 && t.length >= 6) {
      put(i, "碎片/背景字", "danger", `只有 ${Math.round((c.end - c.start) / 1000)}ms 却写了 ${t.length} 个字，不可能念完`, "delete", true, "");
    }
  }

  // 2. 整段没人说话的长句：只提示，不默认删。
  //    这部剧音乐多，人声概率低不等于真没台词，删错代价太大。
  for (let i = 0; i < cues.length; i++) {
    if (best.has(i)) continue;
    const c = cues[i];
    const dur = (c.end - c.start) / 1000;
    if (dur < 1200) continue;
    const p = probIn(probs, c.start, c.end);
    if (p >= 0.03) continue;
    const near = nearestVoice(segs, c.start / 1000, c.end / 1000);
    if (near && near.gap >= 500) {
      const newStart = near.seg.start * 1000;
      const newEnd = Math.max(newStart + 300000, newStart + (c.end - c.start));
      put(
        i, "时间轴错位", "warn",
        `整段没人声，最近的声音在 ${(near.gap / 1000).toFixed(1)} 秒外，建议核对`,
        "align", false, `挪到 ${fmtMs(newStart / 1000)}`,
        { newStart, newEnd }
      );
    } else if (!near) {
      put(
        i, "静音字幕", "warn",
        `整段没人声（峰值 ${p.toFixed(2)}），可能是歌词或背景字，建议核对`,
        "delete", false, ""
      );
    }
  }

  for (let i = 0; i < cues.length; i++) {
    const c = cues[i];
    const dur = (c.end - c.start) / 1000;
    const txt = c.text.replace(/\s/g, "");

    if (dur < 150) {
      put(i, "闪帧", "warn", `时长仅 ${Math.round(dur)}ms`, "extend", true, "延长到 0.8 秒");
    }

    if (txt.length > MAX_CHARS) {
      const parts = splitText(txt);
      if (parts.length >= 2) {
        put(
          i, "过长", "info", `${txt.length} 字，超过 ${MAX_CHARS} 字`,
          "split", true, `拆成「${parts[0]}」/「${parts[1]}」`,
          { parts }
        );
      }
    }

    if (i + 1 < cues.length && cues[i + 1].start < c.end) {
      const ov = Math.round((c.end - cues[i + 1].start) / 1000);
      put(
        i, "时间轴重叠", "warn", `与下一条重叠 ${ov}ms`,
        "trim", true, `结尾提前到 ${fmtMs((cues[i + 1].start - GAP_MS * 1000) / 1000)}`
      );
    }

    // 只抓整词重复（恭喜恭喜），叠词（谢谢、婆婆）不算
    const rep = txt.match(/(.{2,4})\1$/);
    if (rep && txt.length <= 8 && rep[1].length * 2 >= txt.length * 0.6) {
      const fixed = c.text.replace(rep[1] + rep[1], rep[1]);
      if (fixed !== c.text) {
        put(i, "行内重复", "info", `「${rep[1]}」重复出现`, "dedupe", true, `改成「${fixed}」`, { fixed });
      }
    }
  }

  // 2. 片尾「未完待续」被 OCR 切成碎片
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
      // 只报「未完待续」这类固定话术被切碎；普通短句连在一起是正常对白
      if (isTail) {
        for (let k = i; k <= j; k++) {
          put(k, "片尾残字", "danger", `「未完待续」被切碎，共 ${count} 条`, "delete", true, `这 ${count} 条一起删`);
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
          ep,
          key: `${ep}#m${runStart}`,
          idx: -1,
          type: "疑似漏句",
          level: "danger",
          time: runStart * STEP * 1000,
          text: "（无字幕）",
          reason: `有人说话 ${Math.round(ms)}ms 但字幕空缺`,
          action: "manual",
          auto: false,
          preview: "需你补写内容",
        });
      }
      runStart = -1;
    }
  }

  return [...best.values(), ...loose].sort((a, b) => a.time - b.time);
}

/* ---------------- 应用处理 ---------------- */

/* 按勾选的问题改字幕，返回新的字幕数组 */
function buildCues(cues, pickedIssues) {
  const byIdx = new Map();
  for (const it of pickedIssues) {
    if (typeof it.idx === "number" && it.idx >= 0) byIdx.set(it.idx, it);
  }

  const out = [];
  for (let i = 0; i < cues.length; i++) {
    const c = { ...cues[i] };
    const it = byIdx.get(i);
    if (!it) { out.push(c); continue; }

    switch (it.action) {
      case "delete":
        // 整条丢掉
        break;

      case "dedupe":
        c.text = it.fixed || c.text;
        out.push(c);
        break;

      case "split": {
        const parts = it.parts || [];
        if (parts.length < 2) { out.push(c); break; }
        const total = c.end - c.start;
        const r = parts[0].length / (parts[0].length + parts[1].length);
        const mid = c.start + Math.round(total * r);
        out.push({ start: c.start, end: Math.max(c.start + 200000, mid - GAP_MS * 1000), text: parts[0] });
        out.push({ start: mid, end: c.end, text: parts[1] });
        break;
      }

      case "align":
        c.start = it.newStart;
        c.end = it.newEnd;
        out.push(c);
        break;

      case "extend":
        c.end = Math.max(c.end, c.start + MIN_DUR_MS * 1000);
        out.push(c);
        break;

      case "trim": {
        const nx = cues[i + 1];
        if (nx) c.end = nx.start - GAP_MS * 1000;
        if (c.end <= c.start + 100000) c.end = c.start + 100000;
        out.push(c);
        break;
      }

      default:
        out.push(c);
    }
  }

  // 挪位置之后顺序可能乱，先按时间重排，再统一防重叠
  out.sort((a, b) => a.start - b.start);
  for (let i = 0; i < out.length - 1; i++) {
    const limit = out[i + 1].start - GAP_MS * 1000;
    if (out[i].end <= limit) continue;
    const minEnd = out[i].start + 100000;
    if (minEnd <= limit) {
      // 收短上一条就能让开
      out[i].end = limit;
    } else {
      // 上一条已经短到极限（原字幕本身就有重叠），只能把下一条往后推
      out[i].end = minEnd;
      out[i + 1].start = minEnd + GAP_MS * 1000;
      if (out[i + 1].end < out[i + 1].start + 100000) {
        out[i + 1].end = out[i + 1].start + 100000;
      }
    }
  }
  return out;
}

/* ---------------- 渲染 ---------------- */

function render() {
  const issues = state.issues;
  const total = state.stats.cues;
  el("pfWorkspace").hidden = false;

  const byType = {};
  for (const it of issues) byType[it.type] = (byType[it.type] || 0) + 1;
  const order = ["片尾残字", "静音字幕", "时间轴错位", "疑似漏句", "闪帧", "时间轴重叠", "过长", "行内重复"];
  const chips = order
    .filter((t) => byType[t])
    .map((t) => `<span class="pf-chip">${t} ${byType[t]}</span>`)
    .join("");

  const fixable = issues.filter((it) => it.action !== "manual").length;
  const rate = total ? ((issues.length / total) * 100).toFixed(1) : "0";
  el("pfVerdict").innerHTML = `
    <div class="pf-verdict-main">
      <strong>${issues.length}</strong> 处待处理
      <span class="pf-verdict-sub">共 ${total} 条字幕，占 ${rate}% · 其中 ${fixable} 处可一键处理</span>
    </div>
    <div class="pf-chips">${chips || '<span class="pf-chip is-ok">未发现问题</span>'}</div>`;

  el("pfCountNote").textContent = issues.length ? `按集排列，共 ${issues.length} 条` : "";

  el("pfRows").innerHTML = issues
    .map((it) => {
      const on = state.picked.has(it.key);
      const manual = it.action === "manual";
      const rowCls = "pf-row" + (on ? "" : " is-off");
      const textCls = it.action === "delete" ? "pf-text is-del" : "pf-text";
      const act = manual
        ? `<span class="pf-act is-manual">${ACTION_LABEL.manual}</span>`
        : `<span class="pf-act">${ACTION_LABEL[it.action]}</span>` +
          (it.preview ? `<span class="pf-act-note">${escapeHtml(it.preview)}</span>` : "");
      return `<tr class="${rowCls}" data-key="${it.key}">
        <td class="pf-check"><input type="checkbox" data-key="${it.key}" ${on ? "checked" : ""} ${manual ? "disabled" : ""} /></td>
        <td class="pf-no">${it.no || ""}</td>
        <td>${it.ep}</td>
        <td class="pf-time">${fmtMs(it.time / 1000)}</td>
        <td><span class="pf-tag pf-${it.level}">${it.type}</span></td>
        <td class="${textCls}">${escapeHtml(it.text)}</td>
        <td class="pf-act-cell">${act}</td>
        <td class="pf-reason">${escapeHtml(it.reason)}</td>
      </tr>`;
    })
    .join("");

  el("pfStats").textContent =
    `已校对 ${state.stats.eps} 集 · ${state.stats.cues} 条字幕 · 标出 ${issues.length} 处`;

  updatePickCount();
}

function updatePickCount() {
  const n = state.picked.size;
  const fixable = state.issues.filter((it) => it.action !== "manual").length;
  el("pfPickCount").textContent = n ? `已选 ${n} / ${fixable} 项` : "未选任何项";
  const btn = el("pfApply");
  btn.disabled = n === 0;
  btn.textContent = n ? `生成校对后字幕（${n} 处）` : "生成校对后字幕";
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
  state.episodes = [];
  state.picked = new Set();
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
      : checkEpisode(
          cues,
          new Float32Array(Math.ceil(cues[cues.length - 1].end / 1000 / STEP)).fill(1),
          epName
        ).filter((x) => x.type !== "静音字幕" && x.type !== "时间轴错位" && x.type !== "疑似漏句");

    state.episodes.push({ ep: epName, fileName: sub.name, cues, issues: found });
    state.issues.push(...found);
    state.stats.cues += cues.length;
    state.stats.eps += 1;
    log(`  完成：${cues.length} 条字幕，标出 ${found.length} 处`);
  }

  state.picked = new Set(state.issues.filter((it) => it.auto).map((it) => it.key));
  // 固定编号：表格里显示、剪映标记轨上也用同一个号
  state.issues.forEach((it, i) => {
    it.no = i + 1;
  });
  render();
  setNote("");
  el("pfRun").disabled = false;
  log(`全部完成`);
}

/* ---------------- 生成校对后的字幕 ---------------- */

/* 勾选的处理项 → 剪映标记轨上的文字 */
function buildMarks() {
  const raw = [];
  for (const ep of state.episodes) {
    for (const it of ep.issues) {
      if (!state.picked.has(it.key) || it.action === "manual") continue;
      raw.push({ no: it.no, ep: ep.ep, time: it.time, type: it.type, action: it.action, text: it.text });
    }
  }

  // 同一集、同一动作、间隔不到 1 秒的合成一条（片尾「未完待续」被切成的碎片）
  const merged = [];
  for (const m of raw) {
    const last = merged[merged.length - 1];
    if (last && last.ep === m.ep && last.action === m.action && m.time - last.time < 1000000) {
      last.noEnd = m.no;
      last.count += 1;
      continue;
    }
    merged.push({ ...m, noEnd: m.no, count: 1 });
  }

  return merged.map((m) => ({
    no: m.no,
    noEnd: m.noEnd,
    ep: m.ep,
    time: m.time,
    type: m.type,
    action: m.action,
    label:
      `${m.no}${m.noEnd > m.no ? "-" + m.noEnd : ""} ${ACTION_LABEL[m.action]}·` +
      `${m.text.replace(/\s/g, "").slice(0, 4) || "空缺"}${m.count > 1 ? "×" + m.count : ""}`,
  }));
}

async function applyAll() {
  if (!state.picked.size) return;
  const btn = el("pfApply");
  btn.disabled = true;
  const before = btn.textContent;
  btn.textContent = "正在生成…";

  try {
    const files = state.episodes.map((ep) => {
      const chosen = ep.issues.filter((it) => state.picked.has(it.key));
      const out = buildCues(ep.cues, chosen);
      return { name: ep.fileName, text: buildSrt(out), changed: chosen.length };
    });
    const totalChanged = files.reduce((a, f) => a + f.changed, 0);

    // 顺带记一份标记清单：剪映草稿功能会读它，在时间线上打标记
    const marks = buildMarks();
    const markText = JSON.stringify({ version: 1, marks }, null, 1);

    let saved = false;

    if (state.subDir && typeof state.subDir.getDirectoryHandle === "function") {
      try {
        const dir = await state.subDir.getDirectoryHandle("校对后", { create: true });
        for (const f of files) {
          const fh = await dir.getFileHandle(f.name, { create: true });
          const w = await fh.createWritable();
          await w.write(new Blob([f.text], { type: "text/plain;charset=utf-8" }));
          await w.close();
        }
        const mh = await dir.getFileHandle("校对标记.json", { create: true });
        const mw = await mh.createWritable();
        await mw.write(new Blob([markText], { type: "application/json;charset=utf-8" }));
        await mw.close();
        saved = true;
        setNote(
          `已保存 ${files.length} 集到字幕文件夹下的「校对后」，共应用 ${totalChanged} 处处理。` +
            (marks.length ? `下次生成剪映草稿时会带上 ${marks.length} 个标记。` : "")
        );
      } catch (err) {
        log(`写入文件夹失败（${err.message || err}），改为逐集下载`);
      }
    }

    if (!saved) {
      // 用「选择文件」方式选的，浏览器不给写权限，只能逐集下载
      for (const f of files) {
        const url = URL.createObjectURL(new Blob([f.text], { type: "text/plain;charset=utf-8" }));
        const a = document.createElement("a");
        a.href = url;
        a.download = f.name;
        a.click();
        URL.revokeObjectURL(url);
      }
      setNote(`已下载 ${files.length} 集，共应用 ${totalChanged} 处处理。`);
    }
  } catch (err) {
    setNote("生成失败：" + (err.message || err), "is-bad");
  } finally {
    btn.disabled = state.picked.size === 0;
    btn.textContent = before;
    updatePickCount();
  }
}

/* ---------------- 导出清单 ---------------- */

async function exportList() {
  if (!state.issues.length) return;
  const head = ["集", "时间", "类型", "字幕", "处理方式", "处理后", "依据", "是否采纳"];
  const rows = state.issues.map((it) => [
    it.ep,
    fmtMs(it.time / 1000),
    it.type,
    it.text.replace(/"/g, '""'),
    ACTION_LABEL[it.action] || it.action,
    (it.preview || "").replace(/"/g, '""'),
    it.reason.replace(/"/g, '""'),
    state.picked.has(it.key) ? "是" : "否",
  ]);
  const csv = [head, ...rows].map((r) => r.map((c) => `"${c}"`).join(",")).join("\r\n");
  const blob = new Blob(["\uFEFF" + csv], { type: "text/csv;charset=utf-8" });
  const btn = el("pfSave");
  // 浏览器不能直接写文件夹时改为下载，保证清单一定拿得到。
  if (!canSaveToFolder()) {
    downloadBlob(blob, "译前校对问题清单.csv");
    setNote("已下载「译前校对问题清单.csv」到浏览器下载文件夹。");
    return;
  }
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
    if (err && err.name === "AbortError") {
      setNote("已取消。");
    } else {
      downloadBlob(blob, "译前校对问题清单.csv");
      setNote("写入文件夹失败（" + (err.message || err) + "），已改为下载到浏览器下载文件夹。", "is-bad");
    }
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
    state.subDir = null;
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

/* ---------------- 勾选 ---------------- */

function pickBy(mode) {
  if (mode === "all") {
    state.picked = new Set(state.issues.filter((it) => it.action !== "manual").map((it) => it.key));
  } else if (mode === "safe") {
    state.picked = new Set(state.issues.filter((it) => it.auto).map((it) => it.key));
  } else {
    state.picked = new Set();
  }
  // 只刷新勾选状态，不重排表格
  for (const tr of el("pfRows").querySelectorAll("tr[data-key]")) {
    const k = tr.dataset.key;
    const cb = tr.querySelector('input[type="checkbox"]');
    const on = state.picked.has(k);
    if (cb) cb.checked = on;
    tr.classList.toggle("is-off", !on);
  }
  updatePickCount();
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
  el("pfApply").addEventListener("click", applyAll);

  el("pfPickAll").addEventListener("click", () => pickBy("all"));
  el("pfPickSafe").addEventListener("click", () => pickBy("safe"));
  el("pfPickNone").addEventListener("click", () => pickBy("none"));

  el("pfRows").addEventListener("change", (e) => {
    const cb = e.target.closest('input[type="checkbox"]');
    if (!cb) return;
    const k = cb.dataset.key;
    if (cb.checked) state.picked.add(k);
    else state.picked.delete(k);
    const tr = cb.closest("tr");
    if (tr) tr.classList.toggle("is-off", !cb.checked);
    updatePickCount();
  });

  window.__pf = { checkEpisode, parseSrt, buildCues, buildSrt, buildMarks, state };
}
