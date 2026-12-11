import { collectSrtFromDir, saveBlobToOriginalFolder, canSaveToFolder } from "../save.js?v=6";
import { downloadBlob } from "../pyodide-bridge.js";

const el = (id) => document.getElementById(id);

const RULES = [
  { suffix: "先生", type: "人物称呼" },
  { suffix: "小姐", type: "人物称呼" },
  { suffix: "女士", type: "人物称呼" },
  { suffix: "医生", type: "人物称呼" },
  { suffix: "教授", type: "人物称呼" },
  { suffix: "总裁", type: "人物称呼" },
  { suffix: "总", type: "人物称呼" },
  { suffix: "哥", type: "人物称呼" },
  { suffix: "姐", type: "人物称呼" },
  { suffix: "妈", type: "人物称呼" },
  { suffix: "太太", type: "人物称呼" },
  { suffix: "夫人", type: "人物称呼" },
  { suffix: "少爷", type: "人物称呼" },
  { suffix: "主任", type: "人物称呼" },
  { suffix: "老板", type: "人物称呼" },
  { suffix: "集团", type: "组织/地点" },
  { suffix: "公司", type: "组织/地点" },
  { suffix: "科技园", type: "组织/地点" },
  { suffix: "公墓", type: "组织/地点" },
  { suffix: "拍卖行", type: "组织/地点" },
  { suffix: "家", type: "组织/地点" },
  { suffix: "氏", type: "组织/地点" },
  { suffix: "项目", type: "项目/系统" },
  { suffix: "计划", type: "项目/系统" },
  { suffix: "系统", type: "项目/系统" },
  { suffix: "数据库", type: "项目/系统" },
  { suffix: "图录", type: "物件/作品" },
  { suffix: "手镯", type: "物件/作品" },
];

const CJK = /^[\u3400-\u9fff]$/;

function episodeFromName(name) {
  const base = String(name || "字幕").replace(/\.[^.]+$/, "");
  const match = base.match(/^(\d{1,3})(?=[._\-\s]|$)/);
  return match ? `第${match[1]}集` : base;
}

export function parseSrtCues(text, fileName = "字幕.srt") {
  const lines = String(text || "").replace(/^\uFEFF/, "").split(/\r?\n/);
  const cues = [];
  let time = "";
  let body = [];

  const flush = () => {
    const clean = body
      .join(" ")
      .replace(/<[^>]*>/g, "")
      .replace(/\{\\[^}]*\}/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (clean) cues.push({ episode: episodeFromName(fileName), time, text: clean });
    time = "";
    body = [];
  };

  for (const raw of lines) {
    const line = raw.trim();
    const timestamp = line.match(/^(\d{2}:\d{2}:\d{2}[,.]\d{3})\s+-->/);
    if (timestamp) {
      flush();
      time = timestamp[1].replace(".", ",");
      continue;
    }
    if (!line) {
      flush();
      continue;
    }
    if (!body.length && /^\d+$/.test(line)) continue;
    body.push(line);
  }
  flush();
  return cues;
}

export function extractGlossaryCandidates(documents) {
  const entries = new Map();
  let cueCount = 0;

  const add = (term, rule, cue) => {
    if (!term) return;
    let item = entries.get(term);
    if (!item) {
      item = {
        term,
        type: term === rule.suffix ? "泛称/后缀" : rule.type,
        frequency: 0,
        episodes: new Set(),
        evidence: [],
        rules: new Set(),
      };
      entries.set(term, item);
    } else if (item.type === "泛称/后缀" && term !== rule.suffix) {
      item.type = rule.type;
    }
    item.frequency += 1;
    item.episodes.add(cue.episode);
    item.rules.add(rule.suffix);
    if (item.evidence.length < 3 && !item.evidence.some((sample) => sample.text === cue.text)) {
      item.evidence.push({ episode: cue.episode, time: cue.time, text: cue.text });
    }
  };

  for (const doc of documents || []) {
    const cues = parseSrtCues(doc.text, doc.name);
    cueCount += cues.length;
    for (const cue of cues) {
      for (const rule of RULES) {
        let start = 0;
        while (true) {
          const index = cue.text.indexOf(rule.suffix, start);
          if (index < 0) break;
          add(rule.suffix, rule, cue);

          let prefix = "";
          for (let size = 1; size <= 5 && index - size >= 0; size += 1) {
            const char = cue.text[index - size];
            if (!CJK.test(char)) break;
            prefix = char + prefix;
            add(prefix + rule.suffix, rule, cue);
          }
          start = index + rule.suffix.length;
        }
      }
    }
  }

  const candidates = [...entries.values()].map((item) => ({
    ...item,
    episodes: [...item.episodes].sort((a, b) => a.localeCompare(b, "zh-CN", { numeric: true })),
    rules: [...item.rules],
  }));
  candidates.sort((a, b) =>
    Number(a.type === "泛称/后缀") - Number(b.type === "泛称/后缀") ||
    b.frequency - a.frequency ||
    b.episodes.length - a.episodes.length ||
    b.term.length - a.term.length ||
    a.term.localeCompare(b.term, "zh-CN"),
  );
  return { candidates, cueCount };
}

