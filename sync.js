/* 天猫直播看板 · 飞书数据同步入口
 *
 * 点「更新数据」→ 用 GitHub 令牌触发 Actions 工作流 → 云端拉飞书、重算、提交
 * → 页面轮询 sync_meta.json 直到真实变化，再带版本号重载。
 *
 * 为什么不在浏览器直连飞书：App Secret 不能下发到前端，否则拿到页面的人都能读
 * 全店经营数据。密钥只存在于仓库 Secrets，这里只触发一个工作流。
 *
 * 令牌来源：mightymojoy.github.io 同一源下的看板共享 localStorage，
 * 抖音店铺/主播看板配过的话这里自动沿用，不必重配。
 */
(function () {
  'use strict';

  var CFG = {
    owner: 'Mightymojoy',
    repo: 'tmall-live-dashboard',
    workflow: 'sync-feishu.yml',
    ref: 'main',
    api: 'https://api.github.com'
  };
  var TOKEN_KEYS = [
    'ito_tmall_dashboard_gh_token',
    'ito_douyin_dashboard_gh_token',
    'ito_live_dashboard_gh_token'
  ];
  var TOKEN_KEY = TOKEN_KEYS[0];
  var POLL_MS = 6000;
  var MAX_WAIT = 6 * 60 * 1000;
  var busy = false;

  function $(id) { return document.getElementById(id); }

  function syncToken() {
    for (var i = 0; i < TOKEN_KEYS.length; i++) {
      var v = '';
      try { v = (localStorage.getItem(TOKEN_KEYS[i]) || '').trim(); } catch (e) { v = ''; }
      if (v) return v;
    }
    return '';
  }

  function ghRequest(path, options) {
    options = options || {};
    var headers = {
      'Accept': 'application/vnd.github+json',
      'Authorization': 'Bearer ' + syncToken()
    };
    if (options.body) headers['Content-Type'] = 'application/json';
    return fetch(CFG.api + path, {
      method: options.method || 'GET',
      headers: headers,
      body: options.body || undefined
    }).then(function (res) {
      if (res.status === 204) return null;
      if (!res.ok) {
        return res.text().then(function (t) {
          var err = new Error('GitHub 返回 ' + res.status + (t ? '：' + t.slice(0, 120) : ''));
          err.status = res.status;
          throw err;
        });
      }
      return res.json();
    });
  }

  /* ---------------- 提示 -------------------------------- */
  function toast(msg, kind, ms) {
    var el = $('syncToast');
    if (!el) return;
    el.textContent = msg;
    el.className = 'sync-toast on ' + (kind || '');
    clearTimeout(el._t);
    el._t = setTimeout(function () { el.className = 'sync-toast'; }, ms || 6000);
  }

  function setState(kind, text) {
    var btn = $('syncBtn');
    if (!btn) return;
    btn.className = 'sync-btn' + (kind ? ' ' + kind : '');
    btn.disabled = kind === 'busy';
    var t = btn.querySelector('.sync-t');
    if (t) t.textContent = text || '更新数据';
  }

  /* ---------------- 令牌面板 ---------------------------- */
  function openPanel(msg) {
    var p = $('syncPanel');
    if (!p) return;
    p.classList.add('on');
    var st = $('syncPanelMsg');
    if (st) st.textContent = msg || '填写一次即可，之后存在本机浏览器里，不会再问。';
    var inp = $('syncTokenInput');
    if (inp) { inp.value = syncToken(); inp.focus(); }
  }

  function closePanel() {
    var p = $('syncPanel');
    if (p) p.classList.remove('on');
  }

  function saveToken() {
    var inp = $('syncTokenInput');
    var v = (inp && inp.value || '').trim();
    if (!v) { toast('令牌不能为空', 'err'); return; }
    if (v.indexOf('github_pat_') !== 0 && v.indexOf('ghp_') !== 0) {
      toast('令牌格式不对：应以 github_pat_ 或 ghp_ 开头', 'err', 9000);
      return;
    }
    try { localStorage.setItem(TOKEN_KEY, v); } catch (e) {}
    closePanel();
    toast('令牌已保存，开始同步', 'ok');
    startSync();
  }

  function clearToken() {
    try {
      for (var i = 0; i < TOKEN_KEYS.length; i++) localStorage.removeItem(TOKEN_KEYS[i]);
    } catch (e) {}
    toast('已清除本机令牌');
    openPanel('令牌已清除，请重新填写。');
  }

  /* ---------------- 主流程 ------------------------------ */
  function fetchMeta() {
    return fetch('sync_meta.json?t=' + Date.now(), { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .catch(function () { return null; });
  }

  function waitForRun(startedAt) {
    return new Promise(function (resolve, reject) {
      var deadline = Date.now() + MAX_WAIT;
      function tick() {
        if (Date.now() > deadline) {
          reject(new Error('等待超时，请到 GitHub Actions 查看执行结果'));
          return;
        }
        ghRequest('/repos/' + CFG.owner + '/' + CFG.repo + '/actions/workflows/' +
          CFG.workflow + '/runs?per_page=5')
          .then(function (data) {
            var runs = (data && data.workflow_runs) || [];
            var run = runs.filter(function (r) {
              return new Date(r.created_at).getTime() >= startedAt - 120000;
            })[0];
            if (run && run.status === 'completed') { resolve(run); return; }
            if (run) setState('busy', run.status === 'queued' ? '排队中…' : '同步中…');
            setTimeout(tick, POLL_MS);
          })
          .catch(function (err) {
            if (err.status === 401 || err.status === 403) { reject(err); return; }
            setTimeout(tick, POLL_MS * 1.6);
          });
      }
      tick();
    });
  }

  function waitForFreshMeta(before) {
    var old = before && before.syncedAt;
    return new Promise(function (resolve) {
      var deadline = Date.now() + MAX_WAIT;
      function tick() {
        fetchMeta().then(function (m) {
          if (m && m.syncedAt && m.syncedAt !== old) { resolve(m); return; }
          if (Date.now() > deadline) { resolve(null); return; }
          setTimeout(tick, 8000);
        });
      }
      tick();
    });
  }

  function reloadFresh() {
    var u = new URL(location.href);
    u.searchParams.set('_cb', Date.now());
    location.replace(u.toString());
  }

  function startSync() {
    if (busy) return;
    if (!syncToken()) {
      openPanel('第一次使用需要填一个 GitHub 令牌，只需一次。');
      return;
    }
    busy = true;
    setState('busy', '同步中…');
    toast('已触发云端同步，通常 1–2 分钟完成，期间可以继续看当前数据', 'info', 8000);
    var startedAt = Date.now();

    fetchMeta().then(function (before) {
      return ghRequest('/repos/' + CFG.owner + '/' + CFG.repo + '/actions/workflows/' +
        CFG.workflow + '/dispatches', {
        method: 'POST',
        body: JSON.stringify({ ref: CFG.ref })
      }).then(function () { return before; });
    }).then(function (before) {
      return waitForRun(startedAt).then(function (run) {
        if (run && run.conclusion && run.conclusion !== 'success') {
          throw new Error('工作流结束状态：' + run.conclusion + '（点右上角时间戳可查看最近一次成功的数据）');
        }
        setState('busy', '等待发布…');
        return waitForFreshMeta(before);
      });
    }).then(function (meta) {
      busy = false;
      if (!meta) {
        setState('', '更新数据');
        toast('云端已跑完，页面发布仍在进行，约 1 分钟后点右上角时间戳重新加载', 'info', 12000);
        return;
      }
      if (meta.status === 'fail') {
        setState('fail', '同步失败');
        toast('同步失败：' + (meta.error || '原因见 sync_meta.json') + '。可在 GitHub Actions 查看日志。', 'err', 14000);
        return;
      }
      setState('ok', '已更新');
      toast('同步完成，正在载入最新数据…', 'ok', 3500);
      setTimeout(reloadFresh, 900);
    }).catch(function (e) {
      busy = false;
      setState('fail', '重试');
      var msg = e && e.message ? e.message : String(e);
      if (e && e.status === 401) {
        msg = '令牌失效（401）：点「更新数据」重新填写 github_pat_ 开头的完整令牌。';
        try { localStorage.removeItem(TOKEN_KEY); } catch (err) {}
      } else if (e && e.status === 403) {
        msg = '令牌权限不足（403）：需要给这个仓库 Actions 的 Read and write 权限。';
      } else if (e && e.status === 404) {
        msg = '找不到工作流（404）：确认仓库里已有 .github/workflows/sync-feishu.yml，且令牌勾选了该仓库。';
      }
      toast(msg, 'err', 14000);
    });
  }

  /* ---------------- 注入 UI ----------------------------
   * 用事件委托挂在 document 上：app.js 的 mountShell() 重建 topbar 时按钮会被
   * 换掉，直接绑在元素上会丢事件。
   */
  function mount() {
    document.addEventListener('click', function (e) {
      var t = e.target;
      if (!t || !t.closest) return;
      if (t.closest('#syncBtn')) {
        if (busy) return;
        startSync();
      } else if (t.closest('#syncSave')) {
        saveToken();
      } else if (t.closest('#syncClear')) {
        clearToken();
      } else if (t.closest('#syncClose')) {
        closePanel();
      }
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') closePanel();
      if (e.key === 'Enter' && e.target && e.target.id === 'syncTokenInput') saveToken();
    });

    // 上次同步失败时，进页面就提示一次，不让人以为数据是新的
    fetchMeta().then(function (m) {
      if (!m || m.status !== 'fail') return;
      toast('上次同步失败：' + (m.error || '未知原因') + '（' + (m.syncedAt || '') + '）', 'err', 15000);
      setTimeout(function () { setState('fail', '同步失败'); }, 600);
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mount);
  } else {
    mount();
  }
})();
