/* 主播归属护栏的页面呈现验证（两类修正）：
   fx=1  单行填错：数字人班次填了真人名、当天无反向记录 → 按班次归「数字人」
   fx=2  两行填反：数字人班次填真人名 + 某真人班次填「数字人」，时长特征互换
                  → 按行互换回来，业绩归回对的班次
   规矩相同：页面必须把这件事说出来（说明条 + 卡片标记），不能静默改数；
            标记只做展示，不参与计算（加了 fx 之后时均GMV等数字一个都不能变）。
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

await send('Page.navigate', { url: BASE + '/anchor.html' });
for (let i = 0; i < 80; i++) {
  await sleep(150);
  if (await js('return !!(window.D && D.sessions && D.sessions.length)')) break;
}
await sleep(300);

/* ---------------- 数据层：互换结果本身对不对 ---------------- */
console.log('\n[1] 数据层：两行填反是否已按行互换');
const sv = await js(`
  const meta = D.meta || {};
  const sw = D.sessions.filter(s => s.fx === 2);
  const fx1 = D.sessions.filter(s => s.fx === 1);
  /* 互换对的特征：数字人班次的 fx=2，且当天有真人班次 fx=2 拿到非 0 成交 */
  const pairs = [];
  const days = [...new Set(sw.map(s => s.d))];
  for (const d of days) {
    const p = sw.find(s => s.d === d && s.sh === '数字人');
    const q = sw.find(s => s.d === d && s.sh !== '数字人');
    if (p && q) pairs.push({ d, an: q.an, sh: q.sh, gmv: q.gmv, pdur: p.dur, qdur: q.dur });
  }
  return { metaSwap: meta.anchorSwap, metaFix: meta.anchorFix,
           swN: sw.length, fx1N: fx1.length, pairs };
`);
console.log('  · meta.anchorSwap =', sv.metaSwap, '| meta.anchorFix =', sv.metaFix,
  '| 打 fx=2 的场次', sv.swN, '| 打 fx=1 的场次', sv.fx1N);
(sv.pairs || []).forEach(p => console.log(`  · 互换对：${p.d} → 「${p.an}」拿到${p.sh}班 ${p.gmv} 元（数字人班次 ${p.pdur} 分钟）`));

const hasSwap = (sv.metaSwap || 0) > 0;
chk('meta.anchorSwap 是数字', typeof sv.metaSwap === 'number', String(sv.metaSwap));
chk('若有互换，fx=2 场次 = 组数 × 2', !hasSwap || sv.swN === sv.metaSwap * 2, `${sv.swN} vs ${sv.metaSwap * 2}`);
chk('互换对里真人拿到的是有成交的短班', !hasSwap || (sv.pairs.length > 0 && sv.pairs.every(p => p.gmv > 0 && p.qdur <= 350)),
  JSON.stringify(sv.pairs));
chk('互换对里数字人拿回 500 分钟以上的长班', !hasSwap || sv.pairs.every(p => p.pdur > 500), JSON.stringify(sv.pairs));

/* ---------------- 页面：选区钉在最近一个数字人场次当天 ---------------- */
const pick = await js(`
  const dz = D.sessions.filter(s => s.sh === '数字人');
  const s = dz[dz.length - 1];
  return { d: s.d, an: s.an, gmv: s.gmv, dur: s.dur };
`);
console.log(`\n  · 页面验证日期：${pick.d}（数字人 ${pick.dur} 分钟，GMV ${pick.gmv}）`);

const goto = async (from, to) => {
  await send('Page.navigate', { url: BASE + '/anchor.html?f=' + from + '&t=' + to });
  for (let i = 0; i < 80; i++) {
    await sleep(150);
    if (await js('return !!document.querySelector(".acard")')) break;
  }
  await sleep(250);
};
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
    wf: (() => {
      if (!warn) return null;
      const t = [...warn.querySelectorAll('.wf')].map(e => e.textContent).join(' ');
      return t ? t.replace(/\\s+/g, ' ').trim() : null;
    })(),
    tip: (() => { const f = document.querySelector('.ac-fix'); return f ? f.title : null; })()
  };
