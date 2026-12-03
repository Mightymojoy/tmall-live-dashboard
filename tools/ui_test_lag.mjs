/* 时间口径验证：① 数据生成时间必须是北京时间（不能是 CI 的 UTC）
   ② 预设区间只写键名进 URL，书签不会把「某天看到的 30 天」钉死
   ③ 打开写死日期的旧链接时，必须明确提示并给一键跳最新 */
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';

const BASE = process.argv[2] || 'http://127.0.0.1:8765';
const CHROME = 'C:/Users/QwQ/AppData/Local/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-win64/chrome-headless-shell.exe';
const PORT = 9895;
const sleep = ms => new Promise(r => setTimeout(r, ms));

const ch = spawn(CHROME, [`--remote-debugging-port=${PORT}`, '--headless=new', '--disable-gpu',
  '--hide-scrollbars', '--window-size=1440,1100',
  '--user-data-dir=' + process.env.TEMP + '/cdp-lag-' + Date.now(), 'about:blank'], { stdio: 'ignore' });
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
  if (ok) { pass++; console.log('  ✅ ' + name); }
  else { fail++; console.log('  ❌ ' + name + (detail ? '  ← ' + detail : '')); }
};

const open = async q => {
  await send('Page.navigate', { url: BASE + '/index.html' + q });
  for (let i = 0; i < 140; i++) { const ok = await js(`return typeof F!=='undefined'&&!!F.roll;`).catch(() => false); if (ok) break; await sleep(250); }
  await sleep(700);
  return js(`return {
    search: location.search,
    from: F.from, to: F.to, max: F.max, min: F.min, days: F.days, preset: F.preset,
    lag: F.lagFrom ? (F.lagFrom.from + '~' + F.lagFrom.to) : null,
    lagShown: !document.getElementById('fbLag').hidden,
    lagText: (document.getElementById('fbLag').innerText || '').replace(/\\n/g, ' ').trim(),
    gen: D.meta.generated, now: new Date().toString().slice(0, 24),
    n: F.roll.n
  };`);
};

console.log('\n【1 无参数打开】默认区间必须跟着数据最新一天');
let r = await open('');
console.log('  实际:', JSON.stringify({ search: r.search, from: r.from, to: r.to, max: r.max, preset: r.preset }));
chk('默认区间右端 = 数据截止日', r.to === r.max, `${r.to} vs ${r.max}`);
chk('URL 写的是预设键 p=30，不是写死日期', r.search.includes('p=30') && !/[?&]f=/.test(r.search), r.search);
chk('无参数打开不显示旧区间提示', r.lagShown === false, r.lagText);

console.log('\n【2 带 p=30 打开】与无参数一致，且不提示');
r = await open('?p=30');
chk('p=30 解析为同一区间', r.to === r.max && r.days === 30, `${r.from}~${r.to} days=${r.days}`);
chk('p=30 不触发旧区间提示', r.lagShown === false, r.lagText);

console.log('\n【3 带旧的真实案例 f=2026-10-04&t=2026-11-02】必须锁定区间但明确提示');
r = await open('?f=2026-10-04&t=2026-11-02');
console.log('  实际:', JSON.stringify({ from: r.from, to: r.to, max: r.max, lag: r.lag, lagShown: r.lagShown, text: r.lagText }));
chk('区间按链接锁定 10-04~11-02（分享口径不被擅自改）',
  r.from === '2026-10-04' && r.to === '2026-11-02', `${r.from}~${r.to}`);
chk('默认区间提示条出现', r.lagShown === true);
chk('提示条写明当前区间与数据截止', r.lagText.includes('2026-10-04 ~ 2026-11-02') && r.lagText.includes(r.max), r.lagText);
chk('提示条给出一键跳到最新', r.lagText.includes('跳到最新 30 天'), r.lagText);

