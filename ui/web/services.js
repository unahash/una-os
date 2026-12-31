// Managed Users, Immediate Password Setup, Catalog Solutions, SSH Service & Cooling Controls.
(() => {
  const usersApiPath = '/api/v1/users';
  const catalogSolutionsApiPath = '/api/v1/catalog/solutions';
  const sshApiPath = '/api/v1/services/ssh';
  const coolingApiPath = '/api/v1/cooling';

  let usersSnapshot = null;
  let usersAuthRequired = false;
  let usersForbidden = false;
  let usersLoading = false;
  let usersBusy = false;

  let solutionsSnapshot = null;
  let solutionsAuthRequired = false;
  let solutionsLoading = false;
  let solutionsBusy = new Set();
  let catalogCategory = 'all';
  let catalogStatusFilter = 'all';
  let catalogSearchQuery = '';
  let catalogDetailItemId = null;

  let sshSnapshot = null;
  let sshAuthRequired = false;
  let sshLoading = false;
  let sshBusy = false;

  let coolingSnapshot = null;
  let coolingAuthRequired = false;
  let coolingLoading = false;
  let coolingBusy = false;
  let coolingFormDirty = false;

  let initialPwSaving = false;
  let initialPwExpanded = false;

  function fetchTimeout(ms) {
    return typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(ms) : undefined;
  }

  async function apiJson(path, options = {}) {
    const headers = { Accept: 'application/json', ...(options.headers || {}) };
    const init = {
      method: options.method || 'GET',
      cache: 'no-store',
      credentials: 'same-origin',
      signal: fetchTimeout(options.timeoutMs || 10000),
      headers
    };
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(options.body);
    }
    const response = await fetch(path, init);
    const data = await response.json().catch(() => null);
    if (!response.ok) {
      throw Object.assign(new Error(data?.detail || data?.error?.message || data?.error || ''), {
        status: response.status,
        code: typeof data?.error === 'string' ? data.error : data?.error?.code,
        detail: data?.detail,
        data
      });
    }
    return data;
  }

  function validateNewPassword(password, confirm) {
    if (password.trim().length === 0 || password.length < 8 || password.length > 128) {
      return t('authPasswordTooShort');
    }
    if (password === 'admin') {
      return t('authPasswordDefaultRejected');
    }
    if (password !== confirm) {
      return t('authPasswordMismatch');
    }
    return '';
  }

  // ---------------------------------------------------------------------------
  // 1. Immediate Initial Password Setup Banner + Inline Modal/Card (all pages)
  // ---------------------------------------------------------------------------
  function isInitialPasswordActive() {
    return typeof authState !== 'undefined' && authState === 'authenticated'
      && (authStatus?.initial_password === true || authStatus?.initialPassword === true);
  }

  function renderInitialPasswordBanner() {
    const banner = $('initial-password-banner');
    if (!banner) return;
    const active = isInitialPasswordActive();
    banner.hidden = !active;
    const panel = $('initial-password-panel');
    if (panel) panel.hidden = !active || !initialPwExpanded;
    const openBtn = $('initial-password-open-btn');
    if (openBtn) {
      openBtn.setAttribute('aria-expanded', String(initialPwExpanded));
      openBtn.hidden = initialPwExpanded;
    }
    const submitBtn = $('initial-password-submit');
    if (submitBtn) submitBtn.disabled = initialPwSaving;
  }

  async function submitInitialPassword(event) {
    event.preventDefault();
    if (initialPwSaving || !isInitialPasswordActive()) return;
    const password = $('initial-new-password')?.value ?? '';
    const confirm = $('initial-confirm-password')?.value ?? '';
    const validationError = validateNewPassword(password, confirm);
    if (validationError) {
      text('initial-password-message', validationError);
      return;
    }
    initialPwSaving = true;
    renderInitialPasswordBanner();
    text('initial-password-message', '');
    try {
      const username = authStatus?.username || 'admin';
      const role = authStatus?.role || 'admin';
      await apiJson(usersApiPath, {
        method: 'POST',
        body: { action: 'save', username, password, role }
      });
      if ($('initial-new-password')) $('initial-new-password').value = '';
      if ($('initial-confirm-password')) $('initial-confirm-password').value = '';
      initialPwExpanded = false;
      if (typeof authStatus !== 'undefined' && authStatus) {
        authStatus = { ...authStatus, initialPassword: false, initial_password: false };
      }
      if (typeof authPasswordUpdated !== 'undefined') authPasswordUpdated = true;
      const doneNotice = $('initial-password-done');
      if (doneNotice) doneNotice.hidden = false;
      if (typeof renderAuth === 'function') renderAuth();
      renderInitialPasswordBanner();
    } catch (error) {
      if (error.status === 400) {
        text('initial-password-message', error.detail || t('authPasswordTooShort'));
      } else if (error.status === 401 || error.status === 403) {
        text('initial-password-message', t('updateSignInFailed'));
      } else {
        text('initial-password-message', t('errorUnavailable'));
      }
    } finally {
      initialPwSaving = false;
      renderInitialPasswordBanner();
    }
  }

  // ---------------------------------------------------------------------------
  // 2. Users Management Page (/overview/users)
  // ---------------------------------------------------------------------------
  function normalizeUsersList(payload) {
    if (Array.isArray(payload)) return payload;
    if (Array.isArray(payload?.users)) return payload.users;
    return [];
  }

  function renderUsers() {
    const authCard = $('users-auth-card');
    const forbiddenCard = $('users-forbidden-card');
    const workspace = $('users-workspace');
    if (!workspace) return;
    if (authCard) authCard.hidden = !usersAuthRequired;
    if (forbiddenCard) forbiddenCard.hidden = !usersForbidden;
    workspace.hidden = usersAuthRequired || usersForbidden || usersSnapshot === null;

    const saveBtn = $('user-edit-save');
    if (saveBtn) saveBtn.disabled = usersBusy;
    if (usersSnapshot === null) return;

    const users = normalizeUsersList(usersSnapshot);
    const adminCount = users.filter(u => u.role === 'admin').length;
    const currentUser = typeof authStatus !== 'undefined' ? authStatus?.username : '';
    const tbody = $('users-table-body');
    if (!tbody) return;
    tbody.replaceChildren();

    if (!users.length) {
      tableMessage(tbody, 4, t('usersEmpty'));
      return;
    }

    for (const user of users) {
      const username = String(user.username ?? '');
      const role = String(user.role ?? 'viewer');
      const isCurrent = Boolean(currentUser && username === currentUser);
      const isBootstrap = Boolean(user.bootstrap || user.initial_password || user.initialPassword);
      const isLastAdmin = role === 'admin' && adminCount <= 1;

      const row = element('tr');
      const nameCell = element('th');
      nameCell.scope = 'row';
      const nameWrap = element('span', 'user-name-cell');
      nameWrap.append(element('strong', '', username));
      if (isCurrent) nameWrap.append(element('span', 'tag tag-accent', t('usersCurrentBadge')));
      nameCell.append(nameWrap);

      const roleCell = element('td');
      const roleClass = role === 'admin' ? 'tag tag-accent' : role === 'operator' ? 'tag tag-good' : 'tag';
      roleCell.append(element('span', roleClass, t(`usersRole_${role}`) || role));

      const statusCell = element('td');
      if (isBootstrap) {
        statusCell.append(element('span', 'tag tag-warning', t('usersBootstrapBadge')));
      } else {
        statusCell.append(element('span', 'muted', t('usersActiveStatus')));
      }

      const actionsCell = element('td', 'table-actions-cell');
      const editBtn = element('button', 'secondary-button btn-sm', t('usersChangePassword'));
      editBtn.type = 'button';
      editBtn.disabled = usersBusy;
      editBtn.addEventListener('click', () => {
        if ($('user-edit-username')) $('user-edit-username').value = username;
        if ($('user-edit-role')) $('user-edit-role').value = ['admin', 'operator', 'viewer'].includes(role) ? role : 'viewer';
        if ($('user-edit-password')) {
          $('user-edit-password').value = '';
          $('user-edit-password').focus();
        }
        if ($('user-edit-confirm')) $('user-edit-confirm').value = '';
        text('user-edit-message', t('usersEditingHint', { username }));
      });

      const delBtn = element('button', 'secondary-button danger-button btn-sm', t('usersDelete'));
      delBtn.type = 'button';
      delBtn.disabled = usersBusy || isCurrent || isLastAdmin;
      if (isCurrent) delBtn.title = t('usersCannotDeleteSelf');
      else if (isLastAdmin) delBtn.title = t('usersCannotDeleteLastAdmin');
      delBtn.addEventListener('click', () => void deleteUser(username));

      actionsCell.append(editBtn, delBtn);
      row.append(nameCell, roleCell, statusCell, actionsCell);
      tbody.append(row);
    }
  }

  async function loadUsers(authenticate = false) {
    if (usersLoading) return;
    usersLoading = true;
    try {
      const data = await apiJson(usersApiPath + (authenticate ? '?authenticate=1' : ''));
      usersAuthRequired = false;
      usersForbidden = false;
      usersSnapshot = data;
      if (typeof installedViews !== 'undefined') installedViews.users = true;
      text('users-auth-message', '');
    } catch (error) {
      if (error.status === 401) {
        usersAuthRequired = true;
        usersForbidden = false;
        usersSnapshot = null;
        if (authenticate) text('users-auth-message', t('updateSignInFailed'));
      } else if (error.status === 403) {
        usersAuthRequired = false;
        usersForbidden = true;
        usersSnapshot = null;
      } else {
        text('users-list-message', t('errorUnavailable'));
      }
    } finally {
      usersLoading = false;
      renderUsers();
    }
  }

  async function saveUserForm(event) {
    event.preventDefault();
    if (usersBusy) return;
    const username = ($('user-edit-username')?.value ?? '').trim();
    const role = $('user-edit-role')?.value ?? 'operator';
    const password = $('user-edit-password')?.value ?? '';
    const confirm = $('user-edit-confirm')?.value ?? '';

    if (!username || !/^[a-zA-Z0-9._-]{1,64}$/.test(username) || username === '.' || username === '..') {
      text('user-edit-message', t('usersInvalidUsername'));
      return;
    }
    const pwErr = validateNewPassword(password, confirm);
    if (pwErr) {
      text('user-edit-message', pwErr);
      return;
    }
    usersBusy = true;
    renderUsers();
    text('user-edit-message', '');
    try {
      await apiJson(usersApiPath, {
        method: 'POST',
        body: { action: 'save', username, password, role }
      });
      if ($('user-edit-password')) $('user-edit-password').value = '';
      if ($('user-edit-confirm')) $('user-edit-confirm').value = '';
      text('user-edit-message', t('usersSaved', { username }));
      if (typeof authStatus !== 'undefined' && authStatus && authStatus.username === username) {
        authStatus = { ...authStatus, initialPassword: false, initial_password: false };
        if (typeof renderAuth === 'function') renderAuth();
        renderInitialPasswordBanner();
      }
      await loadUsers(false);
    } catch (error) {
      text('user-edit-message', error.detail || (error.status === 401 || error.status === 403
        ? t('updateSignInFailed') : t('usersSaveFailed')));
    } finally {
      usersBusy = false;
      renderUsers();
    }
  }

  async function deleteUser(username) {
    if (usersBusy || !username) return;
    if (!window.confirm(t('usersDeleteConfirm', { username }))) return;
    usersBusy = true;
    renderUsers();
    text('users-list-message', '');
    try {
      await apiJson(`${usersApiPath}/${encodeURIComponent(username)}`, { method: 'DELETE' });
      text('users-list-message', t('usersDeleted', { username }));
      await loadUsers(false);
    } catch (error) {
      text('users-list-message', error.detail || (error.status === 401 || error.status === 403
        ? t('updateSignInFailed') : t('usersDeleteFailed')));
    } finally {
      usersBusy = false;
      renderUsers();
    }
  }

  // ---------------------------------------------------------------------------
  // ---------------------------------------------------------------------------
  // 3. Catalog Services & Solutions (/overview/components)
  // ---------------------------------------------------------------------------
  function normalizeSolutions(payload) {
    if (Array.isArray(payload)) return payload;
    if (Array.isArray(payload?.solutions)) return payload.solutions;
    if (Array.isArray(payload?.items)) return payload.items;
    return [];
  }

  function isSshId(id) {
    return id === 'ssh-service' || id === 'ssh_service' || id === 'ssh';
  }

  function isTelemetryId(id) {
    return id === 'telemetry-metrics' || id === 'telemetry_metrics' || id === 'telemetry';
  }

  function isDebugId(id) {
    return id === 'debug-diagnostics' || id === 'debug_diagnostics' || id === 'debug';
  }

  function catalogCategoryLabel(cat) {
    switch (cat) {
      case 'service': return t('catalogCatService');
      case 'telemetry': return t('catalogCatTelemetry');
      case 'diagnostics': return t('catalogCatDiagnostics');
      case 'core': return t('catalogCatCore');
      default: return t('catalogKindSolution');
    }
  }

  function solutionTitle(entry) {
    const id = String(entry.id ?? '');
    if (isSshId(id)) return t('catalogSshTitle');
    if (isTelemetryId(id)) return t('catalogTelemetryTitle');
    if (isDebugId(id)) return t('catalogDebugTitle');
    return entry.name || entry.title || id;
  }

  function solutionLiveMetrics(entry) {
    const id = String(entry.id ?? '');
    const meta = (entry.meta && typeof entry.meta === 'object') ? entry.meta : {};
    const enabled = Boolean(entry.enabled);
    if (isSshId(id)) {
      const port = meta.port ?? entry.port ?? sshSnapshot?.port ?? 22;
      const keys = meta.authorized_keys ?? meta.authorized_keys_count ?? meta.keys_count
        ?? entry.authorized_keys_count ?? entry.keys_count
        ?? (Array.isArray(sshSnapshot?.authorized_keys) ? sshSnapshot.authorized_keys.length : 0);
      const pwEnabled = (meta.password_auth ?? entry.password_auth ?? sshSnapshot?.password_auth) !== false;
      const pw = pwEnabled ? t('sshPasswordEnabledShort') : t('sshPasswordDisabledShort');
      return t('catalogSshSummary', { port: String(port), keys: String(keys), passwordState: pw });
    }
    if (isTelemetryId(id)) {
      if (!enabled) return t('catalogTelemetryDisabledSummary');
      const points = meta.history_points ?? meta.points ?? entry.history_points ?? entry.points;
      if (points != null && Number.isFinite(Number(points)) && Number(points) > 0) {
        return t('catalogTelemetryMetricsSummary', { points: displayValue(Number(points)) });
      }
      return t('catalogTelemetryActiveSummary');
    }
    if (isDebugId(id)) {
      if (!enabled) return t('catalogDebugDisabledSummary');
      const boards = meta.active_boards ?? meta.boards ?? meta.hashboard_count
        ?? entry.active_boards ?? entry.boards;
      if (boards != null && Number.isFinite(Number(boards))) {
        return t('catalogDebugMetricsSummary', { boards: displayValue(Number(boards)) });
      }
      return t('catalogDebugActiveSummary');
    }
    return t(enabled ? 'catalogStatusActive' : 'catalogStatusDisabled');
  }

  function solutionFullDescription(entry) {
    const id = String(entry.id ?? '');
    if (isSshId(id)) return t('catalogSshFullDesc');
    if (isTelemetryId(id)) return t('catalogTelemetryDesc');
    if (isDebugId(id)) return t('catalogDebugDesc');
    return entry.description || '';
  }

  function buildCatalogItems() {
    const bs = typeof getBoardSupportSnapshot === 'function' ? getBoardSupportSnapshot() : null;
    const osVersion = bs?.osVersion || bs?.installed?.revision || 'v2';
    const boardId = bs?.installed?.id || 'z15e-zynq7000';
    const releaseNum = bs?.installed?.revision || '—';
    const chRaw = String(bs?.channel || bs?.latest?.channel || 'rc').toLowerCase();
    const chLabel = chRaw === 'stable' ? t('otaChannelStable') : t('otaChannelRc');
    const nandTarget = bs?.nand?.target_device || '';

    const items = [];
    const entries = normalizeSolutions(solutionsSnapshot);
    for (const entry of entries) {
      const id = String(entry.id ?? '');
      const kind = String(entry.kind ?? 'solution');
      const enabled = Boolean(entry.enabled);
      const running = entry.running !== undefined ? Boolean(entry.running) : enabled;
      const active = kind === 'service' ? running : enabled;
      let category = 'core';
      let iconName = 'grid';
      let tone = 'tone-accent';
      let endpoints = ['/api/v1/catalog/solutions'];
      let shortcut = null;
      if (isSshId(id)) {
        category = 'service';
        iconName = 'terminal';
        tone = 'tone-violet';
        endpoints = ['/api/v1/services/ssh', '/api/v1/catalog/solutions'];
        shortcut = { kind: 'tab', tab: 'ssh', label: t('catalogConfigureSsh') };
      } else if (isTelemetryId(id)) {
        category = 'telemetry';
        iconName = 'activity';
        tone = 'tone-mint';
        endpoints = ['/metrics', '/api/v1/telemetry/history'];
        shortcut = { kind: 'telemetry' };
      } else if (isDebugId(id)) {
        category = 'diagnostics';
        iconName = 'bug';
        tone = 'tone-amber';
        endpoints = ['/api/v1/debug/snapshot', '/api/v1/debug/inventory'];
        shortcut = { kind: 'route', goto: 'debug', href: $('debug-nav-link')?.getAttribute('href') || '/overview/debug', label: t('catalogOpenDebug') };
      }
      const statusText = kind === 'service'
        ? t(running ? 'catalogStatusRunning' : 'catalogStatusStopped')
        : t(enabled ? 'catalogStatusActive' : 'catalogStatusDisabled');

      items.push({
        id,
        title: solutionTitle(entry),
        category,
        categoryLabel: catalogCategoryLabel(category),
        version: entry.version ? String(entry.version) : 'v1.0.0',
        description: solutionFullDescription(entry),
        metrics: solutionLiveMetrics(entry),
        statusText,
        statusGood: active,
        active,
        enabled,
        installed: true,
        toggleable: true,
        busy: solutionsBusy.has(id),
        iconName,
        tone,
        endpoints,
        shortcut
      });
    }

    // Built-in core UNA OS platform components
    items.push(
      {
        id: 'una-os-core',
        title: 'UNA OS',
        category: 'core',
        categoryLabel: catalogCategoryLabel('core'),
        version: osVersion,
        description: t('catalogCoreDesc'),
        metrics: t('unaCoreMetrics', { version: osVersion }),
        statusText: t('unaStatusBuiltin'),
        statusGood: true,
        active: true,
        enabled: true,
        installed: true,
        toggleable: false,
        busy: false,
        iconName: 'grid',
        tone: 'tone-accent',
        endpoints: ['/api/v1/overview/summary', '/api/v1/auth/status'],
        shortcut: { kind: 'route', goto: 'overview', href: $('summary-nav-link')?.getAttribute('href') || '/overview/summary', label: t('unaActionOpen') }
      },
      {
        id: 'board-driver',
        title: t('unaRowBoardDriverTitle'),
        category: 'core',
        categoryLabel: catalogCategoryLabel('core'),
        version: releaseNum !== '—' ? t('otaReleaseNum', { release: String(releaseNum) }) : 'v1.0.0',
        description: t('catalogBoardDriverDesc'),
        metrics: t('unaBoardDriverMetrics', { board: boardId, release: String(releaseNum) }),
        statusText: t('unaStatusBuiltin'),
        statusGood: true,
        active: true,
        enabled: true,
        installed: true,
        toggleable: false,
        busy: false,
        iconName: 'chip',
        tone: 'tone-mint',
        endpoints: ['/api/v1/overview/hashboards', '/api/v1/operating', '/api/v1/cooling'],
        shortcut: { kind: 'tab', tab: 'updates', label: t('unaNavUpdates') }
      },
      {
        id: 'ota-nand-agent',
        title: t('unaRowOtaNandTitle'),
        category: 'core',
        categoryLabel: catalogCategoryLabel('core'),
        version: chLabel,
        description: t('catalogOtaAgentDesc'),
        metrics: nandTarget
          ? t('unaOtaAgentMetrics', { channel: chLabel, release: String(releaseNum), device: nandTarget })
          : t('unaOtaAgentMetricsSimple', { channel: chLabel, release: String(releaseNum) }),
        statusText: t(bs?.update ? 'unaStatusUpdateAvail' : 'unaStatusBuiltin'),
        statusGood: true,
        active: true,
        enabled: true,
        installed: true,
        toggleable: false,
        busy: false,
        iconName: 'download',
        tone: 'tone-accent',
        endpoints: [
          '/api/v1/catalog/board-support',
          '/api/v1/catalog/board-support/channel',
          '/api/v1/catalog/board-support/apply',
          '/api/v1/catalog/board-support/reboot'
        ],
        shortcut: { kind: 'tab', tab: 'updates', label: t('unaNavUpdates') }
      }
    );

    return items;
  }

  function updateOverviewFromSolutions() {
    const entries = normalizeSolutions(solutionsSnapshot);
    let activeCount = 0;
    for (const entry of entries) {
      const id = String(entry.id ?? '');
      const kind = String(entry.kind ?? 'solution');
      const enabled = Boolean(entry.enabled);
      const running = entry.running !== undefined ? Boolean(entry.running) : enabled;
      const isActive = kind === 'service' ? running : enabled;
      if (isActive) activeCount++;

      const summary = solutionLiveMetrics(entry);
      const ver = entry.version ? String(entry.version) : 'v1.0.0';
      const statusText = kind === 'service'
        ? t(running ? 'catalogStatusRunning' : 'catalogStatusStopped')
        : t(enabled ? 'catalogStatusActive' : 'catalogStatusDisabled');

      if (isSshId(id)) {
        const el = $('una-overview-ssh-summary');
        if (el) el.textContent = summary;
        const st = $('una-ov-ssh-status');
        if (st) {
          st.textContent = statusText;
          st.className = `tag tag-dot ${running ? 'tag-good' : ''}`.trim();
        }
        const verEl = $('una-ov-ssh-ver');
        if (verEl) verEl.textContent = ver;
      } else if (isTelemetryId(id)) {
        const el = $('una-overview-telemetry-summary');
        if (el) el.textContent = summary;
        const st = $('una-ov-tel-status');
        if (st) {
          st.textContent = statusText;
          st.className = `tag tag-dot ${enabled ? 'tag-good' : ''}`.trim();
        }
        const verEl = $('una-ov-tel-ver');
        if (verEl) verEl.textContent = ver;
      } else if (isDebugId(id)) {
        const el = $('una-overview-debug-summary');
        if (el) el.textContent = summary;
        const st = $('una-ov-dbg-status');
        if (st) {
          st.textContent = statusText;
          st.className = `tag tag-dot ${enabled ? 'tag-good' : ''}`.trim();
        }
        const verEl = $('una-ov-dbg-ver');
        if (verEl) verEl.textContent = ver;
      }
    }

    const modulesEl = $('una-hero-modules');
    if (modulesEl && entries.length > 0) {
      modulesEl.textContent = t('unaModulesActiveSummary', {
        active: String(activeCount),
        total: String(entries.length)
      });
    }
  }

  function appendItemShortcut(container, item, closeDialog = false) {
    if (!item.shortcut) return;
    if (item.shortcut.kind === 'tab') {
      const btn = element('button', 'secondary-button btn-sm', item.shortcut.label);
      btn.type = 'button';
      btn.addEventListener('click', () => {
        if (closeDialog) closeCatalogDetail();
        if (typeof switchUnaTab === 'function') switchUnaTab(item.shortcut.tab);
      });
      container.append(btn);
    } else if (item.shortcut.kind === 'telemetry') {
      const chartsLink = element('a', 'secondary-button btn-sm', t('catalogOpenCharts'));
      chartsLink.href = $('summary-nav-link')?.getAttribute('href') || '/overview/summary';
      chartsLink.dataset.goto = 'overview';
      if (closeDialog) chartsLink.addEventListener('click', () => closeCatalogDetail());
      const metricsLink = element('a', 'text-button btn-sm', '/metrics');
      metricsLink.href = '/metrics';
      metricsLink.target = '_blank';
      metricsLink.rel = 'noopener noreferrer';
      container.append(chartsLink, metricsLink);
    } else if (item.shortcut.kind === 'route') {
      const link = element('a', 'secondary-button btn-sm', item.shortcut.label);
      link.href = item.shortcut.href;
      link.dataset.goto = item.shortcut.goto;
      if (closeDialog) link.addEventListener('click', () => closeCatalogDetail());
      container.append(link);
    }
  }

  function closeCatalogDetail() {
    catalogDetailItemId = null;
    const dialog = $('catalog-detail-dialog');
    if (!dialog) return;
    if (typeof dialog.close === 'function' && dialog.open) dialog.close();
    else dialog.removeAttribute?.('open');
  }

  function openCatalogDetail(item) {
    const dialog = $('catalog-detail-dialog');
    if (!dialog || !item) return;
    catalogDetailItemId = item.id;

    const iconWrap = $('catalog-detail-icon');
    if (iconWrap) {
      iconWrap.className = `market-icon ${item.tone}`;
      iconWrap.replaceChildren(icon(item.iconName));
    }
    if ($('catalog-detail-category')) text('catalog-detail-category', item.categoryLabel);
    if ($('catalog-detail-title')) text('catalog-detail-title', item.title);
    if ($('catalog-detail-version')) text('catalog-detail-version', item.version);
    const statusEl = $('catalog-detail-status');
    if (statusEl) {
      statusEl.textContent = item.statusText;
      statusEl.className = `tag tag-dot ${item.statusGood ? 'tag-good' : ''}`.trim();
    }
    if ($('catalog-detail-desc')) text('catalog-detail-desc', item.description);

    const propsEl = $('catalog-detail-props');
    if (propsEl) {
      propsEl.replaceChildren();
      const rows = [
        [t('catalogDetailStatus'), item.statusText],
        [t('catalogDetailCategory'), item.categoryLabel],
        [t('catalogDetailVersion'), item.version],
        [t('catalogDetailId'), item.id],
        [t('catalogDetailMetrics'), item.metrics]
      ];
      for (const [label, value] of rows) {
        propsEl.append(element('dt', '', label), element('dd', '', value));
      }
    }

    const epWrap = $('catalog-detail-endpoints-wrap');
    const epList = $('catalog-detail-endpoints');
    if (epWrap && epList) {
      epList.replaceChildren();
      const eps = Array.isArray(item.endpoints) ? item.endpoints : [];
      epWrap.hidden = eps.length === 0;
      for (const ep of eps) {
        epList.append(element('code', 'endpoint-chip', ep));
      }
    }

    const actionsEl = $('catalog-detail-actions');
    if (actionsEl) {
      actionsEl.replaceChildren();
      if (item.toggleable) {
        const isAdmin = typeof authState === 'undefined' || authState !== 'authenticated' || authStatus?.role === 'admin';
        const toggleBtn = element(
          'button',
          item.enabled ? 'secondary-button btn-sm' : 'primary-button btn-sm',
          t(item.enabled ? 'catalogDisable' : 'catalogEnable')
        );
        toggleBtn.type = 'button';
        toggleBtn.disabled = item.busy || !isAdmin;
        toggleBtn.addEventListener('click', () => void toggleCatalogSolution(item.id, !item.enabled));
        actionsEl.append(toggleBtn);
      }
      appendItemShortcut(actionsEl, item, true);
      const closeBtn = element('button', 'text-button btn-sm', t('catalogClose'));
      closeBtn.type = 'button';
      closeBtn.addEventListener('click', closeCatalogDetail);
      actionsEl.append(closeBtn);
    }

    if (typeof dialog.showModal === 'function') {
      if (!dialog.open) dialog.showModal();
    } else {
      dialog.setAttribute?.('open', '');
    }
  }

  function renderCatalogSolutions() {
    const section = $('catalog-solutions-section');
    const authBox = $('catalog-solutions-auth');
    const marketLayout = $('catalog-market-layout');
    const grid = $('catalog-solutions-grid');
    if (!section || !grid) return;

    updateOverviewFromSolutions();

    if (authBox) authBox.hidden = !solutionsAuthRequired;
    if (marketLayout) marketLayout.hidden = solutionsAuthRequired;
    section.hidden = false;
    grid.replaceChildren();

    if (solutionsAuthRequired) return;

    const allItems = buildCatalogItems();

    // Update category counts in sidebar
    const counts = {
      all: allItems.length,
      installed: allItems.filter(i => i.installed).length,
      service: allItems.filter(i => i.category === 'service').length,
      telemetry: allItems.filter(i => i.category === 'telemetry').length,
      diagnostics: allItems.filter(i => i.category === 'diagnostics').length,
      core: allItems.filter(i => i.category === 'core').length
    };
    const catNav = $('catalog-categories');
    if (catNav && catNav.children) {
      for (const btn of catNav.children) {
        const cat = btn.dataset?.catalogCat;
        if (!cat) continue;
        btn.setAttribute('aria-pressed', String(catalogCategory === cat));
        const badge = btn.querySelector?.(`[data-cat-count="${cat}"]`);
        if (badge) badge.textContent = String(counts[cat] ?? 0);
      }
    }

    const statusWrap = $('catalog-status-filter');
    if (statusWrap && statusWrap.children) {
      for (const btn of statusWrap.children) {
        const st = btn.dataset?.catalogStatus;
        if (!st) continue;
        const sel = catalogStatusFilter === st;
        btn.classList.toggle('active', sel);
        btn.setAttribute('aria-pressed', String(sel));
      }
    }

    const query = catalogSearchQuery.trim().toLowerCase();
    const filtered = allItems.filter(item => {
      if (catalogCategory === 'installed' && !item.installed) return false;
      if (!['all', 'installed'].includes(catalogCategory) && item.category !== catalogCategory) return false;
      if (catalogStatusFilter === 'active' && !item.active) return false;
      if (catalogStatusFilter === 'disabled' && item.active) return false;
      if (query) {
        const hay = `${item.title} ${item.description} ${item.metrics} ${item.id} ${item.version} ${item.categoryLabel}`.toLowerCase();
        if (!hay.includes(query)) return false;
      }
      return true;
    });

    if (!filtered.length) {
      grid.append(element('p', 'market-empty', t(allItems.length ? 'catalogNoMatches' : 'catalogSolutionsEmpty')));
    } else {
      const isAdmin = typeof authState === 'undefined' || authState !== 'authenticated' || authStatus?.role === 'admin';
      for (const item of filtered) {
        const card = element('article', 'panel market-card solution-card');
        card.dataset.solutionId = item.id;
        card.dataset.category = item.category;

        const head = element('div', 'market-card-head solution-card-head');
        const headLeft = element('div', 'solution-head-left');
        const iconBox = element('span', `market-icon ${item.tone}`);
        iconBox.append(icon(item.iconName));
        const titleWrap = element('div', 'solution-card-title');
        const titleRow = element('div', 'solution-title-row');
        titleRow.append(
          element('h3', '', item.title),
          element('span', 'una-ver-pill tabular-nums', item.version)
        );
        titleWrap.append(
          element('span', 'solution-kind', item.categoryLabel),
          titleRow
        );
        headLeft.append(iconBox, titleWrap);

        const statusBadge = element('span', `tag tag-dot ${item.statusGood ? 'tag-good' : ''}`.trim(), item.statusText);
        head.append(headLeft, statusBadge);

        const desc = element('p', 'solution-summary', item.description);
        const metricsStrip = element('div', 'solution-metrics-strip', item.metrics);

        const footer = element('div', 'solution-card-actions');
        if (item.toggleable) {
          const toggleBtn = element(
            'button',
            item.enabled ? 'secondary-button btn-sm' : 'primary-button btn-sm',
            t(item.enabled ? 'catalogDisable' : 'catalogEnable')
          );
          toggleBtn.type = 'button';
          toggleBtn.disabled = item.busy || !isAdmin;
          toggleBtn.addEventListener('click', () => void toggleCatalogSolution(item.id, !item.enabled));
          footer.append(toggleBtn);
        }
        appendItemShortcut(footer, item, false);

        const detailsBtn = element('button', 'text-button btn-sm solution-details-btn', t('unaActionDetails'));
        detailsBtn.type = 'button';
        detailsBtn.addEventListener('click', () => openCatalogDetail(item));
        footer.append(detailsBtn);

        card.append(head, desc, metricsStrip, footer);
        grid.append(card);
      }
    }

    if (catalogDetailItemId) {
      const updated = allItems.find(i => i.id === catalogDetailItemId);
      if (updated) openCatalogDetail(updated);
    }

    if (typeof renderComponentPresence === 'function') renderComponentPresence();
  }

  async function loadCatalogSolutions(authenticate = false) {
    if (solutionsLoading) return;
    solutionsLoading = true;
    const refreshBtn = $('catalog-refresh-btn');
    if (refreshBtn) refreshBtn.classList.add('is-spinning');
    try {
      const data = await apiJson(catalogSolutionsApiPath + (authenticate ? '?authenticate=1' : ''));
      solutionsAuthRequired = false;
      solutionsSnapshot = data;
      text('catalog-solutions-message', '');
    } catch (error) {
      if (error.status === 401) {
        solutionsAuthRequired = true;
        solutionsSnapshot = null;
      } else if (error.status === 404 || error.status === 503) {
        solutionsAuthRequired = false;
        solutionsSnapshot = null;
      }
    } finally {
      solutionsLoading = false;
      if (refreshBtn) refreshBtn.classList.remove('is-spinning');
      renderCatalogSolutions();
    }
  }

  async function toggleCatalogSolution(id, enabled) {
    if (!id || solutionsBusy.has(id)) return;
    solutionsBusy.add(id);
    renderCatalogSolutions();
    text('catalog-solutions-message', '');
    try {
      await apiJson(catalogSolutionsApiPath, {
        method: 'POST',
        body: { id, enabled }
      });
      await loadCatalogSolutions(false);
      if (typeof loadAuthStatus === 'function') void loadAuthStatus(false);
      if (isSshId(id)) {
        void loadSshService(false);
      }
      if (isTelemetryId(id)) {
        if (typeof loadTelemetryHistory === 'function') void loadTelemetryHistory();
      }
      if (isDebugId(id)) {
        if (typeof loadDebugPage === 'function' && main.dataset.view === 'debug') void loadDebugPage(false);
      }
    } catch (error) {
      text('catalog-solutions-message', error.detail || (error.status === 401 || error.status === 403
        ? t('updateSignInFailed') : t('errorUnavailable')));
    } finally {
      solutionsBusy.delete(id);
      renderCatalogSolutions();
    }
  }

  // ---------------------------------------------------------------------------
  // 4. Managed SSH Service Panel (in UNA -> SSH)
  // ---------------------------------------------------------------------------
  async function copyToClipboard(value) {
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(value);
      return true;
    }
    const ta = document.createElement('textarea');
    ta.value = value;
    ta.setAttribute('readonly', '');
    if (ta.style) {
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
    }
    document.body?.appendChild?.(ta);
    ta.select?.();
    let ok = false;
    try { ok = document.execCommand?.('copy') === true; } catch (_) {}
    ta.remove?.();
    return ok;
  }

  function renderSshService() {
    const card = $('ssh-service-card');
    if (!card) return;
    const isAdmin = typeof authState !== 'undefined' && authState === 'authenticated' && authStatus?.role === 'admin';
    if (sshSnapshot === null && !sshAuthRequired) {
      card.hidden = true;
      return;
    }
    card.hidden = false;
    const authHint = $('ssh-auth-box');
    const body = $('ssh-workspace');
    if (authHint) authHint.hidden = !sshAuthRequired;
    if (body) body.hidden = sshAuthRequired || sshSnapshot === null;
    if (!sshSnapshot) return;

    const enabled = Boolean(sshSnapshot.enabled);
    const running = sshSnapshot.running !== undefined ? Boolean(sshSnapshot.running) : enabled;
    const port = sshSnapshot.port ?? 22;
    const passwordAuth = sshSnapshot.password_auth !== false;
    const keys = Array.isArray(sshSnapshot.authorized_keys) ? sshSnapshot.authorized_keys : [];
    const sshSummaryText = t('catalogSshSummary', {
      port: String(port),
      keys: String(keys.length),
      passwordState: passwordAuth ? t('sshPasswordEnabledShort') : t('sshPasswordDisabledShort')
    });
    const ovSsh = $('una-overview-ssh-summary');
    if (ovSsh) ovSsh.textContent = sshSummaryText;
    const ovSshStatus = $('una-ov-ssh-status');
    if (ovSshStatus) {
      ovSshStatus.textContent = t(running ? 'catalogStatusRunning' : 'catalogStatusStopped');
      ovSshStatus.className = `tag tag-dot ${running ? 'tag-good' : ''}`.trim();
    }
    const sysSsh = $('system-ssh-summary');
    if (sysSsh) sysSsh.textContent = `${t(running ? 'catalogStatusRunning' : 'catalogStatusStopped')} · ${sshSummaryText}`;

    const badge = $('ssh-status-badge');
    if (badge) {
      badge.textContent = t(running ? 'catalogStatusRunning' : 'catalogStatusStopped');
      badge.className = `tag tag-dot ${running ? 'tag-good' : ''}`.trim();
    }
    text('ssh-port-value', String(port));

    const toggleBtn = $('ssh-toggle-btn');
    if (toggleBtn) {
      toggleBtn.textContent = t(enabled ? 'catalogDisable' : 'catalogEnable');
      toggleBtn.disabled = sshBusy || !isAdmin;
    }

    const pwToggle = $('ssh-password-auth-toggle');
    if (pwToggle) {
      pwToggle.checked = passwordAuth;
      pwToggle.disabled = sshBusy || !isAdmin || (passwordAuth && keys.length === 0);
    }
    const pwSafety = $('ssh-password-safety-note');
    if (pwSafety) pwSafety.hidden = keys.length > 0;

    const addBtn = $('ssh-add-key-btn');
    if (addBtn) addBtn.disabled = sshBusy || !isAdmin;

    const list = $('ssh-keys-list');
    const empty = $('ssh-keys-empty');
    if (empty) empty.hidden = keys.length > 0;
    if (list) {
      list.replaceChildren();
      for (const item of keys) {
        const keyType = item.type || item.key_type || 'ssh';
        const fp = item.fingerprint || item.id || '—';
        const comment = item.comment || '';
        const li = element('li', 'ssh-key-row');
        const meta = element('div', 'ssh-key-meta');
        const top = element('div', 'ssh-key-top');
        top.append(element('span', 'tag', keyType));
        if (comment) top.append(element('strong', '', comment));
        const fpRow = element('div', 'ssh-key-fp-row');
        fpRow.append(element('code', 'ssh-key-fp', fp));
        if (fp && fp !== '—') {
          const copyBtn = element('button', 'text-button btn-sm ssh-copy-btn');
          copyBtn.type = 'button';
          copyBtn.append(icon('copy'), element('span', '', t('sshCopyFingerprint')));
          copyBtn.addEventListener('click', async () => {
            try {
              await copyToClipboard(fp);
              const label = copyBtn.querySelector('span');
              if (label) label.textContent = t('sshCopiedShort');
              copyBtn.classList.add('is-copied');
              window.setTimeout(() => {
                if (label) label.textContent = t('sshCopyFingerprint');
                copyBtn.classList.remove('is-copied');
              }, 1800);
            } catch (_) {}
          });
          fpRow.append(copyBtn);
        }
        meta.append(top, fpRow);
        const actions = element('div', 'ssh-key-actions');
        const removeBtn = element('button', 'secondary-button danger-button btn-sm', t('sshRemoveKey'));
        removeBtn.type = 'button';
        removeBtn.disabled = sshBusy || !isAdmin;
        removeBtn.addEventListener('click', () => void removeSshKey(item));
        actions.append(removeBtn);
        li.append(meta, actions);
        list.append(li);
      }
    }
    renderCatalogSolutions();
  }

  async function loadSshService(authenticate = false) {
    if (sshLoading) return;
    sshLoading = true;
    try {
      const data = await apiJson(sshApiPath + (authenticate ? '?authenticate=1' : ''));
      sshAuthRequired = false;
      sshSnapshot = data;
      text('ssh-message', '');
    } catch (error) {
      if (error.status === 401) {
        sshAuthRequired = true;
        sshSnapshot = null;
      } else {
        sshAuthRequired = false;
        sshSnapshot = null;
      }
    } finally {
      sshLoading = false;
      renderSshService();
    }
  }

  async function mutateSsh(payload, successKey) {
    if (sshBusy) return;
    sshBusy = true;
    renderSshService();
    text('ssh-message', '');
    try {
      const data = await apiJson(sshApiPath, { method: 'POST', body: payload });
      if (data && typeof data === 'object' && ('enabled' in data || 'authorized_keys' in data)) {
        sshSnapshot = data;
      } else {
        await loadSshService(false);
      }
      if (successKey) text('ssh-message', t(successKey));
      if (typeof loadAuthStatus === 'function') void loadAuthStatus(false);
    } catch (error) {
      text('ssh-message', error.detail || (error.status === 401 || error.status === 403
        ? t('updateSignInFailed') : t('sshActionFailed')));
    } finally {
      sshBusy = false;
      renderSshService();
    }
  }

  async function addSshKey(event) {
    event.preventDefault();
    const input = $('ssh-new-key-input');
    const key = (input?.value ?? '').trim();
    if (!key || !/^(?:ssh-|ecdsa-|sk-ssh-|sk-ecdsa-)/.test(key)) {
      text('ssh-message', t('sshKeyInvalid'));
      return;
    }
    await mutateSsh({ action: 'add_key', public_key: key }, 'sshKeyAdded');
    if (input && !textContentEquals('ssh-message', t('sshActionFailed'))) input.value = '';
  }

  function textContentEquals(id, expected) {
    return $(id)?.textContent === expected;
  }

  async function removeSshKey(item) {
    if (!window.confirm(t('sshRemoveKeyConfirm'))) return;
    await mutateSsh({
      action: 'remove_key',
      id: item.id || item.fingerprint
    }, 'sshKeyRemoved');
  }

  // ---------------------------------------------------------------------------
  // 5. Cooling & Fan Control Card (in Hardware -> Status)
  // ---------------------------------------------------------------------------
  function defaultCurve() {
    return [
      { temp_c: 55, pwm: 45 },
      { temp_c: 65, pwm: 70 },
      { temp_c: 75, pwm: 100 }
    ];
  }

  function updateCoolingModeHint() {
    const mode = $('cooling-mode-select')?.value || 'standard';
    text('cooling-mode-hint', t(mode === 'external_air_no_tach' ? 'coolingModeExternalHint' : 'coolingModeStandardHint'));
  }

  function syncManualPwmState() {
    const enabled = Boolean($('cooling-manual-toggle')?.checked);
    const input = $('cooling-manual-pwm');
    if (input) input.disabled = !enabled || coolingBusy;
  }

  function populateCoolingForm(settings) {
    if (!settings) return;
    const modeSelect = $('cooling-mode-select');
    if (modeSelect) modeSelect.value = settings.mode || 'standard';
    if ($('cooling-min-rpm')) $('cooling-min-rpm').value = String(settings.min_fan_rpm ?? 600);
    if ($('cooling-min-pwm')) $('cooling-min-pwm').value = String(settings.min_fan_pwm ?? 20);
    const hasManual = settings.manual_pwm !== null && settings.manual_pwm !== undefined;
    if ($('cooling-manual-toggle')) $('cooling-manual-toggle').checked = hasManual;
    if ($('cooling-manual-pwm')) $('cooling-manual-pwm').value = String(hasManual ? settings.manual_pwm : 70);

    const curve = Array.isArray(settings.fan_curve) && settings.fan_curve.length >= 3
      ? settings.fan_curve.slice(0, 3) : defaultCurve();
    for (let i = 0; i < 3; i++) {
      const pt = curve[i] || defaultCurve()[i];
      if ($(`cooling-curve-temp-${i}`)) $(`cooling-curve-temp-${i}`).value = String(pt.temp_c);
      if ($(`cooling-curve-pwm-${i}`)) $(`cooling-curve-pwm-${i}`).value = String(pt.pwm);
    }
    updateCoolingModeHint();
    syncManualPwmState();
  }

  function renderCoolingCard() {
    const card = $('cooling-control-card');
    if (!card) return;
    if (coolingSnapshot === null && !coolingAuthRequired) {
      card.hidden = true;
      return;
    }
    card.hidden = false;
    const authBox = $('cooling-auth-box');
    const body = $('cooling-workspace');
    if (authBox) authBox.hidden = !coolingAuthRequired;
    if (body) body.hidden = coolingAuthRequired || coolingSnapshot === null;
    if (!coolingSnapshot) return;

    const isAdmin = typeof authState !== 'undefined' && authState === 'authenticated' && authStatus?.role === 'admin';
    const saveBtn = $('cooling-save-btn');
    if (saveBtn) saveBtn.disabled = coolingBusy || !isAdmin;

    const mode = coolingSnapshot.mode || coolingSnapshot.settings?.mode || 'standard';
    const badge = $('cooling-active-mode-badge');
    if (badge) {
      badge.textContent = t(mode === 'external_air_no_tach' ? 'coolingModeExternalShort' : 'coolingModeStandardShort');
      badge.className = `tag ${mode === 'external_air_no_tach' ? 'tag-warning' : 'tag-good'}`.trim();
    }

    // Live Fan Channels RPM summary
    const fansWrap = $('cooling-fan-channels');
    if (fansWrap) {
      fansWrap.replaceChildren();
      const channels = Array.isArray(coolingSnapshot.fans_rpm) ? coolingSnapshot.fans_rpm : [];
      if (channels.length) {
        channels.forEach((rpm, idx) => {
          const pill = element('span', 'tag tabular-nums', t('coolingFanChannel', {
            index: String(idx + 1),
            rpm: displayValue(rpm)
          }));
          fansWrap.append(pill);
        });
      } else if (coolingSnapshot.fan_rpm !== undefined && coolingSnapshot.fan_rpm !== null) {
        fansWrap.append(element('span', 'tag tabular-nums', `${displayValue(coolingSnapshot.fan_rpm)} RPM`));
      } else {
        fansWrap.append(element('span', 'muted', t('fanSpeedNoData')));
      }
      if (coolingSnapshot.fan_pwm !== undefined && coolingSnapshot.fan_pwm !== null) {
        fansWrap.append(element('span', 'tag tag-accent tabular-nums', `PWM ${displayValue(coolingSnapshot.fan_pwm)}%`));
      }
    }

    // Voltage capability readout
    const voltEl = $('cooling-voltage-capability');
    if (voltEl) {
      const vAvail = typeof authStatus !== 'undefined' && authStatus?.voltage_available !== undefined
        ? authStatus.voltage_available : undefined;
      if (vAvail === true) {
        voltEl.textContent = t('coolingVoltageSupported');
        voltEl.className = 'tag tag-good';
        voltEl.hidden = false;
      } else if (vAvail === false) {
        voltEl.textContent = t('coolingVoltageFixed');
        voltEl.className = 'tag';
        voltEl.hidden = false;
      } else {
        voltEl.hidden = true;
      }
    }

    if (!coolingFormDirty && coolingSnapshot.settings) {
      populateCoolingForm(coolingSnapshot.settings);
    }
    syncManualPwmState();
    if (typeof renderOverviewQuickControls === 'function') renderOverviewQuickControls();
    if (typeof renderBoardFansAndCooling === 'function') renderBoardFansAndCooling();
  }

  async function loadCooling(authenticate = false) {
    if (coolingLoading) return;
    coolingLoading = true;
    try {
      const data = await apiJson(coolingApiPath + (authenticate ? '?authenticate=1' : ''));
      coolingAuthRequired = false;
      coolingSnapshot = data;
      if (typeof installedViews !== 'undefined') installedViews.hardware = true;
    } catch (error) {
      if (error.status === 401) {
        coolingAuthRequired = true;
        coolingSnapshot = null;
      } else {
        coolingAuthRequired = false;
        coolingSnapshot = null;
      }
    } finally {
      coolingLoading = false;
      renderCoolingCard();
    }
  }

  async function saveCooling(event) {
    event.preventDefault();
    if (coolingBusy) return;
    const mode = $('cooling-mode-select')?.value || 'standard';
    const minFanRpm = Number($('cooling-min-rpm')?.value);
    const minFanPwm = Number($('cooling-min-pwm')?.value);
    const manualEnabled = Boolean($('cooling-manual-toggle')?.checked);
    const manualPwm = manualEnabled ? Number($('cooling-manual-pwm')?.value) : null;

    const fanCurve = [];
    for (let i = 0; i < 3; i++) {
      const tempC = Number($(`cooling-curve-temp-${i}`)?.value);
      const pwm = Number($(`cooling-curve-pwm-${i}`)?.value);
      fanCurve.push({ temp_c: tempC, pwm });
    }

    if (!Number.isInteger(minFanRpm) || minFanRpm < 100 || minFanRpm > 3000
        || !Number.isInteger(minFanPwm) || minFanPwm < 20 || minFanPwm > 100
        || (manualEnabled && (!Number.isInteger(manualPwm) || manualPwm < 20 || manualPwm > 100))) {
      text('cooling-save-message', t('coolingValidationError'));
      return;
    }
    for (let i = 0; i < fanCurve.length; i++) {
      const pt = fanCurve[i];
      if (!Number.isInteger(pt.temp_c) || pt.temp_c < 30 || pt.temp_c > 85
          || !Number.isInteger(pt.pwm) || pt.pwm < 20 || pt.pwm > 100
          || (i > 0 && pt.temp_c <= fanCurve[i - 1].temp_c)) {
        text('cooling-save-message', t('coolingCurveValidationError'));
        return;
      }
    }

    coolingBusy = true;
    renderCoolingCard();
    text('cooling-save-message', '');
    try {
      const updated = await apiJson(coolingApiPath, {
        method: 'POST',
        body: {
          mode,
          min_fan_rpm: minFanRpm,
          min_fan_pwm: minFanPwm,
          manual_pwm: manualPwm,
          fan_curve: fanCurve
        }
      });
      coolingSnapshot = updated;
      coolingFormDirty = false;
      text('cooling-save-message', t('coolingSaved'));
      if (typeof loadAuthStatus === 'function') void loadAuthStatus(false);
    } catch (error) {
      text('cooling-save-message', error.detail || (error.status === 401 || error.status === 403
        ? t('updateSignInFailed') : t('coolingSaveFailed')));
    } finally {
      coolingBusy = false;
      renderCoolingCard();
    }
  }

  function bindServices() {
    // Immediate Initial Password Setup Banner
    const openPwBtn = $('initial-password-open-btn');
    if (openPwBtn) {
      openPwBtn.addEventListener('click', () => {
        initialPwExpanded = true;
        renderInitialPasswordBanner();
        $('initial-new-password')?.focus();
      });
    }
    const cancelPwBtn = $('initial-password-cancel');
    if (cancelPwBtn) {
      cancelPwBtn.addEventListener('click', () => {
        initialPwExpanded = false;
        text('initial-password-message', '');
        renderInitialPasswordBanner();
      });
    }
    const initialPwForm = $('initial-password-form');
    if (initialPwForm) initialPwForm.addEventListener('submit', event => void submitInitialPassword(event));

    const reauthBtn = $('initial-password-reauth-btn');
    if (reauthBtn) {
      reauthBtn.addEventListener('click', () => {
        const doneNotice = $('initial-password-done');
        if (doneNotice) doneNotice.hidden = true;
        if (typeof triggerSignIn === 'function') void triggerSignIn();
      });
    }

    // Users page
    const usersSignIn = $('users-sign-in-button');
    if (usersSignIn) usersSignIn.addEventListener('click', () => void triggerSignIn('users-auth-message'));
    const userForm = $('users-editor-form');
    if (userForm) userForm.addEventListener('submit', event => void saveUserForm(event));
    const userReset = $('user-edit-reset');
    if (userReset) {
      userReset.addEventListener('click', () => {
        if ($('user-edit-username')) $('user-edit-username').value = '';
        if ($('user-edit-role')) $('user-edit-role').value = 'operator';
        if ($('user-edit-password')) $('user-edit-password').value = '';
        if ($('user-edit-confirm')) $('user-edit-confirm').value = '';
        text('user-edit-message', '');
      });
    }

    // Catalog solutions & marketplace filters
    const catalogSignIn = $('catalog-solutions-sign-in');
    if (catalogSignIn) catalogSignIn.addEventListener('click', () => void triggerSignIn('catalog-solutions-message'));
    const catNav = $('catalog-categories');
    if (catNav && catNav.children) {
      for (const btn of catNav.children) {
        const cat = btn.dataset?.catalogCat;
        if (!cat) continue;
        btn.addEventListener('click', () => {
          catalogCategory = cat;
          renderCatalogSolutions();
        });
      }
    }
    const statusWrap = $('catalog-status-filter');
    if (statusWrap && statusWrap.children) {
      for (const btn of statusWrap.children) {
        const st = btn.dataset?.catalogStatus;
        if (!st) continue;
        btn.addEventListener('click', () => {
          catalogStatusFilter = st;
          renderCatalogSolutions();
        });
      }
    }
    const searchInput = $('catalog-search');
    if (searchInput) {
      searchInput.addEventListener('input', () => {
        catalogSearchQuery = searchInput.value || '';
        renderCatalogSolutions();
      });
    }
    const catalogRefreshBtn = $('catalog-refresh-btn');
    if (catalogRefreshBtn) {
      catalogRefreshBtn.addEventListener('click', () => {
        void loadCatalogSolutions(false);
        void loadSshService(false);
        if (typeof loadBoardSupport === 'function') void loadBoardSupport(false, false);
      });
    }
    const detailDialog = $('catalog-detail-dialog');
    const detailClose = $('catalog-detail-close');
    if (detailClose) detailClose.addEventListener('click', closeCatalogDetail);
    if (detailDialog) {
      detailDialog.addEventListener('click', event => {
        if (event.target === detailDialog) closeCatalogDetail();
      });
      detailDialog.addEventListener('close', () => { catalogDetailItemId = null; });
    }

    const boardCheckBtn = $('board-support-check');
    if (boardCheckBtn) {
      boardCheckBtn.addEventListener('click', () => {
        if (typeof loadBoardSupport === 'function') void loadBoardSupport(false, true);
      });
    }

    // SSH service panel
    const sshSignIn = $('ssh-sign-in-btn');
    if (sshSignIn) sshSignIn.addEventListener('click', () => void triggerSignIn('ssh-message'));
    const sshToggle = $('ssh-toggle-btn');
    if (sshToggle) {
      sshToggle.addEventListener('click', () => {
        if (!sshSnapshot) return;
        void mutateSsh({
          action: 'configure',
          enabled: !sshSnapshot.enabled,
          password_auth: sshSnapshot.password_auth !== false
        }, 'sshUpdated');
      });
    }
    const sshPwToggle = $('ssh-password-auth-toggle');
    if (sshPwToggle) {
      sshPwToggle.addEventListener('change', () => {
        if (!sshSnapshot) return;
        void mutateSsh({
          action: 'configure',
          enabled: Boolean(sshSnapshot.enabled),
          password_auth: sshPwToggle.checked
        }, 'sshUpdated');
      });
    }
    const sshKeyForm = $('ssh-add-key-form');
    if (sshKeyForm) sshKeyForm.addEventListener('submit', event => void addSshKey(event));

    // Cooling control panel
    const coolingSignIn = $('cooling-sign-in-btn');
    if (coolingSignIn) coolingSignIn.addEventListener('click', () => void triggerSignIn('cooling-save-message'));
    const coolingForm = $('cooling-control-form');
    if (coolingForm) {
      coolingForm.addEventListener('input', () => { coolingFormDirty = true; });
      coolingForm.addEventListener('change', () => { coolingFormDirty = true; });
      coolingForm.addEventListener('submit', event => void saveCooling(event));
    }
    const coolingMode = $('cooling-mode-select');
    if (coolingMode) coolingMode.addEventListener('change', updateCoolingModeHint);
    const manualToggle = $('cooling-manual-toggle');
    if (manualToggle) manualToggle.addEventListener('change', syncManualPwmState);
  }

  window.renderInitialPasswordBanner = renderInitialPasswordBanner;
  window.loadUsers = loadUsers;
  window.loadCatalogSolutions = loadCatalogSolutions;
  window.renderCatalogSolutions = renderCatalogSolutions;
  window.toggleCatalogSolution = toggleCatalogSolution;
  window.loadSshService = loadSshService;
  window.loadCooling = loadCooling;
  window.getCoolingSnapshot = () => coolingSnapshot;
  window.bindServices = bindServices;
})();