`);

console.log('\n[2] 清空标记：页面必须干净（标记不能常驻）');
const cleared0 = await js(`
  D.sessions.forEach(s => { s.fx = 0; });
  setRange(F.from, F.to, F.preset);
  const warn = document.getElementById('warn');
  return { fix: document.querySelectorAll('.ac-fix').length, wf: !!warn.querySelector('.wf') };
`);
chk('无 .ac-fix', cleared0.fix === 0, String(cleared0.fix));
chk('说明条无冲突提示', cleared0.wf === false);

console.log('\n[3] fx=1（单行填错）：卡片与说明条要说清「按班次归入数字人」');
const r1 = await js(`
  const s = D.sessions.find(x => x.d === '${pick.d}' && x.sh === '数字人');
  s.fx = 1;
  setRange(F.from, F.to, F.preset);
  const c = [...document.querySelectorAll('.acard')].find(x => x.querySelector('b').textContent === '数字人');
  const warn = document.getElementById('warn');
  return {
    hv: (c.querySelector('.ac-val') || {}).textContent || '',
    n: (c.querySelector('.ac-head em') || {}).textContent || '',
    fix: (c.querySelector('.ac-fix') || {}).textContent || '',
    tip: (c.querySelector('.ac-fix') || {}).title || '',
    wf: [...warn.querySelectorAll('.wf')].map(e => e.textContent).join(' ')
  };
`);
chk('卡片出现「修正 1」', /修正\s*1/.test(r1.fix), r1.fix || '无');
chk('说明条写「真人名被填进数字人班次」「已按班次归入」', /真人名.*填进数字人班次/.test(r1.wf) && /按班次归入/.test(r1.wf), r1.wf || '无');
chk('说明条写「源表 H 列待订正」', /H\s*列待订正/.test(r1.wf), r1.wf || '');
chk('卡片 tooltip 说的是「按班次归入」，不是「互换」', /按班次归入/.test(r1.tip) && !/互换/.test(r1.tip), r1.tip || '无');

console.log('\n[4] fx=2（两行填反）：措辞必须换成「填反 / 互换」，且金额不变');
const r2 = await js(`
  const s = D.sessions.find(x => x.d === '${pick.d}' && x.sh === '数字人');
  s.fx = 2;
  setRange(F.from, F.to, F.preset);
  const c = [...document.querySelectorAll('.acard')].find(x => x.querySelector('b').textContent === '数字人');
  const warn = document.getElementById('warn');
  return {
    hv: (c.querySelector('.ac-val') || {}).textContent || '',
    fix: (c.querySelector('.ac-fix') || {}).textContent || '',
    tip: (c.querySelector('.ac-fix') || {}).title || '',
    wf: [...warn.querySelectorAll('.wf')].map(e => e.textContent).join(' ')
  };
`);
chk('卡片出现「修正 1」', /修正\s*1/.test(r2.fix), r2.fix || '无');
chk('说明条写「填反」', /填反/.test(r2.wf), r2.wf || '无');
chk('说明条写「按行互换回来」', /按行互换/.test(r2.wf), r2.wf || '无');
chk('说明条仍在提「源表 H 列待订正」', /H\s*列待订正/.test(r2.wf), r2.wf || '');
chk('卡片 tooltip 说的是「互换」，不是「按班次归入」', /互换/.test(r2.tip) && !/按班次归入/.test(r2.tip), r2.tip || '无');
chk('时均GMV 未因标记改变', r2.hv === r1.hv, `${r1.hv} → ${r2.hv}`);

console.log('\n[5] 再清空：标记必须消失');
const cleared = await js(`
  D.sessions.forEach(s => { s.fx = 0; });
  setRange(F.from, F.to, F.preset);
  const warn = document.getElementById('warn');
  return { fix: document.querySelectorAll('.ac-fix').length, wf: !!warn.querySelector('.wf') };
`);
chk('卡片标记消失', cleared.fix === 0, String(cleared.fix));
chk('说明条提示消失', cleared.wf === false);
chk('全程 0 个 JS 异常', errs.length === 0, errs[0] || '');

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
ch.kill();
process.exit(fail ? 1 : 0);
