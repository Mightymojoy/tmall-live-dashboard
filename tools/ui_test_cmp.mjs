/* 班次页对比口径验证：卡片右上角必须跟随顶部「对比口径」切换，且带口径标签。
   期望值不在页面里取，直接用 data.json 独立算，页面显示必须与独立核算一致。 */
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';

const BASE = process.argv[2] || 'http://127.0.0.1:8765';
const CHROME = 'C:/Users/QwQ/AppData/Local/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-win64/chrome-headless-shell.exe';
const PORT = 9880;
const sleep = ms => new Promise(r => setTimeout(r, ms));

const ch = spawn(CHROME, [`--remote-debugging-port=${PORT}`, '--headless=new', '--disable-gpu',
  '--hide-scrollbars', '--window-size=1440,1200',
  '--user-data-dir=' + process.env.TEMP + '/cdp-cmp-' + Date.now(), 'about:blank'], { stdio: 'ignore' });

let tabs = null;
for (let i = 0; i < 60; i++) {
  try { tabs = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json(); if (tabs.length) break; } catch { }
  await sleep(300);
}
const ws = new WebSocket(tabs[0].webSocketDebuggerUrl);
let id = 0; const w = new Map(); const errs = [];
ws.addEventListener('message', ev => {
  const m = JSON.parse(ev.data);
  if (m.method === 'Runtime.exceptionThrown') errs.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
  if (m.id && w.has(m.id)) { w.get(m.id)(m); w.delete(m.id); }
});
await new Promise(r => ws.addEventListener('open', r));
const send = (m, p = {}) => new Promise((res, rej) => {
  const i = ++id; w.set(i, x => x.error ? rej(new Error(x.error.message)) : res(x.result));
  ws.send(JSON.stringify({ id: i, method: m, params: p }));
});
const js = async e => {
  const r = await send('Runtime.evaluate', { expression: `(function(){${e}})()`, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result.value;
};
await send('Runtime.enable'); await send('Page.enable');

let pass = 0, fail = 0;
const chk = (name, ok, detail = '') => {
  if (ok) { pass++; console.log('  ✅ ' + name); }
  else { fail++; console.log('  ❌ ' + name + (detail ? '  ← ' + detail : '')); }
};

/* ---------- 独立核算（不经过页面代码）---------- */
const SESS = JSON.parse(readFileSync(new URL('../data.json', import.meta.url), 'utf8')).sessions;
/* dur 单位是分钟，换算成「元/小时」才能与页面大字直接对账 */
const hv = (a, b, sh) => {
  let g = 0, m = 0;
  for (const s of SESS) if (s.d >= a && s.d <= b && (!sh || s.sh === sh)) { g += s.gmv || 0; m += s.dur || 0; }
  return m ? g / (m / 60) : 0;
};
const pct = (cur, prev) => prev ? ((cur - prev) / Math.abs(prev)) * 100 : null;
const CUR = ['2026-09-02', '2026-11-30'], PRV = ['2026-06-04', '2026-09-01'], YOY = ['2025-09-02', '2025-11-30'];
const SH = ['数字人', '早', '中', '晚'];
const exp = {};
for (const s of SH) {
  const c = hv(CUR[0], CUR[1], s), p = hv(PRV[0], PRV[1], s), y = hv(YOY[0], YOY[1], s);
  exp[s] = { prevPct: pct(c, p), yoyPct: pct(c, y), prevHv: Math.round(c) };
}
console.log('\n【独立核算】单小时 GMV 环比 / 同比');
for (const s of SH) console.log(`  ${s}  ${exp[s].prevHv} 元/h  环比 ${exp[s].prevPct.toFixed(1)}%  同比 ${exp[s].yoyPct.toFixed(1)}%`);
const num = t => { const m = String(t).match(/([\d.]+)%/); return m ? Number(m[1]) : null; };

const readCards = () => js(`
  return [...document.querySelectorAll('#shiftCards .sc')].map(c => {
    const hd = c.querySelector('.card-hd .r');
    const cmpEl = hd.querySelector('.cmp');
    const d = hd.querySelector('.delta');
    const big = c.querySelector('.kpi-v');
    return {
      sh: c.querySelector('h3').innerText.trim(),
      tag: cmpEl ? cmpEl.querySelector('i').innerText.trim() : null,
      title: cmpEl ? cmpEl.getAttribute('title') : null,
      delta: d ? d.innerText.trim() : null,
      dir: d ? (d.classList.contains('up') ? 'up' : d.classList.contains('down') ? 'down' : 'flat') : null,
      big: big ? big.innerText.trim() : null
    };
  });`);
/* 卡片大字走千分位 / 万位格式（4,114元/h、1.1万元/h），断言前还原成整数 */
const bigVal = t => {
  if (!t) return null;
  const m = String(t).replace(/,/g, '').match(/([\d.]+)\s*(万)?/);
  if (!m) return null;
  const v = Number(m[1]) * (m[2] ? 10000 : 1);
  /* 万位只保留 1 位小数，容差按半个末位算 */
  return { v, tol: m[2] ? 500 : 1 };
};

/* ---------- 1) 环比态 ---------- */
await send('Page.navigate', { url: `${BASE}/shift.html` });
for (let i = 0; i < 100; i++) { const ok = await js(`return typeof F!=='undefined'&&!!F.roll;`).catch(() => false); if (ok) break; await sleep(250); }
await sleep(600);
await js(`setRange('2026-09-02','2026-11-30','custom'); setCmp('prev'); return 1;`);
await sleep(600);

let cards = await readCards();
console.log('\n【环比态】F.cmp = prev');
chk('四张卡片都有口径标签', cards.length === 4 && cards.every(c => c.tag === '环比'),
  JSON.stringify(cards.map(c => c.sh + ':' + c.tag)));
chk('标签为「环比」时 tooltip 给出环比期日期',
  cards.every(c => c.title && c.title.includes('环比期 2026-06-04 ~ 2026-09-01')),
  JSON.stringify(cards.map(c => c.title)));
for (const s of SH) {
  const c = cards.find(x => x.sh === s);
  if (!c) { chk(s + ' 卡片存在', false); continue; }
  const got = num(c.delta), want = Math.abs(exp[s].prevPct);
  const wantDir = Math.abs(exp[s].prevPct) < 0.05 ? 'flat' : (exp[s].prevPct > 0 ? 'up' : 'down');
  chk(`${s} 环比值 ${want.toFixed(1)}% 与独立核算一致`,
    got !== null && Math.abs(got - want) <= 0.15 && c.dir === wantDir,
    `页面 ${c.delta}(${c.dir}) / 核算 ${exp[s].prevPct.toFixed(1)}%`);
  /* 绝对值也对一遍：卡片大字是单小时 GMV，独立算出来必须能对上 */
  const bv = bigVal(c.big);
  chk(`${s} 单小时 GMV ${exp[s].prevHv} 元/h 与独立核算一致`,
    !!bv && Math.abs(bv.v - exp[s].prevHv) <= bv.tol, `页面 ${String(c.big).replace(/\n/g, '')} / 核算 ${exp[s].prevHv}`);
}

/* ---------- 2) 切到同比 ---------- */
await js(`setCmp('yoy'); return 1;`);
await sleep(700);
cards = await readCards();
console.log('\n【同比态】F.cmp = yoy');
chk('四张卡片标签全部变为「同比」', cards.length === 4 && cards.every(c => c.tag === '同比'),
  JSON.stringify(cards.map(c => c.sh + ':' + c.tag)));
chk('tooltip 切为同比期日期',
  cards.every(c => c.title && c.title.includes('同比期 2025-09-02 ~ 2025-11-30')),
  JSON.stringify(cards.map(c => c.title)));
let changed = 0;
for (const s of SH) {
  const c = cards.find(x => x.sh === s);
  if (!c) continue;
  const got = num(c.delta), want = Math.abs(exp[s].yoyPct);
  const wantDir = Math.abs(exp[s].yoyPct) < 0.05 ? 'flat' : (exp[s].yoyPct > 0 ? 'up' : 'down');
  const ok = got !== null && Math.abs(got - want) <= 0.15 && c.dir === wantDir;
  if (ok) changed++;
  chk(`${s} 同比值 ${want.toFixed(1)}% 与独立核算一致`, ok, `页面 ${c.delta}(${c.dir}) / 核算 ${exp[s].yoyPct.toFixed(1)}%`);
}
chk('卡片确实随口径切换（不是固定环比）', changed === 4, `仅 ${changed}/4 张对上同比`);

/* ---------- 3) 明细表列头同步 ---------- */
const th = await js(`const t=document.getElementById('shiftTable'); const hs=[...t.querySelectorAll('thead th')]; const last=hs[hs.length-1]; return { text:last.innerText.trim(), title:last.getAttribute('title'), bodyFirst:(t.querySelector('tbody td:last-child')||{innerText:''}).innerText.trim() };`);
chk('明细表列头为「GMV同比」', th.text === 'GMV同比', JSON.stringify(th));
chk('列头 tooltip 带同比期', th.title && th.title.includes('2025-09-02 ~ 2025-11-30'), th.title);

/* ---------- 4) 同比不成立时不能崩 ---------- */
await js(`setRange(F.min,F.max,'all'); return 1;`);
await sleep(800);
const yoyDead = await js(`return { cmp:F.cmp, hasYoy:F.hasYoy, yoyFrom:F.yoyFrom, min:F.min };`);
const dead = await readCards();
const deadTh = await js(`const hs=[...document.getElementById('shiftTable').querySelectorAll('thead th')]; const l=hs[hs.length-1]; return { text:l.innerText.trim(), title:l.getAttribute('title'), body:(document.getElementById('shiftTable').querySelector('tbody td:last-child')||{innerText:''}).innerText.trim() };`);
console.log('\n【同比不成立】', JSON.stringify(yoyDead));
chk('同比不可用时卡片显示「—」', dead.every(c => c.delta === '—' && c.dir === 'flat'),
  JSON.stringify(dead.map(c => c.sh + ':' + c.delta)));
chk('同比不可用时 tooltip 说明早于数据起点',
  dead.every(c => c.title && c.title.includes('早于数据起点') && c.title.includes('同比不成立')),
  JSON.stringify(dead[0] && dead[0].title));
chk('同比不可用时明细列显示「—」', deadTh.text === 'GMV同比' && deadTh.body === '—', JSON.stringify(deadTh));

/* ---------- 5) 回环比，卡片应与第一次一致 ---------- */
await js(`setCmp('prev'); setRange('2026-09-02','2026-11-30','custom'); return 1;`);
await sleep(700);
const back = await readCards();
chk('切回环比后数值复原', back.every(c => c.tag === '环比') && back.find(c => c.sh === '晚').delta.includes('57.8'),
  JSON.stringify(back.map(c => c.sh + ' ' + c.tag + ' ' + c.delta)));

/* ---------- 6) 卡片头部不溢出 ---------- */
await js(`setRange('2026-09-02','2026-11-30','custom'); return 1;`);
await sleep(500);
const ov = await js(`
  const out=[];
  for (const c of document.querySelectorAll('#shiftCards .sc .card-hd')) {
    if (c.scrollWidth > c.clientWidth + 2) out.push('header 溢出 ' + c.scrollWidth + '>' + c.clientWidth);
    for (const el of c.querySelectorAll('*')) {
      if (el.children.length) continue;
      if (el.scrollWidth > el.clientWidth + 2 && el.clientWidth > 0) out.push((el.className||el.tagName) + '|' + el.innerText.trim().slice(0,16));
    }
  }
  return out;`);
chk('卡片头部无文字截断/溢出', ov.length === 0, JSON.stringify(ov));

/* ---------- 7) 其余三页无异常 ---------- */
for (const p of ['index.html', 'anchor.html', 'quality.html']) {
  await send('Page.navigate', { url: `${BASE}/${p}?f=2026-09-02&t=2026-11-30&c=yoy` });
  let ready = false;
  for (let i = 0; i < 100; i++) { ready = await js(`return typeof F!=='undefined'&&!!F.roll;`).catch(() => false); if (ready) break; await sleep(250); }
  await sleep(500);
  const st = await js(`return { cmp:F.cmp, n:F.roll.n, nan:(document.body.innerText.match(/NaN/g)||[]).length };`);
  chk(`${p} 以同比口径载入正常`, st.cmp === 'yoy' && st.n > 0 && st.nan === 0, JSON.stringify(st));
}
chk('全程 0 个 JS 异常', errs.length === 0, JSON.stringify(errs.slice(0, 2)));

console.log(`\n===== ${pass} 通过 / ${fail} 失败 =====`);
ws.close(); ch.kill();
process.exit(fail ? 1 : 0);
