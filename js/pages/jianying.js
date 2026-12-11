/* 剪映草稿：把整季视频与分集字幕排进同一条时间线
 *
 * 原理：剪映的草稿就是一个文件夹 + draft_content.json（明文 JSON）。
 * 剪映 6.0 之后对已保存的草稿做了加密，但读取时并不拒绝明文，
 * 所以我们直接生成明文草稿，剪映打开后自己会加密保存。
 */
import { SKELETON } from "./jianying-skeleton.js";

const el = (id) => document.getElementById(id);

const VIDEO_EXT = /\.(mp4|mov|m4v|mkv|avi)$/i;
const SUB_EXT = /\.srt$/i;

const state = {
  videos: [], // { file, name, num, duration, width, height }
  subs: [], // { file, name, num, lang, cues }
  marks: [], // 译前校对留下的标记：{ ep, time, type, action, label }
  draftDir: null, // 草稿生成在视频原文件夹内
  videoSourceDir: null,
  videoDirName: "", // 所选视频文件夹名，用来核对粘贴的路径
  busy: false,
};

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
  const out = { width: 0, height: 0, duration: 0 };
  let mvTimescale = 0;
  let mvDuration = 0;

  const walk = (start, end, ctx) => {
    for (const b of boxes(dv, start, end)) {
      if (b.type === "mvhd") {
        const ver = dv.getUint8(b.start);
        if (ver === 0) {
          mvTimescale = dv.getUint32(b.start + 12);
          mvDuration = dv.getUint32(b.start + 16);
        } else {
          mvTimescale = dv.getUint32(b.start + 20);
          mvDuration = Number(dv.getBigUint64(b.start + 24));
        }
      } else if (b.type === "tkhd") {
        const ver = dv.getUint8(b.start);
        const base = b.start + (ver === 0 ? 76 : 88);
        if (base + 8 <= b.end) {
          const w = dv.getUint32(base) / 65536;
          const h = dv.getUint32(base + 4) / 65536;
          if (w > 0 && h > 0 && !out.width) {
            out.width = Math.round(w);
            out.height = Math.round(h);
          }
        }
      } else if (b.type === "moov" || b.type === "trak" || b.type === "mdia" || b.type === "minf" || b.type === "stbl") {
        walk(b.start, b.end, ctx);
      }
    }
  };

  walk(0, dv.byteLength, {});
  if (mvTimescale && mvDuration) out.duration = mvDuration / mvTimescale;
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

/* ---------------- SRT 解析 ---------------- */

