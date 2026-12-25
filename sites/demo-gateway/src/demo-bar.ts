/**
 * Self-contained, zero-dependency browser overlay script served at `GET /demo/bar.js`.
 *
 * Mounts inside a Shadow DOM root so styles never collide with Studio.
 * Follows anti-slop copy rules: plain direct text, zero em-dashes, honest
 * simulation badge, EN and RU localization based on `navigator.language`.
 */

export interface DemoBarOptions {
  analyticsEndpoint?: string;
  installBaseUrl?: string;
}

export function renderDemoBarScript(options: DemoBarOptions = {}): string {
  const analyticsEndpoint = options.analyticsEndpoint ?? '/api/events';
  const installBaseUrl = (options.installBaseUrl ?? 'https://kblabs.ru').replace(/\/+$/, '');
  const configJson = JSON.stringify({ analyticsEndpoint, installBaseUrl });

  return `(() => {
  'use strict';
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  if (document.getElementById('kb-demo-bar-host')) return;

  const CFG = ${configJson};
  const VALID_CASES = ['plugin-builder', 'scoped-pat', 'gateway-app', 'release-gate'];
  const IS_RU = /^ru\\b/i.test(navigator.language || '');
  const INSTALL_URL = CFG.installBaseUrl + (IS_RU ? '/ru/install' : '/en/install');
  const PROJECT_ID = 'prj_demo_kb_labs';

  const COPY = IS_RU ? {
    badge: 'Симуляция · запуск локально за 2 мин через kb-create',
    reset: 'Сбросить',
    install: 'Установить',
    open: 'Открыть сценарии',
    close: 'Свернуть',
    tabs: {
      'plugin-builder': 'Плагин',
      'scoped-pat': 'PAT-скоупы',
      'gateway-app': 'Gateway',
      'release-gate': 'Релиз-гейт',
    },
    pluginDraft: 'Создать черновик kb.plugin/3',
    pluginApprove: 'Подтвердить права',
    patCreate: 'Создать токен (mind + review)',
    patAllow: 'Вызов review (200)',
    patDeny: 'Вызов deploy (403)',
    appCreate: 'Создать APP_ID',
    swapLlm: 'Переключить LLM (openai / anthropic)',
    swapVec: 'Переключить Vector (sqlite / qdrant)',
    releaseStart: 'Запустить dry-run',
    releaseApprove: 'Подтвердить',
    releaseReject: 'Отклонить',
    empty: 'Нажмите кнопку действия, чтобы увидеть ответ симулированного шлюза.',
  } : {
    badge: 'Simulated · run locally in 2 min with kb-create',
    reset: 'Reset',
    install: 'Install',
    open: 'Demo controls',
    close: 'Collapse',
    tabs: {
      'plugin-builder': 'Plugin',
      'scoped-pat': 'Scoped PAT',
      'gateway-app': 'Gateway',
      'release-gate': 'Release gate',
    },
    pluginDraft: 'Draft kb.plugin/3',
    pluginApprove: 'Approve permissions',
    patCreate: 'Create token (mind + review)',
    patAllow: 'Run review call (200)',
    patDeny: 'Run deploy call (403)',
    appCreate: 'Create APP_ID',
    swapLlm: 'Swap LLM (openai / anthropic)',
    swapVec: 'Swap Vector (sqlite / qdrant)',
    releaseStart: 'Start dry-run',
    releaseApprove: 'Approve',
    releaseReject: 'Reject',
    empty: 'Click an action to call the simulated gateway endpoints.',
  };

  function resolveCase() {
    try {
      const param = new URLSearchParams(window.location.search).get('case');
      return VALID_CASES.indexOf(param) >= 0 ? param : 'plugin-builder';
    } catch {
      return 'plugin-builder';
    }
  }

  function track(eventType, tags) {
    try {
      fetch(CFG.analyticsEndpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          events: [{ type: eventType, tags: Object.assign({ location: 'demo_bar' }, tags || {}) }],
        }),
        keepalive: true,
      }).catch(() => {});
    } catch {}
  }

  let activeCase = resolveCase();
  let drawerOpen = false;
  let state = {
    lastTokenId: null,
    lastRunId: null,
    llmProvider: 'openai',
    vectorProvider: 'sqlite',
    output: COPY.empty,
  };

  async function api(url, opts) {
    const res = await fetch(url, Object.assign({
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
    }, opts || {}));
    let json = null;
    try { json = await res.json(); } catch {}
    return { ok: res.ok, status: res.status, json };
  }

  function setOutput(label, payload) {
    state.output = label + '\\n' + (typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2));
    render();
  }

  const host = document.createElement('div');
  host.id = 'kb-demo-bar-host';
  host.setAttribute('data-kb-demo-simulated', 'true');
  const shadow = host.attachShadow({ mode: 'open' });

  const style = document.createElement('style');
  style.textContent = [
    ':host { position: fixed; top: 0; left: 0; right: 0; z-index: 2147483000; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; font-size: 12px; color: #f4f4f5; }',
    '.bar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 6px 12px; background: #18181b; border-bottom: 1px solid #27272a; box-shadow: 0 2px 8px rgba(0,0,0,0.28); }',
    '.badge { display: inline-flex; align-items: center; gap: 6px; padding: 3px 8px; border-radius: 999px; background: #27272a; color: #fbbf24; font-weight: 600; white-space: nowrap; }',
    '.dot { width: 6px; height: 6px; border-radius: 50%; background: #fbbf24; }',
    '.tabs { display: flex; align-items: center; gap: 4px; flex: 1; min-width: 240px; }',
    'button, a.cta { font: inherit; cursor: pointer; border-radius: 6px; border: 1px solid #3f3f46; background: #27272a; color: #f4f4f5; padding: 4px 10px; text-decoration: none; white-space: nowrap; }',
    'button:hover, a.cta:hover { background: #3f3f46; }',
    'button.active { background: #e4e4e7; color: #09090b; border-color: #e4e4e7; font-weight: 600; }',
    'a.cta { background: #f4f4f5; color: #09090b; border-color: #f4f4f5; font-weight: 600; }',
    '.drawer { background: #09090b; border-bottom: 1px solid #27272a; padding: 10px 12px; display: none; gap: 10px; flex-direction: column; }',
    '.drawer.open { display: flex; }',
    '.actions { display: flex; flex-wrap: wrap; gap: 6px; }',
    'pre { margin: 0; padding: 8px 10px; border-radius: 6px; background: #18181b; border: 1px solid #27272a; color: #d4d4d8; max-height: 180px; overflow: auto; font-size: 11px; line-height: 1.45; white-space: pre-wrap; word-break: break-word; }',
  ].join('\\n');
  shadow.appendChild(style);

  const root = document.createElement('div');
  shadow.appendChild(root);

  function selectCase(nextCase, pushUrl) {
    if (VALID_CASES.indexOf(nextCase) < 0) nextCase = 'plugin-builder';
    activeCase = nextCase;
    drawerOpen = true;
    if (pushUrl) {
      try {
        const u = new URL(window.location.href);
        u.searchParams.set('case', nextCase);
        window.history.replaceState(null, '', u.toString());
      } catch {}
    }
    track('demo_case_selected', { action: nextCase });
    render();
  }

  function makeBtn(label, onClick, isActive) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = label;
    if (isActive) btn.className = 'active';
    btn.addEventListener('click', onClick);
    return btn;
  }

  function buildCaseActions() {
    const list = [];
    if (activeCase === 'plugin-builder') {
      list.push(makeBtn(COPY.pluginDraft, async () => {
        const r = await api('/demo/cases/plugin-builder/draft', {
          method: 'POST',
          body: JSON.stringify({ prompt: 'Build Jira/Release Summary plugin' }),
        });
        track('demo_step_completed', { action: 'plugin_draft' });
        setOutput('POST /demo/cases/plugin-builder/draft (' + r.status + ')', r.json);
      }));
      list.push(makeBtn(COPY.pluginApprove, async () => {
        const r = await api('/demo/cases/plugin-builder/approve', { method: 'POST', body: '{}' });
        track('demo_approve_clicked', { action: 'plugin_builder' });
        setOutput('POST /demo/cases/plugin-builder/approve (' + r.status + ')', r.json);
      }));
    } else if (activeCase === 'scoped-pat') {
      list.push(makeBtn(COPY.patCreate, async () => {
        const r = await api('/auth/tokens', {
          method: 'POST',
          body: JSON.stringify({
            name: 'demo-agent-pat',
            allowedProjectIds: [PROJECT_ID],
            allowedPermissions: ['@kb-labs/mind', '@kb-labs/review'],
          }),
        });
        if (r.ok && r.json && r.json.tokenRecord) {
          state.lastTokenId = r.json.tokenRecord.id;
        }
        track('demo_step_completed', { action: 'pat_create' });
        setOutput('POST /auth/tokens (' + r.status + ')', r.json);
      }));
      list.push(makeBtn(COPY.patAllow, async () => {
        const r = await api('/demo/cases/scoped-pat/invoke', {
          method: 'POST',
          body: JSON.stringify({ tokenId: state.lastTokenId, permission: '@kb-labs/review', action: 'review.run' }),
        });
        track('demo_step_completed', { action: 'pat_allow' });
        setOutput('Scoped review call (' + r.status + ')', r.json);
      }));
      list.push(makeBtn(COPY.patDeny, async () => {
        const r = await api('/demo/cases/scoped-pat/invoke', {
          method: 'POST',
          body: JSON.stringify({ tokenId: state.lastTokenId, permission: 'plugins:deploy', action: 'plugins.deploy' }),
        });
        track('demo_step_completed', { action: 'pat_deny' });
        setOutput('Scoped deploy call (' + r.status + ')', r.json);
      }));
    } else if (activeCase === 'gateway-app') {
      list.push(makeBtn(COPY.appCreate, async () => {
        const r = await api('/auth/apps', {
          method: 'POST',
          body: JSON.stringify({
            name: 'demo-gateway-app',
            projectId: PROJECT_ID,
            permissions: { platform: { llm: true, vectorStore: true, analytics: true } },
          }),
        });
        track('demo_step_completed', { action: 'app_create' });
        setOutput('POST /auth/apps (' + r.status + ')', r.json);
      }));
      list.push(makeBtn(COPY.swapLlm, async () => {
        const next = state.llmProvider === 'openai' ? 'anthropic' : 'openai';
        const r = await api('/api/v1/admin/platform/config', {
          method: 'POST',
          body: JSON.stringify({ slot: 'llm', provider: next }),
        });
        if (r.ok) state.llmProvider = next;
        track('demo_step_completed', { action: 'swap_llm_' + next });
        setOutput('POST /api/v1/admin/platform/config (' + r.status + ')', r.json);
      }));
      list.push(makeBtn(COPY.swapVec, async () => {
        const next = state.vectorProvider === 'sqlite' ? 'qdrant' : 'sqlite';
        const r = await api('/api/v1/admin/platform/config', {
          method: 'POST',
          body: JSON.stringify({ slot: 'vectorStore', provider: next }),
        });
        if (r.ok) state.vectorProvider = next;
        track('demo_step_completed', { action: 'swap_vector_' + next });
        setOutput('POST /api/v1/admin/platform/config (' + r.status + ')', r.json);
      }));
    } else if (activeCase === 'release-gate') {
      list.push(makeBtn(COPY.releaseStart, async () => {
        const r = await api('/api/v1/projects/' + PROJECT_ID + '/workflow/runs', {
          method: 'POST',
          body: JSON.stringify({ targetBranch: 'main', version: '0.4.0' }),
        });
        if (r.ok && r.json && r.json.data && r.json.data.run) {
          state.lastRunId = r.json.data.run.id;
        }
        track('demo_step_completed', { action: 'release_start' });
        setOutput('POST /workflow/runs (' + r.status + ')', r.json);
      }));
      list.push(makeBtn(COPY.releaseApprove, async () => {
        const runId = state.lastRunId || 'missing';
        const r = await api('/api/v1/projects/' + PROJECT_ID + '/workflow/runs/' + encodeURIComponent(runId) + '/approvals/resolve', {
          method: 'POST',
          body: JSON.stringify({ action: 'approve' }),
        });
        track('demo_approve_clicked', { action: 'release_gate_approve' });
        setOutput('Approve run (' + r.status + ')', r.json);
      }));
      list.push(makeBtn(COPY.releaseReject, async () => {
        const runId = state.lastRunId || 'missing';
        const r = await api('/api/v1/projects/' + PROJECT_ID + '/workflow/runs/' + encodeURIComponent(runId) + '/approvals/resolve', {
          method: 'POST',
          body: JSON.stringify({ action: 'reject' }),
        });
        track('demo_step_completed', { action: 'release_gate_reject' });
        setOutput('Reject run (' + r.status + ')', r.json);
      }));
    }
    return list;
  }

  function render() {
    root.textContent = '';

    const bar = document.createElement('div');
    bar.className = 'bar';

    const badge = document.createElement('span');
    badge.className = 'badge';
    const dot = document.createElement('span');
    dot.className = 'dot';
    badge.appendChild(dot);
    badge.appendChild(document.createTextNode(COPY.badge));
    bar.appendChild(badge);

    const tabs = document.createElement('div');
    tabs.className = 'tabs';
    for (const key of VALID_CASES) {
      tabs.appendChild(makeBtn(COPY.tabs[key], () => selectCase(key, true), activeCase === key));
    }
    bar.appendChild(tabs);

    bar.appendChild(makeBtn(drawerOpen ? COPY.close : COPY.open, () => {
      drawerOpen = !drawerOpen;
      render();
    }));

    bar.appendChild(makeBtn(COPY.reset, async () => {
      const r = await api('/demo/reset', { method: 'POST', body: '{}' });
      state.lastTokenId = null;
      state.lastRunId = null;
      state.llmProvider = 'openai';
      state.vectorProvider = 'sqlite';
      setOutput('POST /demo/reset (' + r.status + ')', r.json);
    }));

    const install = document.createElement('a');
    install.className = 'cta';
    install.href = INSTALL_URL;
    install.target = '_blank';
    install.rel = 'noopener noreferrer';
    install.textContent = COPY.install;
    install.addEventListener('click', () => {
      track('demo_install_cta_clicked', { action: activeCase });
    });
    bar.appendChild(install);

    root.appendChild(bar);

    const drawer = document.createElement('div');
    drawer.className = 'drawer' + (drawerOpen ? ' open' : '');
    const actions = document.createElement('div');
    actions.className = 'actions';
    for (const btn of buildCaseActions()) actions.appendChild(btn);
    drawer.appendChild(actions);

    const pre = document.createElement('pre');
    pre.textContent = state.output;
    drawer.appendChild(pre);
    root.appendChild(drawer);
  }

  function mount() {
    if (!document.body) return;
    document.body.appendChild(host);
    render();
    track('demo_case_selected', { action: activeCase });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mount, { once: true });
  } else {
    mount();
  }
})();
`;
}
