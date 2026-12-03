/* 主播归属护栏的页面呈现验证：
   ① 班次=数字人、出镜人被记成真人时，build_data 已按班次归位并打 fx 标记
   ② 页面必须把这件事说出来（说明条 + 卡片标记），不能静默改数
   ③ 标记只是展示，不参与计算（加了 fx 之后时均GMV等数字不能变）
   ④ 没有 fx 时标记必须消失（不能常驻）
   用法：node tools/ui_test_anchorfix.mjs [BASE]                                   */
import { spawn } from 'node:child_process';

const BASE = process.argv[2] || 'http://127.0.0.1:8765';
const CHROME = 'C:/Users/QwQ/AppData/Local/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-win64/chrome-headless-shell.exe';
const PORT = 9903;
const sleep = ms => new Promise(r => setTimeout(r, ms));

const ch = spawn(CHROME, [`--remote-debugging-port=${PORT}`, '--headless=new', '--disable-gpu',
  '--hide-scrollbars', '--window-size=1440,1100',
  '--user-data-dir=' + process.env.TEMP + '/cdp-afx-' + Date.now(), 'about:blank'], { stdio: 'ignore' });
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

/* 选一场「主播=数字人」的数字人场次所在的最后一天，钉住这一天做区间 */
await send('Page.navigate', { url: BASE + '/anchor.html' });
for (let i = 0; i < 80; i++) {
  await sleep(150);
  if (await js('return !!(window.D && D.sessions && D.sessions.length)')) break;
}
await sleep(300);

const pick = await js(`
  const dz = D.sessions.filter(s => s.sh === '数字人' && s.an === '数字人');
  const s = dz[dz.length - 1];
  return { d: s.d, an: s.an, gmv: s.gmv, dur: s.dur, uv: s.uv,
           n: D.sessions.filter(x => x.d === s.d && x.sh === '数字人').length };
`);
console.log(`  · 选中的日期：${pick.d}（当日数字人 ${pick.n} 场，${pick.dur} 分钟，GMV ${pick.gmv}）`);

const goto = async (from, to) => {
  await send('Page.navigate', { url: BASE + '/anchor.html?f=' + from + '&t=' + to });
  for (let i = 0; i < 80; i++) {
    await sleep(150);
    if (await js('return !!document.querySelector(".acard")')) break;
  }
  await sleep(250);
};

/* 区间钉在这一天，卡片里只会有「数字人」一张（若有真人同日则一起出现，不影响断言） */
await goto(pick.d, pick.d);

const read = () => js(`
  const cards = [...document.querySelectorAll('.acard')].map(c => ({
    an: (c.querySelector('b') || {}).textContent || '',
    hv: (c.querySelector('.ac-val') || {}).textContent || '',
    n: (c.querySelector('.ac-head em') || {}).textContent || '',
    fix: (c.querySelector('.ac-fix') || {}).textContent || ''
  }));
  const warn = document.getElementById('warn');
  const wf = warn ? warn.querySelector('.wf') : null;
  return {
    cards,
    wf: wf ? wf.textContent.replace(/\\s+/g, ' ').trim() : null,
    warnH: warn ? Math.round(warn.getBoundingClientRect().height) : 0
  };
`);

console.log('\n[1] 不给 fx：不该出现任何「修正」标记');
const a = await read();
const dzCard = a.cards.find(c => c.an === '数字人');
chk('数字人卡片存在', !!dzCard, JSON.stringify(a.cards.map(c => c.an)));
chk('卡片无 .ac-fix', !dzCard || !dzCard.fix, dzCard && dzCard.fix);
chk('说明条无 .wf 冲突提示', !a.wf, a.wf || '');

console.log('\n[2] 打上 fx=1：卡片与说明条必须明示，数字不能变');
const before = dzCard ? dzCard.hv : '';
const beforeN = dzCard ? dzCard.n : '';
const after = await js(`
  const s = D.sessions.find(x => x.d === '${pick.d}' && x.sh === '数字人');
  s.fx = 1;
  setRange(F.from, F.to, F.preset);   // 汇总在 setRange 里重算，renderAll 只重画
  const c = [...document.querySelectorAll('.acard')].find(x => x.querySelector('b').textContent === '数字人');
  const warn = document.getElementById('warn');
  return {
    hv: (c.querySelector('.ac-val') || {}).textContent || '',
    fix: (c.querySelector('.ac-fix') || {}).textContent || '',
    wf: (warn.querySelector('.wf') || {}).textContent || '',
    n: (c.querySelector('.ac-head em') || {}).textContent || ''
  };
`);
chk('卡片出现「修正 1」', /修正\s*1/.test(after.fix), after.fix || '无');
chk('说明条明说「源表把真人名填进了数字人班次」', /真人名填进了数字人班次/.test(after.wf), after.wf || '无');
chk('说明条提到「源表 H 列待订正」', /H\s*列待订正/.test(after.wf), after.wf || '');
chk('时均GMV 未因标记改变', after.hv === before, `${before} → ${after.hv}`);
chk('场次数字未变', after.n === beforeN, `${beforeN} → ${after.n}`);

console.log('\n[3] 去掉 fx：标记必须消失');
const cleared = await js(`
  D.sessions.find(x => x.d === '${pick.d}' && x.sh === '数字人').fx = 0;
  setRange(F.from, F.to, F.preset);
  const c = [...document.querySelectorAll('.acard')].find(x => x.querySelector('b').textContent === '数字人');
  const warn = document.getElementById('warn');
  return { fix: !!c.querySelector('.ac-fix'), wf: !!warn.querySelector('.wf') };
`);
chk('卡片标记消失', cleared.fix === false);
chk('说明条提示消失', cleared.wf === false);
chk('全程 0 个 JS 异常', errs.length === 0, errs[0] || '');

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
ch.kill();
process.exit(fail ? 1 : 0);
