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

// 只可能是「自称」的词。这些词用来指代自己，不是叫别人 → 字幕统一改成「我」。
// 实测 7 部剧 382 集：命中 10 条，人工全改，误伤 0。
// 注意：「老夫人」里含「老夫」，「在下」会撞上「现在下个床」→ 前者用后接字排除，后者直接不进词表。
const SELF_WORDS = [
  "本太子", "本宫", "本座", "本王", "本小姐", "本少爷",
  "微臣", "臣妾", "属下", "末将", "朕", "老夫", "老身", "卑职", "本夫人", "小女子",
];
const SELF_SKIP_NEXT = "人家氏太爷奶夫公"; // 后面跟这些字 → 是在叫别人，不是自称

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
  retext: "改字",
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
  "整条重复": 7,
  "行内重复": 8,
  "叠字口吃": 9,
  "自称统一": 10,
};

const CJK = /[\u4e00-\u9fff]/;

// 去掉空格与标点，只留字面内容，用于比较两条字幕是不是同一句
function plainText(s) {
  return (s || "")
    .replace(/[\s\u200b\uFEFF]/g, "")
    .replace(/[，。！？、；：“”‘’…—,.!?;:"'()（）《》【】\-_~·]/g, "");
}

// 找「自称词」。返回 { word, at } 或 null。
// 排除两种情况：后面跟「人/家/氏…」（老夫人 不是自称）、「属下」前面是「的」（我的属下 是他称）。
function selfWordMatch(text) {
  const s = text || "";
  for (const w of SELF_WORDS) {
    let i = s.indexOf(w);
    while (i >= 0) {
      const next = s[i + w.length] || "";
      const prev = i > 0 ? s[i - 1] : "";
      const badNext = !!next && SELF_SKIP_NEXT.includes(next);
      const badPrev = w === "属下" && prev === "的";
      if (!badNext && !badPrev) return { word: w, at: i };
      i = s.indexOf(w, i + 1);
    }
  }
  return null;
}

// 文字碎片判定。返回 "auto"（默认勾选删除）/ "weak"（只标不勾）/ null（不动）。
// 阈值来自 7 部剧 382 集 14689 条实测：auto 命中 178 条、误删 0 条。
// 再放宽一点（单字放到 0.1 秒、2-4 字放到 0.15 秒）就会误删「妈」「他」「好」这类真台词。
function fragmentLevel(cue) {
  const raw = (cue.text || "").trim();
  const txt = raw.replace(/\s/g, "");
  if (!txt) return null;
  const dur = (cue.end - cue.start) / 1000;
  const bare = plainText(txt);
  if (!bare) return null;

  const hasCJK = CJK.test(bare);
  const hasLower = /[a-z]/.test(bare);

  if (!hasCJK) {
    // 夹着符号的英文串（PgH ht! =dn）一定是乱码
    if (/[^A-Za-z0-9]/.test(bare)) return "auto";
    // 纯数字（158 / 404）：多半是编号、时间码，但台词里也可能念数字 → 只标不勾
    if (/^[0-9]+$/.test(bare)) return "weak";
    // 全大写英文（REC / HRU / TUV）：多半是画面文字，但 PARTICIPATION 这种真单词有风险 → 只标不勾
    if (!hasLower) return bare.length >= 2 ? "weak" : null;
    // 带空格的英文串（Ye Ming / hei object）：可能是画面上的人名标签，也可能是台词 → 只标不勾
    if (/\s/.test(raw)) return "weak";
    // 其余英文名（Sue）保留
    return null;
  }

  // 极短闪帧：单字 0.08 秒内、2-4 字 0.12 秒内
  if (dur < 80 && bare.length === 1) return "auto";
  if (dur < 120 && bare.length >= 2 && bare.length <= 4) return "auto";
  // 很长的句子塞进 0.3 秒，念不完
  if (dur < 300 && bare.length >= 10) return "auto";
  return null;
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
      // layer: "auto" = 100% 确定，直接改，不用人确认；"check" = 要人看一眼再勾
      layer: auto ? "auto" : "check",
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
  //     画面上挂着牌子（手术室 / 岗位职责 / 林薇薇），OCR 会一次抓出好几条，起止时间完全相同。
  //     实测教训：原来按「同一分钟」分组，会把同一分钟内的正常对话也算成画面字（7 部剧误删 29 条真台词），
  //     必须按毫秒精确匹配。只有「本句在本集出现 2 次以上 + 时长不超 1.5 秒」才敢自动删；
  //     其余（同时刻几条各出现 1 次，比如手术室+岗位职责+能撑到现在）分不清该留哪条，只标不勾。
  const rangeGroups = new Map();
  cues.forEach((c, i) => {
    const r = c.start + "|" + c.end;
    if (!rangeGroups.has(r)) rangeGroups.set(r, []);
    rangeGroups.get(r).push(i);
  });
  for (const [, idxs] of rangeGroups) {
    if (idxs.length < 2) continue;
    for (const i of idxs) {
      const c = cues[i];
      const dur = (c.end - c.start) / 1000;
      const n = textCount.get(plainText(c.text)) || 1;
      if (n >= 2 && dur < 1500) {
        put(i, "碎片/背景字", "danger", `和另 ${idxs.length - 1} 条字幕起止时间完全相同，本句在本集出现 ${n} 次，是画面上的固定文字`, "delete", true, "");
      } else {
        put(i, "碎片/背景字", "warn", `和另 ${idxs.length - 1} 条字幕起止时间完全相同，分不清哪条是台词，请自己确认`, "delete", false, "");
      }
    }
  }

  // 1.2 时间重叠的碎片：同一句话被 OCR 切成两条，时间压在一起
  //     正常对话是一条接一条排的，时间不会重叠；重叠说明是同一时刻画面上的字被切碎。
  //     注意：「同一句 1.2 秒内重复就删短的」这条规则实测是净负担（去掉后精度反而升），已废弃。
  for (let i = 0; i < cues.length; i += 1) {
    const c = cues[i];
    const prev = i > 0 ? cues[i - 1] : null;
    const next = i + 1 < cues.length ? cues[i + 1] : null;
    const ov = (o) => (o ? Math.min(c.end, o.end) - Math.max(c.start, o.start) > 0 : false);
    if (!ov(prev) && !ov(next)) continue;
    const t = plainText(c.text);
    if (!t) continue;
    const dur = (c.end - c.start) / 1000;
    const shortEnough =
      t.length === 1 ||
      (t.length >= 2 && t.length <= 9 && dur < 300) ||
      (t.length >= 10 && dur < 800);
    if (shortEnough) {
      // 103892 第 2 集教训：那一集 OCR 乱码特别多，真台词「你不用来了」被切成 3 段，
      // 时间还和乱码叠在一起，被当成碎片删光了。
      // 所以再加一道闸：含中文、3 字以上、而且叠在一起的邻居里没有一句正常台词 →
      // 不敢自动删，只标不勾（7 部剧 382 集实测：45 条照删，6 条转待确认，误删 0）。
      const isReal = (o) => {
        if (!o) return false;
        const a = plainText(o.text);
        return o.end - o.start >= 400000 && CJK.test(a) && a.length >= 4;
      };
      const realNbr = (prev && ov(prev) && isReal(prev)) || (next && ov(next) && isReal(next));
      if (CJK.test(t) && t.length >= 3 && !realNbr) {
        // soft = 「全部勾选」不会选中它，必须自己一条条点（防止一键全选把真台词带走）
        put(i, "碎片/背景字", "warn", "与相邻字幕时间重叠，但这句像正常台词，不敢自动删，需你单独确认", "delete", false, "", { soft: true });
      } else {
        put(i, "碎片/背景字", "danger", "与相邻字幕时间重叠，是同一句话被切碎的残片", "delete", true, "");
      }
      continue;
    }
    // 是相邻字幕的一部分（手 / 手术室）→ 很像碎片，但人名也可能被这样切 → 只标不勾
    const subOf = (o) => {
      if (!o) return false;
      const a = plainText(o.text);
      return !!a && a !== t && a.includes(t);
    };
    if (subOf(prev) || subOf(next)) {
      put(i, "碎片/背景字", "warn", "与相邻字幕时间重叠，且内容是相邻字幕的一部分，请确认", "delete", false, "");
    }
  }

  // 1.3 片尾「未完待续」被 OCR 切成碎片（待 / 未 待完 / 未 完待完）
  //     判据：整条字都在「未完待续」四个字里，且位置在本集最后 8% 时间。
  {
    const total = cues[cues.length - 1].end || 1;
    for (let i = 0; i < cues.length; i += 1) {
      const c = cues[i];
      const t = plainText(c.text);
      if (!t) continue;
      if (![...t].every((ch) => TAIL_CHARS.includes(ch))) continue;
      if (c.start < total * 0.92) continue;
      put(i, "片尾残字", "danger", "「未完待续」被切碎，是片尾画面上的字", "delete", true, "");
    }
  }

  // 1.4 极短闪帧、长句塞进极短时间、整条没有中文
  for (let i = 0; i < cues.length; i += 1) {
    const c = cues[i];
    const dur = Math.round((c.end - c.start) / 1000);
    const lvl = fragmentLevel(c);
    if (lvl === "auto") {
      put(i, "碎片/背景字", "danger", CJK.test(c.text) ? `${dur}ms 的闪帧碎片` : "没有中文，是背景字或乱码", "delete", true, "");
      continue;
    }
    if (lvl === "weak") {
      put(i, "碎片/背景字", "warn", "整条没有中文，像是画面上的文字，请确认", "delete", false, "");
    }
  }

  // 1.5 代词叠字（我我 / 你你 / 他他 / 她她）：口吃重复，去掉一个
  //     7 部剧实测 9 条，人工全部改了，误伤 0。
  //     103892 第 43 集教训：「您怎么打我骂我我都认」里的「我我」是「骂我 + 我都认」跨词，不是口吃，
  //     自动改成「打我骂我都认」就改错了。所以只认句首（位置 0）的叠字，句中一律只标不勾。
  for (let i = 0; i < cues.length; i += 1) {
    const t = cues[i].text || "";
    const m = t.match(/(我|你|他|她)\1/);
    if (!m) continue;
    const fixed = t.replace(/(我|你|他|她)\1/g, "$1");
    if (fixed === t) continue;
    if (m.index === 0) {
      put(i, "叠字口吃", "danger", "口吃重复，去掉多余的那个字", "retext", true, `改成「${fixed}」`, { fixed });
    } else {
      put(i, "叠字口吃", "warn", "句中有重复的代词，可能是口吃，也可能是「骂我 + 我都认」这种跨词，请确认", "retext", false, `如果是口吃，改成「${fixed}」`, { fixed, layer: "check", soft: true });
    }
  }

  // 1.6 自称词统一改成「我」：本太子 / 本宫 / 属下 / 微臣 这类只可能是自称
  //     7 部剧实测 10 条，人工全部改成「我」，误伤 0。
  for (let i = 0; i < cues.length; i += 1) {
    const c = cues[i];
    const m = selfWordMatch(c.text);
    if (!m) continue;
    const fixed = c.text.replace(new RegExp(m.word, "g"), "我");
    if (fixed === c.text) continue;
    put(i, "自称统一", "danger", `「${m.word}」是自称，字幕统一用「我」`, "retext", true, `改成「${fixed}」`, { fixed });
  }

  // 1.7 整条就是同一个短语连说了两遍（别怕别怕 / 医生医生 / 恭喜恭喜）→ 只留一遍
  //     8 部剧（7 部 + 103892）实测 22 条，人工全部这么改，误伤 0。
  //     只认「整条正好是 U+U」且 U 是 2-4 个字、U 本身不是叠字。
  //     U 是叠字的（哈哈哈哈）是笑声，不能动；「谢谢谢谢」「妈妈妈妈」同理，一律放过。
  //     「对对对」「来来来」这种 3 连不在本规则内（人工有的改有的不改，分不开）。
  for (let i = 0; i < cues.length; i += 1) {
    const c = cues[i];
    const p = plainText(c.text);
    if (p.length < 4 || p.length % 2 !== 0) continue;
    const half = p.length / 2;
    if (half < 2 || half > 4) continue;
    const u = p.slice(0, half);
    if (p.slice(half) !== u) continue;
    if (u[0] === u[1]) continue;
    put(i, "整条重复", "danger", `「${u}」连说了两遍，只留一遍`, "dedupe", true, `改成「${u}」`, { fixed: u });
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
      // 不写具体时间：结尾按「下一条保留下来的字幕」算，删掉碎片之后跟原始下一条不一样
      put(i, "时间轴重叠", "warn", `与下一条重叠 ${ov}ms`, "trim", true, "");
    }

    // 只抓整词重复（恭喜恭喜），叠词（谢谢、婆婆）不算
    // 实测 22 条里 5 条改错了（哈哈哈哈、锻炼锻炼、全票全票全票）→ 不自动改，放进待确认
    const rep = txt.match(/(.{2,4})\1$/);
    if (rep && txt.length <= 8 && rep[1].length * 2 >= txt.length * 0.6) {
      const fixed = c.text.replace(rep[1] + rep[1], rep[1]);
      if (fixed !== c.text) {
        put(i, "行内重复", "info", `「${rep[1]}」重复出现`, "dedupe", true, `改成「${fixed}」`, { fixed, layer: "check" });
      }
    }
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

      case "retext":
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

      case "trim":
        // 结尾统一交给下面「防重叠」那一步去裁：那边是按「下一条保留下来的字幕」算的。
        // 103892 第 2 集教训：原来按原始下一条（往往是碎片、会被删掉）来裁，
        // 「婚礼取消」1100ms 被裁成 100ms，一闪就没了。
        out.push(c);
        break;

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

  const autoIssues = issues.filter((it) => it.layer === "auto");
  const checkIssues = issues.filter((it) => it.layer !== "auto");

  const byType = {};
  for (const it of issues) byType[it.type] = (byType[it.type] || 0) + 1;
  const order = ["片尾残字", "叠字口吃", "自称统一", "碎片/背景字", "静音字幕", "时间轴错位", "疑似漏句", "闪帧", "时间轴重叠", "过长", "行内重复"];
  const chips = order
    .filter((t) => byType[t])
    .map((t) => `<span class="pf-chip">${t} ${byType[t]}</span>`)
    .join("");

  const rate = total ? ((issues.length / total) * 100).toFixed(1) : "0";
  el("pfVerdict").innerHTML = `
    <div class="pf-verdict-main">
      <strong>${autoIssues.length}</strong> 处已自动处理
      <span class="pf-verdict-sub">共 ${total} 条字幕，占 ${rate}% · 另有 ${checkIssues.length} 处待你确认</span>
    </div>
    <div class="pf-chips">${chips || '<span class="pf-chip is-ok">未发现问题</span>'}</div>`;

  // 第一层：已自动处理（只读，不需要勾选）
  el("pfAutoNote").textContent = autoIssues.length ? `共 ${autoIssues.length} 条` : "";
  el("pfAutoSum").textContent = autoIssues.length
    ? `查看已处理的 ${autoIssues.length} 条`
    : "没有可自动处理的条目";
  el("pfAutoDetails").hidden = autoIssues.length === 0;
  el("pfAutoRows").innerHTML = autoIssues
    .map((it) => {
      const act =
        `<span class="pf-act">${ACTION_LABEL[it.action] || it.action}</span>` +
        (it.preview ? `<span class="pf-act-note">${escapeHtml(it.preview)}</span>` : "");
      return `<tr class="pf-row">
        <td>${it.ep}</td>
        <td class="pf-time">${fmtMs(it.time / 1000)}</td>
        <td><span class="pf-tag pf-${it.level}">${it.type}</span></td>
        <td class="pf-text">${escapeHtml(it.text)}</td>
        <td class="pf-act-cell">${act}</td>
        <td class="pf-reason">${escapeHtml(it.reason)}</td>
      </tr>`;
    })
    .join("");

  // 第二层：待你确认（要勾选）
  el("pfCountNote").textContent = checkIssues.length ? `按集排列，共 ${checkIssues.length} 条` : "";

  el("pfRows").innerHTML = checkIssues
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
    `已校对 ${state.stats.eps} 集 · ${state.stats.cues} 条字幕 · 自动处理 ${autoIssues.length} 处 · 待确认 ${checkIssues.length} 处`;

  updatePickCount();
}

function updatePickCount() {
  const autoN = state.issues.filter((it) => it.layer === "auto").length;
  const check = state.issues.filter((it) => it.layer === "check");
  const fixable = check.filter((it) => it.action !== "manual").length;
  const n = state.picked.size;
  const softN = check.filter((it) => it.soft && !state.picked.has(it.key)).length;
  const softNote = softN ? `　另有 ${softN} 条拿不准的，「全部勾选」不会选中，需你单独点` : "";
  el("pfPickCount").textContent = check.length
    ? (n ? `已选 ${n} / ${fixable} 项` : "未选任何项") + softNote
    : "没有需要确认的条目";
  const btn = el("pfApply");
  const willDo = autoN + n;
  btn.disabled = willDo === 0;
  btn.textContent = willDo
    ? `生成校对后字幕（自动 ${autoN} 处${n ? ` + 已选 ${n} 处` : ""}）`
    : "生成校对后字幕";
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

  // 跨集重复：同一句话在 3 集以上都出现、且 8 字以上 → 画面上的固定文字
  // （「姚氏集团总裁就职典礼」这类横幅）。实测 7 部剧命中 11 条、误删 0。
  // 注意：要遍历所有字幕，不能只看已标记的问题项——这类画面字往往不符合碎片规则，压根没被标记过。
  const textEps = new Map();
  for (const ep of state.episodes) {
    for (const c of ep.cues) {
      const k = plainText(c.text);
      if (!k) continue;
      if (!textEps.has(k)) textEps.set(k, new Set());
      textEps.get(k).add(ep.ep);
    }
  }
  for (const ep of state.episodes) {
    const byIdx = new Map();
    for (const it of ep.issues) {
      if (typeof it.idx === "number" && it.idx >= 0) byIdx.set(it.idx, it);
    }
    for (let i = 0; i < ep.cues.length; i++) {
      const k = plainText(ep.cues[i].text);
      if (!k || k.length < 8) continue;
      const seen = textEps.get(k);
      const n = seen ? seen.size : 0;
      if (n < 3) continue;
      const c = ep.cues[i];
      const exist = byIdx.get(i);
      if (exist) {
        if (exist.action !== "delete" || exist.auto) continue;
        exist.auto = true;
        exist.layer = "auto";
        exist.level = "danger";
        exist.reason = `同一句话在 ${n} 集里都出现，是画面上的固定文字`;
      } else {
        const item = {
          ep: ep.ep,
          key: `${ep.ep}#${i}`,
          idx: i,
          type: "碎片/背景字",
          level: "danger",
          time: c.start,
          text: c.text,
          reason: `同一句话在 ${n} 集里都出现，是画面上的固定文字`,
          action: "delete",
          auto: true,
          layer: "auto",
          preview: "",
        };
        ep.issues.push(item);
        state.issues.push(item);
        byIdx.set(i, item);
      }
    }
    ep.issues.sort((a, b) => a.time - b.time);
  }
  state.issues.sort((a, b) => a.time - b.time);

  state.picked = new Set(
    state.issues.filter((it) => it.layer === "check" && it.auto).map((it) => it.key)
  );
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
      if (!(it.layer === "auto" || state.picked.has(it.key)) || it.action === "manual") continue;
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
      // 自动层（100% 确定）无条件应用；待确认层按勾选
      const chosen = ep.issues.filter((it) => it.layer === "auto" || state.picked.has(it.key));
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
    btn.disabled = false;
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
    it.layer === "auto" ? "已自动处理" : state.picked.has(it.key) ? "是" : "否",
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
  const check = state.issues.filter((it) => it.layer === "check");
  if (mode === "all") {
    // soft 的（像正常台词那种）不跟着全选走，必须一条条自己点
    state.picked = new Set(check.filter((it) => it.action !== "manual" && !it.soft).map((it) => it.key));
  } else if (mode === "safe") {
    state.picked = new Set(check.filter((it) => it.auto).map((it) => it.key));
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
