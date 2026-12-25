import {
  PyBridge,
  fileToBase64,
} from "./pyodide-bridge.js";
import { initLocalize } from "./pages/localize.js?v=21";
import { initCompare } from "./pages/compare.js?v=10";
import { initProject, initLanguageChoices } from "./pages/project.js?v=9";
import { initPrecheck } from "./pages/precheck.js?v=11";
import { initProofread } from "./pages/proofread.js?v=26";
import { initJianying } from "./pages/jianying.js?v=13";
import { initGlossary } from "./pages/glossary.js?v=3";
import { createSaveControls, collectSrtFromDir, writeFilesInto } from "./save.js?v=6";
import { setPickBadge } from "./pickbadge.js?v=1";

// 显示名可以精简，传给原算法的语言名称保持不变。
const REPAIR_LANG_VALUES = { "中文": "简体中文", "西语": "西班牙语" };

// 译前校对与 Glossary 还没做完，先只在主站露出；分享站隐藏（连页面一起移除，避免被地址直接打开）。
const SHARE_HOSTS = ["ayuepinguinni.github.io"];
const isShareSite = SHARE_HOSTS.includes(location.hostname);
const MAIN_SITE_ONLY_PAGES = ["proofread", "glossary"];

function applySiteScope() {
  if (!isShareSite) return;
  MAIN_SITE_ONLY_PAGES.forEach((page) => {
    const tab = document.querySelector('.nav-item[data-page="' + page + '"]');
    if (tab) tab.remove();
    const section = document.getElementById("page-" + page);
    if (section) section.remove();
  });
}

const el = (id) => document.getElementById(id);

let bridge = null;
let selectedFiles = [];
let dirHandle = null;
let currentLang = "简体中文";
let busy = false;
let lastResult = null;

function switchPage(name) {
  // 首页是封面：不显示侧栏，靠闪电按钮进入
  document.body.classList.toggle("is-cover", name === "home");

  document.querySelectorAll(".nav-item").forEach((tab) => {
    tab.classList.toggle("is-active", tab.dataset.page === name);
  });
  document.querySelectorAll(".page").forEach((page) => {
    page.classList.toggle("is-active", page.id === "page-" + name);
  });

  window.scrollTo({ top: 0, behavior: "auto" });
}

function setBoot(stage, msg) {
  const fill = el("bootFill");
  const label = el("bootMsg");
  if (!fill || !label) return;
  const map = { runtime: 25, packages: 60, code: 88, ready: 100, work: 100 };
  fill.style.width = (map[stage] || 30) + "%";
  if (msg) label.textContent = msg;
}

function hideBoot() {
  const boot = el("boot");
  if (!boot) return;
  boot.classList.add("is-hidden");
  setTimeout(() => boot.remove(), 400);
}

function renderLangs() {
  initLanguageChoices(el("langChips"), "中文", (lang) => {
    currentLang = REPAIR_LANG_VALUES[lang] || lang;
  });
}

function isSrt(name) {
  return /\.srt$/i.test(name || "");
}

function setFiles(list, sourceDir = null) {
  dirHandle = sourceDir;
  selectedFiles = list.filter((f) => isSrt(f.name));
  const info = el("fileInfo");
  const runBtn = el("runRepair");

  if (!selectedFiles.length) {
    setPickBadge(info, "", "", null);
    runBtn.disabled = true;
    return;
  }

  const names = selectedFiles.map((f) => f.name);
  const tip = names.slice(0, 30).join("、") + (names.length > 30 ? ` 等 ${names.length} 个文件` : "");
  setPickBadge(info, `已选 ${selectedFiles.length} 个文件`, tip, () => setFiles([]));
  runBtn.disabled = busy;
}

function appendLog(text, cls) {
  const card = el("repairLogCard");
  card.hidden = false;
  el("repairProgress").hidden = true;
  el("repairSummary").hidden = true;
  const box = el("repairLog");
  box.hidden = false;
  const line = document.createElement("div");
  if (cls) line.className = cls;
  line.textContent = text;
  box.appendChild(line);
  box.scrollTop = box.scrollHeight;
}

function clearLog() {
  el("repairLogCard").hidden = true;
  el("repairProgress").hidden = true;
  el("repairSummary").hidden = true;
  el("repairLog").innerHTML = "";
  el("repairLog").hidden = true;
}

