(function () {
  const STORAGE_KEY = 'kb.native.servers.v1';
  const LAST_KEY = 'kb.native.lastServer';

  const host = window.__KB_HOST__;
  const platform = host?.platform || (navigator.userAgent.includes('iPhone') || navigator.userAgent.includes('iPad') ? 'ios' : 'macos');

  const platformBadge = document.getElementById('platform-badge');
  const shortcutHint = document.getElementById('shortcut-hint');
  const listEl = document.getElementById('server-list');
  const emptyHint = document.getElementById('empty-hint');
  const form = document.getElementById('add-server-form');
  const nameInput = document.getElementById('server-name');
  const urlInput = document.getElementById('server-url');
  const formError = document.getElementById('form-error');
  const probeAllBtn = document.getElementById('probe-all-btn');

  if (platformBadge) {
    platformBadge.textContent = platform === 'ios' ? 'iOS' : 'macOS';
  }
  if (shortcutHint && platform === 'ios') {
    shortcutHint.textContent = 'Switch servers anytime from Profile → Switch server…';
  }

  function normalizeServerUrl(raw) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) {
      return { ok: false, error: 'Enter a Studio server URL.' };
    }
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch {
      return { ok: false, error: 'URL must start with http:// or https://.' };
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, error: 'Only http:// and https:// URLs are supported.' };
    }
    if (parsed.username || parsed.password) {
      return { ok: false, error: 'Embedded credentials in server URLs are not allowed.' };
    }
    parsed.hash = '';
    const normalized = parsed.toString().replace(/\/+$/, '');
    return { ok: true, url: normalized };
  }

  function loadServers() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          return parsed;
        }
      }
    } catch {
      // Ignore corrupt storage and fall back to defaults.
    }
    return platform === 'ios'
      ? []
      : [{ id: 'local-default', name: 'Local Studio', url: 'http://localhost:3000' }];
  }

  function saveServers(servers) {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(servers));
  }

  const statuses = new Map();
  let servers = loadServers();

  function connect(url) {
    localStorage.setItem(LAST_KEY, url);
    window.location.assign(url);
  }

  async function probeServer(server) {
    const started = performance.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    try {
      await fetch(server.url + '/manifest.webmanifest', {
        method: 'GET',
        mode: 'no-cors',
        cache: 'no-store',
        signal: controller.signal,
      });
      const ms = Math.round(performance.now() - started);
      statuses.set(server.id, { state: 'online', label: `${ms} ms` });
    } catch {
      statuses.set(server.id, { state: 'offline', label: 'Offline' });
    } finally {
      clearTimeout(timer);
      render();
    }
  }

  function render() {
    listEl.innerHTML = '';
    emptyHint.hidden = servers.length > 0;

    for (const server of servers) {
      const status = statuses.get(server.id) || { state: 'unknown', label: '' };
      const li = document.createElement('li');
      li.className = 'server-row';

      const info = document.createElement('div');
      info.className = 'server-info';

      const nameLine = document.createElement('div');
      nameLine.className = 'server-name-line';

      const dot = document.createElement('span');
      dot.className = 'status-dot';
      dot.dataset.status = status.state;
      dot.setAttribute('aria-hidden', 'true');

      const name = document.createElement('span');
      name.className = 'server-name';
      name.textContent = server.name || server.url;

      nameLine.appendChild(dot);
      nameLine.appendChild(name);

      const urlLine = document.createElement('div');
      urlLine.className = 'server-url';
      urlLine.textContent = status.label ? `${server.url} · ${status.label}` : server.url;

      info.appendChild(nameLine);
      info.appendChild(urlLine);

      const actions = document.createElement('div');
      actions.className = 'server-actions';

      const connectBtn = document.createElement('button');
      connectBtn.type = 'button';
      connectBtn.className = 'btn btn-primary';
      connectBtn.textContent = 'Connect';
      connectBtn.addEventListener('click', () => connect(server.url));

      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'btn btn-danger';
      removeBtn.textContent = 'Remove';
      removeBtn.setAttribute('aria-label', `Remove ${server.name || server.url}`);
      removeBtn.addEventListener('click', () => {
        servers = servers.filter((entry) => entry.id !== server.id);
        saveServers(servers);
        render();
      });

      actions.appendChild(connectBtn);
      actions.appendChild(removeBtn);
      li.appendChild(info);
      li.appendChild(actions);
      listEl.appendChild(li);
    }
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    formError.hidden = true;

    const checked = normalizeServerUrl(urlInput.value);
    if (!checked.ok) {
      formError.textContent = checked.error;
      formError.hidden = false;
      return;
    }

    const existing = servers.find((entry) => entry.url === checked.url);
    if (existing) {
      connect(existing.url);
      return;
    }

    const next = {
      id: `${Date.now()}`,
      name: nameInput.value.trim() || new URL(checked.url).host,
      url: checked.url,
    };
    servers = [next, ...servers];
    saveServers(servers);
    nameInput.value = '';
    urlInput.value = '';
    render();
    connect(next.url);
  });

  probeAllBtn.addEventListener('click', () => {
    for (const server of servers) {
      void probeServer(server);
    }
  });

  // Expose minimal helper for tests and debugging.
  window.__KB_LAUNCHER__ = { normalizeServerUrl };

  render();
  for (const server of servers) {
    void probeServer(server);
  }
})();
