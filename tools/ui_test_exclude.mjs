/* 排除日期 + 手输日期 的浏览器端验证（CDP 直连 headless shell）
   用法：node tools/ui_test_exclude.mjs [baseUrl] [shotDir] */
import { spawn } from 'node:child_process';
import { writeFileSync, mkdirSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

const BASE = process.argv[2] || 'http://127.0.0.1:8765';
const SHOT = process.argv[3] || 'D:/E盘文件/26年7月14日 更新存储路径/天猫直播看板/_shots';
const EXE = 'C:/Users/QwQ/AppData/Local/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-win64/chrome-headless-shell.exe';
const PORT = 9333;

mkdirSync(SHOT, { recursive: true });

const proc = spawn(EXE, [
  '--headless', `--remote-debugging-port=${PORT}`,
  '--user-data-dir=' + process.env.TEMP + '/cdp-ex-' + Date.now(),
  '--window-size=1440,1000', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check',
  'about:blank',
], { stdio: 'ignore' });

async function waitPort() {
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/json/version`);
      if (r.ok) return await r.json();
    } catch (e) { /* 还没起来 */ }
    await sleep(150);
  }
  throw new Error('CDP 端口未就绪');
}

class Sess {
  constructor(ws) {
    this.ws = ws; this.id = 0; this.wait = new Map();
    ws.onmessage = ev => {
      const m = JSON.parse(ev.data);
      if (m.id && this.wait.has(m.id)) {
        const { res, rej } = this.wait.get(m.id); this.wait.delete(m.id);
        m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result);
      }
    };
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((res, rej) => {
      this.wait.set(id, { res, rej });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async js(expr) {
    const r = await this.send('Runtime.evaluate', {
      expression: `(() => { ${expr} })()`, returnByValue: true, awaitPromise: true,
    });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + ' :: ' + (r.exceptionDetails.exception?.description || ''));
    return r.result.value;
  }
  async shot(file) {
    const r = await this.send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(file, Buffer.from(r.data, 'base64'));
  }
}

const ok = [], bad = [];
const chk = (name, cond, detail) => {
  (cond ? ok : bad).push(`${cond ? 'PASS' : 'FAIL'} ${name}${detail ? ' :: ' + detail : ''}`);
};

try {
  const ver = await waitPort();
  const t = await (await fetch(`http://127.0.0.1:${PORT}/json/new?about:blank`, { method: 'PUT' })).json();
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise(r => { ws.onopen = r; });
  const s = new Sess(ws);
  await s.send('Page.enable');
  await s.send('Runtime.enable');
  /* headless 里页面默认不算「有焦点」，不开启焦点仿真的话 focus/blur 不触发，
     真实键入路径就测不出来 */
  await s.send('Emulation.setFocusEmulationEnabled', { enabled: true });

  await s.send('Page.navigate', { url: `${BASE}/index.html` });
  /* 等数据脚本就位 */
  for (let i = 0; i < 80; i++) {
    const ready = await s.js(`return typeof F !== 'undefined' && F.max && document.getElementById('dFrom') !== null && F.roll;`).catch(() => false);
    if (ready && ready.n !== undefined) break;
    await sleep(200);
  }
  const base = await s.js(`
    return { from: F.from, to: F.to, min: F.min, max: F.max,
             days: F.days, eff: F.effDays, n: F.roll.n, sessions: F.sessions.length,
             shop: F.shop.length, prevN: F.prevSessions.length, prevFrom: F.prevFrom, prevTo: F.prevTo,
             txtFrom: document.getElementById('dFrom').value,
             tagFrom: document.getElementById('dFrom').tagName + '/' + document.getElementById('dFrom').type };`);
  console.log('初始状态', JSON.stringify(base));

  /* 1) 手输开始日期：走 Enter 键盘路径，不应跳回 2025
     headless shell 里 el.focus() 不生效（activeElement 恒为空），真实键入无法模拟，
     故用脚本改值 + 派发真实 keydown，提交路径与人工键入完全一致 */
  await s.js(`
    const el = document.getElementById('dFrom');
    el.value = '2026-11-01'; el.dispatchEvent(new Event('input', {bubbles:true}));
    el.dispatchEvent(new KeyboardEvent('keydown', {key:'Enter', bubbles:true}));
    return true;`);
  await sleep(350);
  const r1 = await s.js(`return { from: F.from, txt: document.getElementById('dFrom').value, err: document.getElementById('dFrom').classList.contains('err') };`);
  chk('手输开始日期生效且不跳回 2025', r1.from === '2026-11-01' && r1.txt === '2026-11-01' && !r1.err, JSON.stringify(r1));

  /* 2) 手输结束日期（斜杠格式）+ 走失焦路径 */
  await s.js(`
    const el = document.getElementById('dTo');
    el.value = '2026/11/28'; el.dispatchEvent(new Event('input', {bubbles:true}));
    el.dispatchEvent(new Event('blur'));
    return true;`);
  await sleep(350);
  const r2 = await s.js(`return { to: F.to, txt: document.getElementById('dTo').value, days: F.days, eff: F.effDays, max: F.max };`);
  chk('手输结束日期（斜杠格式）生效并被规范化', r2.to === '2026-11-28' && r2.txt === '2026-11-28' && r2.days === 28 && r2.eff === 28, JSON.stringify(r2));

  const before = await s.js(`return { n: F.roll.n, gmv: F.roll.gmv, shop: F.shop.length, prevN: F.prevSessions.length,
      prevFrom: F.prevFrom, prevTo: F.prevTo, prevDays: dU.diff(F.prevFrom, F.prevTo),
      tsum: tgt.sum(F.from, F.to).sum, tdays: tgt.sum(F.from, F.to).days,
      dayTarget: D.targets['2026-11-14'] ? D.targets['2026-11-14'].reduce((a, b) => a + b, 0) : null,
      dayGmv: D.sessions.filter(s => s.d === '2026-11-14').reduce((t, s) => t + (s.gmv || 0), 0),
      dayN: D.sessions.filter(s => s.d === '2026-11-14').length };`);

  /* 3) 排除 11-14 */
  await s.js(`
    const el = document.getElementById('exIn');
    el.value = '11-14'; el.dispatchEvent(new Event('input', {bubbles:true}));
    document.getElementById('exAdd').click();
    return true;`);
  await sleep(400);
  const r3 = await s.js(`return { ex: F.ex, exDays: F.exDays, eff: F.effDays, days: F.days,
      n: F.roll.n, gmv: F.roll.gmv, shop: F.shop.length, prevN: F.prevSessions.length,
      prevDays: dU.diff(F.prevFrom, F.prevTo),
      prevHasEx: F.prevSessions.some(s => F.exPrev.includes(s.d)),
      tsum: tgt.sum(F.from, F.to).sum, tdays: tgt.sum(F.from, F.to).days,
      exPrev: F.exPrev, chips: document.querySelectorAll('#exChips .exchip').length,
      ddTime: document.querySelector('#ddTime .vl').textContent,
      meta: document.getElementById('fbarMeta').textContent, url: location.search };`);
  chk('排除日期写入 F.ex', JSON.stringify(r3.ex) === '["2026-11-14"]', JSON.stringify(r3.ex));
  chk('有效天数 28→27', r3.eff === 27 && r3.days === 28, `eff=${r3.eff} days=${r3.days}`);
  chk('店铺日汇总同步少一天', r3.shop === before.shop - 1, `${before.shop}→${r3.shop}`);
  chk('场次汇总确实变小', r3.n === before.n - before.dayN, `${before.n}→${r3.n}（当日 ${before.dayN} 场）`);
  chk('GMV 减少额 = 11-14 当日 GMV', Math.abs((before.gmv - r3.gmv) - before.dayGmv) < 0.01,
    `差 ${(before.gmv - r3.gmv).toFixed(2)} vs 当日 ${before.dayGmv.toFixed(2)}`);
  chk('对比期日历跨度不变、按位置剔同一天', r2.days === before.prevDays && r3.exPrev.length === 1
    && r3.prevDays === before.prevDays && r3.prevHasEx === false,
    `prev ${before.prevFrom}~${before.prevTo}(${before.prevDays}d) exPrev=${JSON.stringify(r3.exPrev)}`);
  /* 目标分母也必须同步剔除，否则剔除日变成「有目标无成交」，达成率被压低 */
  chk('目标分母同步剔除该日', r3.tdays === before.tdays - 1
    && (before.dayTarget === null || Math.abs((before.tsum - r3.tsum) - before.dayTarget) < 0.01),
    `目标天 ${before.tdays}→${r3.tdays}，目标额差 ${(before.tsum - r3.tsum).toFixed(2)} vs 当日 ${before.dayTarget}`);
  chk('chips 显示 1 个剔除日', r3.chips === 1, String(r3.chips));
  chk('时间按钮标注剔除天数', /剔1天/.test(r3.ddTime), r3.ddTime);
  chk('URL 带 x 参数', /x=2026-11-14/.test(r3.url), r3.url);
  console.log('排除后', JSON.stringify(r3));

  await s.js(`document.getElementById('ddTime').querySelector('.dd-btn').click(); return true;`);
  await sleep(250);
  await s.shot(`${SHOT}/panel-exclude.png`);

  /* 4) 非法输入：只标红，不回退 */
  const keepFrom = await s.js(`return F.from;`);
  await s.js(`
    const el = document.getElementById('dFrom');
    el.focus(); el.value = '2026-13-45'; el.dispatchEvent(new Event('input', {bubbles:true}));
    el.dispatchEvent(new Event('blur')); return true;`);
  await sleep(250);
  const r4 = await s.js(`return { from: F.from, err: document.getElementById('dFrom').classList.contains('err'),
      title: document.getElementById('dFrom').title };`);
  chk('非法日期不被接受且标红', r4.from === keepFrom && r4.err, JSON.stringify(r4));

  /* 5) 超范围：钳到边界并说明，不静默跳年 */
  await s.js(`
    const el = document.getElementById('dFrom');
    el.focus(); el.value = '2024-05-01'; el.dispatchEvent(new Event('input', {bubbles:true}));
    el.dispatchEvent(new Event('blur')); return true;`);
  await sleep(250);
  const r5 = await s.js(`return { from: F.from, min: F.min, title: document.getElementById('dFrom').title, txt: document.getElementById('dFrom').value };`);
  chk('低于数据起点时钳到 min 并给出说明', r5.from === r5.min && /超出数据范围/.test(r5.title), JSON.stringify(r5));

  /* 6) 点 chips 取消剔除 */
  await s.js(`
    const el = document.getElementById('exChips').querySelector('.exchip');
    if (el) el.click(); return true;`);
  await sleep(300);
  const r6 = await s.js(`return { exDays: F.exDays, eff: F.effDays, chips: document.querySelectorAll('#exChips .exchip').length };`);
  chk('点 chip 可取消剔除', r6.exDays === 0 && r6.chips === 0, JSON.stringify(r6));

  /* 7) 区间文本：11-01~11-05 展开 */
  await s.js(`
    const el = document.getElementById('exIn');
    el.value = '11-01~11-05'; el.dispatchEvent(new Event('input', {bubbles:true}));
    document.getElementById('exAdd').click(); return true;`);
  await sleep(350);
  const r7 = await s.js(`return { ex: F.ex, exDays: F.exDays, eff: F.effDays };`);
  chk('区间文本展开为 5 天', r7.exDays === 5, JSON.stringify(r7));

  /* 8) 换区间后排除日落到区间外：不参与计算，但必须显式提示，并能一键清空 */
  await s.js(`
    const el = document.getElementById('dFrom');
    el.value = '2026-11-20'; el.dispatchEvent(new Event('input', {bubbles:true}));
    el.dispatchEvent(new KeyboardEvent('keydown', {key:'Enter', bubbles:true}));
    return true;`);
  await sleep(350);
  const r8 = await s.js(`return { exDays: F.exDays, txt: document.getElementById('exChips').textContent,
      hasClear: !!document.getElementById('exClear') };`);
  chk('区间外的排除日显式提示且不计入', r8.exDays === 0 && /另 5 天/.test(r8.txt) && r8.hasClear, JSON.stringify(r8));
  await s.js(`document.getElementById('exClear').click(); return true;`);
  await sleep(300);
  const r9 = await s.js(`return { ex: F.ex, txt: document.getElementById('exChips').textContent };`);
  chk('清空按钮生效', r9.ex.length === 0 && /未剔除/.test(r9.txt), JSON.stringify(r9));

  /* 9) 其余三页无 JS 报错 */
  for (const p of ['shift.html', 'anchor.html', 'quality.html']) {
    await s.send('Page.navigate', { url: `${BASE}/${p}?f=2026-11-01&t=2026-11-28&x=2026-11-14` });
    let st = null;
    for (let i = 0; i < 60; i++) {
      st = await s.js(`return (typeof F !== 'undefined' && F.roll) ? { n: F.roll.n, exDays: F.exDays, eff: F.effDays, days: F.days, len: document.getElementById('exChips') ? document.querySelectorAll('#exChips .exchip').length : -1 } : null;`).catch(() => null);
      if (st) break;
      await sleep(200);
    }
    chk(`${p} 载入且排除生效`, st && st.exDays === 1 && st.eff === 27, JSON.stringify(st));
  }

  console.log('\n' + [...ok, ...bad].join('\n'));
  console.log(`\n合计 ${ok.length} 通过 / ${bad.length} 失败`);
  ws.close();
} finally {
  proc.kill();
}
process.exit(bad.length ? 1 : 0);
