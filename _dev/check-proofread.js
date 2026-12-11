const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");

const CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe";
const PORT = Number(process.env.PF_PORT || 9335);
const URL = process.argv[2] || "http://127.0.0.1:8017/index.html?t=" + Date.now();
const OUT = process.argv[3] || "shots-pf";

const VIDEO_DIR = process.env.PF_VIDEO || "E:/阿月/技术员同志/测试/104066 A Devil in Her Corner/原剧";
const SUB_DIR = process.env.PF_SUB || "E:/阿月/技术员同志/测试/104066 A Devil in Her Corner/中英字幕/zh原版";
const EPS = Number(process.env.PF_EPS || 3);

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
    "--window-size=1440,1200", "about:blank",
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
      if (r.exceptionDetails) return "ERR: " + r.exceptionDetails.text + " " + (r.exceptionDetails.exception?.description || "");
      return r.result.value;
    };

    await ev(`document.querySelector('.nav-item[data-page="proofread"]').click()`);
    await sleep(1200);

    const setFiles = async (inputId, dir, filter, take) => {
      const names = fs.readdirSync(dir).filter(filter).slice(0, take);
      const { root } = await cdp.send("DOM.getDocument", {}, S);
      const { nodeId } = await cdp.send("DOM.querySelector", { nodeId: root.nodeId, selector: "#" + inputId }, S);
      await cdp.send("DOM.setFileInputFiles", { nodeId, files: names.map((n) => path.join(dir, n)) }, S);
      return names;
    };

    const vids = await setFiles("pfVideoPicker", VIDEO_DIR, (n) => /\.mp4$/i.test(n), EPS);
    await sleep(400);
    const subs = await setFiles("pfSubPicker", SUB_DIR, (n) => /^\d+\./i.test(n), EPS);
    await sleep(400);
    console.log("注入视频:", vids.join(", "));
    console.log("注入字幕:", subs.join(", "));

    const t0 = Date.now();
    await ev(`document.getElementById('pfRun').click()`);
    for (let i = 0; i < 90; i++) {
      await sleep(2000);
      const done = await ev(`!document.getElementById('pfWorkspace').hidden`);
      if (done) break;
    }
    console.log("耗时:", Math.round((Date.now() - t0) / 1000) + "s");

    console.log("\n结论:", await ev(`document.getElementById('pfVerdict').innerText.replace(/\\n+/g,' / ')`));
    console.log("表头:", await ev(`[...document.querySelector('#pfRows').closest('table').querySelectorAll('thead th')].map(t=>t.textContent.trim()||'□').join(' | ')`));
    console.log("\n前 10 行:");
    console.log(
      await ev(`[...document.querySelectorAll('#pfRows tr')].slice(0,10).map(tr=>[...tr.children].map((td,i)=> i===0 ? (td.querySelector('input')?.checked?'[x]':'[ ]') : td.innerText.replace(/\\n/g,' / ')).join(' | ')).join('\\n')`)
    );

    console.log("\n默认勾选:", await ev(`document.getElementById('pfPickCount').textContent`));

    // 先用默认勾选算一遍结果对不对
    const applied = await ev(`(() => {
      const eps = __pf.state.episodes;
      let before = 0, after = 0, details = [];
      for (const ep of eps) {
        const chosen = ep.issues.filter(it => __pf.state.picked.has(it.key));
        const out = __pf.buildCues(ep.cues, chosen);
        before += ep.cues.length; after += out.length;
        details.push(ep.ep + ' ' + ep.cues.length + '→' + out.length + ' (改 ' + chosen.length + ')');
      }
      return JSON.stringify({ before, after, details });
    })()`);
    console.log("\n应用结果:", applied);

    const sanity = await ev(`(() => {
      const bad = [];
      for (const ep of __pf.state.episodes) {
        const chosen = ep.issues.filter(it => __pf.state.picked.has(it.key));
        const out = __pf.buildCues(ep.cues, chosen);
        for (let i = 0; i < out.length; i++) {
          if (out[i].end <= out[i].start) bad.push(ep.ep + '#' + i + ' 时长<=0');
          if (i + 1 < out.length && out[i].end > out[i + 1].start) bad.push(ep.ep + '#' + i + ' 压住下一条');
        }
      }
      return JSON.stringify({ bad: bad.slice(0, 8), total: bad.length });
    })()`);
    console.log("时间轴自检:", sanity);

    // 再演示两个批量按钮
    await ev(`document.getElementById('pfPickSafe').click()`);
    console.log("只勾建议项:", await ev(`document.getElementById('pfPickCount').textContent`));
    await ev(`document.getElementById('pfPickAll').click()`);
    console.log("全部采纳:", await ev(`document.getElementById('pfPickCount').textContent`));
    console.log("按钮文字:", await ev(`document.getElementById('pfApply').textContent`));
    await ev(`document.getElementById('pfPickSafe').click()`);

    // 把应用结果导出来，方便和人工修改稿逐条比对
    const srts = await ev(`JSON.stringify(__pf.state.episodes.map(ep => {
      const chosen = ep.issues.filter(it => __pf.state.picked.has(it.key));
      return { name: ep.fileName, text: __pf.buildSrt(__pf.buildCues(ep.cues, chosen)) };
    }))`);
    fs.writeFileSync(path.join(OUT, "applied.json"), srts);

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
