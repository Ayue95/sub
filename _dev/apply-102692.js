// 用新规则跑 102692 全季，按「默认勾选（建议项）」生成字幕，覆盖「校对后」目录
const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");

const CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe";
const PORT = Number(process.env.PF_PORT || 9341);
const URL = process.argv[2] || "http://127.0.0.1:8017/index.html?t=" + Date.now();
const BASE = "E:/阿月/技术员同志/测试/102692 I Loved Him Until That Winter";
const VIDEO_DIR = process.env.PF_VIDEO || BASE + "/原剧";
const SUB_DIR = process.env.PF_SUB || BASE + "/中英字幕/zh原版";
const OUT_DIR = process.env.PF_OUT || SUB_DIR + "/校对后";
const JSON_FILE = "_dev/applied-102692.json";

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
    `--user-data-dir=${path.join(process.env.TEMP, "cdp-ap-" + Date.now())}`,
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

    const errs = [];
    ws.addEventListener("message", (e) => {
      const m = JSON.parse(e.data);
      if (m.method === "Runtime.exceptionThrown") {
        errs.push(m.params.exceptionDetails.text + " " + (m.params.exceptionDetails.exception?.description || ""));
      }
    });

    const ev = async (expr) => {
      const r = await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true }, S);
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + " " + (r.exceptionDetails.exception?.description || ""));
      return r.result.value;
    };

    await ev(`document.querySelector('.nav-item[data-page="proofread"]').click()`);
    await sleep(1200);

    const setFiles = async (inputId, dir, filter) => {
      const names = fs.readdirSync(dir).filter(filter).sort();
      const { root } = await send("DOM.getDocument", {}, S);
      const { nodeId } = await send("DOM.querySelector", { nodeId: root.nodeId, selector: "#" + inputId }, S);
      await send("DOM.setFileInputFiles", { nodeId, files: names.map((n) => path.join(dir, n)) }, S);
      return names;
    };

    const vids = await setFiles("pfVideoPicker", VIDEO_DIR, (n) => /\.mp4$/i.test(n));
    await sleep(600);
    const subs = await setFiles("pfSubPicker", SUB_DIR, (n) => /^\d+.*\.srt$/i.test(n));
    await sleep(600);
    console.log("视频", vids.length, "字幕", subs.length);

    const t0 = Date.now();
    await ev(`document.getElementById('pfRun').click()`);
    for (let i = 0; i < 240; i += 1) {
      await sleep(2000);
      if (await ev(`!document.getElementById('pfWorkspace').hidden`)) break;
    }
    console.log("校对耗时", Math.round((Date.now() - t0) / 1000) + "s");
    console.log("结论:", await ev(`document.getElementById('pfVerdict').innerText.replace(/\\n+/g,' / ')`));

    // 默认勾选状态（建议项）
    await ev(`document.getElementById('pfPickSafe').click()`);
    await sleep(300);
    console.log("默认勾选:", await ev(`document.getElementById('pfPickCount').textContent`));

    const dump = await ev(`JSON.stringify({
      eps: __pf.state.episodes.map(ep => {
        const chosen = ep.issues.filter(it => __pf.state.picked.has(it.key));
        return {
          ep: ep.ep, name: ep.fileName,
          before: ep.cues.length,
          cues: ep.cues,
          issues: ep.issues.map(it => ({ key: it.key, time: it.time, type: it.type, action: it.action, auto: !!it.auto, picked: __pf.state.picked.has(it.key), text: it.text, reason: it.reason, preview: it.preview || "" })),
          out: __pf.buildCues(ep.cues, chosen),
          srt: __pf.buildSrt(__pf.buildCues(ep.cues, chosen)),
        };
      })
    })`);

    const data = JSON.parse(dump);
    fs.writeFileSync(JSON_FILE, dump);

    // 自检
    let bad = 0;
    for (const ep of data.eps) {
      for (let i = 0; i < ep.out.length; i++) {
        if (ep.out[i].end <= ep.out[i].start) bad += 1;
        if (i + 1 < ep.out.length && ep.out[i].end > ep.out[i + 1].start) bad += 1;
      }
    }

    // 写盘（覆盖）
    fs.mkdirSync(OUT_DIR, { recursive: true });
    const keep = new Set(data.eps.map((ep) => ep.name));
    for (const f of fs.readdirSync(OUT_DIR)) {
      if (!keep.has(f)) fs.rmSync(path.join(OUT_DIR, f), { force: true });
    }
    let before = 0, after = 0, changed = 0;
    for (const ep of data.eps) {
      fs.writeFileSync(path.join(OUT_DIR, ep.name), ep.srt, "utf8");
      before += ep.before;
      after += ep.out.length;
      changed += ep.issues.filter((i) => i.picked).length;
    }

    console.log("集数", data.eps.length, "字幕", before, "→", after, "（采纳", changed, "处）");
    console.log("时间轴自检异常", bad);
    console.log("JS 错误:", errs.length ? errs.slice(0, 3).join(" || ") : "无");
    console.log("已写入", OUT_DIR);
    console.log("明细", JSON_FILE);
    ws.close();
  } finally {
    chrome.kill();
  }
})().catch((e) => { console.error("失败:", e.message); process.exit(1); });