function parseSrt(text) {
  const out = [];
  const blocks = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").split(/\n\s*\n/);
  for (const block of blocks) {
    const lines = block.split("\n").filter((l) => l.trim());
    if (lines.length < 2) continue;
    // 序号行和时间行都可能带首尾空格，先 trim 再判断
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

/* ---------------- 工具 ---------------- */

const numOf = (name) => {
  const m = name.match(/(\d+)/);
  return m ? parseInt(m[1], 10) : null;
};

// 01.zh_cn.srt → zh_cn；01.srt → ""
function langOf(name) {
  const base = name.replace(/\.[^.]+$/, "");
  return base.replace(/^\d+/, "").replace(/^[._\-\s]+/, "").trim();
}

function fmtDur(sec) {
  const total = Math.round(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return (h ? h + ":" + String(m).padStart(2, "0") : String(m)) + ":" + String(s).padStart(2, "0");
}

function fmtMs(us) {
  return fmtDur(us / 1e6);
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function log(msg, cls) {
  const box = el("jyLog");
  box.closest(".log-card").hidden = false;
  const line = document.createElement("div");
  if (cls) line.className = cls;
  line.textContent = msg;
  box.appendChild(line);
  box.scrollTop = box.scrollHeight;
}

function clearLog() {
  el("jyLog").innerHTML = "";
  el("jyLog").closest(".log-card").hidden = true;
}

function setNote(text, cls) {
  const note = el("jyNote");
  note.textContent = text || "";
  note.className = "run-note" + (cls ? " " + cls : "");
}

/* ---------------- 选择文件 ---------------- */

async function pickVideoFolder() {
  if (typeof window.showDirectoryPicker !== "function") {
    el("jyVideoPicker").click();
    return;
  }
  let dir;
  try {
    dir = await window.showDirectoryPicker({ mode: "readwrite", id: "jy-video-in" });
  } catch {
    return;
  }
  await loadVideoDir(dir);
}

async function loadVideoDir(dir) {
  const files = [];
  for await (const entry of dir.values()) {
    if (entry.kind === "file" && VIDEO_EXT.test(entry.name)) {
      files.push(await entry.getFile());
    }
  }
  files.sort((a, b) => (numOf(a.name) ?? 0) - (numOf(b.name) ?? 0));
  if (!files.length) {
    state.videos = [];
    state.draftDir = null;
    state.videoSourceDir = null;
    state.videoDirName = "";
    el("jyVideoInfo").textContent = "";
    el("jyDraftDirInfo").textContent = "选择视频文件夹时会自动使用该目录；单独选视频时，请在此选择视频原文件夹。";
    el("jyDraftDirInfo").classList.remove("is-set");
    el("jyPickDraftDir").disabled = false;
    refreshRun();
    setNote("这个文件夹里没有视频", "is-warn");
    return;
  }

  setNote("正在读取视频信息…");
  const list = [];
  for (const file of files) {
    const meta = (await mp4Meta(file)) || { width: 0, height: 0, duration: 0 };
    list.push({
      file,
      name: file.name,
      num: numOf(file.name),
      duration: Math.round(meta.duration * 1e6),
      width: meta.width,
      height: meta.height,
    });
  }
  state.videos = list;
  state.videoDirName = dir.name;
  state.draftDir = dir;
  state.videoSourceDir = dir;
  el("jyPickDraftDir").disabled = true;
  el("jyDraftDirInfo").textContent = "写入视频原文件夹「" + dir.name + "」/草稿名";
  el("jyDraftDirInfo").classList.add("is-set");

  const total = list.reduce((s, v) => s + v.duration, 0) / 1e6;
  el("jyVideoInfo").textContent = `${dir.name} · ${list.length} 个视频 · 总时长 ${fmtDur(total)}`;
  el("jyClearVideo").hidden = false;
  if (!el("jyDraftName").value.trim()) el("jyDraftName").value = dir.name;
  setNote("");
  refreshRun();

  // 路径还空着就直接把光标送过去，省得用户自己找
  const pathInput = el("jyVideoPath");
  if (!pathInput.value.trim()) pathInput.focus();
  else checkPath();
}

async function pickSubFolder() {
  if (typeof window.showDirectoryPicker !== "function") {
    el("jySubPicker").click();
    return;
  }
  let dir;
  try {
    dir = await window.showDirectoryPicker({ mode: "read", id: "jy-sub-in" });
  } catch {
    return;
  }
  await loadSubDir(dir);
}

async function loadSubDir(dir) {
  const files = [];
  let markFile = null;
  for await (const entry of dir.values()) {
    if (entry.kind !== "file") continue;
    if (SUB_EXT.test(entry.name)) files.push(await entry.getFile());
    else if (entry.name === "校对标记.json") markFile = await entry.getFile();
  }
  files.sort((a, b) => (numOf(a.name) ?? 0) - (numOf(b.name) ?? 0));
  if (!files.length) {
    setNote("这个文件夹里没有字幕", "is-warn");
    return;
  }

  setNote("正在读取字幕…");
  const list = [];
  for (const file of files) {
    const text = await file.text();
    list.push({
      file,
      name: file.name,
      num: numOf(file.name),
      lang: langOf(file.name),
      cues: parseSrt(text),
    });
  }
  state.subs = list;

  // 译前校对如果生成了标记清单，一起读进来，稍后写进草稿时间线
  state.marks = [];
  if (markFile) {
    try {
      const data = JSON.parse(await markFile.text());
      if (Array.isArray(data.marks)) state.marks = data.marks;
    } catch {
      /* 清单坏了就当作没有标记 */
    }
  }

  const langs = [...new Set(list.map((s) => s.lang).filter(Boolean))];
  const langText = langs.length ? `（${langs.join(" / ")}）` : "";
  const markText = state.marks.length ? ` · 带 ${state.marks.length} 个校对标记` : "";
  el("jySubInfo").textContent = `${dir.name} · ${list.length} 个字幕${langText}${markText}`;
  el("jyClearSub").hidden = false;
  setNote("");
  refreshRun();
}

function pickFilesInto(input, handler) {
  input.addEventListener("change", async (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = "";
    if (!files.length) return;
    const list = [];
    for (const file of files) {
      if (VIDEO_EXT.test(file.name)) {
        const meta = (await mp4Meta(file)) || { width: 0, height: 0, duration: 0 };
        list.push({
          file,
          name: file.name,
          num: numOf(file.name),
          duration: Math.round(meta.duration * 1e6),
          width: meta.width,
          height: meta.height,
        });
      } else if (SUB_EXT.test(file.name)) {
        const text = await file.text();
        list.push({ file, name: file.name, num: numOf(file.name), lang: langOf(file.name), cues: parseSrt(text) });
      }
    }
    if (handler === "video") {
      list.sort((a, b) => (a.num ?? 0) - (b.num ?? 0));
      state.videos = list;
      state.draftDir = null;
      state.videoSourceDir = null;
      el("jyPickDraftDir").disabled = false;
      const rel = files.find((file) => file.webkitRelativePath)?.webkitRelativePath || "";
      state.videoDirName = rel ? rel.split("/")[0] : "";
      el("jyDraftDirInfo").textContent = "单独选择视频时，请在此选择视频原文件夹作为草稿保存位置。";
      el("jyDraftDirInfo").classList.remove("is-set");
      const total = list.reduce((s, v) => s + v.duration, 0) / 1e6;
      el("jyVideoInfo").textContent = `${list.length} 个视频 · 总时长 ${fmtDur(total)}`;
      el("jyClearVideo").hidden = false;
    } else {
      list.sort((a, b) => (a.num ?? 0) - (b.num ?? 0));
      state.subs = list;
      const langs = [...new Set(list.map((s) => s.lang).filter(Boolean))];
      el("jySubInfo").textContent = `${list.length} 个字幕${langs.length ? "（" + langs.join(" / ") + "）" : ""}`;
      el("jyClearSub").hidden = false;
    }
    refreshRun();
  });
}

async function pickDraftDir() {
  if (typeof window.showDirectoryPicker !== "function") {
    setNote("这个浏览器不支持直接写入文件夹，请用 Chrome 或 Edge", "is-err");
    return;
  }
  if (state.videoSourceDir) {
    state.draftDir = state.videoSourceDir;
    el("jyDraftDirInfo").textContent = "写入视频原文件夹「" + state.draftDir.name + "」/草稿名";
    el("jyDraftDirInfo").classList.add("is-set");
    refreshRun();
    return;
  }
  try {
    const dir = await window.showDirectoryPicker({ mode: "readwrite", id: "jy-video-output" });
    if (state.videoDirName && dir.name !== state.videoDirName) {
      setNote("请选择视频原文件夹「" + state.videoDirName + "」，草稿会保存在该文件夹内。", "is-warn");
      return;
    }
    state.draftDir = dir;
  } catch {
    return;
  }
  const info = el("jyDraftDirInfo");
  info.textContent = "写入视频原文件夹「" + state.draftDir.name + "」/草稿名";
  info.classList.add("is-set");
  refreshRun();
}

/* 核对粘贴的路径末尾是否就是所选的视频文件夹，防止填错剧 */
function checkPath() {
  const input = el("jyVideoPath");
  const p = input.value.trim().replace(/[\\/]+$/, "");
  if (!p) {
    input.classList.remove("is-warn");
    return;
  }
  const tail = p.split(/[\\/]/).pop() || "";
  if (state.videoDirName && tail !== state.videoDirName) {
    setNote(`路径末尾是「${tail}」，和所选的「${state.videoDirName}」不一致，确认一下`, "is-warn");
    input.classList.add("is-warn");
  } else {
    input.classList.remove("is-warn");
  }
}

function refreshRun() {
  const ok =
    state.videos.length > 0 &&
    state.subs.length > 0 &&
    Boolean(el("jyVideoPath").value.trim()) &&
    Boolean(el("jyDraftName").value.trim()) &&
    Boolean(state.draftDir);
  el("jyRun").disabled = !ok || state.busy;
}

/* ---------------- 配对与轨道 ---------------- */

function buildPairs() {
  const videoByNum = new Map();
  for (const v of state.videos) if (v.num != null) videoByNum.set(v.num, v);
  const subByNum = new Map();
  for (const s of state.subs) if (s.num != null) subByNum.set(s.num, s);

  const pairs = [];
  const missingSub = [];
  const missingVideo = [];

  for (const v of state.videos) {
    const s = v.num != null ? subByNum.get(v.num) : null;
    if (s) pairs.push({ video: v, sub: s });
    else missingSub.push(v.name);
  }
  for (const s of state.subs) {
    if (s.num == null || !videoByNum.has(s.num)) missingVideo.push(s.name);
  }
  pairs.sort((a, b) => (a.video.num ?? 0) - (b.video.num ?? 0));
  return { pairs, missingSub, missingVideo };
}

// 一集内放不下时向上顺延；没有字幕就返回 0 条轨，不建空轨
function assignTracks(cues) {
  const ends = [];
  const assign = [];
  for (const c of cues) {
    const end = c.start + c.duration;
    let idx = ends.findIndex((e) => e <= c.start);
    if (idx < 0) {
      ends.push(end);
      idx = ends.length - 1;
    } else {
      ends[idx] = end;
    }
    assign.push(idx);
  }
  return { count: ends.length, assign };
}

/* ---------------- 生成草稿 ---------------- */

const SEG_BASE = {
  enable_adjust: true,
  enable_color_correct_adjust: false,
  enable_color_curves: true,
  enable_color_match_adjust: false,
  enable_color_wheels: true,
  enable_lut: true,
  enable_smart_color_adjust: false,
  last_nonzero_volume: 1.0,
  reverse: false,
  track_attribute: 0,
  track_render_index: 0,
  visible: true,
  common_keyframes: [],
  keyframe_refs: [],
};

const CLIP_DEFAULT = {
  alpha: 1.0,
  flip: { horizontal: false, vertical: false },
  rotation: 0.0,
  scale: { x: 1.0, y: 1.0 },
  transform: { x: 0.0, y: 0.0 },
};

const CLIP_SUB = {
  alpha: 1.0,
  flip: { horizontal: false, vertical: false },
  rotation: 0.0,
  scale: { x: 1.0, y: 1.0 },
  transform: { x: 0.0, y: -0.8 },
};

const HDR = { intensity: 1.0, mode: 1, nits: 1000 };

function uid() {
  const hex = "0123456789abcdef";
  let s = "";
  for (let i = 0; i < 32; i++) s += hex[(Math.random() * 16) | 0];
  return s;
}

function uidUpper() {
  const hex = "0123456789ABCDEF";
  const seg = (n) => {
    let s = "";
    for (let i = 0; i < n; i++) s += hex[(Math.random() * 16) | 0];
    return s;
  };
  return `${seg(8)}-${seg(4)}-${seg(4)}-${seg(4)}-${seg(12)}`;
}

function buildDraft(pairs, basePath, draftName, note, marks = []) {
  const d = JSON.parse(JSON.stringify(SKELETON));

  const tlId = uidUpper();
  const projId = uidUpper();
  const now = Date.now() * 1000;

  const videos = [];
  const texts = [];
  const speeds = [];
  const videoSegs = [];
  const markTexts = [];
  const markSegs = [];

  // 字幕先按全局时间收集：各集首尾相接，字幕自然连成一条轨
  const allCues = [];
  let cursor = 0;

  for (const { video, sub } of pairs) {
    const vidId = uid();
    const fileName = video.name;
    const absPath = basePath + "\\" + fileName;
    const dur = video.duration || 1000000;

    videos.push({
      audio_fade: null,
      category_id: "",
      category_name: "local",
      check_flag: 63487,
      crop: {
        lower_left_x: 0.0,
        lower_left_y: 1.0,
        lower_right_x: 1.0,
        lower_right_y: 1.0,
        upper_left_x: 0.0,
        upper_left_y: 0.0,
        upper_right_x: 1.0,
        upper_right_y: 0.0,
      },
      crop_ratio: "free",
      crop_scale: 1.0,
      duration: dur,
      height: video.height || 1920,
      id: vidId,
      local_material_id: "",
      material_id: vidId,
      material_name: fileName,
      media_path: "",
      path: absPath,
      type: "video",
      width: video.width || 1080,
    });

    const speedId = uid();
    speeds.push({ curve_speed: null, id: speedId, mode: 0, speed: 1.0, type: "speed" });

    videoSegs.push({
      ...SEG_BASE,
      id: uid(),
      material_id: vidId,
      target_timerange: { start: cursor, duration: dur },
      source_timerange: { start: 0, duration: dur },
      speed: 1.0,
      volume: 1.0,
      extra_material_refs: [speedId],
      is_tone_modify: false,
      clip: { ...CLIP_DEFAULT },
      hdr_settings: { ...HDR },
      uniform_scale: true,
    });

    // 本集字幕：加上本集起点，收集到全局列表，最后统一排轨
    const over = [];
    for (const cue of sub.cues) {
      const start = cursor + cue.start;
      const duration = Math.max(cue.end - cue.start, 100000);
      if (cue.end > dur) over.push(fmtMs(cue.end));
      allCues.push({ start, duration, text: cue.text });
    }

    note.push({
      ep: video.num,
      name: fileName,
      dur,
      cueCount: sub.cues.length,
      start: cursor,
      over: over.length ? over[over.length - 1] : null,
    });

    // 译前校对留下的标记：换算成本集在整条时间线上的位置，做成一条独立字幕轨
    const epNum = numOf(fileName);
    for (const m of marks) {
      if (epNum === null || numOf(m.ep) !== epNum) continue;
      const at = cursor + (m.time || 0);
      if (at < 0 || at >= cursor + dur) continue;
      const label = m.label || m.type || "校对标记";
      const mid = uid();
      markTexts.push({
        id: mid,
        content: JSON.stringify({
          styles: [
            {
              fill: {
                alpha: 1.0,
                content: { render_type: "solid", solid: { alpha: 1.0, color: [1.0, 0.85, 0.2] } },
              },
              range: [0, label.length],
              size: 6.0,
              bold: true,
              italic: false,
              underline: false,
              strokes: [],
            },
          ],
          text: label,
        }),
        typesetting: 0,
        alignment: 1,
        letter_spacing: 0.0,
        line_spacing: 0.02,
        line_feed: 1,
        line_max_width: 0.92,
        force_apply_line_max_width: false,
        check_flag: 7,
        type: "subtitle",
        global_alpha: 1.0,
      });
      markSegs.push({
        ...SEG_BASE,
        id: uid(),
        material_id: mid,
        target_timerange: { start: at, duration: 1200000 },
        source_timerange: null,
        speed: 1.0,
        volume: 1.0,
        extra_material_refs: [],
        is_tone_modify: false,
        clip: { ...CLIP_SUB, transform: { x: 0.0, y: 0.72 } },
        hdr_settings: { ...HDR },
        uniform_scale: true,
      });
    }

    cursor += dur;
  }

  // 按时间排序后统一排轨：各集首尾相接，字幕连成一条轨；只有时间重叠才向上加轨
  allCues.sort((a, b) => a.start - b.start);
  const { count, assign } = assignTracks(allCues);

  const textSegsByTrack = Array.from({ length: count }, () => []);
  allCues.forEach((cue, i) => {
    const mid = uid();
    const content = {
      styles: [
        {
          fill: {
            alpha: 1.0,
            content: { render_type: "solid", solid: { alpha: 1.0, color: [1.0, 1.0, 1.0] } },
          },
          range: [0, cue.text.length],
          size: 8.0,
          bold: false,
          italic: false,
          underline: false,
          strokes: [],
        },
      ],
      text: cue.text,
    };
    texts.push({
      id: mid,
      content: JSON.stringify(content),
      typesetting: 0,
      alignment: 1,
      letter_spacing: 0.0,
      line_spacing: 0.02,
      line_feed: 1,
      line_max_width: 0.82,
      force_apply_line_max_width: false,
      check_flag: 7,
      type: "subtitle",
      global_alpha: 1.0,
    });
    textSegsByTrack[assign[i]].push({
      ...SEG_BASE,
      id: uid(),
      material_id: mid,
      target_timerange: { start: cue.start, duration: cue.duration },
      source_timerange: null,
      speed: 1.0,
      volume: 1.0,
      extra_material_refs: [],
      is_tone_modify: false,
      clip: { ...CLIP_SUB },
      hdr_settings: { ...HDR },
      uniform_scale: true,
    });
  });

  d.materials.videos = videos;
  d.materials.texts = texts.concat(markTexts);
  d.materials.speeds = speeds;

  d.tracks = [
    {
      attribute: 0,
      flag: 0,
      id: uid(),
      is_default_name: true,
      name: "",
      segments: videoSegs,
      type: "video",
    },
    ...textSegsByTrack.map((segs) => ({
      attribute: 0,
      flag: 0,
      id: uid(),
      is_default_name: true,
      name: "",
      segments: segs,
      type: "text",
    })),
  ];

  // 校对标记单独一条轨，放在最上层；同一时间有两条就再往上加一条
  if (markSegs.length) {
    const markTracks = [];
    for (const seg of markSegs) {
      const s0 = seg.target_timerange.start;
      const s1 = s0 + seg.target_timerange.duration;
      let placed = false;
      for (const tr of markTracks) {
        const clash = tr.some((o) => {
          const o0 = o.target_timerange.start;
          const o1 = o0 + o.target_timerange.duration;
          return s0 < o1 && s1 > o0;
        });
        if (!clash) {
          tr.push(seg);
          placed = true;
          break;
        }
      }
      if (!placed) markTracks.push([seg]);
    }
    for (const segs of markTracks) {
      d.tracks.push({
        attribute: 0,
        flag: 0,
        id: uid(),
        is_default_name: false,
        name: "校对标记",
        segments: segs,
        type: "text",
      });
    }
  }

  d.id = tlId;
  d.name = draftName;
  d.duration = cursor;
  d.create_time = now;
  d.update_time = now;

  const meta = {
    cloud_package_completed_time: "",
    draft_cloud_capcut_purchase_info: "",
    draft_cloud_last_action_download: false,
    draft_cloud_materials: [],
    draft_cloud_purchase_info: "",
    draft_cloud_template_id: "",
    draft_cloud_tutorial_info: "",
    draft_cloud_videocut_purchase_info: "",
    draft_cover: "",
    draft_deeplink_url: "",
    draft_enterprise_info: {
      draft_enterprise_extra: "",
      draft_enterprise_id: "",
      draft_enterprise_name: "",
      enterprise_material: [],
    },
    draft_fold_path: "",
    draft_id: projId,
    draft_is_ai_packaging_used: false,
    draft_is_ai_shorts: false,
    draft_is_ai_translate: false,
    draft_is_article_video_draft: false,
    draft_is_from_deeplink: "false",
    draft_is_invisible: false,
    draft_materials: [
      { type: 0, value: [] },
      { type: 1, value: [] },
      { type: 2, value: [] },
      { type: 3, value: [] },
      { type: 6, value: [] },
      { type: 7, value: [] },
      { type: 8, value: [] },
    ],
    draft_materials_copied_info: [],
    draft_name: draftName,
    draft_new_version: "75.0.0",
    draft_removable_storage_device: "",
    draft_root_path: "",
    draft_segment_extra_info: [],
    draft_type: "video",
    tm_draft_cloud_completed: "",
    tm_draft_cloud_modified: 0,
    tm_draft_removed: 0,
    tm_duration: cursor,
  };

  const project = {
    config: {
      color_space: -1,
      hdr_vivid: false,
      mixed_track_mode_on: false,
      render_index_track_mode_on: false,
      use_float_render: false,
    },
    create_time: now,
    id: projId,
    main_timeline_id: tlId,
    timelines: [
      { create_time: now, id: tlId, is_marked_delete: false, name: "时间线01", update_time: now },
    ],
    update_time: now,
    version: 0,
  };

  const layout = {
    activeTimeline: tlId,
    dockItems: [{ dockIndex: 0, ratio: 1, timelineIds: [tlId], timelineNames: ["时间线01"] }],
    layoutOrientation: 1,
  };

  return {
    tlId,
    projId,
    content: JSON.stringify(d),
    meta: JSON.stringify(meta, null, 1),
    project: JSON.stringify(project),
    layout: JSON.stringify(layout),
    trackCount: count,
    markCount: markSegs.length,
    total: cursor,
  };
}

/* ---------------- 写入 ---------------- */

async function writeFile(dirHandle, name, text) {
  const fh = await dirHandle.getFileHandle(name, { create: true });
  const w = await fh.createWritable();
  await w.write(text);
  await w.close();
}

async function run() {
  if (state.busy) return;
  const draftName = el("jyDraftName").value.trim();
  const basePath = el("jyVideoPath").value.trim().replace(/[\\/]+$/, "");

  if (!draftName) {
    setNote("先填草稿名称", "is-warn");
    return;
  }
  if (!basePath) {
    setNote("先粘贴视频文件夹的完整路径", "is-warn");
    return;
  }
  if (!state.draftDir) {
    setNote("先选择视频原文件夹作为草稿保存位置", "is-warn");
    return;
  }

  const { pairs, missingSub, missingVideo } = buildPairs();
  if (!pairs.length) {
    setNote("视频和字幕没有一对能对上，检查文件名里的集数", "is-err");
    return;
  }

  // 重名检查
  let exists = false;
  try {
    await state.draftDir.getDirectoryHandle(draftName);
    exists = true;
  } catch {
    exists = false;
  }
  if (exists && !confirm(`草稿「${draftName}」已经存在，要覆盖吗？`)) return;

  state.busy = true;
  el("jyRun").disabled = true;
  el("jyRun").textContent = "生成中…";
  clearLog();
  setNote("");

  try {
    const note = [];
    const draft = buildDraft(pairs, basePath, draftName, note, state.marks);

    log(`配对成功 ${pairs.length} 集，开始生成…`);
    if (missingSub.length) {
      log(`⚠ ${missingSub.length} 个视频没有对应字幕：${missingSub.slice(0, 5).join("、")}${missingSub.length > 5 ? " 等" : ""}`, "line-warn");
    }
    if (missingVideo.length) {
      log(`⚠ ${missingVideo.length} 个字幕没有对应视频：${missingVideo.slice(0, 5).join("、")}${missingVideo.length > 5 ? " 等" : ""}`, "line-warn");
    }

    for (const item of note) {
      const ep = item.ep != null ? pad2(item.ep) : "??";
      const base = `第 ${ep} 集 · ${fmtDur(item.dur / 1e6)} · 字幕 ${item.cueCount} 条 · 起点 ${fmtMs(item.start)}`;
      if (item.over) {
        log(`⚠ ${base} · 字幕末条到 ${item.over}，超出视频长度`, "line-warn");
      } else {
        log(`✔ ${base}`, "line-ok");
      }
    }

    log(`共 ${draft.trackCount} 条字幕轨，总时长 ${fmtDur(draft.total / 1e6)}`);
    if (state.marks.length) {
      log(`✔ 已写入 ${draft.markCount} 个校对标记（一条「校对标记」轨，在画面顶部）`, "line-ok");
    }

    const draftDir = await state.draftDir.getDirectoryHandle(draftName, { create: true });
    await writeFile(draftDir, "draft_content.json", draft.content);
    await writeFile(draftDir, "draft_meta_info.json", draft.meta);
    await writeFile(draftDir, "timeline_layout.json", draft.layout);
    await writeFile(
      draftDir,
      "draft_settings",
      `[General]\ndraft_create_time=${Math.floor(Date.now() / 1000)}\ndraft_last_edit_time=${Math.floor(
        Date.now() / 1000
      )}\nreal_edit_seconds=0\nreal_edit_keys=0\ntimeline_use_zip_track=true\n`
    );

    const tlRoot = await draftDir.getDirectoryHandle("Timelines", { create: true });
    await writeFile(tlRoot, "project.json", draft.project);
    const tlDir = await tlRoot.getDirectoryHandle(draft.tlId, { create: true });
    await writeFile(tlDir, "draft_content.json", draft.content);

    log(`✔ 草稿「${draftName}」已写入 ${state.draftDir.name}`, "line-ok");
    log("草稿已保存在视频原文件夹。剪映是否会自动显示取决于本机草稿目录设置；没有自动复制到其他目录。");
    setNote("完成", "is-ok");
  } catch (err) {
    log("❌ " + String((err && err.message) || err), "line-err");
    setNote("生成失败", "is-err");
  } finally {
    state.busy = false;
    el("jyRun").textContent = "生成草稿";
    refreshRun();
  }
}

/* ---------------- 初始化 ---------------- */

export function initJianying() {
  el("jyPickVideo").addEventListener("click", pickVideoFolder);
  el("jyPickSub").addEventListener("click", pickSubFolder);
  el("jyPickDraftDir").addEventListener("click", pickDraftDir);
  el("jyRun").addEventListener("click", run);

  el("jyClearVideo").addEventListener("click", () => {
    state.videos = [];
    state.draftDir = null;
    state.videoSourceDir = null;
    state.videoDirName = "";
    el("jyVideoInfo").textContent = "";
    el("jyDraftDirInfo").textContent = "选择视频文件夹时会自动使用该目录；单独选视频时，请在此选择视频原文件夹。";
    el("jyDraftDirInfo").classList.remove("is-set");
    el("jyPickDraftDir").disabled = false;
    el("jyClearVideo").hidden = true;
    refreshRun();
  });
  el("jyClearSub").addEventListener("click", () => {
    state.subs = [];
    el("jySubInfo").textContent = "";
    el("jyClearSub").hidden = true;
    refreshRun();
  });

  // 不再自动填回上次的路径：框里空着时，才看得到「怎么复制路径」的提示
  el("jyVideoPath").addEventListener("input", () => {
    checkPath();
    refreshRun();
  });
  el("jyDraftName").addEventListener("input", refreshRun);

  pickFilesInto(el("jyVideoPicker"), "video");
  pickFilesInto(el("jySubPicker"), "sub");

  // 拖放
  const bindDrop = (zone, kind) => {
    ["dragenter", "dragover"].forEach((evt) =>
      zone.addEventListener(evt, (e) => {
        e.preventDefault();
        zone.classList.add("is-over");
      })
    );
    ["dragleave", "drop"].forEach((evt) =>
      zone.addEventListener(evt, (e) => {
        e.preventDefault();
        zone.classList.remove("is-over");
      })
    );
    zone.addEventListener("drop", async (e) => {
      const files = Array.from(e.dataTransfer.files || []);
      if (!files.length) return;
      const list = [];
      for (const file of files) {
        if (kind === "video" && VIDEO_EXT.test(file.name)) {
          const meta = (await mp4Meta(file)) || { width: 0, height: 0, duration: 0 };
          list.push({
            file,
            name: file.name,
            num: numOf(file.name),
            duration: Math.round(meta.duration * 1e6),
            width: meta.width,
            height: meta.height,
          });
        } else if (kind === "sub" && SUB_EXT.test(file.name)) {
          const text = await file.text();
          list.push({ file, name: file.name, num: numOf(file.name), lang: langOf(file.name), cues: parseSrt(text) });
        }
      }
      if (!list.length) return;
      list.sort((a, b) => (a.num ?? 0) - (b.num ?? 0));
      if (kind === "video") {
        state.videos = list;
        state.draftDir = null;
        state.videoSourceDir = null;
        state.videoDirName = "";
        el("jyPickDraftDir").disabled = false;
        el("jyDraftDirInfo").textContent = "拖入视频后，请在此选择视频原文件夹作为草稿保存位置。";
        el("jyDraftDirInfo").classList.remove("is-set");
        const total = list.reduce((s, v) => s + v.duration, 0) / 1e6;
        el("jyVideoInfo").textContent = `${list.length} 个视频 · 总时长 ${fmtDur(total)}`;
        el("jyClearVideo").hidden = false;
      } else {
        state.subs = list;
        const langs = [...new Set(list.map((s) => s.lang).filter(Boolean))];
        el("jySubInfo").textContent = `${list.length} 个字幕${langs.length ? "（" + langs.join(" / ") + "）" : ""}`;
        el("jyClearSub").hidden = false;
      }
      refreshRun();
    });
  };
  bindDrop(el("jyVideoDrop"), "video");
  bindDrop(el("jySubDrop"), "sub");

  // 供本地排查用，不影响正常操作
  window.__jy = { state, run, buildDraft, buildPairs, refreshRun };

  refreshRun();
}
