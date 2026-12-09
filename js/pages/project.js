import { base64ToBlob } from "../pyodide-bridge.js";

const el = (id) => document.getElementById(id);

export const LANGS = Object.freeze(["中文", "英语", "西语", "日语", "韩语", "德语", "法语", "泰语"]);

// 共用一套平铺单选控件，保证立项与修复的显示顺序一致。
export function initLanguageChoices(node, value, onChange = () => {}) {
  node.replaceChildren();
  LANGS.forEach((lang) => {
    const label = document.createElement("label");
    label.className = "language-choice";
    const input = document.createElement("input");
    input.type = "radio";
    input.name = node.id;
    input.value = lang;
    input.checked = lang === value;
    input.addEventListener("change", () => {
      if (input.checked) onChange(lang);
    });
    const text = document.createElement("span");
    text.className = "chip";
    text.textContent = lang;
    label.append(input, text);
    node.appendChild(label);
  });
  return () => node.querySelector("input:checked").value;
}

const XLSX_MIME =
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

export function initProject(bridge) {
  const supportsFS = typeof window.showDirectoryPicker === "function";
  let dirHandle = null;
  let busy = false;

  function log(text, cls) {
    const box = el("projLog");
    box.closest(".log-card").hidden = false;
    const line = document.createElement("div");
    if (cls) line.className = cls;
    line.textContent = text;
    box.appendChild(line);
    box.scrollTop = box.scrollHeight;
  }

  const getSourceLanguage = initLanguageChoices(el("projSrc"), "中文");
  const getTargetLanguage = initLanguageChoices(el("projDst"), "英语");

  el("projDirInfo").textContent = "";
  el("projDirectoryCard").hidden = false;
  el("projDirInfo").textContent = supportsFS
    ? "新项目文件夹会创建在这里。"
    : "请用 Chrome 或 Edge 直接写入所选位置；此浏览器不会把项目下载到其他位置。";
  el("runProject").disabled = !supportsFS;

  el("projPickDir").addEventListener("click", async () => {
    if (!supportsFS) return;
    try {
      dirHandle = await window.showDirectoryPicker({ mode: "readwrite" });
      el("projDirInfo").textContent = "将创建在「" + dirHandle.name + "」中";
      el("runProject").disabled = false;
    } catch (err) {
      /* 用户取消，保持原状 */
    }
  });

  el("projName").addEventListener("input", () => {
    el("projName").style.borderColor = "";
  });

  async function writeToDisk(spec) {
    const root = dirHandle;
    const projDir = await root.getDirectoryHandle(spec.name, { create: true });
    log(`🚀 正在初始化项目根目录: ${spec.name} (${spec.src} ➔ ${spec.dst})`);

    for (const node of spec.tree) {
      const main = await projDir.getDirectoryHandle(node.name, { create: true });
      log(`  ├── 📁 ${node.name}`);
      for (const child of node.children) {
        await main.getDirectoryHandle(child, { create: true });
        log(`  │     └── 📂 ${child}`);
      }
    }

    if (spec.excel_b64) {
      const fh = await projDir.getFileHandle(spec.excel_name, { create: true });
      const writable = await fh.createWritable();
      await writable.write(base64ToBlob(spec.excel_b64, XLSX_MIME));
      await writable.close();
      log(`  └── 📊 📄 已自动生成: ${spec.excel_name} (带标准表头)`);
    }

    return `已写入：${root.name} / ${spec.name}`;
  }

  async function run() {
    if (busy) return;

    const name = el("projName").value.trim();
    const src = getSourceLanguage();
    const dst = getTargetLanguage();

    if (!supportsFS) {
      log("⚠️ 请使用 Chrome 或 Edge，直接在指定文件夹内创建项目。", "line-warn");
      return;
    }
    if (!dirHandle) {
      log("⚠️ 先选择项目文件夹，项目会生成在所选文件夹内。", "line-warn");
      return;
    }

    if (!name) {
      log("⚠️ 请先填写 ID 剧名", "line-warn");
      el("projName").focus();
      return;
    }
    if (/[\\/:*?"<>|]/.test(name)) {
      log('⚠️ 剧名里不能包含 \\ / : * ? " < > | 这些字符', "line-warn");
      return;
    }

    busy = true;
    const btn = el("runProject");
    btn.disabled = true;
    btn.textContent = "正在构建项目…";
    el("projLog").innerHTML = "";
    el("projLog").closest(".log-card").hidden = true;

    try {
      const spec = await bridge.projectSpec(name, src, dst);
      if (!spec.ok) throw new Error(spec.error || "生成失败");

      if (spec.excel_error) {
        log(`⚠️ 本地化清单生成失败: ${spec.excel_error}`, "line-warn");
      }

      const done = await writeToDisk(spec);

      log(`🎉 一键立项完成！${done}`, "line-ok");
      el("projName").value = "";
    } catch (err) {
      log("❌ 创建失败: " + String((err && err.message) || err), "line-err");
    } finally {
      busy = false;
      btn.disabled = !supportsFS || !dirHandle;
      btn.textContent = "一键生成标准目录";
    }
  }

  el("runProject").addEventListener("click", run);
  el("projName").addEventListener("keydown", (e) => {
    if (e.key === "Enter") run();
  });
}