function showRepairProgress(done, total) {
  const card = el("repairLogCard");
  card.hidden = false;
  el("repairSummary").hidden = true;
  el("repairLog").hidden = true;
  el("repairProgress").hidden = false;
  el("repairProgressText").textContent = `处理中 ${done}/${total}…`;
  el("repairProgressFill").style.width = total ? Math.round((done / total) * 100) + "%" : "0%";
}

function renderRepairSummary(res) {
  const total = res.total || 0;
  const success = res.success || 0;
  const failed = Math.max(0, total - success);
  el("repairProgress").hidden = true;
  const sum = el("repairSummary");
  sum.hidden = false;
  const txt = el("repairSummaryText");
  if (failed === 0) {
    txt.className = "line-ok";
    txt.textContent = `✔ ${total} 个文件全部处理完成`;
  } else {
    txt.className = "line-warn";
    txt.textContent = `⚠ ${success} 个成功，${failed} 个失败`;
  }
  const logs = res.logs || [];
  const box = el("repairLog");
  box.innerHTML = "";
  logs.forEach((line) => {
    const d = document.createElement("div");
    const cls = classify(line);
    if (cls) d.className = cls;
    d.textContent = line;
    box.appendChild(d);
  });
  box.hidden = true;
  const toggle = el("repairToggle");
  toggle.hidden = !logs.length;
  toggle.textContent = "查看明细 ▸";
  toggle.onclick = () => {
    box.hidden = !box.hidden;
    toggle.textContent = box.hidden ? "查看明细 ▸" : "收起明细 ▾";
  };
}

function classify(line) {
  if (line.startsWith("✔")) return "line-ok";
  if (line.startsWith("❌")) return "line-err";
  if (line.startsWith("⚠")) return "line-warn";
  return "";
}

