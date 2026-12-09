// 统一将产物写入输入文件所在目录；不使用浏览器下载目录作为回退。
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

// 选文件或拖入文件时无法获知原路径；保存时请选这批输入文件所在的原文件夹。
export function createSaveControls(folderName, files, sourceDir = null) {
  const wrap = document.createElement("div");
  wrap.className = "save-controls";

  const hint = document.createElement("span");
  hint.className = "muted save-hint";
  hint.textContent = sourceDir
    ? "将重新写入原文件夹「" + sourceDir.name + "」中的「" + folderName + "」文件夹。"
    : "请选择这批输入文件所在的原文件夹，结果会保存在里面的「" + folderName + "」文件夹。";

  const save = document.createElement("button");
  save.className = "btn primary";
  save.textContent = sourceDir
    ? "重试保存到「" + folderName + "」文件夹"
    : "选择原文件夹并保存到「" + folderName + "」";
  save.disabled = !canSaveToFolder();
  if (!canSaveToFolder()) hint.textContent = "请用 Chrome 或 Edge 直接写入原文件夹；此浏览器不会将文件下载到别处。";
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
      save.disabled = !canSaveToFolder();
      save.textContent = old;
    }
  });

  wrap.append(save, hint);
  return wrap;
}
