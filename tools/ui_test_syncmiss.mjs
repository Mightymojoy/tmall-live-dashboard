/* 自动更新"没跑成"的可见性验证：
   ① 过了今天 12:45 仍拿不到今天的数据 → 角标出「待更新」+ 弹层一条暖色说明
   ② 今天已更新 → 标记必须消失（不能常驻报警）
   ③ 没到 12:45（含凌晨、上午）→ 不提示
   ④ 四个页面都生效、不溢出、无 JS 报错
   用法：node tools/ui_test_syncmiss.mjs [BASE]                                     */
import { spawn } from 'node:child_process';

const BASE = process.argv[2] || 'http://127.0.0.1:8765';
const CHROME = 'C:/Users/QwQ/AppData/Local/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-win64/chrome-headless-shell.exe';
const PORT = 9897;
const sleep = ms => new Promise(r => setTimeout(r, ms));

const ch = spawn(CHROME, [`--remote-debugging-port=${PORT}`, '--headless=new', '--disable-gpu',
  '--hide-scrollbars', '--window-size=1440,1100',
  '--user-data-dir=' + process.env.TEMP + '/cdp-miss-' + Date.now(), 'about:blank'], { stdio: 'ignore' });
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
    if (await js('return !!document.getElementById("stamp")')) break;
  }
  await sleep(250);
};

/* 量弹层尺寸前先临时 display:block，否则 rect 全 0 会假通过 */
const readStamp = () => js(`
  const b = document.querySelector('.stamp');
  const pop = document.querySelector('.stamp-pop');
  if (!b || !pop) return null;
  const miss = pop.querySelector('.sp-miss');
  const age = b.querySelector('.stamp-age');
  pop.style.display = 'block';
  const r = pop.getBoundingClientRect();
  const box = { w: Math.round(r.width), h: Math.round(r.height), left: Math.round(r.left), right: Math.round(r.right) };
  pop.style.display = '';
  return Object.assign(box, {
    missed: b.classList.contains('missed'),
    age: age ? age.textContent.trim() : null,
    ageMiss: !!(age && age.classList.contains('miss')),
    miss: miss ? miss.textContent.replace(/\\s+/g,' ').trim() : null,
    lag: !!pop.querySelector('.sp-lag')
  });
`);

/* 日期工具：全部用页面自己的时钟算，保证跨天运行也成立 */
const dstr = (offset) => js(`
  const d = new Date(Date.now() + ${offset} * 86400e3), p = n => String(n).padStart(2,'0');
  return d.getFullYear() + '-' + p(d.getMonth()+1) + '-' + p(d.getDate());
`);

const PAGES = ['index.html', 'shift.html', 'anchor.html', 'quality.html'];

console.log('\n[1] 判断逻辑：注入时间看「待更新」该不该出现');
await open('index.html');
const today = await dstr(0), yday = await dstr(-1);

const logic = await js(`
  const save = D.meta.generated;
  const t = '${today}', y = '${yday}';
  const out = {};
  // 今天已更新
  D.meta.generated = t + ' 12:32:10';
  out.updated  = window.syncMissNote(new Date(t + 'T12:32:00'));
  out.updatedLate = window.syncMissNote(new Date(t + 'T20:00:00'));
  // 昨天数据 + 各种时刻
  D.meta.generated = y + ' 16:31:20';
  out.before = window.syncMissNote(new Date(t + 'T12:20:00'));
  out.midnight = window.syncMissNote(new Date(t + 'T00:10:00'));
  out.morning = window.syncMissNote(new Date(t + 'T09:00:00'));
  out.after = window.syncMissNote(new Date(t + 'T12:46:00'));
  out.evening = window.syncMissNote(new Date(t + 'T21:00:00'));
  // 空 meta 不该抛错
  D.meta.generated = '';
  out.empty = window.syncMissNote(new Date(t + 'T13:00:00'));
  D.meta.generated = save;
  return out;
`);
chk('今天已更新（含深夜）→ 不提示', logic.updated === null && logic.updatedLate === null, JSON.stringify([logic.updated, logic.updatedLate]));
chk('昨天数据 12:20（未到点）→ 不提示', logic.before === null, String(logic.before));
chk('昨天数据 00:10（凌晨）→ 不提示', logic.midnight === null, String(logic.midnight));
chk('昨天数据 09:00 → 不提示', logic.morning === null, String(logic.morning));
chk('昨天数据 12:46 → 提示出现', typeof logic.after === 'string' && logic.after.length > 10, String(logic.after));
chk('提示含「没跑成」与补跑入口', /没跑成/.test(logic.after || '') && /更新数据/.test(logic.after || ''), logic.after || '');
chk('提示是说明性措辞，不是报警', !/异常|错误|失败|故障/.test(logic.after || ''), logic.after || '');
chk('昨天数据 21:00 仍有提示（整天都该说）', typeof logic.evening === 'string', String(logic.evening));
chk('generated 为空 → 不抛错、不提示', logic.empty === null, String(logic.empty));

console.log('\n[2] 角标渲染：今天已更新 → 无标记');
const fresh = await js(`
  D.meta.generated = '${today} 00:05:00';
  document.querySelector('.stamp').outerHTML = stampHtml();
  document.getElementById('stamp').onclick = () => {};
  const b = document.querySelector('.stamp');
  return { missed: b.classList.contains('missed'),
           age: (b.querySelector('.stamp-age') || {}).textContent || null,
           miss: !!document.querySelector('.sp-miss') };
`);
chk('无「待更新」标记', fresh.missed === false, '仍标 missed');
chk('仍显示新鲜度文字（x 小时前）', /前/.test(fresh.age || ''), fresh.age || '无');
chk('弹层无 sp-miss 块', fresh.miss === false, '仍有');

console.log('\n[3] 角标渲染：昨天数据 → 出「待更新」+ 弹层说明，且不溢出');
const stale = await js(`
  D.meta.generated = '${yday} 16:31:20';
  D.meta.dateTo = '${yday}';
  document.querySelector('.stamp').outerHTML = stampHtml();
  document.getElementById('stamp').onclick = () => {};
  return true;
`);
const s1 = await readStamp();
chk('角标带 missed 类', s1.missed === true, '无 missed');
chk('角标文字显示「待更新」', (s1.age || '') === '待更新' && s1.ageMiss, s1.age || '无');
chk('弹层出现说明块', !!s1.miss, '无 sp-miss');
chk('说明里带上次更新日期', !!s1.miss && s1.miss.includes(yday.slice(5).replace('-', '/')), s1.miss || '');
chk('不重复说「源表没进数」（今天没读源表，推不出这句）', s1.lag === false, '仍出现 sp-lag');
chk('弹层不超出右边界', s1.right <= 1440 && s1.left >= 0, `left=${s1.left} right=${s1.right}`);
chk('弹层高度 ≤ 300px', s1.h > 0 && s1.h <= 300, `h=${s1.h}`);

console.log('\n[4] 四个页面都要看得见（昨天数据状态下）');
for (const p of PAGES) {
  errs.length = 0;
  await open(p);
  await js(`
    D.meta.generated = '${yday} 16:31:20';
    document.querySelector('.stamp').outerHTML = stampHtml();
    document.getElementById('stamp').onclick = () => {};
  `);
  const r = await readStamp();
  chk(`${p} 有「待更新」+ 说明块`, r.missed === true && !!r.miss, r.missed ? '缺说明块' : '无 missed');
  chk(`${p} 无 JS 报错`, errs.length === 0, errs[0] || '');
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
ch.kill();
process.exit(fail ? 1 : 0);
