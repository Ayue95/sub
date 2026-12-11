const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe";
const PORT = 9359;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SRC = "E:/阿月/技术员同志/测试/104066 A Devil in Her Corner";
const OUT = "D:/剪映草稿/JianyingPro Drafts/【测试】校对标记2";

(async () => {
  const chrome = spawn(CHROME, [
    "--headless=new", `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${path.join(process.env.TEMP, "cdp-tm2-" + Date.now())}`,
    "--no-first-run", "--disable-gpu", "--window-size=1400,1000", "about:blank",
  ]);
  try {
    let wsUrl;
    for (let i = 0; i < 40; i++) {
      try {
        const j = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json();
        if (j.webSocketDebuggerUrl) { wsUrl = j.webSocketDebuggerUrl; break; }
      } catch {}
      await sleep(300);
    }
    const ws = new WebSocket(wsUrl);
    await new Promise((r) => (ws.onopen = r));
    let id = 0; const pend = new Map();
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.id && pend.has(m.id)) { const p = pend.get(m.id); pend.delete(m.id); m.error ? p.reject(new Error(JSON.stringify(m.error))) : p.resolve(m.result); }
    };
    const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => { const i = ++id; pend.set(i, { resolve, reject }); ws.send(JSON.stringify({ id: i, method, params, sessionId })); });

    const { targetId } = await send("Target.createTarget", { url: "about:blank" });
    const { sessionId: S } = await send("Target.attachToTarget", { targetId, flatten: true });
    await send("Page.enable", {}, S); await send("Runtime.enable", {}, S);
    await send("Page.navigate", { url: "http://127.0.0.1:8017/index.html?t=" + Date.now() }, S);
    await sleep(8000);
    const ev = async (expr) => {
      const r = await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true }, S);
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + " " + (r.exceptionDetails.exception?.description || ""));
      return r.result.value;
    };

    const srt1 = fs.readFileSync(path.join(SRC, "中英字幕/zh原版/01.zh_cn.srt"), "utf8");
    const srt2 = fs.readFileSync(path.join(SRC, "中英字幕/zh原版/02.zh_cn.srt"), "utf8");

    const res = await ev(`(() => {
      const pairs = [
        { video: { name: "01.mp4", duration: 138600000, width: 1080, height: 1920 }, sub: { cues: __pf.parseSrt(${JSON.stringify(srt1)}) } },
        { video: { name: "02.mp4", duration: 97200000, width: 1080, height: 1920 }, sub: { cues: __pf.parseSrt(${JSON.stringify(srt2)}) } },
      ];
      const marks = [
        { ep: "01", time: 119360000, label: "2 删除·月可回首" },
        { ep: "01", time: 136920000, label: "3-6 删除·未完待续×4" },
        { ep: "02", time: 95760000, label: "7-9 删除·未待×3" },
      ];
      const d = __jy.buildDraft(pairs, ${JSON.stringify(SRC + "/原剧")}, "【测试】校对标记2", [], marks);
      return JSON.stringify({ content: d.content, meta: d.meta, project: d.project, layout: d.layout, tlId: d.tlId, markCount: d.markCount });
    })()`);

    const d = JSON.parse(res);
    
    fs.mkdirSync(OUT, { recursive: true });
    fs.writeFileSync(path.join(OUT, "draft_content.json"), d.content);
    fs.writeFileSync(path.join(OUT, "draft_meta_info.json"), d.meta);
    fs.writeFileSync(path.join(OUT, "timeline_layout.json"), d.layout);
    fs.writeFileSync(
      path.join(OUT, "draft_settings"),
      `[General]\ndraft_create_time=${Math.floor(Date.now() / 1000)}\ndraft_last_edit_time=${Math.floor(Date.now() / 1000)}\nreal_edit_seconds=0\nreal_edit_keys=0\ntimeline_use_zip_track=true\n`
    );
    fs.mkdirSync(path.join(OUT, "Timelines"), { recursive: true });
    fs.writeFileSync(path.join(OUT, "Timelines/project.json"), d.project);
    fs.mkdirSync(path.join(OUT, "Timelines", d.tlId), { recursive: true });
    fs.writeFileSync(path.join(OUT, "Timelines", d.tlId, "draft_content.json"), d.content);

    const c = JSON.parse(d.content);
    console.log("已生成:", OUT);
    console.log("标记数:", d.markCount, "| 轨道:", c.tracks.map((t) => t.type + (t.name ? "(" + t.name + ")" : "") + ":" + t.segments.length).join(", "));
    const mt = c.materials.texts.filter((t) => t.content.includes("删除·"));
    console.log("标记字幕:", mt.map((t) => JSON.parse(t.content).text).join(" | "));
    ws.close();
  } finally { chrome.kill(); }
})().catch((e) => { console.error("失败:", e.message); process.exit(1); });
