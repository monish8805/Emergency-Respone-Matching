import fs from "node:fs";
import { marked } from "marked";
import { chromium } from "playwright-core";
const R = "/Users/gangulamonishreddy/Desktop/clg/projects/emergency-matching/docs/report/";
const exe = "/Users/gangulamonishreddy/Library/Caches/ms-playwright/chromium-1243/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing";
const pages = JSON.parse(fs.existsSync("pages.json") ? fs.readFileSync("pages.json", "utf8") : "{}");
const files = ["01-intro-architecture", "02-storage-coordinator", "03-services", "04-web-testing", "05-devops"];
let md = files.map((f) => fs.readFileSync(R + "src/" + f + ".md", "utf8")).join("\n\n");
// appendices: "Appendix A: x" headings are not numbered as chapters
const r = new marked.Renderer();
let fig = 0, ch = 0, sec = 0; const toc = [];
const slug = (t) => t.toLowerCase().replace(/[^a-z0-9]+/g, "-");
r.heading = ({ tokens, depth }) => {
  const text = tokens.map((t) => t.raw ?? t.text).join("");
  const app = /^Appendix/.test(text);
  let num = "";
  if (depth === 1) { if (app) { num = ""; } else { ch++; sec = 0; num = ch + ". "; } toc.push({ d: 1, t: num + text }); return `<h1 id="${slug(text)}" class="chapter">${num}${text}</h1>`; }
  if (depth === 2 && !app) { sec++; num = `${ch}.${sec} `; toc.push({ d: 2, t: num + text }); }
  return `<h${depth} id="${slug(text)}">${num}${text}</h${depth}>`;
};
r.code = ({ text, lang }) => {
  if (lang === "mermaid") {
    const m = text.match(/%% caption: (.*)/); fig++;
    return `<figure class="diagram"><pre class="mermaid">${text.replace(/%% caption:.*\n/, "")}</pre><figcaption>Figure ${fig}: ${m ? m[1] : ""}</figcaption></figure>`;
  }
  return `<pre><code>${text.replace(/</g, "&lt;")}</code></pre>`;
};
r.image = ({ href, text }) => `<figure class="shot"><img src="${href}"><figcaption>${text}</figcaption></figure>`;
const body = marked.parse(md, { renderer: r });
const tocHtml = toc.map((e) => `<div class="toc${e.d}"><span>${e.t}</span><i></i><b>${pages[e.t] ?? ""}</b></div>`).join("");
const css = fs.readFileSync("style.css", "utf8");
const cover = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>${css}</style></head><body class="cover">
<div class="cv"><div class="inst">International Institute of Information Technology, Bangalore</div><div class="course">CSE 816 – Software Production Engineering</div>
<div class="bar"></div><h1>Distributed Emergency Resource Matching System</h1>
<p class="sub">A microservices platform with a sharded, replicated store, asynchronous matching and a complete DevOps pipeline</p>
<div class="team"><h3>Team members</h3><table><tr><td>Gangula Monish Reddy</td><td>IMT2023575</td></tr><tr><td>Revanth Puppala</td><td>IMT2023118</td></tr><tr><td>K. Jitin</td><td>IMT2023057</td></tr></table></div>
<div class="repo">github.com/monish8805/Emergency-Respone-Matching</div><div class="date">December 15, 2026</div></div></body></html>`;
const main = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>${css}</style></head><body>
<section class="tocpage"><h1 class="toch">Contents</h1>${tocHtml}</section>${body}</body></html>`;
fs.writeFileSync(R + "cover.html", cover); fs.writeFileSync(R + "report.html", main);
const b = await chromium.launch({ executablePath: exe });
const pg = await b.newPage();
await pg.goto("file://" + R + "cover.html"); await pg.pdf({ path: "cover.pdf", format: "A4", printBackground: true, margin: { top: 0, bottom: 0, left: 0, right: 0 } });
await pg.goto("file://" + R + "report.html");
await pg.addScriptTag({ path: "node_modules/mermaid/dist/mermaid.min.js" });
await pg.evaluate(async () => { mermaid.initialize({ startOnLoad: false, theme: "base", themeVariables: { primaryColor: "#fde8e8", primaryBorderColor: "#b71c1c", lineColor: "#555", fontFamily: "Helvetica, Arial", fontSize: "14px" }, securityLevel: "loose", flowchart: { wrappingWidth: 320, useMaxWidth: false, htmlLabels: true, nodeSpacing: 30, rankSpacing: 28 }, sequence: { useMaxWidth: false } }); await mermaid.run({ querySelector: ".mermaid" }); });
await pg.waitForTimeout(1500);
await pg.evaluate(() => Promise.all([...document.images].map((i) => i.complete ? 1 : new Promise((r) => (i.onload = r)))));
await pg.pdf({ path: "body.pdf", format: "A4", printBackground: true, margin: { top: "20mm", bottom: "20mm", left: "20mm", right: "20mm" }, displayHeaderFooter: true,
  headerTemplate: "<div></div>", footerTemplate: `<div style="font-size:9px;width:100%;text-align:center;color:#777;font-family:Helvetica">Distributed Emergency Resource Matching System &nbsp;|&nbsp; <span class="pageNumber"></span></div>` });
fs.writeFileSync("toc.json", JSON.stringify(toc.map((e) => e.t)));
await b.close(); console.log("built", toc.length, "toc entries,", fig, "figures");
