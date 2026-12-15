import fs from "node:fs";
import { marked } from "marked";
import { chromium } from "playwright-core";
const R = "/Users/gangulamonishreddy/Desktop/clg/projects/emergency-matching/docs/report/";
const exe = "/Users/gangulamonishreddy/Library/Caches/ms-playwright/chromium-1243/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing";
const css = fs.readFileSync("style.css", "utf8") + `
body{font-size:9.6pt;line-height:1.38} p{text-align:left} p{margin:4px 0 6px} h2{font-size:12.5pt;margin:12px 0 4px;border-bottom:1px solid #d9b3b3}
table{font-size:8.6pt;margin:6px 0 8px} td,th{padding:3px 6px} pre{font-size:7.8pt;padding:5px 8px} li{margin:1px 0}
figure{margin:6px 0} figure.shot img{max-height:62mm} figure.diagram svg{max-height:105mm;width:auto} figcaption{font-size:8pt}
.head{border-bottom:3px solid #b71c1c;padding-bottom:6px;margin-bottom:8px} .head h1{font-size:20pt;color:#b71c1c;margin:0;border:0}
.head div{font-family:Helvetica;font-size:9pt;color:#555}`;
let fig = 0; const r = new marked.Renderer();
r.code = ({ text, lang }) => lang === "mermaid"
  ? (fig++, `<figure class="diagram"><pre class="mermaid">${text.replace(/%% caption:.*\n/, "")}</pre><figcaption>Figure ${fig}: ${text.match(/%% caption: (.*)/)[1]}</figcaption></figure>`)
  : `<pre><code>${text.replace(/</g, "&lt;")}</code></pre>`;
r.image = ({ href, text }) => `<figure class="shot"><img src="${href}"><figcaption>${text}</figcaption></figure>`;
const head = `<div class="head"><h1>Emergency Resource Matching System</h1><div>CSE 816 Software Production Engineering – Capstone project – Final report &nbsp;|&nbsp; Gangula Monish Reddy (IMT2023575), Revanth Puppala (IMT2023118), K. Jitin (IMT2023057) &nbsp;|&nbsp; December 2026</div></div>`;
fs.writeFileSync(R + "final/final.html", `<!DOCTYPE html><html><head><meta charset="utf-8"><style>${css}</style></head><body>${head}${marked.parse(fs.readFileSync(R + "final/final-report.md", "utf8"), { renderer: r })}</body></html>`);
const b = await chromium.launch({ executablePath: exe }); const p = await b.newPage();
await p.goto("file://" + R + "final/final.html");
await p.addScriptTag({ path: "node_modules/mermaid/dist/mermaid.min.js" });
await p.evaluate(async () => { mermaid.initialize({ startOnLoad: false, theme: "base", themeVariables: { primaryColor: "#fde8e8", primaryBorderColor: "#b71c1c", fontSize: "13px" }, flowchart: { useMaxWidth: false, htmlLabels: true } }); await mermaid.run({ querySelector: ".mermaid" }); });
await p.evaluate(() => Promise.all([...document.images].map((i) => i.complete ? 1 : new Promise((r) => (i.onload = r)))));
await p.pdf({ path: R + "final/Final_Report.pdf", format: "A4", printBackground: true, margin: { top: "14mm", bottom: "16mm", left: "16mm", right: "16mm" }, displayHeaderFooter: true, headerTemplate: "<div></div>", footerTemplate: `<div style="font-size:8px;width:100%;text-align:center;color:#777">Emergency Resource Matching System – Final report | <span class="pageNumber"></span> / <span class="totalPages"></span></div>` });
await b.close();
