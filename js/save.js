// 结果保存：优先直接写进本地文件夹，浏览器不支持时退回下载（ZIP / 逐个文件）
import { base64ToBlob, downloadBlob } from "./pyodide-bridge.js";

export const canSaveToFolder = () => typeof window.showDirectoryPicker === "function";

function b64ToBytes(b64) {
  const bin = atob(b64 || "");
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

export async function collectFilesFromDir(dir, test, out = [], excludedFolders = []) {
  for await (const entry of dir.values()) {
    if (entry.kind === "file") {
      const file = await entry.getFile();
      if (test(file.name)) out.push(file);
    } else if (entry.kind === "directory" && !excludedFolders.includes(entry.name)) {
      await collectFilesFromDir(entry, test, out, excludedFolders);
    }
  }
  return out;
}

// 递归读取 SRT，跳过上次生成的结果目录，免得读回来。
export async function collectSrtFromDir(dir, out = []) {
  return collectFilesFromDir(dir, (name) => /\.srt$/i.test(name), out, ["替换", "修复"]);
}

export async function writeFilesInto(parent, folderName, files) {
  const dir = await parent.getDirectoryHandle(folderName, { create: true });
  for (const file of files) {
    const handle = await dir.getFileHandle(file.name, { create: true });
    const writable = await handle.createWritable();
    await writable.write(b64ToBytes(file.b64));
    await writable.close();
  }
  return files.length;
}

async function chooseOriginalFolder(sourceDir, id) {
  if (sourceDir) return sourceDir;
  if (!canSaveToFolder()) {
    throw new Error("当前浏览器不能安全写入原文件夹，请使用 Chrome 或 Edge。文件未下载到其他位置。");
  }
  return window.showDirectoryPicker({ mode: "readwrite", id: id || "sub-original-folder" });
}

// 文件选择器本身不会把原路径交给网页，所以单独选文件时让用户指定原文件夹。
export async function saveToFolder(folderName, files, sourceDir = null) {
  const parent = await chooseOriginalFolder(sourceDir, "sub-output-" + folderName);
  const dir = await parent.getDirectoryHandle(folderName, { create: true });
  for (const file of files) {
    const handle = await dir.getFileHandle(file.name, { create: true });
    const writable = await handle.createWritable();
    await writable.write(b64ToBytes(file.b64));
    await writable.close();
  }
  return { count: files.length, path: parent.name + " / " + folderName };
}

async function uniqueFileName(dir, fileName) {
  const dot = fileName.lastIndexOf(".");
  const stem = dot > 0 ? fileName.slice(0, dot) : fileName;
  const extension = dot > 0 ? fileName.slice(dot) : "";
  let index = 1;
  while (true) {
    const candidate = index === 1 ? fileName : stem + "_" + index + extension;
    try {
      await dir.getFileHandle(candidate);
      index += 1;
    } catch (error) {
      if (error && error.name === "NotFoundError") return candidate;
      throw error;
    }
  }
}

export async function writeBlobInto(dir, fileName, blob, avoidOverwrite = true) {
  const outputName = avoidOverwrite ? await uniqueFileName(dir, fileName) : fileName;
  const handle = await dir.getFileHandle(outputName, { create: true });
  const writable = await handle.createWritable();
  await writable.write(blob);
  await writable.close();
  return outputName;
}

export async function saveBlobToOriginalFolder(fileName, blob, sourceDir = null, id = "sub-report-output") {
  const dir = await chooseOriginalFolder(sourceDir, id);
  const outputName = await writeBlobInto(dir, fileName, blob, true);
  return { name: outputName, path: dir.name + " / " + outputName };
}

// 退路：打包成 zip 走浏览器下载目录；没有打包组件时逐个下载。
export async function saveAsZip(folderName, files) {
  if (!window.JSZip) {
    files.forEach((f, i) => {
      setTimeout(() => {
        downloadBlob(base64ToBlob(f.b64, "text/plain;charset=utf-8"), f.name);
      }, i * 300);
    });
    return { count: files.length, path: "浏览器下载目录" };
  }
  const zip = new window.JSZip();
  const dir = zip.folder(folderName);
  files.forEach((f) => dir.file(f.name, base64ToBlob(f.b64, "text/plain;charset=utf-8")));
  const blob = await zip.generateAsync({ type: "blob" });
  downloadBlob(blob, folderName + ".zip");
  return { count: files.length, path: "浏览器下载目录 / " + folderName + ".zip" };
}

// 生成「保存到文件夹 / 下载 ZIP」两个按钮 + 一行提示，交给页面自行摆放。
// sourceDir 为空表示这批文件是逐个选的，保存时需要先指定原文件夹。
export function createSaveControls(folderName, files, sourceDir = null) {
  const wrap = document.createElement("div");
  wrap.className = "save-controls";

  const hint = document.createElement("span");
  hint.className = "muted save-hint";

  const nodes = [];

  if (canSaveToFolder()) {
    const save = document.createElement("button");
    save.className = "btn primary";
    save.textContent = sourceDir
      ? "重新保存到「" + folderName + "」文件夹"
      : "保存到「" + folderName + "」文件夹";
    save.addEventListener("click", async () => {
      save.disabled = true;
      const old = save.textContent;
      save.textContent = "保存中…";
      try {
        const result = await saveToFolder(folderName, files, sourceDir);
        hint.textContent = "已保存 " + result.count + " 个文件 → " + result.path;
        hint.classList.remove("is-err");
        hint.classList.add("is-ok");
      } catch (error) {
        hint.textContent = error && error.name === "AbortError"
          ? "已取消，未生成文件。"
          : "保存失败：" + String((error && error.message) || error);
        hint.classList.remove("is-ok");
        hint.classList.add("is-err");
      } finally {
        save.disabled = false;
        save.textContent = old;
      }
    });
    nodes.push(save);
  }

  const zip = document.createElement("button");
  zip.className = canSaveToFolder() ? "btn text" : "btn primary";
  zip.textContent = "下载 " + folderName + ".zip";
  zip.addEventListener("click", async () => {
    zip.disabled = true;
    const old = zip.textContent;
    zip.textContent = "打包中…";
    try {
      const result = await saveAsZip(folderName, files);
      hint.textContent = "已下载 " + result.count + " 个文件 → " + result.path;
      hint.classList.remove("is-err");
      hint.classList.add("is-ok");
    } catch (error) {
      hint.textContent = "下载失败：" + String((error && error.message) || error);
      hint.classList.remove("is-ok");
      hint.classList.add("is-err");
    } finally {
      zip.disabled = false;
      zip.textContent = old;
    }
  });
  nodes.push(zip);

  wrap.append(...nodes, hint);
  return wrap;
}
