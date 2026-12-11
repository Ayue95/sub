// 验证保存退路与剪映草稿位置是否已恢复
const { spawn } = require("child_process");
const path = require("path");

const CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe";
const PORT = 9336;
const URL = process.argv[2] || "http://127.0.0.1:8017/index.html?t=" + Date.now();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getWs() {
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/json/version`);
      const j = await r.json();
      if (j.webSocketDebuggerUrl) return j.webSocketDebuggerUrl;
    } catch {}
    await sleep(300);
  }
  throw new Error("chrome not ready");
}

(async () => {
  const chrome = spawn(CHROME, [
    "--headless=new", `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${path.join(process.env.TEMP, "cdp-sv-" + Date.now())}`,
    "--no-first-run", "--disable-gpu", "--hide-scrollbars",
    "--window-size=1440,1000", "about:blank",
  ]);

  try {
    const ws = new WebSocket(await getWs());
    await new Promise((r) => (ws.onopen = r));
    let id = 0;
    const pending = new Map();
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.id && pending.has(m.id)) {
        const { res, rej } = pending.get(m.id);
        pending.delete(m.id);
        m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result);
      }
    };
    const send = (method, params = {}, sessionId) =>
      new Promise((res, rej) => {
        const i = ++id;
        pending.set(i, { res, rej });
        ws.send(JSON.stringify({ id: i, method, params, sessionId }));
      });

    const { targetId } = await send("Target.createTarget", { url: "about:blank" });
    const { sessionId: S } = await send("Target.attachToTarget", { targetId, flatten: true });
    await send("Page.enable", {}, S);
    await send("Runtime.enable", {}, S);
    await send("Page.navigate", { url: URL }, S);
    await sleep(9000);

    const ev = async (expr) => {
      const r = await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true }, S);
      if (r.exceptionDetails) return "ERR: " + (r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return r.result.value;
    };

    // 1. 保存模块：有 / 无原文件夹两种情况下的按钮
    const controls = await ev(`(async () => {
      const m = await import('./js/save.js?v=6');
      const files = [{ name: 'a.srt', b64: '' }];
      const read = (wrap) => [...wrap.querySelectorAll('button')].map((b) => b.textContent);
      return {
        canSave: m.canSaveToFolder(),
        hasZip: typeof m.saveAsZip === 'function',
        noDir: read(m.createSaveControls('替换', files)),
        withDir: read(m.createSaveControls('替换', files, { name: '某剧文件夹' })),
      };
    })()`);
    console.log("保存模块:", JSON.stringify(controls));

    // 2. 打包组件是否加载
    console.log("打包组件 window.JSZip:", await ev(`typeof window.JSZip`));

    // 3. 剪映页草稿位置
    await ev(`document.querySelector('.nav-item[data-page="jianying"]').click()`);
    await sleep(600);
    const jy = await ev(`(() => {
      const btn = document.getElementById('jyPickDraftDir');
      return { text: btn.textContent, disabled: btn.disabled, info: document.getElementById('jyDraftDirInfo').textContent };
    })()`);
    console.log("剪映草稿位置:", JSON.stringify(jy));

    // 4. 立项页：Chrome 下应显示目录卡、按钮为「一键生成标准目录」
    await ev(`document.querySelector('.nav-item[data-page="project"]').click()`);
    await sleep(400);
    const proj = await ev(`({
      cardHidden: document.getElementById('projDirectoryCard').hidden,
      btnText: document.getElementById('runProject').textContent,
      btnDisabled: document.getElementById('runProject').disabled,
    })`);
    console.log("立项页:", JSON.stringify(proj));

    ws.close();
  } finally {
    chrome.kill();
  }
})().catch((e) => { console.error("失败:", e.message); process.exit(1); });
