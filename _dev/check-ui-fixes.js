// 校验本轮界面修改：原剧体检单表、选文件小标签、ST↔TT 上下文定位、SRT 修复进度/汇总、剪映汇总日志
const { spawn } = require("child_process");
const fs = require("fs"), path = require("path"), os = require("os");
const CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe";
const PORT = 9371;
const URL = process.argv[2] || "http://127.0.0.1:8017/?t=" + Date.now();
const ROOT = "E:/阿月/技术员同志/测试/CE——102475";
const EXCEL = ROOT + "/本地化清单.xlsx";
const SUB_DIR = ROOT + "/中英字幕/zh修改";
const OUT = path.join(__dirname, "shots-ui");
fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const userDir = path.join(os.tmpdir(), "cdp-ui-" + Date.now());
const chrome = spawn(CHROME, ["--headless=new", "--remote-debugging-port=" + PORT, "--user-data-dir=" + userDir, "--no-first-run", "--disable-gpu", "--hide-scrollbars", "--window-size=1440,1200", "about:blank"], { stdio: "ignore" });
async function getWs() { for (let i = 0; i < 60; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); const j = await r.json(); if (j.webSocketDebuggerUrl) return j.webSocketDebuggerUrl; } catch {} await sleep(300); } throw new Error("chrome not ready"); }
class CDP { constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); this.events = []; ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && this.pending.has(m.id)) { const { resolve, reject } = this.pending.get(m.id); this.pending.delete(m.id); m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result); } else if (m.method) this.events.push(m); }; } send(method, params = {}, sessionId) { const id = ++this.id; return new Promise((resolve, reject) => { this.pending.set(id, { resolve, reject }); this.ws.send(JSON.stringify({ id, method, params, sessionId })); }); } }
(async () => {
  try {
    const ws = new WebSocket(await getWs()); await new Promise((r) => (ws.onopen = r));
    const cdp = new CDP(ws);
    const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
    const { sessionId: S } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
    await cdp.send("Page.enable", {}, S); await cdp.send("Runtime.enable", {}, S); await cdp.send("DOM.enable", {}, S);
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1200, deviceScaleFactor: 1, mobile: false }, S);
    await cdp.send("Page.navigate", { url: URL }, S);
    const ev = async (x) => { const r = await cdp.send("Runtime.evaluate", { expression: x, awaitPromise: true, returnByValue: true }, S); if (r.exceptionDetails) throw new Error("eval: " + (r.exceptionDetails.exception?.description || r.exceptionDetails.text)); return r.result.value; };
    const setFiles = async (id, files) => { const { root } = await cdp.send("DOM.getDocument", {}, S); const { nodeId } = await cdp.send("DOM.querySelector", { nodeId: root.nodeId, selector: "#" + id }, S); await cdp.send("DOM.setFileInputFiles", { nodeId, files }, S); };
    const shot = async (name) => { const r = await cdp.send("Page.captureScreenshot", { format: "png" }, S); fs.writeFileSync(path.join(OUT, name), Buffer.from(r.data, "base64")); };

    // 等 Pyodide 就绪（遮罩移除）
    for (let i = 0; i < 120; i++) { await sleep(500); const done = await ev(`!document.getElementById('boot')`); if (done) break; }
    console.log("boot 完成");

    /* ---------- 1. 原剧体检：合成数据测试渲染 ---------- */
    await ev(`document.querySelector('.nav-item[data-page="precheck"]').click()`); await sleep(300);
    const pre = await ev(`(function(){
      const rows = [
        {name:"1.mp4", size:22000000, duration:159, width:720, height:1280, fps:25},
        {name:"2.mp4", size:23000000, duration:124, width:720, height:1280, fps:25},
        {name:"3.mp4", size:17000000, duration:128, width:720, height:1280, fps:25},
        {name:"10.mp4", size:20000000, duration:138, width:1080, height:1920, fps:25},
        {name:"11.mp4", size:100, duration:0, width:0, height:0, fps:0},
        {name:"12.mp4", size:20000000, duration:138, width:1080, height:1920, fps:25}
      ];
      const res = window.__pre.analyze(rows);
      window.__pre.render(res);
      const trs = [...document.querySelectorAll('#preRows tr')];
      return {
        issuesHidden: document.getElementById('preIssues').hidden,
        issuesChildren: document.getElementById('preIssues').children.length,
        rowCount: trs.length,
        rows: trs.map(tr => ({cls: tr.className, cells: [...tr.children].map(td => td.innerText.replace(/\\n/g,' / ').trim())})),
        verdict: document.getElementById('preVerdict').innerText.replace(/\\n+/g,' ')
      };
    })()`);
    console.log("\n=== 原剧体检 ===");
    console.log("问题卡片区隐藏:", pre.issuesHidden, "子节点:", pre.issuesChildren);
    console.log("结论:", pre.verdict);
    console.log("总行数:", pre.rowCount);
    pre.rows.forEach((r) => console.log(" ", r.cls || "-", "|", r.cells.join(" | ")));
    await shot("precheck.png");

    /* ---------- 2. ST↔TT 小标签 + 上下文定位 ---------- */
    await ev(`document.querySelector('.nav-item[data-page="localize"]').click()`); await sleep(300);
    await setFiles("excelPicker", [EXCEL]); await sleep(300);
    const srt06 = path.join(SUB_DIR, "06.zh_cn.srt");
    const srt01 = path.join(SUB_DIR, "01.zh_cn.srt");
    await setFiles("locFilePicker", [srt06, srt01]); await sleep(300);
    const badge = await ev(`(function(){
      const e = document.getElementById('excelInfo');
      const f = document.getElementById('locFileInfo');
      return { excelCls: e.className, excelText: e.innerText, excelTitle: e.title, excelHidden: e.hidden,
               fileCls: f.className, fileText: f.innerText, fileTitle: f.title, fileHidden: f.hidden,
               scanDisabled: document.getElementById('runScan').disabled };
    })()`);
    console.log("\n=== ST↔TT 小标签 ===");
    console.log(JSON.stringify(badge, null, 1));
    await shot("localize-badge.png");

    // 点 × 清空，再重新选
    await ev(`document.getElementById('locFileInfo').querySelector('.pick-badge-x').click()`); await sleep(200);
    console.log("点 × 后：文件标签隐藏 =", await ev(`document.getElementById('locFileInfo').hidden`), "扫描按钮禁用 =", await ev(`document.getElementById('runScan').disabled`));
    await setFiles("locFilePicker", [srt06]); await sleep(300);
    await ev(`document.getElementById('runScan').click()`);
    for (let i = 0; i < 120; i++) { await sleep(500); if (await ev(`!document.getElementById('locWorkspace').hidden`)) break; }
    await sleep(300);
    const termFound = await ev(`(function(){
      const items = [...document.querySelectorAll('#termList .term-item')];
      const t = items.find(x => x.textContent.startsWith('晚凝姐'));
      if (!t) return {found:false, sample: items.slice(0,5).map(x=>x.textContent)};
      t.click();
      return {found:true, text:t.textContent};
    })()`);
    console.log("\n=== ST↔TT 上下文 ===");
    console.log("找到术语:", JSON.stringify(termFound));
    await sleep(300);
    const matchInfo = await ev(`(function(){
      const rows = [...document.querySelectorAll('#matchList .match-line')];
      return rows.map(r => r.innerText.replace(/\\n/g,' | '));
    })()`);
    console.log("匹配行:", matchInfo.length, JSON.stringify(matchInfo));
    const readModal = async (idx) => {
      await ev(`document.querySelectorAll('#matchList .match-no')[${idx}].click()`);
      for (let i = 0; i < 40; i++) { await sleep(150); if (await ev(`!!document.querySelector('.modal')`)) break; }
      const txt = await ev(`document.querySelector('.modal-card').innerText.replace(/\\n+/g,' / ')`);
      await ev(`document.querySelector('.modal .link-btn').click()`); await sleep(150);
      return txt;
    };
    const m0 = await readModal(0);
    const m1 = await readModal(1);
    console.log("第 1 处:", m0);
    console.log("第 2 处:", m1);
    console.log("两处不同:", m0 !== m1, "| 第1处含上句:", m0.includes("让你留在原地等我"), "| 第2处含上句:", m1.includes("你们数数"));

    /* ---------- 3. SRT 修复：进度 + 汇总 + 明细 ---------- */
    await ev(`document.querySelector('.nav-item[data-page="repair"]').click()`); await sleep(300);
    const subs = fs.readdirSync(SUB_DIR).filter((f) => /\.srt$/i.test(f)).slice(0, 12).map((f) => path.join(SUB_DIR, f));
    await setFiles("filePicker", subs); await sleep(300);
    console.log("\n=== SRT 修复 ===");
    console.log("标签:", await ev(`document.getElementById('fileInfo').innerText`), "| class:", await ev(`document.getElementById('fileInfo').className`), "| title 前60:", (await ev(`document.getElementById('fileInfo').title`)).slice(0, 60));
    await ev(`document.getElementById('runRepair').click()`);
    let sawProgress = null;
    for (let i = 0; i < 600; i++) {
      await sleep(120);
      const st = await ev(`(function(){var p=document.getElementById('repairProgress');var s=document.getElementById('repairSummary');return {p:!p.hidden, t:document.getElementById('repairProgressText').innerText, s:!s.hidden};})()`);
      if (st.p && !sawProgress) sawProgress = st.t;
      if (st.s) break;
    }
    console.log("过程中看到的进度:", sawProgress);
    const rep = await ev(`(function(){
      return { summaryShown: !document.getElementById('repairSummary').hidden,
               summary: document.getElementById('repairSummaryText').innerText,
               cls: document.getElementById('repairSummaryText').className,
               logHidden: document.getElementById('repairLog').hidden,
               toggleShown: !document.getElementById('repairToggle').hidden,
               toggleText: document.getElementById('repairToggle').innerText,
               result: document.getElementById('resultSummary').innerText.replace(/\\n+/g,' ') };
    })()`);
    console.log("完成后:", JSON.stringify(rep));
    await shot("repair-summary.png");
    await ev(`document.getElementById('repairToggle').click()`); await sleep(200);
    console.log("点开明细后: log隐藏 =", await ev(`document.getElementById('repairLog').hidden`), "| 行数 =", await ev(`document.getElementById('repairLog').children.length`), "| 按钮 =", await ev(`document.getElementById('repairToggle').innerText`));
    await shot("repair-detail.png");

    /* ---------- 4. 剪映草稿：汇总日志组件 ---------- */
    await ev(`document.querySelector('.nav-item[data-page="jianying"]').click()`); await sleep(300);
    await ev(`window.__jy.renderLogSummary("✔ 60 集已生成 · 3400 条字幕 · 总时长 1:09:17 · 已写入 JianyingPro Drafts", "line-ok", [["✔ 第 50 集 · 1:05 · 字幕 56 条 · 起点 00:00", "line-ok"], ["⚠ 第 12 集字幕末条超出视频 0.4 秒", "line-warn"]])`);
    await sleep(200);
    const jy = await ev(`(function(){
      return { card: !document.getElementById('jyLogCard').hidden, sum: document.getElementById('jySummaryText').innerText,
               logHidden: document.getElementById('jyLog').hidden, toggle: document.getElementById('jyToggle').innerText };
    })()`);
    console.log("\n=== 剪映汇总 ===");
    console.log(JSON.stringify(jy));
    await ev(`document.getElementById('jyToggle').click()`); await sleep(200);
    console.log("展开后: log隐藏 =", await ev(`document.getElementById('jyLog').hidden`), "| 行数 =", await ev(`document.getElementById('jyLog').children.length`), "| 按钮 =", await ev(`document.getElementById('jyToggle').innerText`));
    await shot("jianying-summary.png");

    const errs = cdp.events.filter((e) => e.method === "Runtime.exceptionThrown" || (e.method === "Runtime.consoleAPICalled" && e.params.type === "error")).map((e) => JSON.stringify(e.params).slice(0, 300));
    console.log("\nJS 错误:", errs.length ? errs.join("\n") : "无");
  } finally {
    chrome.kill();
    try { fs.rmSync(userDir, { recursive: true, force: true }); } catch {}
  }
})().catch((e) => { console.error("FAIL", e.message); chrome.kill(); process.exit(1); });
