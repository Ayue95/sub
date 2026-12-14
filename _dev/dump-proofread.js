// 跑一遍译前校对，把所有判定明细导出成 JSON（含「是否默认勾选」）
const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");

const CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe";
const PORT = Number(process.env.PF_PORT || 9337);
const URL = process.argv[2] || "http://127.0.0.1:8017/index.html?t=" + Date.now();
const VIDEO_DIR = process.env.PF_VIDEO || "E:/阿月/技术员同志/测试/102692 I Loved Him Until That Winter/原剧";
const SUB_DIR = process.env.PF_SUB || "E:/阿月/技术员同志/测试/102692 I Loved Him Until That Winter/中英字幕/zh原版";
const OUT_FILE = process.argv[3] || "_dev/issues-102692.json";
const EPS = Number(process.env.PF_EPS || 99);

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

(async () => {
  const chrome = spawn(CHROME, [
    "--headless=new", `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${path.join(process.env.TEMP, "cdp-dp-" + Date.now())}`,
    "--no-first-run", "--disable-gpu", "--hide-scrollbars", "--window-size=1440,1200",
    "--autoplay-policy=no-user-gesture-required",
    "about:blank",
  ]);

  try {
    const ws = new WebSocket(await getWsUrl());
    await new Promise((r) => (ws.onopen = r));
    let id = 0;
    const pending = new Map();
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.id && pending.has(m.id)) {
        const { resolve, reject } = pending.get(m.id);
        pending.delete(m.id);
        m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result);
      }
    };
    const send = (method, params = {}, sessionId) =>
      new Promise((resolve, reject) => {
        const i = ++id;
        pending.set(i, { resolve, reject });
        ws.send(JSON.stringify({ id: i, method, params, sessionId }));
      });

    const { targetId } = await send("Target.createTarget", { url: "about:blank" });
    const { sessionId: S } = await send("Target.attachToTarget", { targetId, flatten: true });
    await send("Page.enable", {}, S);
    await send("Runtime.enable", {}, S);
    await send("DOM.enable", {}, S);
    await send("Page.navigate", { url: URL }, S);
    await sleep(9000);

    const ev = async (expr) => {
      const r = await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true }, S);
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + " " + (r.exceptionDetails.exception?.description || ""));
      return r.result.value;
    };

    await ev(`document.querySelector('.nav-item[data-page="proofread"]').click()`);
    await sleep(1200);

    const setFiles = async (inputId, dir, filter) => {
      const names = fs.readdirSync(dir).filter(filter).sort().slice(0, EPS);
      const { root } = await send("DOM.getDocument", {}, S);
      const { nodeId } = await send("DOM.querySelector", { nodeId: root.nodeId, selector: "#" + inputId }, S);
      await send("DOM.setFileInputFiles", { nodeId, files: names.map((n) => path.join(dir, n)) }, S);
      return names;
    };

    const vids = await setFiles("pfVideoPicker", VIDEO_DIR, (n) => /\.mp4$/i.test(n));
    await sleep(500);
    const subs = await setFiles("pfSubPicker", SUB_DIR, (n) => /^\d+.*\.srt$/i.test(n));
    await sleep(500);
    console.log("视频", vids.length, "个字幕", subs.length, "个");

    const t0 = Date.now();
    await ev(`document.getElementById('pfRun').click()`);
    for (let i = 0; i < 180; i += 1) {
      await sleep(2000);
      if (await ev(`!document.getElementById('pfWorkspace').hidden`)) break;
    }
    console.log("耗时", Math.round((Date.now() - t0) / 1000) + "s");

    const data = await ev(`(() => {
      const out = { issues: [], eps: [] };
      for (const ep of __pf.state.episodes) {
        out.eps.push({ ep: ep.ep, name: ep.fileName, cues: ep.cues.length });
        for (const it of ep.issues) {
          out.issues.push({
            ep: ep.ep, key: it.key, time: it.time, type: it.type,
            action: it.action, auto: !!it.auto, text: it.text,
            reason: it.reason, preview: it.preview || "",
          });
        }
      }
      return JSON.stringify(out);
    })()`);

    fs.writeFileSync(OUT_FILE, data);
    const parsed = JSON.parse(data);
    console.log("集数", parsed.eps.length, "问题", parsed.issues.length);
    const byType = {};
    for (const it of parsed.issues) {
      byType[it.type] = byType[it.type] || { n: 0, auto: 0 };
      byType[it.type].n += 1;
      if (it.auto) byType[it.type].auto += 1;
    }
    for (const [k, v] of Object.entries(byType)) console.log(" ", k, v.n, "条（默认勾", v.auto, "）");
    console.log("已写入", OUT_FILE);
    ws.close();
  } finally {
    chrome.kill();
  }
})().catch((e) => { console.error("失败:", e.message); process.exit(1); });
