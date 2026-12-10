const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");

const CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe";
const PORT = 9334;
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
    `--user-data-dir=${path.join(process.env.TEMP, "cdp-pg-" + Date.now())}`,
    "--no-first-run", "--disable-gpu", "--hide-scrollbars",
    "--window-size=1440,1000", "about:blank",
  ]);
  try {
    const ws = new WebSocket(await getWs());
    await new Promise((r) => (ws.onopen = r));
    let id = 0;
    const pending = new Map();
    const errs = [];
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.id && pending.has(m.id)) {
        const { res, rej } = pending.get(m.id);
        pending.delete(m.id);
        m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result);
      }
      if (m.method === "Runtime.exceptionThrown") {
        errs.push("异常: " + (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text));
      }
      if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error") {
        errs.push("console: " + m.params.args.map((a) => a.value || a.description).join(" "));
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
      if (r.exceptionDetails) return "ERR: " + r.exceptionDetails.text;
      return r.result.value;
    };

    const pages = await ev(`[...document.querySelectorAll('.nav-item')].map(b=>b.dataset.page)`);
    for (const p of pages) {
      await ev(`document.querySelector('.nav-item[data-page="${p}"]').click()`);
      await sleep(500);
      const info = await ev(`(() => {
        const s = document.querySelector('.page.is-active');
        const head = s.querySelector('.page-head h2');
        return (s.id) + ' | ' + (head ? head.textContent : '(无标题)') + ' | 宽 ' + Math.round(s.getBoundingClientRect().width);
      })()`);
      console.log(p.padEnd(10), info);
    }

    const missing = await ev(`[...document.querySelectorAll('script[src],link[rel=stylesheet]')].map(e=>e.src||e.href).filter(u=>u.startsWith(location.origin))`);
    console.log("\n本地资源:", missing.length, "个");
    console.log("JS 错误:", errs.length ? errs.slice(0, 6).join("\n  ") : "无");
    ws.close();
  } finally {
    chrome.kill();
  }
})().catch((e) => { console.error("失败:", e.message); process.exit(1); });
