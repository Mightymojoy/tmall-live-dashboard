/* 失效筛选（C 方案）验证：
   宽区间选一个活动 → 收窄到该活动不存在的月份 → 横幅/面板/口径/两个出口 */
import { spawn } from 'node:child_process';
import { writeFileSync, mkdirSync } from 'node:fs';

const CHROME = 'C:/Users/QwQ/AppData/Local/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-win64/chrome-headless-shell.exe';
const BASE = process.argv[2] || 'http://127.0.0.1:8765';
const PORT = 9700 + (Date.now() % 200);
mkdirSync('_shots', { recursive: true });

const chrome = spawn(CHROME, [`--remote-debugging-port=${PORT}`, '--headless=new', '--no-first-run', '--disable-gpu',
  '--hide-scrollbars', '--window-size=1440,1000',
  '--user-data-dir=' + process.env.TEMP + '/cdp-st-' + Date.now(), 'about:blank'], { stdio: 'ignore' });
const sleep = ms => new Promise(r => setTimeout(r, ms));

let pass = 0, fail = 0;
const chk = (name, ok, extra = '') => { ok ? pass++ : fail++; console.log((ok ? 'PASS ' : 'FAIL ') + name + (extra ? ' :: ' + extra : '')); };

async function main() {
  let tabs = null;
  for (let i = 0; i < 60; i++) { try { tabs = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json(); if (tabs.length) break; } catch {} await sleep(300); }
  const ws = new WebSocket(tabs[0].webSocketDebuggerUrl);
  let id = 0; const wait = new Map();
  ws.addEventListener('message', ev => { const m = JSON.parse(ev.data); if (m.id && wait.has(m.id)) { wait.get(m.id)(m); wait.delete(m.id); } });
  await new Promise(r => ws.addEventListener('open', r));
  const send = (method, params = {}) => new Promise((res, rej) => { const i = ++id; wait.set(i, m => m.error ? rej(new Error(method + ': ' + m.error.message)) : res(m.result)); ws.send(JSON.stringify({ id: i, method, params })); });
  const js = async expr => { const r = await send('Runtime.evaluate', { expression: `(function(){${expr}})()`, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + ' :: ' + (r.exceptionDetails.exception && r.exceptionDetails.exception.description || '')); return r.result.value; };
  await send('Page.enable'); await send('Runtime.enable');
  const errs = [];
  ws.addEventListener('message', ev => { const m = JSON.parse(ev.data); if (m.method === 'Runtime.exceptionThrown') errs.push(m.params.exceptionDetails.text + ' ' + (m.params.exceptionDetails.exception && m.params.exceptionDetails.exception.description || '')); });

  const boot = async p => {
    await send('Page.navigate', { url: `${BASE}/${p}` });
    for (let i = 0; i < 90; i++) { const ok = await js(`return typeof F!=='undefined' && !!F.roll;`).catch(() => false); if (ok) return true; await sleep(250); }
    throw new Error(p + ' 未完成初始化');
  };

  await boot('index.html');

  /* ① 全部区间勾选 618抢先购，再收窄到 11 月 */
  await js(`setRange(F.min, F.max, 'all'); dimToggle('rn','618抢先购'); return 1;`);
  await sleep(300);
  const wide = await js(`return { n:F.roll.n, stale:F.stale.length };`);
  chk('宽区间筛 618抢先购 有 40 场、无失效标记', wide.n === 40 && wide.stale === 0, JSON.stringify(wide));

  await js(`setRange('2026-11-01','2026-11-30','custom'); return 1;`);
  await sleep(400);
  const st = await js(`
    const h = document.getElementById('fbStale');
    return {
      stale: F.stale, hidden: h.hidden, txt: h.innerText.replace(/\\n+/g,' '),
      n: F.roll.n, base: F.sessionsBase.length,
      staleChip: [...document.querySelectorAll('#chRn .dchip.stale')].map(c=>c.textContent.trim()),
      kpiCmp: document.getElementById('kpiCmp').innerText,
      goalCell: [...document.querySelectorAll('#detailTable tfoot td')][5] ? [...document.querySelectorAll('#detailTable tfoot td')][5].innerText.trim() : '',
      penRight: document.getElementById('penRight').innerText,
      insight: document.getElementById('insight').innerText.replace(/\\n+/g,' ').slice(0,220)
    };`);
  chk('收窄后识别出 1 项失效筛选', Array.isArray(st.stale) && st.stale.length === 1
    && st.stale[0].k === 'rn' && st.stale[0].v === '618抢先购', JSON.stringify(st.stale));
  chk('失效项带全期场次与日期跨度', st.stale[0] && st.stale[0].n === 40
    && st.stale[0].from === '2026-05-21' && st.stale[0].to === '2026-05-30',
    st.stale[0] ? `${st.stale[0].n} 场 ${st.stale[0].from}~${st.stale[0].to}` : '空');
  chk('横幅可见且说明原因', st.hidden === false && /店铺活动/.test(st.txt) && /618抢先购/.test(st.txt)
    && /40 场/.test(st.txt) && /2026-05-21 ~ 2026-05-30/.test(st.txt), st.txt.slice(0, 120));
  chk('面板里出现标红的 0 场 chip', st.staleChip.length === 1 && /618抢先购/.test(st.staleChip[0]), JSON.stringify(st.staleChip));
  chk('页面确实 0 场（问题被如实呈现）', st.n === 0 && st.base === 122, `n=${st.n} base=${st.base}`);
  chk('KPI 标注「当前筛选 0 场」', /0 场/.test(st.kpiCmp), st.kpiCmp);
  chk('目标达成显示 — 而不是 0.0%', /^—$/.test(st.goalCell), JSON.stringify(st.goalCell));
  chk('渗透率右侧不再输出 0.0%', /0 场/.test(st.penRight) && !/%/.test(st.penRight), st.penRight);
  chk('自动结论解释是筛选导致', /618抢先购/.test(st.insight) && /0 场|全部排除/.test(st.insight), st.insight.slice(0, 120));

  /* 截图：横幅 + KPI 区 */
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false });
  const box = await js(`const b=document.querySelector('.fbar'); const r=b.getBoundingClientRect(); return {x:0,y:Math.max(0,r.top),w:1440,h:r.height};`);
  const s1 = await send('Page.captureScreenshot', { format: 'png', clip: { x: box.x, y: box.y, width: box.w, height: box.h + 240, scale: 2 } });
  writeFileSync('_shots/stale-banner.png', Buffer.from(s1.data, 'base64'));

  /* ② 点「取消此项」→ 恢复 122 场 */
  await js(`document.querySelector('#fbStale [data-st-act="drop"]').click(); return 1;`);
  await sleep(400);
  const drop = await js(`return { n:F.roll.n, stale:F.stale.length, hidden:document.getElementById('fbStale').hidden, rn:F.dims.rn };`);
  chk('点「取消此项」后恢复 122 场、横幅消失', drop.n === 122 && drop.stale === 0 && drop.hidden === true && drop.rn === null, JSON.stringify(drop));

  /* ③ 重新构造，点「跳过去」→ 落到 5 月并自动消解 */
  await js(`setRange(F.min, F.max, 'all'); dimToggle('rn','618抢先购'); setRange('2026-11-01','2026-11-30','custom'); return 1;`);
  await sleep(400);
  await js(`document.querySelector('#fbStale [data-st-act="jump"]').click(); return 1;`);
  await sleep(400);
  const jump = await js(`return { from:F.from, to:F.to, n:F.roll.n, stale:F.stale.length, hidden:document.getElementById('fbStale').hidden };`);
  chk('点「跳到 2026-05-21~05-30」落到该区间且有 40 场', jump.from === '2026-05-21' && jump.to === '2026-05-30' && jump.n === 40, JSON.stringify(jump));
  chk('跳转后失效标记自动消解、横幅收起', jump.stale === 0 && jump.hidden === true, `stale=${jump.stale} hidden=${jump.hidden}`);

  /* ④ 多维度同时失效：主播 kiki（11 月无场次）+ 活动 618抢先购 */
  await js(`
    F.dims = { sh:null, an:new Set(['kiki']), rt:null, rn:new Set(['618抢先购']), mg:null };
    setRange('2026-11-01','2026-11-30','custom'); return 1;`);
  await sleep(400);
  const multi = await js(`
    const h=document.getElementById('fbStale');
    return { items: h.querySelectorAll('.st-item').length, hasAll: !!h.querySelector('[data-st-act="dropAll"]'),
             txt: h.innerText.replace(/\\n+/g,' ').slice(0,200) };`);
  chk('两项同时失效时逐项列出并提供「全部取消」', multi.items === 2 && multi.hasAll === true, JSON.stringify(multi));

  /* ⑤ 四个页面横幅都在 */
  for (const p of ['shift.html', 'anchor.html', 'quality.html']) {
    await send('Page.navigate', { url: `${BASE}/${p}?f=2026-11-01&t=2026-11-30&rn=618%E6%8A%A2%E5%85%88%E8%B4%AD` });
    let r = null;
    for (let i = 0; i < 90; i++) {
      r = await js(`return (typeof F!=='undefined' && F.stale) ? { stale:F.stale.length, hidden:document.getElementById('fbStale').hidden, n:F.roll.n } : null;`).catch(() => null);
      if (r) break;
      await sleep(250);
    }
    chk(`${p} 载入且横幅生效`, r && r.stale === 1 && r.hidden === false && r.n === 0, JSON.stringify(r));
  }

  chk('全程无 JS 异常', errs.length === 0, errs.slice(0, 3).join(' | '));
  console.log(`\n合计 ${pass} 通过 / ${fail} 失败`);
  ws.close(); chrome.kill();
  process.exit(fail ? 1 : 0);
}
main().catch(e => { console.error('FAIL', e.message); chrome.kill(); process.exit(1); });
