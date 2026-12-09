const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");

const CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe";
const PORT = 9331;
const URL = process.argv[2] || "http://127.0.0.1:8017/index.html?t=" + Date.now();
const OUT = process.argv[3] || "shots";

const VIDEO_DIR = process.env.PF_VIDEO || "E:/阿月/技术员同志/测试/104066 A Devil in Her Corner/原剧";
const SUB_DIR = process.env.PF_SUB || "E:/阿月/技术员同志/测试/104066 A Devil in Her Corner/中英字幕/zh原版";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getWsUrl() {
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

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    ws.onmessage = (e) => {
      const msg = JSON.parse(e.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
      }
    };
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params, sessionId }));
    });
  }
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const chrome = spawn(CHROME, [
    "--headless=new",
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${path.join(process.env.TEMP, "cdp-pf-" + Date.now())}`,
    "--no-first-run", "--disable-gpu", "--hide-scrollbars",
    "--window-size=1440,1100", "about:blank",
  ]);

  try {
    const wsUrl = await getWsUrl();
    const ws = new WebSocket(wsUrl);
    await new Promise((r) => (ws.onopen = r));
    const cdp = new CDP(ws);

    const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
    const S = sessionId;

    await cdp.send("Page.enable", {}, S);
    await cdp.send("Runtime.enable", {}, S);
    await cdp.send("DOM.enable", {}, S);

    await cdp.send("Page.navigate", { url: URL }, S);
    await sleep(9000);

    const errs = [];
    cdp.ws.addEventListener("message", (e) => {
      const m = JSON.parse(e.data);
      if (m.method === "Runtime.exceptionThrown") {
        errs.push(m.params.exceptionDetails.text + " " + (m.params.exceptionDetails.exception?.description || ""));
      }
      if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error") {
        errs.push(m.params.args.map((a) => a.value || a.description).join(" "));
      }
    });

    const ev = async (expr) => {
      const r = await cdp.send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true }, S);
      if (r.exceptionDetails) return { error: r.exceptionDetails.text + " " + (r.exceptionDetails.exception?.description || "") };
      return r.result.value;
    };

    console.log("导航项:", await ev(`[...document.querySelectorAll('.nav-item')].map(b=>b.textContent.trim()).join(' | ')`));

    await ev(`document.querySelector('.nav-item[data-page="proofread"]').click()`);
    await sleep(1200);
    console.log("当前页:", await ev(`document.querySelector('.page.is-active')?.id`));

    // 注入文件
    const setFiles = async (inputId, dir, filter) => {
      const names = fs.readdirSync(dir).filter(filter).slice(0, 5);
      const { root } = await cdp.send("DOM.getDocument", {}, S);
      const { nodeId } = await cdp.send("DOM.querySelector", { nodeId: root.nodeId, selector: "#" + inputId }, S);
      await cdp.send("DOM.setFileInputFiles", { nodeId, files: names.map((n) => path.join(dir, n)) }, S);
      return names;
    };

    const vids = await setFiles("pfVideoPicker", VIDEO_DIR, (n) => /\.mp4$/i.test(n));
    await sleep(400);
    const subs = await setFiles("pfSubPicker", SUB_DIR, (n) => /^0[1-3]\./.test(n));
    await sleep(400);
    console.log("注入视频:", vids.join(", "));
    console.log("注入字幕:", subs.join(", "));
    console.log("状态:", await ev(`JSON.stringify({v:__pf.state.videos.length, s:__pf.state.subs.length})`));

    const t0 = Date.now();
    await ev(`document.getElementById('pfRun').click()`);
    for (let i = 0; i < 90; i++) {
      await sleep(2000);
      const note = await ev(`document.getElementById('pfNote').textContent`);
      const done = await ev(`!document.getElementById('pfWorkspace').hidden`);
      if (i % 3 === 0) console.log(`  ${Math.round((Date.now()-t0)/1000)}s ${note}`);
      if (done) break;
    }
    console.log("耗时:", Math.round((Date.now() - t0) / 1000) + "s");

    console.log("结论:", await ev(`document.getElementById('pfVerdict').innerText.replace(/\\n+/g,' / ')`));
    console.log("统计:", await ev(`document.getElementById('pfStats').textContent`));
    console.log("前 12 行:", await ev(`[...document.querySelectorAll('#pfRows tr')].slice(0,12).map(tr=>[...tr.children].map(td=>td.innerText).join(' | ')).join('\\n')`));
    console.log("JS 错误:", errs.length ? errs.slice(0, 5).join(" || ") : "无");

    const { data } = await cdp.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true }, S);
    fs.writeFileSync(path.join(OUT, "pf.png"), Buffer.from(data, "base64"));
    console.log("截图: " + path.join(OUT, "pf.png"));

    ws.close();
  } finally {
    chrome.kill();
  }
})().catch((e) => {
  console.error("失败:", e.message);
  process.exit(1);
});
