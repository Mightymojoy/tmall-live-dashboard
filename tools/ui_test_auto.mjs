/* 自动更新可见性验证：
   ① 右上角角标弹层必须写明「自动更新 每天 12:30」
   ② 源表截止日落后于昨天时，必须给出中性提示（不是报警），且不撑破弹层
   ③ 源表是最新的时候，不该出现这条提示
   ④ 四个页面渲染都不报错、弹层不溢出视口
   用法：node tools/ui_test_auto.mjs [BASE]                                        */
import { spawn } from 'node:child_process';

const BASE = process.argv[2] || 'http://127.0.0.1:8765';
const CHROME = 'C:/Users/QwQ/AppData/Local/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-win64/chrome-headless-shell.exe';
const PORT = 9899;
const sleep = ms => new Promise(r => setTimeout(r, ms));

const ch = spawn(CHROME, [`--remote-debugging-port=${PORT}`, '--headless=new', '--disable-gpu',
  '--hide-scrollbars', '--window-size=1440,1100',
  '--user-data-dir=' + process.env.TEMP + '/cdp-auto-' + Date.now(), 'about:blank'], { stdio: 'ignore' });
let tabs = null;
for (let i = 0; i < 60; i++) { try { tabs = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json(); if (tabs.length) break; } catch { } await sleep(300); }
const ws = new WebSocket(tabs[0].webSocketDebuggerUrl);
let id = 0; const w = new Map(); const errs = [];
ws.addEventListener('message', ev => {
  const m = JSON.parse(ev.data);
  if (m.method === 'Runtime.exceptionThrown') errs.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
  if (m.id && w.has(m.id)) { w.get(m.id)(m); w.delete(m.id); }
});
await new Promise(r => ws.addEventListener('open', r));
const send = (m, p = {}) => new Promise((res, rej) => { const i = ++id; w.set(i, x => x.error ? rej(new Error(x.error.message)) : res(x.result)); ws.send(JSON.stringify({ id: i, method: m, params: p })); });
const js = async e => {
  const r = await send('Runtime.evaluate', { expression: `(function(){${e}})()`, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result.value;
};
await send('Runtime.enable'); await send('Page.enable');

let pass = 0, fail = 0;
const chk = (name, ok, detail = '') => {
  if (ok) { pass++; console.log('  ✅ ' + name); } else { fail++; console.log('  ❌ ' + name + (detail ? '  ← ' + detail : '')); }
};

const open = async (page, q = '') => {
  await send('Page.navigate', { url: BASE + '/' + page + q });
  for (let i = 0; i < 80; i++) {
    await sleep(150);
    const r = await js('return !!(document.getElementById("stamp") && document.querySelector(".sp-row"))');
    if (r) break;
  }
  await sleep(250);
};

/* 弹层默认 display:none（hover 才显示），量尺寸前必须临时点亮，否则 rect 全是 0 会假通过 */
const readPop = () => js(`
  const pop = document.querySelector('.stamp-pop');
  if (!pop) return null;
  const rows = [...pop.querySelectorAll('.sp-row')].map(r => r.textContent.replace(/\\s+/g,' ').trim());
  const lag = pop.querySelector('.sp-lag');
  pop.style.display = 'block';
  const r = pop.getBoundingClientRect();
  const d = { w: Math.round(r.width), h: Math.round(r.height), left: Math.round(r.left), right: Math.round(r.right) };
  pop.style.display = '';
  return Object.assign(d, {
    rows,
    lag: lag ? lag.textContent.replace(/\\s+/g,' ').trim() : null
  });
`);

const PAGES = ['index.html', 'shift.html', 'anchor.html', 'quality.html'];

console.log('\n[1] 四个页面：弹层有「自动更新 每天 12:30」，且不溢出');
for (const p of PAGES) {
  errs.length = 0;
  await open(p);
  const d = await readPop();
  const auto = d && d.rows.find(x => x.startsWith('自动更新'));
  chk(`${p} 自动更新行 = 每天 12:30`, !!auto && auto.includes('12:30'), auto || '缺失');
  chk(`${p} 弹层在视口内`, d && d.w > 150 && d.left >= 0 && d.right <= 1440, d ? `w=${d.w} left=${d.left} right=${d.right}` : '无弹层');
  chk(`${p} 无 JS 报错`, errs.length === 0, errs[0] || '');
}

console.log('\n[2] 源表落后于昨天 → 出现中性提示');
/* 不依赖当天数据是否真的落后（源表追上后这个前提会自然消失），
   直接改一份 meta 构造场景，再让 stampHtml 重渲染——测的是判断逻辑本身 */
await open('index.html');
const yday = await js(`
  const d = new Date(Date.now() - 86400e3), p = n => String(n).padStart(2,'0');
  return d.getFullYear() + '-' + p(d.getMonth()+1) + '-' + p(d.getDate());
`);
const realTo = await js('return (typeof D !== "undefined" && D.meta && D.meta.dateTo) || null');
console.log(`  · 当前数据截止 ${realTo}（昨天 ${yday}）`);
const lagCase = await js(`
  const d = new Date(Date.now() - 2*86400e3), p = n => String(n).padStart(2,'0');
  const old = d.getFullYear() + '-' + p(d.getMonth()+1) + '-' + p(d.getDate());
  D.meta.dateTo = old;
  /* 必须让「今天已经更新过」成立：sp-miss（今天没跑成）与 sp-lag（跑了但源表没数）互斥，
     今天没同步成功时不该断言源表缺数——那时根本没读过源表。 */
  const t = new Date(), q = n => String(n).padStart(2,'0');
  D.meta.generated = t.getFullYear() + '-' + q(t.getMonth()+1) + '-' + q(t.getDate()) + ' 12:35:10';
  document.querySelector('.top-act .stamp').outerHTML = stampHtml();
  document.getElementById('stamp').onclick = () => {};
  return old;
`);
const d1 = await readPop();
chk('提示出现且含旧截止日与昨天',
  !!d1.lag && d1.lag.includes(lagCase) && d1.lag.includes(yday), d1.lag || '无提示');
chk('提示是说明性措辞，不是报警',
  !!d1.lag && /还没进表/.test(d1.lag) && !/异常|错误|失败/.test(d1.lag), d1.lag || '');
chk('弹层高度仍在合理范围（≤ 260px）', d1.h > 0 && d1.h <= 260, `h=${d1.h}`);

console.log('\n[3] 源表不落后时，提示必须消失');
/* 直接篡改 meta 后重渲染角标，验证条件判断本身（不改线上数据） */
const d2 = await js(`
  D.meta.dateTo = new Date(Date.now() + 86400e3).toISOString().slice(0,10);
  const host = document.querySelector('.top-act');
  host.querySelector('.stamp').outerHTML = stampHtml();
  document.getElementById('stamp').onclick = () => {};
  const pop = document.querySelector('.stamp-pop');
  return { lag: !!pop.querySelector('.sp-lag'), rows: pop.querySelectorAll('.sp-row').length };
`);
chk('dateTo 更新到明天 → 无落后提示', d2.lag === false, '仍有提示');
chk('自动更新行仍在', d2.rows >= 5, `rows=${d2.rows}`);

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
ch.kill();
process.exit(fail ? 1 : 0);
