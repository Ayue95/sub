// 探针：解码 02 集音频，直接看人声概率与音量
const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");

const CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe";
const PORT = 9338;
const URL = "http://127.0.0.1:8017/index.html?t=" + Date.now();
const VIDEO = "E:/阿月/技术员同志/测试/102692 I Loved Him Until That Winter/原剧/03.mp4";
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
  const chrome = spawn(CHROME, ["--headless=new", `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${path.join(process.env.TEMP, "cdp-pv-" + Date.now())}`,
    "--no-first-run", "--disable-gpu", "about:blank"]);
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
    const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
      const i = ++id; pending.set(i, { resolve, reject });
      ws.send(JSON.stringify({ id: i, method, params, sessionId }));
    });

    const { targetId } = await send("Target.createTarget", { url: "about:blank" });
    const { sessionId: S } = await send("Target.attachToTarget", { targetId, flatten: true });
    await send("Page.enable", {}, S);
    await send("Runtime.enable", {}, S);
    await send("DOM.enable", {}, S);
    await send("Page.navigate", { url: URL }, S);
    await sleep(8000);

    const ev = async (expr) => {
      const r = await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true }, S);
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + " " + (r.exceptionDetails.exception?.description || ""));
      return r.result.value;
    };

    const { root } = await send("DOM.getDocument", {}, S);
    const { nodeId } = await send("DOM.querySelector", { nodeId: root.nodeId, selector: "#pfVideoPicker" }, S);
    // 页面处理完会把 input.value 清空，先截住 File 对象
    await ev(`(() => {
      window.__probeFile = null;
      document.getElementById('pfVideoPicker').addEventListener('change', (e) => {
        window.__probeFile = (e.target.files || [])[0] || window.__probeFile;
      }, true);
      return true;
    })()`);
    await send("DOM.setFileInputFiles", { nodeId, files: [VIDEO] }, S);
    await sleep(800);
    console.log("截到文件:", await ev(`window.__probeFile ? window.__probeFile.name + ' ' + window.__probeFile.size : '无'`));

    // 在页面里解码 + 推理
    const out = await ev(`(async () => {
      const SR = 16000, WIN = 512, CTX = 64;
      const file = window.__probeFile;
      const buf = await file.arrayBuffer();
      const probe = new OfflineAudioContext(1, 1, 44100);
      const audio = await probe.decodeAudioData(buf);
      const info = { duration: audio.duration, channels: audio.numberOfChannels, srcRate: audio.sampleRate };
      const len = Math.max(1, Math.ceil(audio.duration * SR));
      const off = new OfflineAudioContext(1, len, SR);
      const src = off.createBufferSource();
      src.buffer = audio; src.connect(off.destination); src.start();
      const pcm = (await off.startRendering()).getChannelData(0);

      // 音量：每秒 RMS
      const rms = [];
      for (let s = 0; s * SR < pcm.length; s++) {
        let sum = 0;
        for (let i = s * SR; i < Math.min((s + 1) * SR, pcm.length); i++) sum += pcm[i] * pcm[i];
        rms.push(Math.sqrt(sum / SR));
      }

      const ort = await (async () => {
        if (!window.__ort) {
          await new Promise((res, rej) => {
            const el = document.createElement('script');
            el.src = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.0/dist/ort.min.js';
            el.onload = res; el.onerror = rej; document.head.appendChild(el);
          });
          window.__ort = window.ort;
          window.__ort.env.wasm.wasmPaths = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.0/dist/';
          window.__ort.env.wasm.numThreads = 1;
        }
        return window.__ort;
      })();
      const sess = await ort.InferenceSession.create('assets/silero_vad.onnx', { executionProviders: ['wasm'] });
      const n = Math.floor(pcm.length / WIN);
      const probs = new Float32Array(n);
      let stateT = new ort.Tensor('float32', new Float32Array(2 * 128), [2, 1, 128]);
      let ctx = new Float32Array(CTX);
      const srT = new ort.Tensor('int64', BigInt64Array.from([BigInt(SR)]), []);
      const inp = new Float32Array(WIN + CTX);
      for (let k = 0; k < n; k++) {
        const st = k * WIN;
        inp.fill(0);
        inp.set(ctx, 0);
        inp.set(pcm.subarray(st, Math.min(st + WIN, pcm.length)), CTX);
        const o = await sess.run({ input: new ort.Tensor('float32', inp, [1, WIN + CTX]), state: stateT, sr: srT });
        probs[k] = o.output.data[0];
        stateT = o.stateN;
        for (let i = 0; i < CTX; i++) ctx[i] = inp[WIN + i];
      }
      // 每秒最大概率
      const perSec = [];
      for (let s = 0; s * 1000 / 32 < n; s++) {
        const a = Math.floor(s * 1000 / 32), b = Math.floor((s + 1) * 1000 / 32);
        let mx = 0; for (let k = a; k < Math.min(b, n); k++) mx = Math.max(mx, probs[k]);
        perSec.push(+mx.toFixed(2));
      }
      let mxAll = 0, sumAll = 0;
      for (let k = 0; k < n; k++) { mxAll = Math.max(mxAll, probs[k]); sumAll += probs[k]; }
      return JSON.stringify({ info, frames: n, maxProb: +mxAll.toFixed(3), meanProb: +(sumAll / n).toFixed(3),
        rms: rms.map(v => +v.toFixed(3)).slice(200, 230), perSec: perSec.slice(200, 230) });
    })()`);

    const d = JSON.parse(out);
    console.log("音频信息:", JSON.stringify(d.info));
    console.log("总帧数:", d.frames, "全片最大概率:", d.maxProb, "平均:", d.meanProb);
    console.log("每秒音量 RMS(前40秒):", d.rms.join(" "));
    console.log("每秒最大人声概率(前40秒):", d.perSec.join(" "));
    ws.close();
  } finally {
    chrome.kill();
  }
})().catch((e) => { console.error("失败:", e.message); process.exit(1); });
