import type { FastifyReply } from "fastify";

export const SHOP_PATH = "/shop";

export const messagePage = (text: string, back = SHOP_PATH) =>
  page(`<p class="big">${esc(text)}</p><a class="yes" href="${back}">Go back</a>`);

export const html = (reply: FastifyReply, body: string) => reply.type("text/html; charset=utf-8").send(body);

/** Makes typed words safe to show inside a page. */
export const esc = (text: string) =>
  text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** `refresh` makes the page look again after that many seconds. */
export const page = (content: string, refresh?: number) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${refresh ? `<meta http-equiv="refresh" content="${refresh}">\n` : ""}<meta name="theme-color" content="#a80f1e">
<title>Boonkaar shop page</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:#fff;color:#17110f;font:17px/1.5 system-ui,sans-serif}
header{border-bottom:4px solid #a80f1e;padding:14px 16px}
header img{display:block;width:180px;height:auto}
main{max-width:560px;margin:0 auto;padding:20px 16px 48px}
h1{font-size:28px;line-height:1.2;margin:8px 0}h2{font-size:17px;line-height:1.3;margin:0}.top{font-size:20px;margin:32px 0 8px}
p{margin:0 0 12px}.big{font-size:20px}.code,small{color:#6b5d57;font-size:14px}small{display:block}
section{display:flex;gap:14px;padding:18px 0;border-bottom:1px solid #e6dcd8}section>div{flex:1;min-width:0}
section img{width:96px;height:128px;object-fit:cover;object-position:top;flex:none;background:#ffe9ee}
.sizes{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px}
.sizes a{display:block;text-align:center;padding:8px 2px;border:2px solid #a80f1e;color:#a80f1e;text-decoration:none;min-height:48px}
.sizes b{display:block;font-size:20px;line-height:1.2}.sizes span{font-size:13px}
.colours{display:inline-block;padding:10px 0;color:#2b1029}
select{display:block;width:100%;height:52px;margin-top:6px;padding:0 8px;font:18px system-ui,sans-serif;border:2px solid #2b1029;border-radius:0;background:#fff}
.sizes .wide{grid-column:span 2}.sizes .empty{border-color:#b9aca6;color:#6b5d57}.sizes .add{border-color:#2b1029;color:#2b1029}
summary{padding:12px 0;color:#2b1029;text-decoration:underline;cursor:pointer}
button,.yes,.no{display:block;width:100%;min-height:54px;padding:13px;text-align:center;font:600 18px/1.4 system-ui,sans-serif;border:2px solid #a80f1e;background:#fff;color:#a80f1e;cursor:pointer;text-decoration:none;border-radius:0}
.yes{background:#a80f1e;color:#fff;margin:16px 0 12px}.no{border-color:#2b1029;color:#2b1029}
.plain{border:0;color:#6b5d57;font-weight:400;text-decoration:underline;margin-top:32px}
.count{display:flex;align-items:center;justify-content:space-between;margin:20px 0;font-size:26px}
.step{width:60px;height:60px;display:grid;place-items:center;border:2px solid #2b1029;color:#2b1029;text-decoration:none;font-size:30px}.off{opacity:.25}
.done{background:#e8f5e9;border-left:5px solid #1b6e33;padding:12px}.alert{background:#fff4e0;border-left:5px solid #b25b00;padding:12px;margin-bottom:12px}
ul{list-style:none;margin:8px 0;padding:0}li{display:flex;justify-content:space-between;gap:12px;align-items:center;padding:10px 0;border-bottom:1px solid #e6dcd8}
li a{padding:12px 8px;color:#a80f1e;font-weight:600}li em{color:#6b5d57}
label{display:block;font-weight:600}input{display:block;width:100%;height:52px;margin-top:6px;padding:0 12px;font-size:18px;border:2px solid #2b1029;border-radius:0}
form label{margin:18px 0 0}textarea{display:block;width:100%;min-height:96px;margin-top:6px;padding:10px 12px;font:18px/1.4 system-ui,sans-serif;border:2px solid #2b1029;border-radius:0}
input[type=file]{height:auto;padding:12px;font-size:16px}.hint{color:#6b5d57;font-weight:400;font-size:15px;margin:2px 0 0}
.pieces{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:0 12px}.pieces label{margin-top:12px}
.shots{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;margin:12px 0}.shots img{width:100%;height:auto;display:block;background:#ffe9ee}
dl{margin:12px 0}dt{color:#6b5d57;font-size:15px}dd{margin:0 0 12px}.words{border-left:3px solid #e6dcd8;padding-left:12px}
[hidden]{display:none}
a:focus-visible,button:focus-visible,summary:focus-visible,input:focus-visible,textarea:focus-visible,select:focus-visible{outline:3px solid #d8486a;outline-offset:2px}
</style>
</head>
<body><header><img src="${SHOP_PATH}/logo.svg" alt="Boonkaar" width="180" height="23"></header><main>${content}</main></body>
</html>`;