async function readSubtitle(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder("utf-16le").decode(bytes.subarray(2));
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder("utf-16be").decode(bytes.subarray(2));
  }
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return new TextDecoder("utf-8").decode(bytes.subarray(3));
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    try {
      return new TextDecoder("gb18030").decode(bytes);
    } catch {
      return new TextDecoder("utf-8").decode(bytes);
    }
  }
}

function csvCell(value) {
  const text = String(value ?? "");
  return `"${text.replace(/"/g, '""')}"`;
}

function candidatesCsv(candidates) {
  const headers = [
    "Gender", "Source", "Target", "Intro", "Profile",
    "候选类型", "出现次数", "覆盖集数", "集数", "字幕证据", "规则线索",
  ];
  const rows = candidates.map((item) => [
    "",
    item.term,
    "",
    "",
    "",
    item.type,
    item.frequency,
    item.episodes.length,
    item.episodes.join("、"),
    item.evidence.map((sample) => `${sample.episode} ${sample.time} ${sample.text}`.trim()).join(" / "),
    item.rules.join("、"),
  ]);
  const csv = "\uFEFF" + [headers, ...rows].map((row) => row.map(csvCell).join(",")).join("\r\n");
  return csv;
}

function evidenceText(item) {
  return item.evidence
    .map((sample) => `${sample.episode}${sample.time ? ` ${sample.time}` : ""}：${sample.text}`)
    .join(" / ");
}

