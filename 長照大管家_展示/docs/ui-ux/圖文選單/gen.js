const fs=require('fs'),path=require('path');const {chromium}=require('playwright');
const S=__dirname;
const I={
calc:'<rect x="4" y="2" width="16" height="20" rx="2"/><line x1="8" x2="16" y1="6" y2="6"/><line x1="16" x2="16" y1="14" y2="18"/><path d="M16 10h.01M12 10h.01M8 10h.01M12 14h.01M8 14h.01M12 18h.01M8 18h.01"/>',
law:'<path d="m16 16 3-8 3 8c-.87.65-1.92 1-3 1s-2.13-.35-3-1Z"/><path d="m2 16 3-8 3 8c-.87.65-1.92 1-3 1s-2.13-.35-3-1Z"/><path d="M7 21h10"/><path d="M12 3v18"/><path d="M3 7h2c2 0 5-1 7-2 2 1 5 2 7 2h2"/>',
contacts:'<path d="M15 13a3 3 0 1 0-6 0"/><path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H19a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H6.5a1 1 0 0 1 0-5H20"/><circle cx="12" cy="8" r="2"/>',
cal:'<path d="M8 2v4"/><path d="M16 2v4"/><rect width="18" height="18" x="3" y="4" rx="2"/><path d="M3 10h18"/><path d="M8 14h.01M12 14h.01M16 14h.01M8 18h.01M12 18h.01M16 18h.01"/>',
today:'<rect width="8" height="4" x="8" y="2" rx="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><path d="m9 14 2 2 4-4"/>',
chats:'<path d="M14 9a2 2 0 0 1-2 2H6l-4 4V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2z"/><path d="M18 9h2a2 2 0 0 1 2 2v11l-4-4h-6a2 2 0 0 1-2-2v-1"/>',
ask:'<path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><path d="M12 17h.01"/>',
house:'<path d="M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8"/><path d="M3 10a2 2 0 0 1 .709-1.528l7-5.999a2 2 0 0 1 2.582 0l7 5.999A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>'};
const svg=(k,c,sz)=>`<svg width="${sz}" height="${sz}" viewBox="0 0 24 24" fill="none" stroke="${c}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${I[k]}</svg>`;
const css=`${fs.readFileSync(path.join(S,'fonts.css'),'utf8')}
*{margin:0;box-sizing:border-box}body{background:#f6f3ec;font-family:"WenQuanYi Zen Hei",sans-serif}
.m{position:relative;display:grid;background:#8d8a82;gap:4px;border-top:14px solid #24566e}
.c{display:flex;flex-direction:column;align-items:center;justify-content:center;background:#fdfcf8;color:#24282b;position:relative}
.c.alt{background:#f6f3ec}.c.key{background:#24566e;color:#fdfcf8}
.c .t{font-family:"Noto Serif TC Web",serif;font-weight:700;letter-spacing:.08em;margin-top:.35em}
.c .s{color:#5e6266;margin-top:.5em}.c.key .s{color:#d7e3e8}
.c::after{content:"";position:absolute;inset:22px;border:2px solid rgba(36,86,110,.18);pointer-events:none}.c.key::after{border-color:rgba(253,252,248,.35)}
.seal{position:absolute;top:44px;right:48px;font-family:"Noto Serif TC Web",serif;font-weight:700;color:#a8342a;border:5px solid #a8342a;padding:6px 20px;border-radius:4px;letter-spacing:.12em;background:#fdfcf8;transform:rotate(-3deg);z-index:2}`;
function page(w,h,cols,rows,cells,seal,big){
 const ic=big?250:200,t=big?124:104,s=big?62:52;
 return `<!doctype html><meta charset="utf-8"><style>${css}.c .t{font-size:${t}px}.c .s{font-size:${s}px}.seal{font-size:${big?60:54}px}</style>
<div class="m" style="width:${w}px;height:${h}px;grid-template-columns:repeat(${cols},1fr);grid-template-rows:repeat(${rows},1fr)">
<div class="seal">${seal}</div>${cells.map(c=>`<div class="c ${c.cls||''}">${svg(c.i,c.cls==='key'?'#fdfcf8':'#24566e',ic)}<div class="t">${c.t}</div><div class="s">${c.s}</div></div>`).join('')}</div>`;}
const staff=[{i:'today',t:'今日待辦',s:'最急的事、預警',cls:'key'},{i:'chats',t:'個案對話',s:'看訊息、回覆個案'},{i:'cal',t:'行事曆',s:'訪視與行程',cls:'alt'},
{i:'calc',t:'費用試算',s:'改計畫前算額度',cls:'alt'},{i:'law',t:'法規查詢',s:'法規、函釋、問答'},{i:'contacts',t:'通訊錄',s:'同仁與合作單位',cls:'alt'}];
const fam=[{i:'calc',t:'費用試算',s:'算算每月自付多少',cls:'key'},{i:'ask',t:'問題詢問',s:'留言給個管師'},{i:'house',t:'家訪紀錄',s:'看個管師來訪時間',cls:'alt'}];
(async()=>{const b=await chromium.launch();
for(const [n,html,w,h] of [['richmenu_staff_ai',page(2500,1686,3,2,staff,'個管師版',false),2500,1686],['richmenu_family_ai',page(2500,843,3,1,fam,'民眾版',true),2500,843]]){
 fs.writeFileSync(path.join(S,n+'.html'),html);const p=await b.newPage({viewport:{width:w,height:h}});
 await p.goto('file://'+path.join(S,n+'.html'));await p.evaluate(()=>document.fonts.ready);await p.waitForTimeout(500);
 await p.screenshot({path:path.join(S,n+'.png')});}
await b.close();})();