console.log('\n【4 点「跳到最新 30 天」】');
const jump = await js(`const b=document.getElementById('lagJump'); if(!b) return false; b.click(); return true;`);
await sleep(800);
r = await js(`return { from:F.from, to:F.to, days:F.days, max:F.max, search:location.search, lagShown:!document.getElementById('fbLag').hidden, preset:F.preset };`);
chk('点击后落到最新 30 天', jump && r.to === r.max && r.days === 30, JSON.stringify(r));
chk('点击后 URL 变为 p=30', r.search.includes('p=30') && !/[?&]f=/.test(r.search), r.search);
chk('点击后提示条收起', r.lagShown === false);

console.log('\n【5 用户主动改回旧区间】不应再提示「来自保存链接」');
await js(`setRange('2026-10-04','2026-11-02','custom'); return 1;`);
await sleep(700);
r = await js(`return { from:F.from, to:F.to, search:location.search, lagShown:!document.getElementById('fbLag').hidden, preset:F.preset };`);
chk('主动选自定义区间后写 f/t', /[?&]f=2026-10-04/.test(r.search) && /[?&]t=2026-11-02/.test(r.search), r.search);
chk('主动改区间不再显示「来自链接」提示', r.lagShown === false);

console.log('\n【6 带剔除日期打开】必须连区间一起写死，否则剔除位置会漂');
r = await open('?f=2026-11-01&t=2026-11-28&x=2026-11-14');
chk('带 x= 时 URL 仍写 f/t（不降级为 p=）', /[?&]f=/.test(r.search) && /[?&]x=/.test(r.search) && !/[?&]p=/.test(r.search), r.search);
chk('带 x= 时剔除仍生效', r.days === 28, `days=${r.days}`);

console.log('\n【7 数据生成时间的时区】');
const py = readFileSync(new URL('../build_data.py', import.meta.url), 'utf8');
chk('build_data.py 不再用裸 datetime.now()（CI 上是 UTC，会少 8 小时）',
  !/datetime\.datetime\.now\(\)/.test(py), '仍存在裸 now()');
chk('build_data.py 用固定 +8 时区写入 generated',
  /datetime\.datetime\.now\(CN_TZ\)/.test(py), '未找到 now(CN_TZ)');
chk('build_data.py 定义了 CN_TZ = UTC+8',
  /CN_TZ\s*=\s*datetime\.timezone\(datetime\.timedelta\(hours=8\)\)/.test(py), '未定义 CN_TZ');
const meta = JSON.parse(readFileSync(new URL('../data.json', import.meta.url), 'utf8')).meta;
console.log('  当前 data.json generated =', meta.generated, '（下一次同步后应为北京时间）');

console.log('\n【8 四页均可正常载入】');
for (const p of ['index.html', 'shift.html', 'anchor.html', 'quality.html']) {
  await send('Page.navigate', { url: `${BASE}/${p}?f=2026-10-04&t=2026-11-02` });
  let ready = false;
  for (let i = 0; i < 140; i++) { ready = await js(`return typeof F!=='undefined'&&!!F.roll;`).catch(() => false); if (ready) break; await sleep(250); }
  await sleep(500);
  const st = await js(`return { n:F.roll.n, nan:(document.body.innerText.match(/NaN/g)||[]).length,
    lagShown: document.getElementById('fbLag') ? !document.getElementById('fbLag').hidden : null,
    lagBar: document.getElementById('fbLag') ? (document.getElementById('fbLag').innerText||'').replace(/\\n/g,' ').trim().slice(0,60) : null };`);
  chk(`${p} 载入正常且旧区间提示生效`, ready && st.n > 0 && st.nan === 0 && st.lagShown === true, JSON.stringify(st));
}
chk('全程 0 个 JS 异常', errs.length === 0, JSON.stringify(errs.slice(0, 2)));

console.log(`\n===== ${pass} 通过 / ${fail} 失败 =====`);
ws.close(); ch.kill();
process.exit(fail ? 1 : 0);
