const { spawn } = require("child_process");
const fs = require("fs"), path = require("path");
const CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe";
const PORT = 9337;
const URL = process.argv[2] || "http://127.0.0.1:8019/index.html?t=" + Date.now();
const VIDEO_DIR = "E:/阿月/技术员同志/测试/104066 A Devil in Her Corner/原剧";
const SUB_DIR = "E:/阿月/技术员同志/测试/104066 A Devil in Her Corner/中英字幕/zh原版";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function getWs(){for(let i=0;i<40;i++){try{const r=await fetch(`http://127.0.0.1:${PORT}/json/version`);const j=await r.json();if(j.webSocketDebuggerUrl)return j.webSocketDebuggerUrl;}catch{}await sleep(300);}throw new Error("chrome not ready");}
class CDP{constructor(ws){this.ws=ws;this.id=0;this.pending=new Map();ws.onmessage=(e)=>{const m=JSON.parse(e.data);if(m.id&&this.pending.has(m.id)){const{resolve,reject}=this.pending.get(m.id);this.pending.delete(m.id);m.error?reject(new Error(JSON.stringify(m.error))):resolve(m.result);}};}send(method,params={},sessionId){const id=++this.id;return new Promise((resolve,reject)=>{this.pending.set(id,{resolve,reject});this.ws.send(JSON.stringify({id,method,params,sessionId}));});}}
(async()=>{
  const chrome=spawn(CHROME,["--headless=new",`--remote-debugging-port=${PORT}`,`--user-data-dir=${path.join(process.env.TEMP,"cdp-pf2-"+Date.now())}`,"--no-first-run","--disable-gpu","--hide-scrollbars","--window-size=1440,1400","about:blank"]);
  try{
    const ws=new WebSocket(await getWs()); await new Promise(r=>ws.onopen=r);
    const cdp=new CDP(ws);
    const {targetId}=await cdp.send("Target.createTarget",{url:"about:blank"});
    const {sessionId}=await cdp.send("Target.attachToTarget",{targetId,flatten:true});
    const S=sessionId;
    await cdp.send("Page.enable",{},S); await cdp.send("Runtime.enable",{},S); await cdp.send("DOM.enable",{},S);
    await cdp.send("Page.navigate",{url:URL},S); await sleep(9000);
    const errs=[];
    cdp.ws.addEventListener("message",(e)=>{const m=JSON.parse(e.data);if(m.method==="Runtime.exceptionThrown")errs.push(m.params.exceptionDetails.text);if(m.method==="Runtime.consoleAPICalled"&&m.params.type==="error")errs.push(m.params.args.map(a=>a.value||a.description).join(" "));});
    const ev=async(x)=>{const r=await cdp.send("Runtime.evaluate",{expression:x,awaitPromise:true,returnByValue:true},S);if(r.exceptionDetails)return "ERR: "+r.exceptionDetails.text;return r.result.value;};
    await ev(`document.querySelector('.nav-item[data-page="proofread"]').click()`); await sleep(1200);
    const setFiles=async(id,dir,filter,take)=>{const names=fs.readdirSync(dir).filter(filter).slice(0,take);const{root}=await cdp.send("DOM.getDocument",{},S);const{nodeId}=await cdp.send("DOM.querySelector",{nodeId:root.nodeId,selector:"#"+id},S);await cdp.send("DOM.setFileInputFiles",{nodeId,files:names.map(n=>path.join(dir,n))},S);return names;};
    await setFiles("pfVideoPicker",VIDEO_DIR,n=>/\.mp4$/i.test(n),2);
    await sleep(400);
    await setFiles("pfSubPicker",SUB_DIR,n=>/^\d+\./i.test(n),2);
    await sleep(400);
    await ev(`document.getElementById('pfRun').click()`);
    for(let i=0;i<90;i++){await sleep(2000);if(await ev(`!document.getElementById('pfWorkspace').hidden`))break;}
    console.log("结论:",await ev(`document.getElementById('pfVerdict').innerText.replace(/\\n+/g,' / ')`));
    console.log("自动层条数:",await ev(`document.querySelectorAll('#pfAutoRows tr').length`));
    console.log("自动层表头:",await ev(`[...document.querySelectorAll('#pfAutoRows').closest('table').querySelectorAll('thead th')].map(t=>t.textContent.trim()).join(' | ')`));
    console.log("自动层前 4 行:\n"+await ev(`[...document.querySelectorAll('#pfAutoRows tr')].slice(0,4).map(tr=>[...tr.children].map(td=>td.innerText.replace(/\\n/g,' / ')).join(' | ')).join('\\n')`));
    console.log("待确认条数:",await ev(`document.querySelectorAll('#pfRows tr').length`));
    console.log("按钮:",await ev(`document.getElementById('pfApply').textContent`));
    console.log("JS 错误:",errs.length?errs.join(";"):"无");
    // 展开自动层并截图
    await ev(`document.getElementById('pfAutoDetails').open = true`);
    await sleep(400);
    const shot=await cdp.send("Page.captureScreenshot",{format:"png"},S);
    fs.writeFileSync("shots-pf-new/pf-layers.png",Buffer.from(shot.data,"base64"));
    console.log("截图: shots-pf-new/pf-layers.png");
  } finally { chrome.kill(); }
})();
