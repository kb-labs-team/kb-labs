(function () {
  const STORAGE_KEY = 'kb.native.servers.v1';
  const LAST_KEY = 'kb.native.lastServer';
  const LOCAL_STUDIO_URL = 'http://localhost:3000';
  const DEFAULT_INSTALL_COMMAND = 'curl -fsSL https://kblabs.ru/install.sh | sh';
  const LOCAL_PRESETS = [
    {
      id: 'ai-control-plane',
      title: 'Full AI Control Plane',
      summary: 'Studio, MCP hub, Workflows + agents, mind, review, commit, release',
      badge: 'Recommended',
    },
    {
      id: 'custom-plugins',
      title: 'Build Custom Plugins with AI',
      summary: 'Connect Claude/Cursor or built-in agent to generate plugins on demand',
    },
    {
      id: 'git-release',
      title: 'Safe Git, Review & Releases',
      summary: 'Local RAG, code review, commit plans, and approval-gated releases',
    },
    {
      id: 'team-gateway',
      title: 'Unified Gateway & Team Server (Secured)',
      summary: 'Login, scoped APP_ID tokens, and audit trail for a shared VPS or team',
    },
    {
      id: 'minimal',
      title: 'Minimal (CLI only) / Custom…',
      summary: 'CLI-only baseline or choose components, plugins, path, and port',
    },
  ];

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

  const localOnboarding = document.getElementById('local-onboarding');
  const localInstallerReady = document.getElementById('local-installer-ready');
  const localInstallerMissing = document.getElementById('local-installer-missing');
  const presetListEl = document.getElementById('preset-list');
  const startLocalBtn = document.getElementById('start-local-btn');
  const checkLocalBtn = document.getElementById('check-local-btn');
  const recheckInstallerBtn = document.getElementById('recheck-installer-btn');
  const installCommandInput = document.getElementById('install-command-input');
  const copyInstallCmdBtn = document.getElementById('copy-install-cmd-btn');
  const localOnboardingStatus = document.getElementById('local-onboarding-status');
  const localOnboardingError = document.getElementById('local-onboarding-error');

  if (platformBadge) {
    platformBadge.textContent = platform === 'ios' ? 'iOS' : 'macOS';
  }
  if (shortcutHint && platform === 'ios') {
    shortcutHint.textContent = 'Switch servers anytime from Profile → Switch server…';
  }

  function tauriInvoke() {
    const invoke = window.__TAURI__?.core?.invoke;
    return typeof invoke === 'function' ? invoke : null;
  }

  function isLocalStudioServer(server) {
    return Boolean(server && (server.id === 'local-default' || server.url === LOCAL_STUDIO_URL));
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
  let selectedPreset = LOCAL_PRESETS[0].id;
  let isStartingLocal = false;
  let installerState = { checked: false, installed: false, installCommand: DEFAULT_INSTALL_COMMAND, hasNativeBridge: false };
  let copyResetTimer = null;

  function connect(url) {
    localStorage.setItem(LAST_KEY, url);
    window.location.assign(url);
  }

  function setOnboardingStatus(text) {
    if (!localOnboardingStatus) return;
    localOnboardingStatus.textContent = text || '';
    localOnboardingStatus.hidden = !text;
  }

  function setOnboardingError(text) {
    if (!localOnboardingError) return;
    localOnboardingError.textContent = text || '';
    localOnboardingError.hidden = !text;
  }

  function renderPresets() {
    if (!presetListEl) return;
    presetListEl.innerHTML = '';

    for (const preset of LOCAL_PRESETS) {
      const label = document.createElement('label');
      label.className = 'preset-option';
      label.dataset.selected = preset.id === selectedPreset ? 'true' : 'false';

      const radio = document.createElement('input');
      radio.type = 'radio';
      radio.name = 'local-preset';
      radio.value = preset.id;
      radio.checked = preset.id === selectedPreset;
      radio.disabled = isStartingLocal;
      radio.addEventListener('change', () => {
        if (radio.checked) {
          selectedPreset = preset.id;
          renderPresets();
        }
      });

      const body = document.createElement('div');
      body.className = 'preset-body';

      const titleLine = document.createElement('div');
      titleLine.className = 'preset-title-line';

      const title = document.createElement('span');
      title.className = 'preset-title';
      title.textContent = preset.title;
      titleLine.appendChild(title);

      if (preset.badge) {
        const badge = document.createElement('span');
        badge.className = 'preset-badge';
        badge.textContent = preset.badge;
        titleLine.appendChild(badge);
      }

      const summary = document.createElement('p');
      summary.className = 'preset-summary';
      summary.textContent = preset.summary;

      body.appendChild(titleLine);
      body.appendChild(summary);
      label.appendChild(radio);
      label.appendChild(body);
      presetListEl.appendChild(label);
    }
  }

  function updateLocalOnboardingVisibility() {
    if (!localOnboarding) return;
    if (platform !== 'macos') {
      localOnboarding.hidden = true;
      return;
    }

    const localServer = servers.find(isLocalStudioServer);
    if (!localServer) {
      localOnboarding.hidden = true;
      return;
    }

    const status = statuses.get(localServer.id);
    if (isStartingLocal) {
      localOnboarding.hidden = false;
      return;
    }

    if (status?.state === 'offline') {
      localOnboarding.hidden = false;
      if (!installerState.checked) {
        void checkLocalInstaller();
      }
      renderInstallerPanel();
    } else if (status?.state === 'online') {
      localOnboarding.hidden = true;
      setOnboardingStatus('');
      setOnboardingError('');
    } else {
      localOnboarding.hidden = true;
    }
  }

  function renderInstallerPanel() {
    if (!localInstallerReady || !localInstallerMissing) return;
    if (installCommandInput) {
      installCommandInput.value = installerState.installCommand || DEFAULT_INSTALL_COMMAND;
    }
    const showReady = installerState.hasNativeBridge && installerState.installed;
    localInstallerReady.hidden = !showReady;
    localInstallerMissing.hidden = showReady;

    if (startLocalBtn) {
      startLocalBtn.disabled = isStartingLocal;
      startLocalBtn.textContent = isStartingLocal ? 'Starting…' : 'Start locally';
    }
    if (checkLocalBtn) {
      checkLocalBtn.disabled = isStartingLocal;
    }
    if (recheckInstallerBtn) {
      recheckInstallerBtn.disabled = isStartingLocal;
    }
    renderPresets();
  }

  async function checkLocalInstaller() {
    if (platform !== 'macos') return;
    const invoke = tauriInvoke();
    if (!invoke) {
      installerState = {
        checked: true,
        installed: false,
        installCommand: DEFAULT_INSTALL_COMMAND,
        hasNativeBridge: false,
      };
      renderInstallerPanel();
      return;
    }
    try {
      const info = await invoke('check_local_installer');
      installerState = {
        checked: true,
        installed: Boolean(info?.installed),
        installCommand: info?.installCommand || DEFAULT_INSTALL_COMMAND,
        hasNativeBridge: true,
      };
    } catch {
      installerState = {
        checked: true,
        installed: false,
        installCommand: DEFAULT_INSTALL_COMMAND,
        hasNativeBridge: false,
      };
    }
    renderInstallerPanel();
  }

  async function probeServer(server) {
    const started = performance.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    let online = false;
    try {
      await fetch(server.url + '/manifest.webmanifest', {
        method: 'GET',
        mode: 'no-cors',
        cache: 'no-store',
        signal: controller.signal,
      });
      const ms = Math.round(performance.now() - started);
      statuses.set(server.id, { state: 'online', label: `${ms} ms` });
      online = true;
    } catch {
      statuses.set(server.id, { state: 'offline', label: 'Offline' });
    } finally {
      clearTimeout(timer);
      render();
      updateLocalOnboardingVisibility();
    }
    return online;
  }

  async function recheckLocalAndInstaller() {
    setOnboardingError('');
    setOnboardingStatus('Checking local setup…');
    await checkLocalInstaller();
    const localServers = servers.filter(isLocalStudioServer);
    for (const server of localServers) {
      await probeServer(server);
    }
    const localServer = servers.find(isLocalStudioServer);
    if (!localServer || statuses.get(localServer.id)?.state === 'online') {
      setOnboardingStatus('');
    } else if (installerState.hasNativeBridge && installerState.installed) {
      setOnboardingStatus('Ready to start locally.');
    } else {
      setOnboardingStatus('');
    }
  }

  async function waitForLocalStudio(targetUrl) {
    const localServer = servers.find(isLocalStudioServer) || { id: 'local-default', url: targetUrl };
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const online = await probeServer(localServer);
      if (online) {
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    return false;
  }

  async function handleStartLocal() {
    const invoke = tauriInvoke();
    if (!invoke || isStartingLocal) {
      return;
    }

    isStartingLocal = true;
    setOnboardingError('');
    setOnboardingStatus('Starting KB Labs locally… This can take a minute.');
    renderInstallerPanel();
    updateLocalOnboardingVisibility();

    try {
      const result = await invoke('start_local_studio', { preset: selectedPreset });
      if (selectedPreset === 'minimal') {
        isStartingLocal = false;
        setOnboardingStatus(result?.message || 'Minimal CLI setup completed. Studio is not included in this preset.');
        renderInstallerPanel();
        const localServer = servers.find(isLocalStudioServer);
        if (localServer) {
          void probeServer(localServer);
        }
        return;
      }

      const targetUrl = result?.studioUrl || LOCAL_STUDIO_URL;
      setOnboardingStatus(`Checking ${targetUrl}…`);
      const online = await waitForLocalStudio(targetUrl);
      isStartingLocal = false;
      renderInstallerPanel();

      if (online) {
        setOnboardingStatus('');
        connect(targetUrl);
        return;
      }

      setOnboardingStatus('');
      setOnboardingError(
        `Setup finished, but ${targetUrl} is not responding yet. Click Check status in a moment or inspect ~/.local/share/kb-create/logs/kb-create.jsonl.`,
      );
      updateLocalOnboardingVisibility();
    } catch (err) {
      isStartingLocal = false;
      setOnboardingStatus('');
      setOnboardingError(
        typeof err === 'string' && err.trim()
          ? err
          : 'Could not start KB Labs locally. Check ~/.local/share/kb-create/logs/kb-create.jsonl.',
      );
      renderInstallerPanel();
      updateLocalOnboardingVisibility();
    }
  }

  async function handleCopyInstallCommand() {
    const command = installCommandInput?.value || DEFAULT_INSTALL_COMMAND;
    let copied = false;
    if (host && typeof host.copyText === 'function') {
      try {
        copied = await host.copyText(command);
      } catch {
        copied = false;
      }
    }
    if (!copied && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(command);
        copied = true;
      } catch {
        copied = false;
      }
    }
    if (!copied && installCommandInput) {
      try {
        installCommandInput.focus();
        installCommandInput.select();
        copied = document.execCommand('copy');
      } catch {
        copied = false;
      }
    }
    if (copyInstallCmdBtn) {
      copyInstallCmdBtn.textContent = copied ? 'Copied' : 'Select & Copy';
      if (copyResetTimer) clearTimeout(copyResetTimer);
      copyResetTimer = setTimeout(() => {
        copyInstallCmdBtn.textContent = 'Copy';
      }, 1800);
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
        updateLocalOnboardingVisibility();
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

  if (startLocalBtn) {
    startLocalBtn.addEventListener('click', () => void handleStartLocal());
  }
  if (checkLocalBtn) {
    checkLocalBtn.addEventListener('click', () => void recheckLocalAndInstaller());
  }
  if (recheckInstallerBtn) {
    recheckInstallerBtn.addEventListener('click', () => void recheckLocalAndInstaller());
  }
  if (copyInstallCmdBtn) {
    copyInstallCmdBtn.addEventListener('click', () => void handleCopyInstallCommand());
  }

  // Expose minimal helper for tests and debugging.
  window.__KB_LAUNCHER__ = { normalizeServerUrl, LOCAL_PRESETS };

  render();
  renderPresets();
  for (const server of servers) {
    void probeServer(server);
  }

  // Quiet offline app-version & actionable update indicator (S-474.12).
  const versionIndicator = document.getElementById('app-version-indicator');
  if (versionIndicator && host?.getAppUpdateStatus) {
    void host.getAppUpdateStatus().then((status) => {
      if (!status) return;
      if (status.available && status.latestVersion) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn btn-ghost';
        btn.textContent = `v${status.currentVersion} · Update to ${status.latestVersion}`;
        btn.addEventListener('click', () => {
          if (status.canInstall && host.requestAppUpdate) {
            void host.requestAppUpdate();
          } else if (status.downloadUrl && host.openExternal) {
            void host.openExternal(status.downloadUrl);
          }
        });
        versionIndicator.replaceChildren(btn);
      } else {
        versionIndicator.textContent = `v${status.currentVersion}`;
      }
    }).catch(() => {});
  } else if (versionIndicator && host?.appVersion) {
    versionIndicator.textContent = `v${host.appVersion}`;
  }
})();