export function initGlossary() {
  const filePicker = el("glossaryFilePicker");
  const folderPicker = el("glossaryFolderPicker");
  const pickFiles = el("glossaryPickFiles");
  const pickFolder = el("glossaryPickFolder");
  const runButton = el("glossaryRun");
  const clearButton = el("glossaryClear");
  const drop = el("glossaryDrop");
  const results = el("glossaryResults");
  const log = el("glossaryLog");
  const rows = el("glossaryRows");
  if (!filePicker || !folderPicker || !pickFiles || !pickFolder || !runButton || !drop) return;

  let files = [];
  let candidates = [];
  let sourceDirHandle = null;
  let subtitleFileCount = 0;
  let cueCount = 0;

  const eligible = () => candidates.filter((item) =>
    el("glossaryIncludeOnce").checked || item.frequency >= 2,
  );

  const visibleCandidates = () => {
    const query = el("glossarySearch").value.trim().toLocaleLowerCase();
    const type = el("glossaryType").value;
    return eligible().filter((item) => {
      if (type && item.type !== type) return false;
      if (!query) return true;
      return `${item.term} ${item.type} ${item.episodes.join(" ")} ${evidenceText(item)}`
        .toLocaleLowerCase()
        .includes(query);
    });
  };

  const renderRows = () => {
    if (!rows) return;
    const shown = visibleCandidates();
    rows.replaceChildren();
    if (!shown.length) {
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.colSpan = 5;
      td.className = "glossary-empty-row";
      td.textContent = "没有符合条件的候选词";
      tr.appendChild(td);
      rows.appendChild(tr);
    } else {
      for (const item of shown) {
        const tr = document.createElement("tr");
        const values = [item.term, item.type, item.frequency, item.episodes.join("、")];
        for (const value of values) {
          const td = document.createElement("td");
          td.textContent = String(value);
          tr.appendChild(td);
        }
        const evidence = document.createElement("td");
        evidence.className = "glossary-evidence";
        evidence.textContent = evidenceText(item);
        tr.appendChild(evidence);
        rows.appendChild(tr);
      }
    }

    const thresholdCount = eligible().length;
    el("glossarySummary").textContent =
      `${subtitleFileCount} 个字幕文件 · ${cueCount} 条字幕 · ${thresholdCount} 个规则候选 · 当前显示 ${shown.length} 个`;
    el("glossaryDownload").disabled = shown.length === 0;
  };

  const setFiles = (incoming, sourceDir = null) => {
    sourceDirHandle = sourceDir;
    files = [...incoming].filter((file) => /\.srt$/i.test(file.name || ""));
    files.sort((a, b) => a.name.localeCompare(b.name, "zh-CN", { numeric: true }));
    const saveNote = el("glossarySaveNote");
    if (saveNote) {
      saveNote.textContent = sourceDir
        ? `已选择源文件夹「${sourceDir.name}」；候选 CSV 将保存回此文件夹。`
        : "单独选择文件或拖入字幕时，保存候选 CSV 需要再选择这些字幕所在的原文件夹。";
      saveNote.classList.remove("is-ok", "is-err");
    }
    const info = el("glossaryFileInfo");
    if (!files.length) {
      info.textContent = "可多选 .srt，也可以直接把文件拖到这里";
      runButton.disabled = true;
      clearButton.hidden = true;
      return;
    }
    const preview = files.slice(0, 4).map((file) => file.name).join("、");
    const more = files.length > 4 ? ` 等 ${files.length} 个文件` : "";
    info.textContent = `${preview}${more}`;
    runButton.disabled = false;
    clearButton.hidden = false;
  };

  const processFiles = async () => {
    if (!files.length || runButton.disabled) return;
    runButton.disabled = true;
    runButton.textContent = "正在本地提取…";
    log.hidden = false;
    log.textContent = `正在读取 ${files.length} 个字幕文件。内容只在此浏览器中处理。`;
    results.hidden = true;
    try {
      const documents = [];
      for (const file of files) {
        documents.push({ name: file.name, text: await readSubtitle(file) });
      }
      const output = extractGlossaryCandidates(documents);
      candidates = output.candidates;
      cueCount = output.cueCount;
      subtitleFileCount = documents.length;
      el("glossaryIncludeOnce").checked = false;
      el("glossarySearch").value = "";
      el("glossaryType").value = "";
      results.hidden = false;
      log.hidden = true;
      renderRows();
    } catch (error) {
      log.hidden = false;
      log.textContent = `读取失败：${String(error?.message || error)}`;
    } finally {
      runButton.disabled = false;
      runButton.textContent = "重新生成候选清单";
    }
  };

  pickFiles.addEventListener("click", () => filePicker.click());
  pickFolder.addEventListener("click", async () => {
    if (typeof window.showDirectoryPicker !== "function") {
      folderPicker.click();
      return;
    }
    try {
      const dir = await window.showDirectoryPicker({ mode: "readwrite", id: "sub-glossary-source" });
      const found = await collectSrtFromDir(dir, []);
      setFiles(found, dir);
    } catch (error) {
      if (!error || error.name !== "AbortError") {
        log.hidden = false;
        log.textContent = `读取文件夹失败：${String(error?.message || error)}`;
      }
    }
  });
  filePicker.addEventListener("change", (event) => {
    setFiles(Array.from(event.target.files || []));
    event.target.value = "";
  });
  folderPicker.addEventListener("change", (event) => {
    setFiles(Array.from(event.target.files || []));
    event.target.value = "";
  });
  clearButton.addEventListener("click", () => {
    setFiles([]);
    candidates = [];
    results.hidden = true;
    log.hidden = true;
  });
  runButton.addEventListener("click", processFiles);
  el("glossarySearch").addEventListener("input", renderRows);
  el("glossaryType").addEventListener("change", renderRows);
  el("glossaryIncludeOnce").addEventListener("change", renderRows);
  el("glossaryDownload").addEventListener("click", async () => {
    const button = el("glossaryDownload");
    const oldText = button.textContent;
    const note = el("glossarySaveNote");
    const csv = candidatesCsv(visibleCandidates());
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });

    // 浏览器不能直接写文件夹时改为下载，保证 CSV 一定拿得到。
    if (!canSaveToFolder()) {
      downloadBlob(blob, "Glossary_候选术语.csv");
      note.textContent = "已下载「Glossary_候选术语.csv」到浏览器下载文件夹。";
      note.classList.remove("is-err");
      note.classList.add("is-ok");
      return;
    }

    button.disabled = true;
    button.textContent = "正在保存…";
    try {
      const saved = await saveBlobToOriginalFolder(
        "Glossary_候选术语.csv",
        blob,
        sourceDirHandle,
        "sub-glossary-output",
      );
      note.textContent = `已保存到「${saved.path}」。`;
      note.classList.remove("is-err");
      note.classList.add("is-ok");
    } catch (error) {
      if (error && error.name === "AbortError") {
        note.textContent = "已取消选择保存文件夹。";
        note.classList.remove("is-ok");
        note.classList.add("is-err");
      } else {
        downloadBlob(blob, "Glossary_候选术语.csv");
        note.textContent = `写入文件夹失败（${String(error?.message || error)}），已改为下载到浏览器下载文件夹。`;
        note.classList.remove("is-ok");
        note.classList.add("is-err");
      }
    } finally {
      button.textContent = oldText;
      renderRows();
    }
  });

  ["dragenter", "dragover"].forEach((eventName) => {
    drop.addEventListener(eventName, (event) => {
      event.preventDefault();
      drop.classList.add("is-over");
    });
  });
  ["dragleave", "drop"].forEach((eventName) => {
    drop.addEventListener(eventName, (event) => {
      event.preventDefault();
      drop.classList.remove("is-over");
    });
  });
  drop.addEventListener("drop", (event) => {
    setFiles(Array.from(event.dataTransfer?.files || []));
  });
}