async function renderResult(res) {
  lastResult = res;
  const card = el("repairResult");
  const summary = el("resultSummary");
  const actions = el("resultActions");
  card.hidden = false;

  const okFiles = (res.files || []).filter((f) => f.ok && f.b64);
  const stats = res.report_stats || { problem_files: 0, issue_total: 0 };
  const problemLine = stats.problem_files
    ? `<div>有问题 <b class="is-warn">${stats.problem_files}</b> 个文件 · ${stats.issue_total} 处</div>`
    : `<div>检测结果 <b class="is-ok">全部正常</b></div>`;
  summary.innerHTML =
    `<div>成功 <b>${res.success}</b> / ${res.total}</div>` +
    `<div>输出文件 <b>${okFiles.length}</b> 个</div>` +
    `<div>目标语言 <b>${currentLang}</b></div>` +
    problemLine;

  actions.innerHTML = "";

  if (okFiles.length) {
    if (dirHandle) {
      // 从文件夹进来的，直接在原目录里建好「修复」
      const hint = document.createElement("span");
      hint.className = "muted save-hint";
      hint.textContent = "正在写入…";
      actions.appendChild(hint);
      try {
        const n = await writeFilesInto(dirHandle, "修复", okFiles);
        hint.textContent = `已生成「${dirHandle.name} / 修复」，共 ${n} 个文件`;
        hint.classList.add("is-ok");
      } catch (err) {
        hint.textContent = "自动保存失败：" + String((err && err.message) || err);
        actions.appendChild(createSaveControls("修复", okFiles, dirHandle));
      }
    } else {
      actions.appendChild(createSaveControls("修复", okFiles));
    }
  }

  if (res.report_html) {
    const btn = document.createElement("button");
    btn.className = "btn ghost";
    btn.textContent = stats.problem_files ? "查看检测报告（有问题）" : "查看检测报告";
    btn.addEventListener("click", () => {
      const blob = new Blob([res.report_html], { type: "text/html;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      window.open(url, "_blank");
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    });
    actions.insertBefore(btn, actions.firstChild);
  }
}

async function runRepair() {
  if (busy || !selectedFiles.length || !bridge) return;
  busy = true;
  el("runRepair").disabled = true;
  el("runRepair").textContent = "修复中…";
  el("repairResult").hidden = true;
  clearLog();
  showRepairProgress(0, selectedFiles.length);

  try {
    const payload = [];
    for (const file of selectedFiles) {
      payload.push({ name: file.name, b64: await fileToBase64(file) });
    }
    const res = await bridge.repair(payload, currentLang);
    renderRepairSummary(res);
    renderResult(res);
  } catch (err) {
    appendLog("❌ " + String((err && err.message) || err), "line-err");
  } finally {
    busy = false;
    el("runRepair").disabled = !selectedFiles.length;
    el("runRepair").textContent = "开始修复";
  }
}

function bindEvents() {
  el("tabs").addEventListener("click", (event) => {
    const btn = event.target.closest(".nav-item");
    if (btn) switchPage(btn.dataset.page);
  });

  el("enterApp").addEventListener("click", () => switchPage("project"));

  el("pickFiles").addEventListener("click", () => el("filePicker").click());
  el("pickFolder").addEventListener("click", async () => {
    if (typeof window.showDirectoryPicker === "function") {
      let dir = null;
      try {
        dir = await window.showDirectoryPicker({ mode: "readwrite", id: "sub-repair-in" });
      } catch (err) {
        return;
      }
      try {
        const files = await collectSrtFromDir(dir, []);
        setFiles(files, dir);
        return;
      } catch (err) {
        dirHandle = null;
      }
    }
    el("folderPicker").click();
  });

  el("filePicker").addEventListener("change", (e) => {
    setFiles(Array.from(e.target.files || []));
    e.target.value = "";
  });

  el("folderPicker").addEventListener("change", (e) => {
    setFiles(Array.from(e.target.files || []));
    e.target.value = "";
  });


  const drop = el("dropZone");
  ["dragenter", "dragover"].forEach((evt) => {
    drop.addEventListener(evt, (e) => {
      e.preventDefault();
      drop.classList.add("is-over");
    });
  });
  ["dragleave", "drop"].forEach((evt) => {
    drop.addEventListener(evt, (e) => {
      e.preventDefault();
      drop.classList.remove("is-over");
    });
  });
  drop.addEventListener("drop", async (e) => {
    const items = Array.from(e.dataTransfer.files || []);
    if (items.length) {
      setFiles(items);
      return;
    }
    const entries = Array.from(e.dataTransfer.items || [])
      .map((it) => it.webkitGetAsEntry && it.webkitGetAsEntry())
      .filter(Boolean);
    if (entries.length) {
      const collected = [];
      await walkEntries(entries, collected);
      setFiles(collected);
    }
  });

  el("runRepair").addEventListener("click", runRepair);
}

function readFileEntry(entry) {
  return new Promise((resolve) => entry.file(resolve, () => resolve(null)));
}

function readDirEntries(reader) {
  return new Promise((resolve) => {
    const all = [];
    const read = () => {
      reader.readEntries((batch) => {
        if (!batch.length) return resolve(all);
        all.push(...batch);
        read();
      }, () => resolve(all));
    };
    read();
  });
}

async function walkEntries(entries, out) {
  for (const entry of entries) {
    if (entry.isFile) {
      const file = await readFileEntry(entry);
      if (file && isSrt(file.name)) out.push(file);
    } else if (entry.isDirectory) {
      const children = await readDirEntries(entry.createReader());
      await walkEntries(children, out);
    }
  }
}

async function boot() {
  applySiteScope();
  renderLangs();
  bindEvents();

  bridge = new PyBridge("js/pyodide-worker.js?v=3");
  bridge.onProgress((stage, msg) => {
    setBoot(stage, msg);
    if (stage === "repair") {
      const m = /^(\d+)\/(\d+)$/.exec(msg || "");
      if (m) showRepairProgress(Number(m[1]), Number(m[2]));
    }
  });
  window.__subBridge = bridge;
  initLocalize(bridge);
  initCompare(bridge);
  initProject(bridge);
  initPrecheck();
  if (!isShareSite) initProofread();
  initJianying();
  if (!isShareSite) initGlossary();

  try {
    await bridge.init();
    hideBoot();
  } catch (err) {
    // 遮罩可能已被移走（比如从外部注入脚本），找不到就只记日志
    const msg = el("bootMsg");
    if (msg) msg.textContent = "环境加载失败：" + String((err && err.message) || err);
    const fill = el("bootFill");
    if (fill) fill.style.background = "#cf5f5f";
    console.error("环境加载失败", err);
  }
}

boot();
