// Managed Users, Immediate Password Setup, Catalog Solutions, SSH Service & Cooling Controls.
(() => {
  const usersApiPath = '/api/v1/users';
  const catalogSolutionsApiPath = '/api/v1/catalog/solutions';
  const sshApiPath = '/api/v1/services/ssh';
  const mcpApiPath = '/api/v1/services/mcp';
  const energySettingsApiPath = '/api/v1/energy/settings';
  const energyStatusApiPath = '/api/v1/energy/status';
  const energyDiscoverApiPath = '/api/v1/energy/discover';
  const energyTestApiPath = '/api/v1/energy/test';
  const smartlifeSettingsApiPath = '/api/v1/smartlife/settings';
  const smartlifeStatusApiPath = '/api/v1/smartlife/status';
  const smartlifeDiscoverApiPath = '/api/v1/smartlife/discover';
  const smartlifeTestApiPath = '/api/v1/smartlife/test';
  const devfeeApiPath = '/api/v1/devfee';
  const coolingApiPath = '/api/v1/cooling';
  const coolingPwmApiPath = '/api/v1/cooling/pwm';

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
  let lastCatalogRenderKey = null;
  let lastCatalogDetailKey = null;

  let sshSnapshot = null;
  let sshAuthRequired = false;
  let sshLoading = false;
  let sshBusy = false;

  let energySettings = null;
  let energyStatus = null;
  let energyBusy = false;
  let energyDiscoverBusy = false;

  let smartlifeSettings = null;
  let smartlifeStatus = null;
  let smartlifeBusy = false;
  let smartlifeDiscoverBusy = false;

  let mcpSnapshot = null;
  let mcpRevealedToken = '';
  let mcpBusy = false;

  let devfeeSnapshot = null;
  let devfeeAuthRequired = false;
  let devfeeLoading = false;
  let devfeeBusy = false;
  let devfeeProbing = false;
  let devfeeCopyTimer = null;

  let coolingSnapshot = null;
  let coolingAuthRequired = false;
  let coolingLoading = false;
  let coolingBusy = false;
  let coolingFormDirty = false;
  let coolingCurvePoints = [
    { temp_c: 55, pwm: 45 },
    { temp_c: 65, pwm: 70 },
    { temp_c: 75, pwm: 100 }
  ];
  let coolingCurveEnabled = true;
  let coolingUiMode = 'curve';
  let coolingCurveDirty = false;
  let coolingDragIndex = -1;
  let coolingLivePwmBusy = false;
  let coolingLivePwmDirty = false;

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

  function isEnergyId(id) {
    return id === 'tapo-kasa-energy' || id === 'tapo_kasa_energy' || id === 'energy' || id === 'tapo';
  }

  function isSmartlifeId(id) {
    return id === 'smartlife' || id === 'smartlife-tuya' || id === 'smartlife_tuya' || id === 'tuya';
  }

  function isMcpId(id) {
    return id === 'mcp-server' || id === 'mcp_server' || id === 'mcp';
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
    if (isEnergyId(id)) return t('catalogEnergyTitle');
    if (isSmartlifeId(id)) return t('catalogSmartlifeTitle');
    if (isMcpId(id)) return t('catalogMcpTitle');
    return entry.name || entry.title || id;
  }

  function formatPlugLiveLine(prefix, statusObj, fallbackConfigured) {
    if (!statusObj || typeof statusObj !== 'object') return fallbackConfigured;
    const power = statusObj.power_w ?? statusObj.watts;
    const hasPower = power != null && Number.isFinite(Number(power));
    const connected = Boolean(statusObj.connected ?? statusObj.online) || hasPower;
    if (connected) {
      const parts = [];
      if (hasPower) {
        parts.push(`${displayValue(Math.round(Number(power)))} ${t('unitW')}`);
      }
      const v = statusObj.voltage_v;
      if (v != null && Number.isFinite(Number(v)) && Number(v) > 0) {
        parts.push(`${displayValue(Math.round(Number(v)))} ${t('unitV')}`);
      }
      const a = statusObj.current_a;
      if (a != null && Number.isFinite(Number(a)) && Number(a) >= 0) {
        parts.push(`${displayValue(Number(Number(a).toFixed(1)))} ${t('unitA')}`);
      }
      const today = statusObj.kwh_today ?? statusObj.today_kwh ?? statusObj.energy_today_kwh
        ?? (statusObj.wh_today != null ? Number(statusObj.wh_today) / 1000 : null);
      if (!parts.length && today != null && Number.isFinite(Number(today))) {
        parts.push(`${displayValue(Number(Number(today).toFixed(1)))} ${t('unitKwh')}`);
      }
      if (!parts.length) {
        const model = statusObj.model || statusObj.alias || prefix;
        if (model) parts.push(String(model));
      }
      if (parts.length) return parts.join(' · ');
      return t('plugStatusConnected');
    }
    if (statusObj.error || statusObj.last_error) return t('plugStatusError');
    if (statusObj.configured === true) return t('catalogStatusActive');
    return fallbackConfigured;
  }

  function solutionLiveMetrics(entry) {
    const id = String(entry.id ?? '');
    const meta = (entry.meta && typeof entry.meta === 'object') ? entry.meta : {};
    const installed = entry.installed !== false;
    const enabled = Boolean(entry.enabled);
    if (!installed) {
      if (isEnergyId(id)) return t('catalogEnergyInstallHint');
      if (isSmartlifeId(id)) return t('catalogSmartlifeInstallHint');
      if (isMcpId(id)) return t('catalogMcpInstallHint');
      return t('catalogStatusAvailable');
    }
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
    if (isEnergyId(id)) {
      if (!enabled) return t('catalogStatusDisabled');
      const hasMeta = meta.watts != null || meta.power_w != null || meta.connected != null || meta.configured != null || meta.voltage_v != null;
      const statusObj = (energyStatus || hasMeta) ? { ...meta, ...(energyStatus || {}) } : null;
      return formatPlugLiveLine('Tapo', statusObj, t('plugStatusNotConfigured'));
    }
    if (isSmartlifeId(id)) {
      if (!enabled) return t('catalogStatusDisabled');
      const hasMeta = meta.watts != null || meta.power_w != null || meta.connected != null || meta.configured != null || meta.voltage_v != null;
      const statusObj = (smartlifeStatus || hasMeta) ? { ...meta, ...(smartlifeStatus || {}) } : null;
      return formatPlugLiveLine('Smart Life', statusObj, t('plugStatusNotConfigured'));
    }
    if (isMcpId(id)) {
      const running = entry.running !== undefined ? Boolean(entry.running) : enabled;
      if (!running) return t('catalogStatusStopped');
      const ro = (mcpSnapshot?.read_only ?? meta.read_only ?? entry.read_only) !== false;
      return t('catalogMcpActiveSummary', {
        mode: t(ro ? 'mcpModeReadOnlyShort' : 'mcpModeReadWriteShort')
      });
    }
    return t(enabled ? 'catalogStatusActive' : 'catalogStatusDisabled');
  }

  function solutionFullDescription(entry) {
    const id = String(entry.id ?? '');
    if (isSshId(id)) return t('catalogSshFullDesc');
    if (isTelemetryId(id)) return t('catalogTelemetryDesc');
    if (isDebugId(id)) return t('catalogDebugDesc');
    if (isEnergyId(id)) return t('catalogEnergyDesc');
    if (isSmartlifeId(id)) return t('catalogSmartlifeDesc');
    if (isMcpId(id)) return t('catalogMcpDesc');
    return entry.description || '';
  }

  function buildCatalogItems() {
    const bs = typeof getBoardSupportSnapshot === 'function' ? getBoardSupportSnapshot() : null;
    const resolvedVer = typeof resolvedOsVersion === 'function' ? resolvedOsVersion() : '';
    const osVersion = (resolvedVer && resolvedVer !== '—') ? resolvedVer : (bs?.osVersion || (bs?.installed?.revision ? `r${bs.installed.revision}` : '—'));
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
      const installed = entry.installed !== false;
      const enabled = Boolean(entry.enabled);
      const running = entry.running !== undefined ? Boolean(entry.running) : enabled;
      const active = installed && (kind === 'service' ? running : enabled);
      let category = 'core';
      let iconName = 'grid';
      let tone = 'tone-accent';
      let endpoints = ['/api/v1/catalog/solutions'];
      let shortcut = null;
      let removable = false;
      if (isSshId(id)) {
        category = 'service';
        iconName = 'terminal';
        tone = 'tone-violet';
        endpoints = ['/api/v1/services/ssh', '/api/v1/catalog/solutions'];
        shortcut = installed ? { kind: 'tab', tab: 'ssh', label: t('catalogConfigureSsh') } : null;
      } else if (isTelemetryId(id)) {
        category = 'telemetry';
        iconName = 'activity';
        tone = 'tone-mint';
        endpoints = ['/metrics', '/api/v1/telemetry/history'];
        shortcut = installed ? { kind: 'telemetry' } : null;
      } else if (isDebugId(id)) {
        category = 'diagnostics';
        iconName = 'bug';
        tone = 'tone-amber';
        endpoints = ['/api/v1/debug/snapshot', '/api/v1/debug/inventory'];
        shortcut = installed
          ? { kind: 'route', goto: 'debug', href: $('debug-nav-link')?.getAttribute('href') || '/overview/debug', label: t('catalogOpenDebug') }
          : null;
      } else if (isEnergyId(id)) {
        category = 'telemetry';
        iconName = 'plug';
        tone = 'tone-mint';
        removable = true;
        endpoints = ['/api/v1/energy/settings', '/api/v1/energy/status', '/api/v1/energy/discover', '/api/v1/energy/test'];
        shortcut = installed ? { kind: 'dialog', dialog: 'energy', label: t('unaActionConfigure') } : null;
      } else if (isSmartlifeId(id)) {
        category = 'telemetry';
        iconName = 'plug';
        tone = 'tone-amber';
        removable = true;
        endpoints = ['/api/v1/smartlife/settings', '/api/v1/smartlife/status', '/api/v1/smartlife/test'];
        shortcut = installed ? { kind: 'dialog', dialog: 'smartlife', label: t('unaActionConfigure') } : null;
      } else if (isMcpId(id)) {
        category = 'service';
        iconName = 'mcp';
        tone = 'tone-violet';
        removable = true;
        endpoints = ['/mcp', '/api/v1/services/mcp'];
        shortcut = installed ? { kind: 'dialog', dialog: 'mcp', label: t('unaActionConfigure') } : null;
      }
      const statusText = !installed
        ? t('catalogStatusAvailable')
        : kind === 'service'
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
        installed,
        installable: true,
        removable,
        toggleable: installed,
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
    let installedCount = 0;
    let energyInstalled = false;
    let smartlifeInstalled = false;
    let mcpInstalled = false;

    for (const entry of entries) {
      const id = String(entry.id ?? '');
      const kind = String(entry.kind ?? 'solution');
      const installed = entry.installed !== false;
      const enabled = Boolean(entry.enabled);
      const running = entry.running !== undefined ? Boolean(entry.running) : enabled;
      const isActive = installed && (kind === 'service' ? running : enabled);
      if (installed) installedCount++;
      if (isActive) activeCount++;

      const summary = solutionLiveMetrics(entry);
      const ver = entry.version ? String(entry.version) : 'v1.0.0';
      const statusText = !installed
        ? t('catalogStatusAvailable')
        : kind === 'service'
          ? t(running ? 'catalogStatusRunning' : 'catalogStatusStopped')
          : t(enabled ? 'catalogStatusActive' : 'catalogStatusDisabled');

      if (isSshId(id)) {
        const el = $('una-overview-ssh-summary');
        if (el && el.textContent !== summary) el.textContent = summary;
        const st = $('una-ov-ssh-status');
        if (st) {
          if (st.textContent !== statusText) st.textContent = statusText;
          const cls = `tag tag-dot ${running ? 'tag-good' : ''}`.trim();
          if (st.className !== cls) st.className = cls;
        }
        const verEl = $('una-ov-ssh-ver');
        if (verEl && verEl.textContent !== ver) verEl.textContent = ver;
      } else if (isTelemetryId(id)) {
        const el = $('una-overview-telemetry-summary');
        if (el && el.textContent !== summary) el.textContent = summary;
        const st = $('una-ov-tel-status');
        if (st) {
          if (st.textContent !== statusText) st.textContent = statusText;
          const cls = `tag tag-dot ${enabled ? 'tag-good' : ''}`.trim();
          if (st.className !== cls) st.className = cls;
        }
        const verEl = $('una-ov-tel-ver');
        if (verEl && verEl.textContent !== ver) verEl.textContent = ver;
      } else if (isDebugId(id)) {
        const el = $('una-overview-debug-summary');
        if (el && el.textContent !== summary) el.textContent = summary;
        const st = $('una-ov-dbg-status');
        if (st) {
          if (st.textContent !== statusText) st.textContent = statusText;
          const cls = `tag tag-dot ${enabled ? 'tag-good' : ''}`.trim();
          if (st.className !== cls) st.className = cls;
        }
        const verEl = $('una-ov-dbg-ver');
        if (verEl && verEl.textContent !== ver) verEl.textContent = ver;
      } else if (isEnergyId(id)) {
        energyInstalled = installed;
        const el = $('una-overview-energy-summary');
        if (el && el.textContent !== summary) el.textContent = summary;
        const st = $('una-ov-energy-status');
        if (st) {
          if (st.textContent !== statusText) st.textContent = statusText;
          const cls = `tag tag-dot ${isActive ? 'tag-good' : ''}`.trim();
          if (st.className !== cls) st.className = cls;
        }
        const verEl = $('una-ov-energy-ver');
        if (verEl && verEl.textContent !== ver) verEl.textContent = ver;
      } else if (isSmartlifeId(id)) {
        smartlifeInstalled = installed;
        const el = $('una-overview-smartlife-summary');
        if (el && el.textContent !== summary) el.textContent = summary;
        const st = $('una-ov-smartlife-status');
        if (st) {
          if (st.textContent !== statusText) st.textContent = statusText;
          const cls = `tag tag-dot ${isActive ? 'tag-good' : ''}`.trim();
          if (st.className !== cls) st.className = cls;
        }
        const verEl = $('una-ov-smartlife-ver');
        if (verEl && verEl.textContent !== ver) verEl.textContent = ver;
      } else if (isMcpId(id)) {
        mcpInstalled = installed;
        const el = $('una-overview-mcp-summary');
        if (el && el.textContent !== summary) el.textContent = summary;
        const st = $('una-ov-mcp-status');
        if (st) {
          if (st.textContent !== statusText) st.textContent = statusText;
          const cls = `tag tag-dot ${isActive ? 'tag-good' : ''}`.trim();
          if (st.className !== cls) st.className = cls;
        }
        const verEl = $('una-ov-mcp-ver');
        if (verEl && verEl.textContent !== ver) verEl.textContent = ver;
      }
    }

    if ($('una-ov-row-energy')) $('una-ov-row-energy').hidden = !energyInstalled;
    if ($('una-ov-row-smartlife')) $('una-ov-row-smartlife').hidden = !smartlifeInstalled;
    if ($('una-ov-row-mcp')) $('una-ov-row-mcp').hidden = !mcpInstalled;

    const modulesEl = $('una-hero-modules');
    if (modulesEl && entries.length > 0) {
      const nextText = t('unaModulesActiveSummary', {
        active: String(activeCount),
        total: String(installedCount || entries.length)
      });
      if (modulesEl.textContent !== nextText) modulesEl.textContent = nextText;
    }
    if (typeof syncHeaderDeviceIdentity === 'function') syncHeaderDeviceIdentity();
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
    } else if (item.shortcut.kind === 'dialog') {
      const btn = element('button', 'secondary-button btn-sm', item.shortcut.label);
      btn.type = 'button';
      btn.addEventListener('click', () => {
        if (closeDialog) closeCatalogDetail();
        openModuleConfigDialog(item.shortcut.dialog);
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
    lastCatalogDetailKey = null;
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
      const isAdmin = typeof authState === 'undefined' || authState !== 'authenticated' || authStatus?.role === 'admin';
      if (item.installable && !item.installed) {
        const installBtn = element('button', 'primary-button btn-sm', t('catalogInstall'));
        installBtn.type = 'button';
        installBtn.disabled = item.busy || !isAdmin;
        installBtn.addEventListener('click', () => {
          closeCatalogDetail();
          void installCatalogSolution(item.id);
        });
        actionsEl.append(installBtn);
      } else if (item.toggleable) {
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
      if (item.installed && item.removable) {
        const rmBtn = element('button', 'text-button btn-sm danger-text-btn', t('catalogUninstallBtn'));
        rmBtn.type = 'button';
        rmBtn.disabled = item.busy || !isAdmin;
        rmBtn.addEventListener('click', () => {
          closeCatalogDetail();
          void uninstallCatalogSolution(item.id);
        });
        actionsEl.append(rmBtn);
      }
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

    if (solutionsAuthRequired) {
      if (lastCatalogRenderKey !== 'auth') {
        lastCatalogRenderKey = 'auth';
        grid.replaceChildren();
      }
      return;
    }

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
        const nextCount = String(counts[cat] ?? 0);
        if (badge && badge.textContent !== nextCount) badge.textContent = nextCount;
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

    const isAdmin = typeof authState === 'undefined' || authState !== 'authenticated' || authStatus?.role === 'admin';
    const renderKey = JSON.stringify([
      uiLocale,
      isAdmin,
      allItems.length,
      filtered.map(item => [
        item.id,
        item.title,
        item.version,
        item.categoryLabel,
        item.statusText,
        item.statusGood,
        item.description,
        item.metrics,
        item.toggleable,
        item.installed,
        item.installable,
        item.removable,
        item.enabled,
        item.busy,
        item.iconName,
        item.tone,
        item.shortcut
      ])
    ]);

    if (renderKey !== lastCatalogRenderKey) {
      lastCatalogRenderKey = renderKey;
      grid.replaceChildren();
      if (!filtered.length) {
        grid.append(element('p', 'market-empty', t(allItems.length ? 'catalogNoMatches' : 'catalogSolutionsEmpty')));
      } else {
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
          if (item.installable && !item.installed) {
            const installBtn = element('button', 'primary-button btn-sm', t('catalogInstall'));
            installBtn.type = 'button';
            installBtn.disabled = item.busy || !isAdmin;
            installBtn.addEventListener('click', () => void installCatalogSolution(item.id));
            footer.append(installBtn);
          } else if (item.toggleable) {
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
          detailsBtn.addEventListener('click', () => {
            lastCatalogDetailKey = null;
            openCatalogDetail(item);
          });
          footer.append(detailsBtn);

          card.append(head, desc, metricsStrip, footer);
          grid.append(card);
        }
      }
    }

    if (catalogDetailItemId) {
      const updated = allItems.find(i => i.id === catalogDetailItemId);
      if (updated) {
        const detailKey = JSON.stringify([isAdmin, updated]);
        if (detailKey !== lastCatalogDetailKey) {
          lastCatalogDetailKey = detailKey;
          openCatalogDetail(updated);
        }
      }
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
      const entries = normalizeSolutions(data);
      for (const entry of entries) {
        const id = String(entry.id ?? '');
        if (entry.installed !== false) {
          if (isEnergyId(id)) void loadEnergyModule(false);
          else if (isSmartlifeId(id)) void loadSmartlifeModule(false);
          else if (isMcpId(id)) void loadMcpService(false);
        }
      }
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

  async function mutateCatalogSolution(id, payload, openAfterInstall = false) {
    if (!id || solutionsBusy.has(id)) return false;
    solutionsBusy.add(id);
    renderCatalogSolutions();
    text('catalog-solutions-message', '');
    try {
      await apiJson(catalogSolutionsApiPath, {
        method: 'POST',
        body: { id, ...payload }
      });
      await loadCatalogSolutions(false);
      if (payload.installed === true && payload.enabled !== false) {
        text('catalog-solutions-message', t('catalogModuleSavedInNand'));
      }
      if (typeof loadAuthStatus === 'function') void loadAuthStatus(false);
      if (isSshId(id)) {
        void loadSshService(false);
        if (openAfterInstall && typeof switchUnaTab === 'function') switchUnaTab('ssh');
      } else if (isTelemetryId(id)) {
        if (typeof loadTelemetryHistory === 'function') void loadTelemetryHistory();
      } else if (isDebugId(id)) {
        if (typeof loadDebugPage === 'function' && main.dataset.view === 'debug') void loadDebugPage(false);
      } else if (isEnergyId(id)) {
        if (payload.installed === false) {
          energySettings = null;
          energyStatus = null;
          closeDialogById('energy-config-dialog');
        } else if (openAfterInstall) {
          openModuleConfigDialog('energy');
        }
      } else if (isSmartlifeId(id)) {
        if (payload.installed === false) {
          smartlifeSettings = null;
          smartlifeStatus = null;
          closeDialogById('smartlife-config-dialog');
        } else if (openAfterInstall) {
          openModuleConfigDialog('smartlife');
        }
      } else if (isMcpId(id)) {
        if (payload.installed === false) {
          mcpSnapshot = null;
          mcpRevealedToken = '';
          closeDialogById('mcp-config-dialog');
        } else if (openAfterInstall) {
          openModuleConfigDialog('mcp');
        }
      }
      return true;
    } catch (error) {
      text('catalog-solutions-message', error.detail || (error.status === 401 || error.status === 403
        ? t('updateSignInFailed') : t('errorUnavailable')));
      return false;
    } finally {
      solutionsBusy.delete(id);
      renderCatalogSolutions();
    }
  }

  async function toggleCatalogSolution(id, enabled) {
    return mutateCatalogSolution(id, { installed: true, enabled }, false);
  }

  async function installCatalogSolution(id) {
    return mutateCatalogSolution(id, { installed: true, enabled: true }, true);
  }

  async function uninstallCatalogSolution(id) {
    if (!window.confirm(t('catalogUninstallConfirm'))) return false;
    return mutateCatalogSolution(id, { installed: false, enabled: false }, false);
  }

  function closeDialogById(id) {
    const dialog = $(id);
    if (!dialog) return;
    if (typeof dialog.close === 'function' && dialog.open) dialog.close();
    else dialog.removeAttribute?.('open');
  }

  function showDialogById(id) {
    const dialog = $(id);
    if (!dialog) return;
    if (typeof dialog.showModal === 'function') {
      if (!dialog.open) dialog.showModal();
    } else {
      dialog.setAttribute?.('open', '');
    }
  }

  function openModuleConfigDialog(kind) {
    if (kind === 'energy') {
      text('energy-config-message', '');
      text('energy-discover-status', '');
      showDialogById('energy-config-dialog');
      void loadEnergyModule(true);
    } else if (kind === 'smartlife') {
      text('smartlife-config-message', '');
      showDialogById('smartlife-config-dialog');
      void loadSmartlifeModule(true);
    } else if (kind === 'mcp') {
      text('mcp-config-message', '');
      mcpRevealedToken = '';
      showDialogById('mcp-config-dialog');
      void loadMcpService(true, true);
    }
  }

  // ---------------------------------------------------------------------------
  // 3b. Tapo / Kasa Energy Config Dialog
  // ---------------------------------------------------------------------------
  function renderEnergyDialog(populateForm = false) {
    const isAdmin = typeof authState === 'undefined' || authState !== 'authenticated' || authStatus?.role === 'admin';
    const st = energyStatus || {};
    const cfg = energySettings || {};
    const powerVal = st.power_w ?? st.watts;
    const connected = Boolean(st.connected ?? st.online) || (powerVal != null && Number.isFinite(Number(powerVal)));
    const configured = Boolean(st.configured ?? cfg.configured ?? String(cfg.host || '').trim());
    const solEntry = normalizeSolutions(solutionsSnapshot).find(e => isEnergyId(String(e.id ?? '')));
    const enabled = solEntry ? Boolean(solEntry.enabled) : Boolean(cfg.enabled);
    const hasErr = Boolean(st.error || st.last_error);
    const pill = $('energy-status-pill');
    if (pill) {
      pill.textContent = connected ? t('plugStatusConnected')
        : hasErr ? t('plugStatusError')
          : (configured && enabled) ? t('catalogStatusActive')
            : t('plugStatusNotConfigured');
      pill.className = `tag tag-dot ${(connected || (configured && enabled && !hasErr)) ? 'tag-good' : hasErr ? 'tag-danger' : ''}`.trim();
    }
    if ($('energy-live-model')) {
      const mParts = [st.model, st.alias].filter(Boolean);
      text('energy-live-model', mParts.length ? mParts.join(' · ') : '—');
    }
    if ($('energy-live-power')) {
      const p = st.power_w ?? st.watts;
      text('energy-live-power', p != null && Number.isFinite(Number(p))
        ? `${displayValue(Math.round(Number(p)))} ${t('unitW')}` : '—');
    }
    if ($('energy-live-va')) {
      const v = st.voltage_v;
      const a = st.current_a;
      const parts = [];
      if (v != null && Number.isFinite(Number(v))) parts.push(`${displayValue(Number(Number(v).toFixed(1)))} ${t('unitV')}`);
      if (a != null && Number.isFinite(Number(a))) parts.push(`${displayValue(Number(Number(a).toFixed(2)))} ${t('unitA')}`);
      text('energy-live-va', parts.length ? parts.join(' / ') : '—');
    }
    if ($('energy-live-today')) {
      const kwh = st.kwh_today ?? st.today_kwh ?? st.energy_today_kwh
        ?? (st.wh_today != null ? Number(st.wh_today) / 1000 : null);
      text('energy-live-today', kwh != null && Number.isFinite(Number(kwh))
        ? `${displayValue(Number(Number(kwh).toFixed(2)))} ${t('unitKwh')}` : '—');
    }

    if (populateForm) {
      if ($('energy-protocol')) $('energy-protocol').value = cfg.protocol || 'auto';
      if ($('energy-host')) $('energy-host').value = cfg.host || '';
      if ($('energy-email')) $('energy-email').value = cfg.email || '';
      const pw = $('energy-password');
      if (pw) {
        pw.value = '';
        pw.placeholder = cfg.password_set ? '••••••••' : '';
      }
      if ($('energy-poll-interval')) $('energy-poll-interval').value = String(cfg.poll_interval_secs ?? 15);
      if ($('energy-price-kwh')) {
        $('energy-price-kwh').value = cfg.electricity_price != null ? String(cfg.electricity_price) : '';
      }
      const guide = $('energy-setup-guide');
      if (guide) {
        const configured = Boolean(String(cfg.host || '').trim() || connected);
        guide.open = !configured;
      }
    }

    if ($('energy-toggle-btn')) {
      $('energy-toggle-btn').textContent = t(enabled ? 'catalogDisable' : 'catalogEnable');
      $('energy-toggle-btn').disabled = energyBusy || !isAdmin;
    }
    if ($('energy-save-btn')) $('energy-save-btn').disabled = energyBusy || !isAdmin;
    if ($('energy-test-btn')) $('energy-test-btn').disabled = energyBusy || !isAdmin;
    if ($('energy-discover-btn')) $('energy-discover-btn').disabled = energyDiscoverBusy || !isAdmin;
    if ($('energy-uninstall-btn')) $('energy-uninstall-btn').disabled = energyBusy || !isAdmin;
  }

  async function loadEnergyModule(populateForm = false) {
    try {
      const [cfg, st] = await Promise.all([
        populateForm ? apiJson(energySettingsApiPath).catch(() => null) : Promise.resolve(energySettings),
        apiJson(energyStatusApiPath).catch(() => null)
      ]);
      if (cfg) energySettings = cfg;
      if (st) energyStatus = st;
    } finally {
      renderEnergyDialog(populateForm);
      renderCatalogSolutions();
    }
  }

  function readEnergyFormPayload() {
    const protocol = $('energy-protocol')?.value || 'auto';
    const host = ($('energy-host')?.value || '').trim();
    const email = ($('energy-email')?.value || '').trim();
    const password = $('energy-password')?.value || '';
    const poll = Number($('energy-poll-interval')?.value || 15);
    const rawPrice = ($('energy-price-kwh')?.value || '').trim();
    const price = rawPrice === '' ? null : Number(rawPrice);
    const payload = {
      enabled: Boolean(host) || energySettings?.enabled !== false,
      protocol,
      host,
      email,
      poll_interval_secs: Number.isFinite(poll) ? Math.min(300, Math.max(5, Math.round(poll))) : 15,
      electricity_price: price != null && Number.isFinite(price) ? price : null
    };
    if (password) payload.password = password;
    return payload;
  }

  async function discoverEnergyPlugs() {
    if (energyDiscoverBusy) return;
    energyDiscoverBusy = true;
    renderEnergyDialog(false);
    text('energy-discover-status', t('energyDiscoverScanning'));
    const list = $('energy-discovered-list');
    if (list) {
      list.replaceChildren();
      list.hidden = true;
    }
    try {
      const res = await apiJson(energyDiscoverApiPath, { method: 'POST', body: {}, timeoutMs: 18000 });
      const devices = Array.isArray(res?.devices) ? res.devices : (Array.isArray(res) ? res : []);
      if (!devices.length) {
        text('energy-discover-status', t('energyDiscoverEmpty'));
      } else {
        text('energy-discover-status', t('energyDiscoverFound', { count: String(devices.length) }));
        if (list) {
          list.hidden = false;
          for (const dev of devices) {
            const btn = element('button', 'energy-discovered-item');
            btn.type = 'button';
            const title = [dev.model || dev.alias || 'Smart Plug', dev.host || dev.ip].filter(Boolean).join(' · ');
            btn.append(
              element('strong', 'tabular-nums', title),
              element('span', 'tag', dev.protocol || 'auto')
            );
            btn.addEventListener('click', () => {
              if ($('energy-host') && (dev.host || dev.ip)) $('energy-host').value = dev.host || dev.ip;
              if ($('energy-protocol') && dev.protocol && ['auto', 'tapo_klap', 'kasa_tcp'].includes(dev.protocol)) {
                $('energy-protocol').value = dev.protocol;
              }
              text('energy-config-message', t('energyDiscoverFilled', { host: dev.host || dev.ip || '' }));
            });
            list.append(btn);
          }
        }
      }
    } catch (error) {
      text('energy-discover-status', error.detail || t('errorUnavailable'));
    } finally {
      energyDiscoverBusy = false;
      renderEnergyDialog(false);
    }
  }

  async function saveEnergySettings(event) {
    event.preventDefault();
    if (energyBusy) return;
    energyBusy = true;
    renderEnergyDialog(false);
    text('energy-config-message', '');
    try {
      const saved = await apiJson(energySettingsApiPath, {
        method: 'POST',
        body: readEnergyFormPayload()
      });
      energySettings = saved;
      const savedStatus = saved?.status && typeof saved.status === 'object' ? saved.status : saved;
      if (savedStatus && typeof savedStatus === 'object') {
        const hasLive = savedStatus.watts != null || savedStatus.power_w != null || savedStatus.connected != null;
        energyStatus = {
          ...(energyStatus || {}),
          ...(hasLive ? savedStatus : {}),
          configured: Boolean(saved?.configured ?? saved?.host ?? true),
          connected: savedStatus.connected ?? (savedStatus.watts != null || savedStatus.power_w != null ? true : energyStatus?.connected)
        };
      }
      text('energy-config-message', t('plugSettingsSaved'));
      renderEnergyDialog(true);
      await loadEnergyModule(true);
      void loadCatalogSolutions(false);
      if (typeof window.loadTelemetryHistory === 'function') void window.loadTelemetryHistory(true);
    } catch (error) {
      text('energy-config-message', error.detail || (error.status === 401 || error.status === 403
        ? t('updateSignInFailed') : t('plugSaveFailed')));
    } finally {
      energyBusy = false;
      renderEnergyDialog(false);
    }
  }

  async function testEnergyConnection() {
    if (energyBusy) return;
    energyBusy = true;
    renderEnergyDialog(false);
    text('energy-config-message', t('plugTestingConnection'));
    try {
      const res = await apiJson(energyTestApiPath, {
        method: 'POST',
        body: readEnergyFormPayload(),
        timeoutMs: 15000
      });
      if (res && typeof res === 'object') energyStatus = { ...energyStatus, ...res, connected: res.ok !== false };
      const power = res?.power_w ?? res?.watts;
      text('energy-config-message', power != null && Number.isFinite(Number(power))
        ? t('plugTestSuccessPower', { power: displayValue(Math.round(Number(power))) })
        : t('plugTestSuccess'));
    } catch (error) {
      text('energy-config-message', error.detail || t('plugTestFailed'));
    } finally {
      energyBusy = false;
      renderEnergyDialog(false);
      renderCatalogSolutions();
    }
  }

  // ---------------------------------------------------------------------------
  // 3c. Smart Life (Tuya) Config Dialog
  // ---------------------------------------------------------------------------
  function renderSmartlifeDialog(populateForm = false) {
    const isAdmin = typeof authState === 'undefined' || authState !== 'authenticated' || authStatus?.role === 'admin';
    const st = smartlifeStatus || {};
    const cfg = smartlifeSettings || {};
    const powerVal = st.power_w ?? st.watts;
    const connected = Boolean(st.connected ?? st.online) || (powerVal != null && Number.isFinite(Number(powerVal)));
    const configured = Boolean(st.configured ?? cfg.configured ?? (String(cfg.client_id || '').trim() && String(cfg.device_id || '').trim()));
    const solEntry = normalizeSolutions(solutionsSnapshot).find(e => isSmartlifeId(String(e.id ?? '')));
    const enabled = solEntry ? Boolean(solEntry.enabled) : Boolean(cfg.enabled);
    const hasErr = Boolean(st.error || st.last_error);
    const pill = $('smartlife-status-pill');
    if (pill) {
      pill.textContent = connected ? t('plugStatusConnected')
        : hasErr ? t('plugStatusError')
          : (configured && enabled) ? t('catalogStatusActive')
            : t('plugStatusNotConfigured');
      pill.className = `tag tag-dot ${(connected || (configured && enabled && !hasErr)) ? 'tag-good' : hasErr ? 'tag-danger' : ''}`.trim();
    }
    if ($('smartlife-live-power')) {
      const p = st.power_w ?? st.watts;
      text('smartlife-live-power', p != null && Number.isFinite(Number(p))
        ? `${displayValue(Math.round(Number(p)))} ${t('unitW')}` : '—');
    }
    if ($('smartlife-live-va')) {
      const v = st.voltage_v;
      const a = st.current_a;
      const parts = [];
      if (v != null && Number.isFinite(Number(v))) parts.push(`${displayValue(Number(Number(v).toFixed(1)))} ${t('unitV')}`);
      if (a != null && Number.isFinite(Number(a))) parts.push(`${displayValue(Number(Number(a).toFixed(2)))} ${t('unitA')}`);
      text('smartlife-live-va', parts.length ? parts.join(' / ') : '—');
    }
    if ($('smartlife-live-today')) {
      const kwh = st.kwh_today ?? st.today_kwh ?? st.energy_today_kwh
        ?? (st.wh_today != null ? Number(st.wh_today) / 1000 : null);
      text('smartlife-live-today', kwh != null && Number.isFinite(Number(kwh))
        ? `${displayValue(Number(Number(kwh).toFixed(2)))} ${t('unitKwh')}` : '—');
    }
    if ($('smartlife-live-extra')) {
      const parts = [];
      const ambTemp = st.ambient_temp_c ?? st.temperature_c ?? st.temp_c;
      if (ambTemp != null && Number.isFinite(Number(ambTemp))) {
        parts.push(`${displayValue(Number(Number(ambTemp).toFixed(1)))} °C`);
      }
      const relayOn = typeof st.switch_on === 'boolean' ? st.switch_on
        : (typeof st.relay_on === 'boolean' ? st.relay_on : null);
      if (relayOn !== null) {
        parts.push(t(relayOn ? 'smartlifeRelayOn' : 'smartlifeRelayOff'));
      }
      text('smartlife-live-extra', parts.length ? parts.join(' · ') : '—');
    }

    if (populateForm) {
      if ($('smartlife-region')) $('smartlife-region').value = cfg.region || 'eu';
      if ($('smartlife-client-id')) $('smartlife-client-id').value = cfg.client_id || '';
      const sec = $('smartlife-client-secret');
      if (sec) {
        sec.value = '';
        sec.placeholder = cfg.client_secret_set ? '••••••••' : '';
      }
      if ($('smartlife-device-id')) $('smartlife-device-id').value = cfg.device_id || '';
      if ($('smartlife-poll-interval')) $('smartlife-poll-interval').value = String(cfg.poll_interval_secs ?? 30);
      const guide = $('smartlife-setup-guide');
      if (guide) {
        const configured = Boolean(
          (String(cfg.client_id || '').trim() && String(cfg.device_id || '').trim() && cfg.client_secret_set)
          || connected
        );
        guide.open = !configured;
      }
    }

    if ($('smartlife-toggle-btn')) {
      $('smartlife-toggle-btn').textContent = t(enabled ? 'catalogDisable' : 'catalogEnable');
      $('smartlife-toggle-btn').disabled = smartlifeBusy || !isAdmin;
    }
    if ($('smartlife-save-btn')) $('smartlife-save-btn').disabled = smartlifeBusy || !isAdmin;
    if ($('smartlife-test-btn')) $('smartlife-test-btn').disabled = smartlifeBusy || !isAdmin;
    if ($('smartlife-discover-btn')) $('smartlife-discover-btn').disabled = smartlifeDiscoverBusy || smartlifeBusy || !isAdmin;
    if ($('smartlife-uninstall-btn')) $('smartlife-uninstall-btn').disabled = smartlifeBusy || !isAdmin;
  }

  async function discoverSmartlifeDevices() {
    if (smartlifeDiscoverBusy) return;
    smartlifeDiscoverBusy = true;
    renderSmartlifeDialog(false);
    text('smartlife-discover-status', t('smartlifeDiscoverScanning'));
    const list = $('smartlife-discovered-list');
    if (list) {
      list.replaceChildren();
      list.hidden = true;
    }
    try {
      const res = await apiJson(smartlifeDiscoverApiPath, { method: 'POST', body: {}, timeoutMs: 18000 });
      const devices = Array.isArray(res?.devices) ? res.devices : (Array.isArray(res) ? res : []);
      if (!devices.length) {
        text('smartlife-discover-status', t('smartlifeDiscoverEmpty'));
      } else {
        text('smartlife-discover-status', t('smartlifeDiscoverFound', { count: String(devices.length) }));
        if (list) {
          list.hidden = false;
          for (const dev of devices) {
            const devId = String(dev.device_id || dev.gwId || dev.id || '').trim();
            const ip = String(dev.ip || dev.host || '').trim();
            const rawVer = String(dev.version || dev.protocol_version || dev.ver || '').trim();
            const verLabel = rawVer ? (/^v/i.test(rawVer) ? rawVer : `v${rawVer}`) : '';
            const btn = element('button', 'energy-discovered-item smartlife-discovered-item');
            btn.type = 'button';
            const left = element('span', 'smartlife-discovered-main');
            left.append(element('code', 'tabular-nums', devId || '—'));
            if (ip) left.append(element('span', 'muted tabular-nums', ip));
            btn.append(left);
            if (verLabel) btn.append(element('span', 'tag', verLabel));
            btn.addEventListener('click', () => {
              if ($('smartlife-device-id') && devId) $('smartlife-device-id').value = devId;
              text('smartlife-config-message', t('smartlifeDiscoverFilled', { id: devId || ip }));
            });
            list.append(btn);
          }
        }
      }
    } catch (error) {
      text('smartlife-discover-status', error.detail || t('errorUnavailable'));
    } finally {
      smartlifeDiscoverBusy = false;
      renderSmartlifeDialog(false);
    }
  }

  async function loadSmartlifeModule(populateForm = false) {
    try {
      const [cfg, st] = await Promise.all([
        populateForm ? apiJson(smartlifeSettingsApiPath).catch(() => null) : Promise.resolve(smartlifeSettings),
        apiJson(smartlifeStatusApiPath).catch(() => null)
      ]);
      if (cfg) smartlifeSettings = cfg;
      if (st) smartlifeStatus = st;
    } finally {
      renderSmartlifeDialog(populateForm);
      renderCatalogSolutions();
    }
  }

  function readSmartlifeFormPayload() {
    const region = $('smartlife-region')?.value || 'eu';
    const clientId = ($('smartlife-client-id')?.value || '').trim();
    const clientSecret = $('smartlife-client-secret')?.value || '';
    const deviceId = ($('smartlife-device-id')?.value || '').trim();
    const poll = Number($('smartlife-poll-interval')?.value || 30);
    const payload = {
      enabled: Boolean(clientId && deviceId) || smartlifeSettings?.enabled !== false,
      region,
      client_id: clientId,
      device_id: deviceId,
      poll_interval_secs: Number.isFinite(poll) ? Math.min(300, Math.max(10, Math.round(poll))) : 30
    };
    if (clientSecret) payload.client_secret = clientSecret;
    return payload;
  }

  async function saveSmartlifeSettings(event) {
    event.preventDefault();
    if (smartlifeBusy) return;
    smartlifeBusy = true;
    renderSmartlifeDialog(false);
    text('smartlife-config-message', '');
    try {
      const saved = await apiJson(smartlifeSettingsApiPath, {
        method: 'POST',
        body: readSmartlifeFormPayload()
      });
      smartlifeSettings = saved;
      const savedStatus = saved?.status && typeof saved.status === 'object' ? saved.status : saved;
      if (savedStatus && typeof savedStatus === 'object') {
        const hasLive = savedStatus.watts != null || savedStatus.power_w != null || savedStatus.connected != null;
        smartlifeStatus = {
          ...(smartlifeStatus || {}),
          ...(hasLive ? savedStatus : {}),
          configured: Boolean(saved?.configured ?? (saved?.client_id && saved?.device_id) ?? true),
          connected: savedStatus.connected ?? (savedStatus.watts != null || savedStatus.power_w != null ? true : smartlifeStatus?.connected)
        };
      }
      text('smartlife-config-message', t('plugSettingsSaved'));
      renderSmartlifeDialog(true);
      await loadSmartlifeModule(true);
      void loadCatalogSolutions(false);
      if (typeof window.loadTelemetryHistory === 'function') void window.loadTelemetryHistory(true);
    } catch (error) {
      text('smartlife-config-message', error.detail || (error.status === 401 || error.status === 403
        ? t('updateSignInFailed') : t('plugSaveFailed')));
    } finally {
      smartlifeBusy = false;
      renderSmartlifeDialog(false);
    }
  }

  async function testSmartlifeConnection() {
    if (smartlifeBusy) return;
    smartlifeBusy = true;
    renderSmartlifeDialog(false);
    text('smartlife-config-message', t('plugTestingConnection'));
    try {
      const res = await apiJson(smartlifeTestApiPath, {
        method: 'POST',
        body: readSmartlifeFormPayload(),
        timeoutMs: 15000
      });
      if (res && typeof res === 'object') smartlifeStatus = { ...smartlifeStatus, ...res, connected: res.ok !== false };
      const power = res?.power_w ?? res?.watts;
      text('smartlife-config-message', power != null && Number.isFinite(Number(power))
        ? t('plugTestSuccessPower', { power: displayValue(Math.round(Number(power))) })
        : t('plugTestSuccess'));
    } catch (error) {
      text('smartlife-config-message', error.detail || t('plugTestFailed'));
    } finally {
      smartlifeBusy = false;
      renderSmartlifeDialog(false);
      renderCatalogSolutions();
    }
  }

  // ---------------------------------------------------------------------------
  // 3d. MCP Server Config Dialog
  // ---------------------------------------------------------------------------
  function currentMcpEndpointUrl() {
    const origin = (typeof location !== 'undefined' && location.origin && location.origin !== 'null')
      ? location.origin
      : 'http://localhost';
    return `${origin}/mcp`;
  }

  function renderMcpDialog(syncGuide = false) {
    const isAdmin = typeof authState === 'undefined' || authState !== 'authenticated' || authStatus?.role === 'admin';
    const data = mcpSnapshot || {};
    const enabled = Boolean(data.enabled);
    const running = data.running !== undefined ? Boolean(data.running) : enabled;
    const readOnly = data.read_only !== false;
    const toolsCount = Number(data.tools_count ?? (readOnly ? 9 : 16));
    const endpoint = currentMcpEndpointUrl();
    if (syncGuide) {
      const guide = $('mcp-setup-guide');
      if (guide) guide.open = !enabled;
    }

    const pill = $('mcp-status-pill');
    if (pill) {
      pill.textContent = t(running ? 'catalogStatusRunning' : 'catalogStatusStopped');
      pill.className = `tag tag-dot ${running ? 'tag-good' : ''}`.trim();
    }
    const toolsPill = $('mcp-tools-pill');
    if (toolsPill) {
      toolsPill.textContent = t('mcpToolsCountPill', { count: displayValue(toolsCount) });
    }
    if ($('mcp-endpoint-url')) text('mcp-endpoint-url', endpoint);

    const roRadio = $('mcp-mode-ro');
    const rwRadio = $('mcp-mode-rw');
    if (roRadio) {
      roRadio.checked = readOnly;
      roRadio.disabled = mcpBusy || !isAdmin;
    }
    if (rwRadio) {
      rwRadio.checked = !readOnly;
      rwRadio.disabled = mcpBusy || !isAdmin;
    }
    if ($('mcp-rw-warning')) $('mcp-rw-warning').hidden = readOnly;

    const tokenDisplay = mcpRevealedToken || data.token_preview || data.masked_token || '••••••••••••••••';
    if ($('mcp-token-preview')) text('mcp-token-preview', tokenDisplay);
    if ($('mcp-reveal-token-btn')) $('mcp-reveal-token-btn').disabled = mcpBusy || !isAdmin;
    if ($('mcp-copy-token-btn')) $('mcp-copy-token-btn').disabled = mcpBusy || !isAdmin;
    if ($('mcp-rotate-token-btn')) $('mcp-rotate-token-btn').disabled = mcpBusy || !isAdmin;
    if ($('mcp-toggle-btn')) {
      $('mcp-toggle-btn').textContent = t(enabled ? 'catalogDisable' : 'catalogEnable');
      $('mcp-toggle-btn').disabled = mcpBusy || !isAdmin;
    }
    if ($('mcp-uninstall-btn')) $('mcp-uninstall-btn').disabled = mcpBusy || !isAdmin;

    const snippet = JSON.stringify({
      mcpServers: {
        'una-miner': {
          url: endpoint,
          headers: {
            Authorization: `Bearer ${mcpRevealedToken || '<YOUR_MCP_TOKEN>'}`
          }
        }
      }
    }, null, 2);
    if ($('mcp-client-snippet')) text('mcp-client-snippet', snippet);
  }

  async function loadMcpService(silent = false, syncGuide = false) {
    try {
      const data = await apiJson(mcpApiPath);
      mcpSnapshot = data;
    } catch {
      if (!silent) mcpSnapshot = null;
    } finally {
      renderMcpDialog(syncGuide);
      renderCatalogSolutions();
    }
  }

  async function mutateMcp(body, successKey) {
    if (mcpBusy) return null;
    mcpBusy = true;
    renderMcpDialog();
    text('mcp-config-message', '');
    try {
      const res = await apiJson(mcpApiPath, { method: 'POST', body });
      if (res && typeof res === 'object') {
        mcpSnapshot = { ...mcpSnapshot, ...res };
        if (typeof res.token === 'string' && res.token.trim()) {
          mcpRevealedToken = res.token.trim();
        }
      }
      if (successKey) text('mcp-config-message', t(successKey));
      void loadCatalogSolutions(false);
      return res;
    } catch (error) {
      text('mcp-config-message', error.detail || (error.status === 401 || error.status === 403
        ? t('updateSignInFailed') : t('errorUnavailable')));
      return null;
    } finally {
      mcpBusy = false;
      renderMcpDialog();
    }
  }

  // ---------------------------------------------------------------------------
  // 4b. DevFee & Voluntary UNA OS Support Card (in UNA -> Overview)
  // ---------------------------------------------------------------------------
  function formatBpsPercent(bps) {
    const val = Number(bps);
    if (!Number.isFinite(val)) return '0';
    const pct = Math.max(0, val) / 100;
    return Number.isInteger(pct) ? String(pct) : String(Number(pct.toFixed(2)));
  }

  function formatWaiverExpiry(unixSeconds) {
    if (unixSeconds == null || unixSeconds === '' || Number(unixSeconds) <= 0) {
      return t('devfeeWaiverPermanent');
    }
    const ts = Number(unixSeconds) * 1000;
    if (!Number.isFinite(ts)) return t('devfeeWaiverPermanent');
    try {
      return new Date(ts).toISOString().slice(0, 10);
    } catch {
      return String(unixSeconds);
    }
  }

  function renderDevfeeCard() {
    const card = $('una-devfee-card');
    if (!card) return;
    const isAdmin = typeof authState === 'undefined' || authState !== 'authenticated' || authStatus?.role === 'admin';
    if (devfeeSnapshot === null && !devfeeAuthRequired) {
      card.hidden = true;
      return;
    }
    card.hidden = false;
    const authBox = $('devfee-auth-box');
    const body = $('devfee-body');
    if (authBox) authBox.hidden = !devfeeAuthRequired;
    if (body) body.hidden = devfeeAuthRequired || devfeeSnapshot === null;
    if (!devfeeSnapshot) return;

    const snap = devfeeSnapshot;
    const effBps = Number(snap.effective_fee_bps ?? snap.base_fee_bps ?? 100);
    const waiver = snap.waiver || {};
    const route = snap.route || {};
    const stats = snap.stats || {};

    const badge = $('devfee-rate-badge');
    if (badge) {
      const rateStr = formatBpsPercent(effBps);
      if (waiver.active && effBps === 0) {
        badge.className = 'tag tag-good tag-dot tabular-nums';
        const suffix = waiver.tier ? String(waiver.tier) : '';
        badge.textContent = suffix
          ? `${rateStr}% · ${suffix}`
          : t('devfeeBadgeTesterWaiver', { rate: rateStr });
      } else if (waiver.active && effBps < Number(snap.base_fee_bps ?? 100)) {
        badge.className = 'tag tag-good tag-dot tabular-nums';
        badge.textContent = waiver.tier
          ? `${rateStr}% · ${String(waiver.tier)}`
          : t('devfeeBadgeTesterWaiver', { rate: rateStr });
      } else if (snap.una_pool_discount) {
        badge.className = 'tag tag-good tag-dot tabular-nums';
        badge.textContent = t('devfeeBadgeUnaPoolDiscount', { rate: rateStr });
      } else {
        badge.className = 'tag tabular-nums';
        badge.textContent = `${rateStr}%`;
      }
    }

    const throttleBanner = $('devfee-throttle-banner');
    if (throttleBanner) throttleBanner.hidden = route.throttled !== true;

    const deviceIdEl = $('devfee-device-id');
    if (deviceIdEl) deviceIdEl.textContent = snap.device_id ? String(snap.device_id) : '—';
    const copyBtn = $('devfee-copy-device-id');
    if (copyBtn) copyBtn.disabled = !snap.device_id;

    const probeBtn = $('devfee-probe-btn');
    if (probeBtn) {
      probeBtn.disabled = devfeeProbing || devfeeLoading;
      probeBtn.textContent = devfeeProbing ? t('devfeeProbeRunning') : t('devfeeProbeBtn');
    }

    const strip = $('devfee-regions-strip');
    if (strip) {
      strip.replaceChildren();
      const regionOrder = ['ru', 'eu', 'us', 'asia'];
      const rawRegions = Array.isArray(route.regions) ? route.regions : [];
      const byCode = new Map();
      for (const r of rawRegions) {
        if (r && r.region) byCode.set(String(r.region).toLowerCase(), r);
      }
      const activeRegion = route.active_region ? String(route.active_region).toLowerCase() : '';
      for (const code of regionOrder) {
        const entry = byCode.get(code) || { region: code, reachable: false, latency_ms: null };
        const reachable = entry.reachable === true;
        const rawMs = entry.latency_ms;
        const ms = rawMs != null && Number.isFinite(Number(rawMs)) ? Math.max(0, Math.round(Number(rawMs))) : null;
        const isActive = activeRegion === code;
        let latCls = 'latency-offline';
        let latText = t('devfeeRouteOffline');
        if (reachable && ms !== null) {
          latCls = ms < 60 ? 'latency-good' : ms <= 150 ? 'latency-warn' : 'latency-bad';
          latText = `${ms} ${t('unitMs')}`;
        } else if (reachable) {
          latCls = 'latency-good';
          latText = t('devfeeRouteActive');
        }
        const pill = element(
          'span',
          `devfee-region-pill ${latCls}${isActive ? ' is-active' : ''}`
        );
        pill.dataset.region = code;
        const codeEl = element('strong', '', code.toUpperCase());
        const metaEl = element('span', 'devfee-region-rtt tabular-nums', latText);
        pill.append(codeEl, metaEl);
        if (isActive) {
          pill.setAttribute('aria-current', 'true');
          if (entry.host) pill.title = String(entry.host);
        } else if (entry.host) {
          pill.title = String(entry.host);
        }
        strip.append(pill);
      }
    }

    const sharesEl = $('devfee-shares-stats');
    if (sharesEl) {
      sharesEl.textContent = t('devfeeSharesAccepted', {
        devfee: String(stats.devfee_shares_accepted ?? 0),
        unaos: String(stats.unaos_shares_accepted ?? 0)
      });
    }

    const selectedSupportBps = Number(snap.unaos_support_bps ?? 0);
    const supportGroup = $('devfee-support-group');
    if (supportGroup && supportGroup.children) {
      for (const btn of supportGroup.children) {
        const bps = Number(btn.dataset?.unaosBps);
        const active = bps === selectedSupportBps;
        btn.classList?.toggle?.('active', active);
        btn.setAttribute?.('aria-pressed', active ? 'true' : 'false');
        btn.disabled = devfeeBusy || !isAdmin;
      }
    }

    const waiverFormWrap = $('devfee-waiver-form-wrap');
    const waiverActiveBox = $('devfee-waiver-active-box');
    const waiverInput = $('devfee-waiver-input');
    const waiverSubmit = $('devfee-waiver-submit');
    const waiverRemove = $('devfee-waiver-remove-btn');
    const adminHint = $('devfee-admin-hint');
    if (adminHint) adminHint.hidden = isAdmin;

    if (waiver.active) {
      if (waiverFormWrap) waiverFormWrap.hidden = true;
      if (waiverActiveBox) waiverActiveBox.hidden = false;
      const summary = $('devfee-waiver-summary');
      if (summary) {
        summary.replaceChildren();
        const addMeta = (labelText, valueText) => {
          const row = element('div', 'devfee-waiver-meta-row');
          row.append(
            element('span', 'muted', labelText),
            element('strong', 'tabular-nums', valueText)
          );
          summary.append(row);
        };
        if (waiver.tier) addMeta(t('devfeeWaiverTierLabel'), String(waiver.tier));
        addMeta(t('devfeeWaiverRateLabel'), `${formatBpsPercent(waiver.fee_bps ?? effBps)}%`);
        addMeta(t('devfeeWaiverExpiryLabel'), formatWaiverExpiry(waiver.expires_unix));
        if (waiver.note) addMeta(t('devfeeWaiverNoteLabel'), String(waiver.note));
      }
      if (waiverRemove) waiverRemove.disabled = devfeeBusy || !isAdmin;
    } else {
      if (waiverFormWrap) waiverFormWrap.hidden = false;
      if (waiverActiveBox) waiverActiveBox.hidden = true;
      if (waiverInput) waiverInput.disabled = devfeeBusy || !isAdmin;
      if (waiverSubmit) waiverSubmit.disabled = devfeeBusy || !isAdmin;
      const msgEl = $('devfee-waiver-message');
      if (msgEl && !msgEl.textContent) {
        if (waiver.expired) {
          msgEl.textContent = t('devfeeWaiverExpired');
        } else if (waiver.error) {
          msgEl.textContent = String(waiver.error);
        }
      }
    }
  }

  async function loadDevfee(probe = false) {
    if (devfeeLoading && !probe) return;
    if (probe && devfeeProbing) return;
    devfeeLoading = true;
    if (probe) devfeeProbing = true;
    renderDevfeeCard();
    try {
      const path = probe ? `${devfeeApiPath}?probe=1` : devfeeApiPath;
      const data = await apiJson(path);
      devfeeAuthRequired = false;
      devfeeSnapshot = data;
    } catch (error) {
      if (error.status === 401) {
        devfeeAuthRequired = true;
        devfeeSnapshot = null;
      } else if (error.status === 404 || error.status === 503) {
        devfeeAuthRequired = false;
        devfeeSnapshot = null;
      }
    } finally {
      devfeeLoading = false;
      devfeeProbing = false;
      renderDevfeeCard();
    }
  }

  async function mutateDevfee(payload, messageTargetId, onSuccess) {
    if (devfeeBusy) return;
    devfeeBusy = true;
    if (messageTargetId) text(messageTargetId, '');
    renderDevfeeCard();
    try {
      const data = await apiJson(devfeeApiPath, { method: 'POST', body: payload });
      if (data && typeof data === 'object' && ('effective_fee_bps' in data || 'device_id' in data)) {
        devfeeSnapshot = data;
      } else {
        await loadDevfee(false);
      }
      if (typeof onSuccess === 'function') onSuccess(data);
    } catch (error) {
      if (messageTargetId) {
        const msg = error.detail || error.message || t('devfeeSupportError');
        text(messageTargetId, msg);
      }
    } finally {
      devfeeBusy = false;
      renderDevfeeCard();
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
    const sshGuideCmd = $('ssh-guide-command');
    if (sshGuideCmd) {
      const host = (typeof location !== 'undefined' && location.hostname) ? location.hostname : '<device-ip>';
      sshGuideCmd.textContent = Number(port) === 22 ? `ssh root@${host}` : `ssh -p ${port} root@${host}`;
    }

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
  // 5. Dedicated Interactive Cooling & Fan Curve Tab (/overview/cooling)
  // ---------------------------------------------------------------------------
  const CURVE_TEMP_MIN = 20;
  const CURVE_TEMP_MAX = 95;
  const CURVE_PWM_MIN = 10;
  const CURVE_PWM_MAX = 100;
  const CURVE_MAX_POINTS = 8;
  const CURVE_SVG_W = 560;
  const CURVE_SVG_H = 292;
  const CURVE_PAD = { left: 48, right: 24, top: 32, bottom: 38 };
  const SVG_NS = 'http://www.w3.org/2000/svg';

  function defaultCurve() {
    return [
      { temp_c: 55, pwm: 45 },
      { temp_c: 65, pwm: 70 },
      { temp_c: 75, pwm: 100 }
    ];
  }

  function svgEl(tag, attrs = {}, content) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
      node.setAttribute(k, String(v));
    }
    if (content !== undefined) node.textContent = String(content);
    return node;
  }

  function clampInt(val, min, max, fallback) {
    const num = Math.round(Number(val));
    if (!Number.isFinite(num)) return fallback;
    return Math.min(max, Math.max(min, num));
  }

  function normalizeCurvePoints(rawPoints) {
    const src = Array.isArray(rawPoints) && rawPoints.length >= 2 ? rawPoints : defaultCurve();
    const cleaned = src.slice(0, CURVE_MAX_POINTS).map((pt, idx) => ({
      temp_c: clampInt(pt?.temp_c, CURVE_TEMP_MIN, CURVE_TEMP_MAX, 50 + idx * 10),
      pwm: clampInt(pt?.pwm, CURVE_PWM_MIN, CURVE_PWM_MAX, 50)
    }));
    cleaned.sort((a, b) => a.temp_c - b.temp_c);
    for (let i = 1; i < cleaned.length; i++) {
      if (cleaned[i].temp_c <= cleaned[i - 1].temp_c) {
        cleaned[i].temp_c = Math.min(CURVE_TEMP_MAX, cleaned[i - 1].temp_c + 1);
      }
    }
    for (let i = cleaned.length - 2; i >= 0; i--) {
      if (cleaned[i].temp_c >= cleaned[i + 1].temp_c) {
        cleaned[i].temp_c = Math.max(CURVE_TEMP_MIN, cleaned[i + 1].temp_c - 1);
      }
    }
    return cleaned;
  }

  function coolingModeShortLabel(mode) {
    if (mode === 'immersion') return t('coolingModeImmersionShort');
    if (mode === 'external_air_no_tach') return t('coolingModeExternalShort');
    return t('coolingModeStandardShort');
  }

  function coolingModeHintKey(mode) {
    if (mode === 'immersion') return 'coolingModeImmersionHint';
    if (mode === 'external_air_no_tach') return 'coolingModeExternalHint';
    return 'coolingModeStandardHint';
  }

  function isNoTachMode(mode) {
    return mode === 'external_air_no_tach' || mode === 'immersion';
  }

  function updateCoolingModeHint() {
    const mode = $('cooling-mode-select')?.value || 'standard';
    if ($('cooling-mode-hint')) text('cooling-mode-hint', t(coolingModeHintKey(mode)));
  }

  function deriveCoolingUiMode(mode, curveOn) {
    if (isNoTachMode(mode)) return 'external';
    return curveOn ? 'curve' : 'manual';
  }

  function applyCoolingUiMode(nextMode, markDirty = true) {
    coolingUiMode = ['curve', 'manual', 'external'].includes(nextMode) ? nextMode : 'curve';
    const modeSelect = $('cooling-mode-select');
    if (coolingUiMode === 'external') {
      if (modeSelect && !isNoTachMode(modeSelect.value)) modeSelect.value = 'external_air_no_tach';
    } else {
      if (modeSelect) modeSelect.value = 'standard';
      coolingCurveEnabled = coolingUiMode === 'curve';
    }
    if (markDirty) {
      coolingFormDirty = true;
      coolingCurveDirty = true;
    }
    updateCoolingModeHint();
    renderCoolingModeSelector();
    renderCoolingCurveSvg();
  }

  function renderCoolingModeSelector() {
    const isAdmin = typeof authState !== 'undefined' && authState === 'authenticated' && authStatus?.role === 'admin';
    for (const card of document.querySelectorAll('.cooling-mode-card[data-cooling-ui-mode]')) {
      const m = card.dataset.coolingUiMode;
      const active = m === coolingUiMode;
      card.classList.toggle('is-active', active);
      card.setAttribute('aria-pressed', String(active));
      card.disabled = coolingBusy || !isAdmin;
    }
    const curveCard = $('cooling-curve-card');
    if (curveCard) {
      curveCard.classList.toggle('is-mode-primary', coolingUiMode === 'curve');
      curveCard.classList.toggle('is-mode-secondary', coolingUiMode !== 'curve');
    }
    const manualBox = $('cooling-manual-pwm-panel');
    if (manualBox) {
      manualBox.hidden = coolingUiMode !== 'manual';
    }
    const extNote = $('cooling-external-note-box');
    if (extNote) {
      extNote.hidden = coolingUiMode !== 'external';
    }
    const modeSaveBtn = $('cooling-mode-save-btn');
    if (modeSaveBtn) modeSaveBtn.disabled = coolingBusy || !isAdmin;
  }

  function liveCoolingReadings() {
    const readings = typeof getLatestDeviceReadings === 'function' ? getLatestDeviceReadings() : null;
    const tempMetric = readings?.get?.('max-chip-temperature');
    const pwmMetric = readings?.get?.('controller-fan-pwm');
    let telemetryTemp = tempMetric && tempMetric.value != null && Number.isFinite(Number(tempMetric.value))
      ? Number(tempMetric.value) : null;
    if (telemetryTemp === null && typeof boardModel !== 'undefined' && Array.isArray(boardModel?.boards)) {
      let maxChip = -Infinity;
      for (const board of boardModel.boards) {
        for (const chip of (board.chips || [])) {
          const val = Number(chip?.temperature?.value ?? chip?.temp);
          if (Number.isFinite(val) && val > maxChip) maxChip = val;
        }
      }
      if (Number.isFinite(maxChip) && maxChip > -Infinity) telemetryTemp = maxChip;
    }
    const snapTemp = coolingSnapshot?.max_chip_temp_c ?? coolingSnapshot?.chip_temp_c;
    const rawTemp = telemetryTemp !== null
      ? telemetryTemp
      : (snapTemp != null && Number.isFinite(Number(snapTemp)) ? Number(snapTemp) : null);
    const snapPwm = coolingSnapshot?.fan_pwm;
    const telemetryPwm = pwmMetric && pwmMetric.value != null && Number.isFinite(Number(pwmMetric.value))
      ? Number(pwmMetric.value) : null;
    const rawPwm = snapPwm != null && Number.isFinite(Number(snapPwm)) ? Number(snapPwm) : telemetryPwm;
    return {
      temp: rawTemp !== null && Number.isFinite(rawTemp) ? rawTemp : null,
      pwm: rawPwm !== null && Number.isFinite(rawPwm) ? rawPwm : null
    };
  }

  function curveTempToX(temp) {
    const plotW = CURVE_SVG_W - CURVE_PAD.left - CURVE_PAD.right;
    const clamped = Math.min(CURVE_TEMP_MAX, Math.max(CURVE_TEMP_MIN, temp));
    return CURVE_PAD.left + ((clamped - CURVE_TEMP_MIN) / (CURVE_TEMP_MAX - CURVE_TEMP_MIN)) * plotW;
  }

  function curvePwmToY(pwm) {
    const plotH = CURVE_SVG_H - CURVE_PAD.top - CURVE_PAD.bottom;
    const clamped = Math.min(100, Math.max(0, pwm));
    return CURVE_PAD.top + (1 - clamped / 100) * plotH;
  }

  function curveXToTemp(x) {
    const plotW = CURVE_SVG_W - CURVE_PAD.left - CURVE_PAD.right;
    const ratio = (x - CURVE_PAD.left) / plotW;
    return clampInt(CURVE_TEMP_MIN + ratio * (CURVE_TEMP_MAX - CURVE_TEMP_MIN), CURVE_TEMP_MIN, CURVE_TEMP_MAX, 55);
  }

  function curveYToPwm(y) {
    const plotH = CURVE_SVG_H - CURVE_PAD.top - CURVE_PAD.bottom;
    const ratio = 1 - (y - CURVE_PAD.top) / plotH;
    return clampInt(ratio * 100, CURVE_PWM_MIN, CURVE_PWM_MAX, 50);
  }

  function renderCoolingCurveSvg() {
    const svg = $('cooling-curve-svg');
    if (!svg) return;
    const points = coolingCurvePoints;
    const plotLeft = CURVE_PAD.left;
    const plotRight = CURVE_SVG_W - CURVE_PAD.right;
    const plotTop = CURVE_PAD.top;
    const plotBottom = CURVE_SVG_H - CURVE_PAD.bottom;
    const live = liveCoolingReadings();

    svg.replaceChildren();
    const defs = svgEl('defs');
    const grad = svgEl('linearGradient', { id: 'cooling-curve-fill-grad', x1: '0', y1: '0', x2: '0', y2: '1' });
    grad.append(
      svgEl('stop', { offset: '0%', 'stop-color': '#f97316', 'stop-opacity': coolingCurveEnabled ? '0.32' : '0.10' }),
      svgEl('stop', { offset: '100%', 'stop-color': '#f97316', 'stop-opacity': '0.02' })
    );
    defs.append(grad);
    svg.append(defs);

    // Background plot frame
    svg.append(svgEl('rect', {
      x: plotLeft,
      y: plotTop,
      width: plotRight - plotLeft,
      height: plotBottom - plotTop,
      rx: 6,
      class: 'curve-plot-bg'
    }));

    // Y-axis gridlines & labels (0, 25, 50, 75, 100%)
    for (const pwm of [0, 25, 50, 75, 100]) {
      const y = curvePwmToY(pwm);
      svg.append(svgEl('line', {
        x1: plotLeft,
        y1: y,
        x2: plotRight,
        y2: y,
        class: pwm === 0 ? 'curve-axis-line' : 'curve-grid-line'
      }));
      svg.append(svgEl('text', {
        x: plotLeft - 8,
        y: y + 3.5,
        'text-anchor': 'end',
        stroke: 'none',
        class: 'curve-axis-label'
      }, `${pwm}%`));
    }

    // X-axis gridlines & ticks (20, 25, ..., 95 °C)
    for (let temp = CURVE_TEMP_MIN; temp <= CURVE_TEMP_MAX; temp += 5) {
      const x = curveTempToX(temp);
      const isMajor = temp % 10 === 0 || temp === CURVE_TEMP_MAX;
      svg.append(svgEl('line', {
        x1: x,
        y1: plotTop,
        x2: x,
        y2: plotBottom,
        class: isMajor ? 'curve-grid-line' : 'curve-grid-line-minor'
      }));
      svg.append(svgEl('text', {
        x,
        y: plotBottom + 16,
        'text-anchor': 'middle',
        stroke: 'none',
        class: isMajor ? 'curve-axis-label' : 'curve-axis-label curve-axis-label-minor'
      }, String(temp)));
    }
    svg.append(svgEl('text', {
      x: (plotLeft + plotRight) / 2,
      y: CURVE_SVG_H - 4,
      'text-anchor': 'middle',
      stroke: 'none',
      class: 'curve-axis-title'
    }, '°C'));

    if (points.length >= 2) {
      const first = points[0];
      const last = points[points.length - 1];
      const firstX = curveTempToX(first.temp_c);
      const firstY = curvePwmToY(first.pwm);
      const lastX = curveTempToX(last.temp_c);
      const lastY = curvePwmToY(last.pwm);

      // Shaded area under extended curve
      const areaCoords = [
        `${plotLeft},${plotBottom}`,
        `${plotLeft},${firstY}`,
        ...points.map(pt => `${curveTempToX(pt.temp_c)},${curvePwmToY(pt.pwm)}`),
        `${plotRight},${lastY}`,
        `${plotRight},${plotBottom}`
      ].join(' ');
      svg.append(svgEl('polygon', {
        points: areaCoords,
        fill: 'url(#cooling-curve-fill-grad)'
      }));

      // Dashed horizontal extensions before first and after last point
      if (first.temp_c > CURVE_TEMP_MIN) {
        svg.append(svgEl('line', {
          x1: plotLeft,
          y1: firstY,
          x2: firstX,
          y2: firstY,
          class: coolingCurveEnabled ? 'curve-ext-line' : 'curve-ext-line is-disabled'
        }));
      }
      if (last.temp_c < CURVE_TEMP_MAX) {
        svg.append(svgEl('line', {
          x1: lastX,
          y1: lastY,
          x2: plotRight,
          y2: lastY,
          class: coolingCurveEnabled ? 'curve-ext-line' : 'curve-ext-line is-disabled'
        }));
      }

      // Main curve path
      const lineCoords = points.map(pt => `${curveTempToX(pt.temp_c)},${curvePwmToY(pt.pwm)}`).join(' ');
      svg.append(svgEl('polyline', {
        points: lineCoords,
        class: coolingCurveEnabled ? 'curve-main-line' : 'curve-main-line is-disabled'
      }));
    }

    // Live operating point indicator (currentMaxChipTemp, currentFanPwm)
    if (live.temp !== null && live.pwm !== null) {
      const lx = curveTempToX(live.temp);
      const ly = curvePwmToY(live.pwm);
      const liveGroup = svgEl('g', { class: 'curve-live-point' });
      liveGroup.append(
        svgEl('line', { x1: lx, y1: plotBottom, x2: lx, y2: ly, class: 'curve-live-guide' }),
        svgEl('circle', { cx: lx, cy: ly, r: 10, class: 'curve-live-pulse' }),
        svgEl('circle', { cx: lx, cy: ly, r: 4.5, class: 'curve-live-dot' }),
        svgEl('title', {}, `${displayValue(Number(live.temp.toFixed(1)))} °C · ${displayValue(Math.round(live.pwm))}%`)
      );
      svg.append(liveGroup);
    }

    // Draggable handles
    const isAdmin = typeof authState !== 'undefined' && authState === 'authenticated' && authStatus?.role === 'admin';
    points.forEach((pt, idx) => {
      const cx = curveTempToX(pt.temp_c);
      const cy = curvePwmToY(pt.pwm);
      const g = svgEl('g', {
        class: `curve-handle-group${coolingDragIndex === idx ? ' is-dragging' : ''}${!coolingCurveEnabled ? ' is-disabled' : ''}`
      });
      const hit = svgEl('circle', {
        cx,
        cy,
        r: 16,
        fill: 'transparent',
        class: isAdmin && !coolingBusy ? 'curve-handle-hit' : 'curve-handle-hit is-readonly',
        'data-curve-index': idx
      });
      const dot = svgEl('circle', {
        cx,
        cy,
        r: coolingDragIndex === idx ? 8.5 : 7,
        class: 'curve-handle',
        'data-curve-index': idx
      });
      const labelText = `${pt.temp_c}° / ${pt.pwm}%`;
      const nearTop = pt.pwm >= 90;
      const labelY = nearTop ? cy + 22 : cy - 16;
      const pillW = Math.max(58, labelText.length * 6.4 + 12);
      const pillH = 18;
      const clampedCx = Math.max(plotLeft + pillW / 2 + 2, Math.min(plotRight - pillW / 2 - 2, cx));
      const pillBg = svgEl('rect', {
        x: clampedCx - pillW / 2,
        y: labelY - 12.5,
        width: pillW,
        height: pillH,
        rx: 5,
        class: 'curve-handle-label-bg'
      });
      const label = svgEl('text', {
        x: clampedCx,
        y: labelY,
        'text-anchor': 'middle',
        stroke: 'none',
        class: 'curve-handle-label'
      }, labelText);
      g.append(hit, dot, pillBg, label);
      svg.append(g);
    });
  }

  function renderCoolingPointsList(forceRebuild = false) {
    const list = $('cooling-curve-points-list');
    if (!list) return;
    const isAdmin = typeof authState !== 'undefined' && authState === 'authenticated' && authStatus?.role === 'admin';
    const existingRows = list.querySelectorAll('.cooling-curve-row');
    if (!forceRebuild && existingRows.length === coolingCurvePoints.length && coolingDragIndex >= 0) {
      coolingCurvePoints.forEach((pt, idx) => {
        const row = existingRows[idx];
        const tInput = row?.querySelector('input[data-curve-field="temp"]');
        const pInput = row?.querySelector('input[data-curve-field="pwm"]');
        if (tInput) tInput.value = String(pt.temp_c);
        if (pInput) pInput.value = String(pt.pwm);
      });
      return;
    }

    list.replaceChildren();
    coolingCurvePoints.forEach((pt, idx) => {
      const row = element('div', 'cooling-curve-row');
      const tempInput = element('input', 'cooling-curve-num tabular-nums');
      tempInput.type = 'number';
      tempInput.min = String(CURVE_TEMP_MIN);
      tempInput.max = String(CURVE_TEMP_MAX);
      tempInput.step = '1';
      tempInput.value = String(pt.temp_c);
      tempInput.dataset.curveIndex = String(idx);
      tempInput.dataset.curveField = 'temp';
      tempInput.disabled = coolingBusy || !isAdmin;
      tempInput.setAttribute('aria-label', `${t('coolingCurveTempHeader')} #${idx + 1}`);

      const pwmInput = element('input', 'cooling-curve-num tabular-nums');
      pwmInput.type = 'number';
      pwmInput.min = String(CURVE_PWM_MIN);
      pwmInput.max = String(CURVE_PWM_MAX);
      pwmInput.step = '1';
      pwmInput.value = String(pt.pwm);
      pwmInput.dataset.curveIndex = String(idx);
      pwmInput.dataset.curveField = 'pwm';
      pwmInput.disabled = coolingBusy || !isAdmin;
      pwmInput.setAttribute('aria-label', `${t('coolingCurvePwmHeader')} #${idx + 1}`);

      const delBtn = element('button', 'text-button btn-sm cooling-curve-del-btn', t('coolingDeletePoint'));
      delBtn.type = 'button';
      delBtn.disabled = coolingBusy || !isAdmin || coolingCurvePoints.length <= 2;
      delBtn.addEventListener('click', () => {
        if (coolingCurvePoints.length <= 2) return;
        coolingCurvePoints.splice(idx, 1);
        coolingCurveDirty = true;
        renderCoolingCurveSvg();
        renderCoolingPointsList(true);
      });

      const onInput = () => {
        const nextTemp = Number(tempInput.value);
        const nextPwm = Number(pwmInput.value);
        if (Number.isFinite(nextTemp)) coolingCurvePoints[idx].temp_c = clampInt(nextTemp, CURVE_TEMP_MIN, CURVE_TEMP_MAX, pt.temp_c);
        if (Number.isFinite(nextPwm)) coolingCurvePoints[idx].pwm = clampInt(nextPwm, CURVE_PWM_MIN, CURVE_PWM_MAX, pt.pwm);
        coolingCurveDirty = true;
        renderCoolingCurveSvg();
      };
      const onChange = () => {
        coolingCurvePoints = normalizeCurvePoints(coolingCurvePoints);
        coolingCurveDirty = true;
        renderCoolingCurveSvg();
        renderCoolingPointsList(true);
      };
      tempInput.addEventListener('input', onInput);
      pwmInput.addEventListener('input', onInput);
      tempInput.addEventListener('change', onChange);
      pwmInput.addEventListener('change', onChange);

      row.append(tempInput, pwmInput, delBtn);
      list.append(row);
    });

    const addBtn = $('cooling-curve-add-btn');
    if (addBtn) {
      addBtn.disabled = coolingBusy || !isAdmin || coolingCurvePoints.length >= CURVE_MAX_POINTS;
    }
  }

  function addCoolingCurvePoint() {
    if (coolingCurvePoints.length >= CURVE_MAX_POINTS) return;
    const pts = normalizeCurvePoints(coolingCurvePoints);
    let bestIdx = 0;
    let bestGap = -1;
    for (let i = 0; i < pts.length - 1; i++) {
      const gap = pts[i + 1].temp_c - pts[i].temp_c;
      if (gap > bestGap) {
        bestGap = gap;
        bestIdx = i;
      }
    }
    let newTemp;
    let newPwm;
    if (bestGap >= 2) {
      newTemp = Math.round((pts[bestIdx].temp_c + pts[bestIdx + 1].temp_c) / 2);
      newPwm = Math.round((pts[bestIdx].pwm + pts[bestIdx + 1].pwm) / 2);
    } else if (pts[pts.length - 1].temp_c + 5 <= CURVE_TEMP_MAX) {
      newTemp = pts[pts.length - 1].temp_c + 5;
      newPwm = Math.min(CURVE_PWM_MAX, pts[pts.length - 1].pwm + 5);
    } else if (pts[0].temp_c - 5 >= CURVE_TEMP_MIN) {
      newTemp = pts[0].temp_c - 5;
      newPwm = Math.max(CURVE_PWM_MIN, pts[0].pwm - 5);
    } else {
      return;
    }
    coolingCurvePoints = normalizeCurvePoints([...pts, { temp_c: newTemp, pwm: newPwm }]);
    coolingCurveDirty = true;
    renderCoolingCurveSvg();
    renderCoolingPointsList(true);
  }

  function svgClientToPoint(svg, clientX, clientY) {
    if (typeof svg.getScreenCTM === 'function') {
      const ctm = svg.getScreenCTM();
      if (ctm) {
        const pt = svg.createSVGPoint();
        pt.x = clientX;
        pt.y = clientY;
        const local = pt.matrixTransform(ctm.inverse());
        return { x: local.x, y: local.y };
      }
    }
    const rect = svg.getBoundingClientRect();
    const scaleX = rect.width > 0 ? CURVE_SVG_W / rect.width : 1;
    const scaleY = rect.height > 0 ? CURVE_SVG_H / rect.height : 1;
    return {
      x: (clientX - rect.left) * scaleX,
      y: (clientY - rect.top) * scaleY
    };
  }

  function bindCoolingCurveDrag() {
    const svg = $('cooling-curve-svg');
    if (!svg || svg.dataset.dragBound === '1') return;
    svg.dataset.dragBound = '1';

    svg.addEventListener('pointerdown', event => {
      const idxAttr = event.target?.getAttribute?.('data-curve-index');
      if (idxAttr == null) return;
      const isAdmin = typeof authState !== 'undefined' && authState === 'authenticated' && authStatus?.role === 'admin';
      if (!isAdmin || coolingBusy) return;
      const idx = Number(idxAttr);
      if (!Number.isInteger(idx) || idx < 0 || idx >= coolingCurvePoints.length) return;
      event.preventDefault();
      coolingDragIndex = idx;
      coolingCurveDirty = true;
      svg.setPointerCapture?.(event.pointerId);
      renderCoolingCurveSvg();
    });

    svg.addEventListener('pointermove', event => {
      if (coolingDragIndex < 0 || coolingDragIndex >= coolingCurvePoints.length) return;
      event.preventDefault();
      const { x, y } = svgClientToPoint(svg, event.clientX, event.clientY);
      const nextTemp = curveXToTemp(x);
      const nextPwm = curveYToPwm(y);
      const dragged = coolingCurvePoints[coolingDragIndex];
      dragged.temp_c = nextTemp;
      dragged.pwm = nextPwm;
      coolingCurvePoints.sort((a, b) => a.temp_c - b.temp_c);
      coolingDragIndex = coolingCurvePoints.indexOf(dragged);
      // Enforce strictly increasing temps around dragged point
      for (let i = coolingDragIndex - 1; i >= 0; i--) {
        if (coolingCurvePoints[i].temp_c >= coolingCurvePoints[i + 1].temp_c) {
          coolingCurvePoints[i].temp_c = Math.max(CURVE_TEMP_MIN, coolingCurvePoints[i + 1].temp_c - 1);
        }
      }
      for (let i = coolingDragIndex + 1; i < coolingCurvePoints.length; i++) {
        if (coolingCurvePoints[i].temp_c <= coolingCurvePoints[i - 1].temp_c) {
          coolingCurvePoints[i].temp_c = Math.min(CURVE_TEMP_MAX, coolingCurvePoints[i - 1].temp_c + 1);
        }
      }
      renderCoolingCurveSvg();
      renderCoolingPointsList(false);
    });

    const endDrag = event => {
      if (coolingDragIndex < 0) return;
      coolingDragIndex = -1;
      try { svg.releasePointerCapture?.(event.pointerId); } catch (_) {}
      coolingCurvePoints = normalizeCurvePoints(coolingCurvePoints);
      renderCoolingCurveSvg();
      renderCoolingPointsList(true);
    };
    svg.addEventListener('pointerup', endDrag);
    svg.addEventListener('pointercancel', endDrag);
  }

  function populateCoolingForm(settings) {
    if (!settings) return;
    const modeSelect = $('cooling-mode-select');
    if (modeSelect) {
      const modeVal = settings.mode || 'standard';
      modeSelect.value = ['standard', 'external_air_no_tach', 'immersion'].includes(modeVal) ? modeVal : 'standard';
    }
    if ($('cooling-min-rpm')) $('cooling-min-rpm').value = String(settings.min_fan_rpm ?? 600);
    if ($('cooling-min-pwm')) $('cooling-min-pwm').value = String(settings.min_fan_pwm ?? 20);
    const manualVal = settings.manual_pwm != null && Number.isFinite(Number(settings.manual_pwm))
      ? clampInt(settings.manual_pwm, CURVE_PWM_MIN, CURVE_PWM_MAX, 60)
      : clampInt(settings.min_fan_pwm ?? 60, CURVE_PWM_MIN, CURVE_PWM_MAX, 60);
    if ($('cooling-manual-pwm-input')) $('cooling-manual-pwm-input').value = String(manualVal);
    if ($('cooling-manual-pwm-range')) $('cooling-manual-pwm-range').value = String(manualVal);
    if ($('cooling-manual-pwm-value')) text('cooling-manual-pwm-value', `${manualVal}%`);
    updateCoolingModeHint();
  }

  function populateCoolingCurve(settings) {
    if (!settings) return;
    coolingCurveEnabled = settings.fan_curve_enabled !== undefined
      ? Boolean(settings.fan_curve_enabled)
      : (settings.manual_pwm === null || settings.manual_pwm === undefined);
    coolingCurvePoints = normalizeCurvePoints(settings.fan_curve);
    coolingUiMode = deriveCoolingUiMode(settings.mode || coolingSnapshot?.mode || 'standard', coolingCurveEnabled);
  }

  function renderHardwareCoolingSummary() {
    const card = $('hardware-cooling-summary-card');
    if (!card) return;
    if (coolingSnapshot === null && !coolingAuthRequired) {
      card.hidden = true;
      return;
    }
    card.hidden = false;
    const mode = coolingSnapshot?.mode || coolingSnapshot?.settings?.mode || 'standard';
    const modeBadge = $('hardware-cooling-mode-badge');
    if (modeBadge) {
      modeBadge.textContent = coolingModeShortLabel(mode);
      modeBadge.className = `tag ${isNoTachMode(mode) ? 'tag-warning' : 'tag-good'}`;
    }
    const voltBadge = $('hardware-cooling-voltage-badge');
    if (voltBadge) {
      const vAvail = typeof authStatus !== 'undefined' ? authStatus?.voltage_available : undefined;
      if (vAvail === true) {
        voltBadge.textContent = t('coolingVoltageSupported');
        voltBadge.className = 'tag tag-good';
        voltBadge.hidden = false;
      } else if (vAvail === false) {
        voltBadge.textContent = t('coolingVoltageFixed');
        voltBadge.className = 'tag';
        voltBadge.hidden = false;
      } else {
        voltBadge.hidden = true;
      }
    }
    const pills = $('hardware-cooling-live-pills');
    if (pills) {
      pills.replaceChildren();
      const channels = Array.isArray(coolingSnapshot?.fans_rpm) ? coolingSnapshot.fans_rpm : [];
      if (channels.length) {
        channels.forEach((rpm, idx) => {
          pills.append(element('span', 'tag tabular-nums', t('coolingFanChannel', {
            index: String(idx + 1),
            rpm: displayValue(rpm)
          })));
        });
      } else if (isNoTachMode(mode)) {
        pills.append(element('span', 'tag tag-warning', t('coolingExternalNoTachBadge')));
      } else if (coolingSnapshot?.fan_rpm != null) {
        pills.append(element('span', 'tag tabular-nums', `${displayValue(coolingSnapshot.fan_rpm)} RPM`));
      } else {
        pills.append(element('span', 'muted', t('fanSpeedNoData')));
      }
      if (coolingSnapshot?.fan_pwm != null) {
        pills.append(element('span', 'tag tag-accent tabular-nums', `PWM ${displayValue(coolingSnapshot.fan_pwm)}%`));
      }
    }
  }

  function renderCoolingCard() {
    renderHardwareCoolingSummary();

    const authBox = $('cooling-auth-box');
    const body = $('cooling-workspace');
    if (!body && !authBox) return;
    if (authBox) authBox.hidden = !coolingAuthRequired;
    if (body) body.hidden = coolingAuthRequired || coolingSnapshot === null;
    if (!coolingSnapshot) return;

    const isAdmin = typeof authState !== 'undefined' && authState === 'authenticated' && authStatus?.role === 'admin';
    const settings = coolingSnapshot.settings || {};
    const mode = coolingSnapshot.mode || settings.mode || 'standard';
    const processMode = coolingSnapshot.process_mode || coolingSnapshot.active_mode || mode;
    const processRpm = coolingSnapshot.process_min_fan_rpm ?? settings.min_fan_rpm;
    const sourceLabel = coolingSnapshot.mode_source || coolingSnapshot.source || t('coolingSourceSaved');

    if (!coolingFormDirty && coolingSnapshot.settings) {
      populateCoolingForm(coolingSnapshot.settings);
    }
    if (!coolingCurveDirty && coolingSnapshot.settings) {
      populateCoolingCurve(coolingSnapshot.settings);
    }

    const badge = $('cooling-active-mode-badge');
    if (badge) {
      badge.textContent = coolingModeShortLabel(mode);
      badge.className = `tag ${isNoTachMode(mode) ? 'tag-warning' : 'tag-good'}`.trim();
    }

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

    // Live readout header in fan curve card
    const live = liveCoolingReadings();
    const readoutEl = $('cooling-curve-live-readout');
    if (readoutEl) {
      readoutEl.textContent = t('coolingCurveLiveReadout', {
        temp: live.temp !== null ? displayValue(Number(live.temp.toFixed(1))) : '—',
        pwm: live.pwm !== null ? displayValue(Math.round(live.pwm)) : '—'
      });
    }

    // Curve card controls
    const curveSaveBtn = $('cooling-curve-save-btn');
    if (curveSaveBtn) curveSaveBtn.disabled = coolingBusy || !isAdmin;
    const curveToggleBtn = $('cooling-curve-toggle-btn');
    if (curveToggleBtn) {
      curveToggleBtn.disabled = coolingBusy || !isAdmin;
      curveToggleBtn.textContent = t(coolingCurveEnabled ? 'coolingDisableCurve' : 'coolingEnableCurve');
    }

    renderCoolingModeSelector();
    renderCoolingCurveSvg();
    if (coolingDragIndex < 0) {
      const activeEl = document.activeElement;
      const editingCurve = activeEl && $('cooling-curve-points-list')?.contains?.(activeEl);
      if (!editingCurve) renderCoolingPointsList(true);
    }

    // Bottom Left Card: Next launch summary
    if ($('cooling-meta-source')) text('cooling-meta-source', sourceLabel);
    if ($('cooling-meta-process-mode')) text('cooling-meta-process-mode', coolingModeShortLabel(processMode));
    if ($('cooling-meta-process-rpm')) {
      text('cooling-meta-process-rpm', isNoTachMode(processMode)
        ? t('coolingNoTachShort')
        : (processRpm != null ? `${displayValue(processRpm)} RPM` : '—'));
    }
    if ($('cooling-meta-next-start')) {
      const nextParts = [
        coolingModeShortLabel(settings.mode || mode),
        `PWM ≥ ${displayValue(settings.min_fan_pwm ?? 20)}%`
      ];
      if (!isNoTachMode(settings.mode || mode) && settings.min_fan_rpm != null) {
        nextParts.push(`RPM ≥ ${displayValue(settings.min_fan_rpm)}`);
      }
      text('cooling-meta-next-start', nextParts.join(' · '));
    }

    const saveBtn = $('cooling-save-btn');
    if (saveBtn) saveBtn.disabled = coolingBusy || !isAdmin;
    const refreshFormBtn = $('cooling-refresh-form-btn');
    if (refreshFormBtn) refreshFormBtn.disabled = coolingBusy || coolingLoading;

    // Bottom Right Card: Live fans & PWM override
    const livePwmBadge = $('cooling-live-pwm-badge');
    if (livePwmBadge) {
      const hasPwm = live.pwm !== null;
      livePwmBadge.hidden = !hasPwm;
      if (hasPwm) livePwmBadge.textContent = `PWM ${displayValue(Math.round(live.pwm))}%`;
    }

    const fansWrap = $('cooling-fan-channels');
    if (fansWrap) {
      fansWrap.replaceChildren();
      const channels = Array.isArray(coolingSnapshot.fans_rpm) ? coolingSnapshot.fans_rpm : [];
      const anySpinning = channels.some(rpm => Number(rpm) > 0);
      if (channels.length && (anySpinning || !isNoTachMode(mode))) {
        channels.forEach((rpm, idx) => {
          const rpmNum = Number(rpm) || 0;
          const pct = Math.min(100, Math.round((rpmNum / 6500) * 100));
          const row = element('div', 'cooling-fan-row');
          const top = element('div', 'cooling-fan-row-top');
          top.append(
            element('span', 'cooling-fan-name', t('coolingFanNumberLabel', { index: String(idx + 1) })),
            element('strong', 'tabular-nums', `${displayValue(rpmNum)} ${t('unitRpm')}`)
          );
          const bar = element('div', 'cooling-fan-bar');
          const fill = element('div', 'cooling-fan-bar-fill');
          fill.style.width = `${pct}%`;
          bar.append(fill);
          row.append(top, bar);
          fansWrap.append(row);
        });
      } else if (isNoTachMode(mode)) {
        const note = element('div', 'cooling-notach-box');
        note.append(
          element('span', 'tag tag-warning', t('coolingExternalNoTachBadge')),
          element('p', 'muted', t('coolingExternalNoTachDesc'))
        );
        fansWrap.append(note);
      } else if (coolingSnapshot.fan_rpm !== undefined && coolingSnapshot.fan_rpm !== null) {
        const row = element('div', 'cooling-fan-row');
        const top = element('div', 'cooling-fan-row-top');
        top.append(
          element('span', 'cooling-fan-name', t('coolingFanNumberLabel', { index: '1' })),
          element('strong', 'tabular-nums', `${displayValue(coolingSnapshot.fan_rpm)} ${t('unitRpm')}`)
        );
        row.append(top);
        fansWrap.append(row);
      } else {
        fansWrap.append(element('p', 'muted', t('fanSpeedNoData')));
      }
    }

    const livePwmInput = $('cooling-live-pwm-input');
    if (livePwmInput && !coolingLivePwmDirty && live.pwm !== null) {
      livePwmInput.value = String(clampInt(live.pwm, CURVE_PWM_MIN, CURVE_PWM_MAX, 60));
    }
    const applyPwmBtn = $('cooling-apply-pwm-btn');
    if (applyPwmBtn) applyPwmBtn.disabled = coolingLivePwmBusy || !isAdmin;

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
      if (typeof installedViews !== 'undefined') {
        installedViews.hardware = true;
        installedViews.cooling = true;
      }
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

  async function persistCoolingPayload(payload, messageId, successKey) {
    coolingBusy = true;
    renderCoolingCard();
    if (messageId && $(messageId)) text(messageId, '');
    try {
      let updated;
      try {
        updated = await apiJson(coolingApiPath, { method: 'POST', body: payload });
      } catch (err) {
        const msg = String(err.detail || err.message || '');
        if (err.status === 400 && /unknown field.*fan_curve_enabled/i.test(msg)) {
          const { fan_curve_enabled: _omit, ...fallbackPayload } = payload;
          updated = await apiJson(coolingApiPath, { method: 'POST', body: fallbackPayload });
        } else if (err.status === 400 && payload.mode === 'immersion' && /unknown variant/i.test(msg)) {
          updated = await apiJson(coolingApiPath, {
            method: 'POST',
            body: { ...payload, mode: 'external_air_no_tach' }
          });
        } else {
          throw err;
        }
      }
      coolingSnapshot = updated;
      coolingFormDirty = false;
      coolingCurveDirty = false;
      if (messageId && $(messageId)) text(messageId, t(successKey));
      if (typeof loadAuthStatus === 'function') void loadAuthStatus(false);
    } catch (error) {
      if (messageId && $(messageId)) {
        text(messageId, error.detail || (error.status === 401 || error.status === 403
          ? t('updateSignInFailed') : t('coolingSaveFailed')));
      }
    } finally {
      coolingBusy = false;
      renderCoolingCard();
    }
  }

  function buildCurrentCoolingPayload(overrides = {}) {
    const settings = coolingSnapshot?.settings || {};
    const mode = overrides.mode ?? (coolingUiMode === 'external'
      ? (isNoTachMode($('cooling-mode-select')?.value) ? $('cooling-mode-select').value : 'external_air_no_tach')
      : ($('cooling-mode-select')?.value || settings.mode || 'standard'));
    const minFanRpm = overrides.min_fan_rpm ?? Number($('cooling-min-rpm')?.value ?? settings.min_fan_rpm ?? 600);
    const minFanPwm = overrides.min_fan_pwm ?? Number($('cooling-min-pwm')?.value ?? settings.min_fan_pwm ?? 20);
    const curveOn = overrides.curveEnabled !== undefined
      ? overrides.curveEnabled
      : (coolingUiMode === 'curve' ? true : coolingUiMode === 'manual' ? false : coolingCurveEnabled);
    const fanCurve = normalizeCurvePoints(overrides.fan_curve ?? coolingCurvePoints);
    const manualInput = Number($('cooling-manual-pwm-input')?.value ?? minFanPwm);
    const manualPwm = curveOn ? null : clampInt(Number.isFinite(manualInput) ? manualInput : minFanPwm, 20, 100, 60);
    return {
      mode,
      min_fan_rpm: minFanRpm,
      min_fan_pwm: minFanPwm,
      fan_curve_enabled: curveOn,
      manual_pwm: manualPwm,
      fan_curve: fanCurve
    };
  }

  async function saveCooling(event) {
    event.preventDefault();
    if (coolingBusy) return;
    const payload = buildCurrentCoolingPayload();
    if (!Number.isInteger(payload.min_fan_rpm) || payload.min_fan_rpm < 0 || payload.min_fan_rpm > 3000
        || !Number.isInteger(payload.min_fan_pwm) || payload.min_fan_pwm < 10 || payload.min_fan_pwm > 100) {
      text('cooling-save-message', t('coolingValidationError'));
      return;
    }
    await persistCoolingPayload(payload, 'cooling-save-message', 'coolingSaved');
  }

  async function saveCoolingCurve() {
    if (coolingBusy) return;
    coolingCurvePoints = normalizeCurvePoints(coolingCurvePoints);
    renderCoolingCurveSvg();
    renderCoolingPointsList(true);
    const payload = buildCurrentCoolingPayload({ fan_curve: coolingCurvePoints, curveEnabled: coolingCurveEnabled });
    await persistCoolingPayload(payload, 'cooling-curve-message', 'coolingCurveSaved');
  }

  async function toggleCoolingCurve() {
    if (coolingBusy) return;
    coolingCurveEnabled = !coolingCurveEnabled;
    if (coolingUiMode !== 'external') {
      coolingUiMode = coolingCurveEnabled ? 'curve' : 'manual';
    }
    coolingCurveDirty = true;
    const payload = buildCurrentCoolingPayload({ curveEnabled: coolingCurveEnabled });
    await persistCoolingPayload(
      payload,
      'cooling-curve-message',
      coolingCurveEnabled ? 'coolingCurveEnabledMsg' : 'coolingCurveDisabledMsg'
    );
  }

  async function saveCoolingModeSelection() {
    if (coolingBusy) return;
    const payload = buildCurrentCoolingPayload();
    await persistCoolingPayload(payload, 'cooling-mode-save-message', 'coolingSaved');
  }

  async function applyLiveCoolingPwm(event) {
    event.preventDefault();
    if (coolingLivePwmBusy) return;
    const raw = Number($('cooling-live-pwm-input')?.value);
    if (!Number.isInteger(raw) || raw < CURVE_PWM_MIN || raw > CURVE_PWM_MAX) {
      text('cooling-live-pwm-message', t('coolingLivePwmValidation'));
      return;
    }
    coolingLivePwmBusy = true;
    renderCoolingCard();
    text('cooling-live-pwm-message', '');
    try {
      const result = await apiJson(coolingPwmApiPath, {
        method: 'POST',
        body: { pwm: raw }
      });
      coolingLivePwmDirty = false;
      if (coolingSnapshot && typeof result?.fan_pwm === 'number') {
        coolingSnapshot.fan_pwm = result.fan_pwm;
      } else if (coolingSnapshot) {
        coolingSnapshot.fan_pwm = raw;
      }
      text('cooling-live-pwm-message', t('coolingLivePwmApplied', { pwm: String(raw) }));
      void loadCooling(false);
    } catch (error) {
      text('cooling-live-pwm-message', error.detail || (error.status === 401 || error.status === 403
        ? t('updateSignInFailed') : t('coolingLivePwmFailed')));
    } finally {
      coolingLivePwmBusy = false;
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
        void loadDevfee(false);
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

    // DevFee & Support card
    $('devfee-sign-in-btn')?.addEventListener('click', () => void triggerSignIn('devfee-support-message'));
    $('devfee-copy-device-id')?.addEventListener('click', async () => {
      const deviceId = devfeeSnapshot?.device_id ? String(devfeeSnapshot.device_id) : '';
      if (!deviceId) return;
      const btn = $('devfee-copy-device-id');
      try {
        await copyToClipboard(deviceId);
        if (btn) btn.textContent = t('devfeeCopied');
        if (devfeeCopyTimer) clearTimeout(devfeeCopyTimer);
        devfeeCopyTimer = setTimeout(() => {
          if (btn) btn.textContent = t('devfeeCopyBtn');
          devfeeCopyTimer = null;
        }, 1800);
      } catch {
        text('devfee-support-message', t('errorUnavailable'));
      }
    });
    $('devfee-probe-btn')?.addEventListener('click', () => void loadDevfee(true));
    const supportGroup = $('devfee-support-group');
    if (supportGroup && supportGroup.children) {
      for (const btn of supportGroup.children) {
        const rawBps = btn.dataset?.unaosBps;
        if (rawBps === undefined) continue;
        const bps = Number(rawBps);
        btn.addEventListener('click', () => {
          if (!Number.isFinite(bps)) return;
          void mutateDevfee({ unaos_support_bps: bps }, 'devfee-support-message', () => {
            text('devfee-support-message', t('devfeeSupportSaved', { rate: formatBpsPercent(bps) }));
          });
        });
      }
    }
    $('devfee-waiver-form')?.addEventListener('submit', event => {
      event.preventDefault();
      const input = $('devfee-waiver-input');
      const token = (input?.value ?? '').trim();
      if (!token) {
        text('devfee-waiver-message', t('devfeeWaiverInvalid'));
        return;
      }
      void mutateDevfee({ waiver_token: token }, 'devfee-waiver-message', () => {
        if (input) input.value = '';
        text('devfee-waiver-message', t('devfeeWaiverActivated'));
      });
    });
    $('devfee-waiver-remove-btn')?.addEventListener('click', () => {
      void mutateDevfee({ waiver_token: '' }, 'devfee-waiver-message', () => {
        text('devfee-waiver-message', t('devfeeWaiverRemoved'));
      });
    });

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

    // UNA Overview quick configure buttons for Tapo/Kasa, Smart Life, MCP
    $('una-ov-energy-config-btn')?.addEventListener('click', () => openModuleConfigDialog('energy'));
    $('una-ov-smartlife-config-btn')?.addEventListener('click', () => openModuleConfigDialog('smartlife'));
    $('una-ov-mcp-config-btn')?.addEventListener('click', () => openModuleConfigDialog('mcp'));

    // Tapo / Kasa Energy Config Dialog
    $('energy-config-close')?.addEventListener('click', () => closeDialogById('energy-config-dialog'));
    $('energy-config-dialog')?.addEventListener('click', e => {
      if (e.target === $('energy-config-dialog')) closeDialogById('energy-config-dialog');
    });
    $('energy-discover-btn')?.addEventListener('click', () => void discoverEnergyPlugs());
    $('energy-config-form')?.addEventListener('submit', e => void saveEnergySettings(e));
    $('energy-test-btn')?.addEventListener('click', () => void testEnergyConnection());
    $('energy-toggle-btn')?.addEventListener('click', () => {
      const entry = normalizeSolutions(solutionsSnapshot).find(e => isEnergyId(String(e.id ?? '')));
      const id = entry?.id || 'tapo-kasa-energy';
      const enabled = entry ? Boolean(entry.enabled) : Boolean(energySettings?.enabled);
      void toggleCatalogSolution(id, !enabled).then(() => renderEnergyDialog(false));
    });
    $('energy-uninstall-btn')?.addEventListener('click', () => {
      const entry = normalizeSolutions(solutionsSnapshot).find(e => isEnergyId(String(e.id ?? '')));
      void uninstallCatalogSolution(entry?.id || 'tapo-kasa-energy');
    });

    // Smart Life (Tuya) Config Dialog
    $('smartlife-config-close')?.addEventListener('click', () => closeDialogById('smartlife-config-dialog'));
    $('smartlife-config-dialog')?.addEventListener('click', e => {
      if (e.target === $('smartlife-config-dialog')) closeDialogById('smartlife-config-dialog');
    });
    $('smartlife-discover-btn')?.addEventListener('click', () => void discoverSmartlifeDevices());
    $('smartlife-config-form')?.addEventListener('submit', e => void saveSmartlifeSettings(e));
    $('smartlife-test-btn')?.addEventListener('click', () => void testSmartlifeConnection());
    $('smartlife-toggle-btn')?.addEventListener('click', () => {
      const entry = normalizeSolutions(solutionsSnapshot).find(e => isSmartlifeId(String(e.id ?? '')));
      const id = entry?.id || 'smartlife';
      const enabled = entry ? Boolean(entry.enabled) : Boolean(smartlifeSettings?.enabled);
      void toggleCatalogSolution(id, !enabled).then(() => renderSmartlifeDialog(false));
    });
    $('smartlife-uninstall-btn')?.addEventListener('click', () => {
      const entry = normalizeSolutions(solutionsSnapshot).find(e => isSmartlifeId(String(e.id ?? '')));
      void uninstallCatalogSolution(entry?.id || 'smartlife');
    });

    // MCP Server Config Dialog
    $('mcp-config-close')?.addEventListener('click', () => closeDialogById('mcp-config-dialog'));
    $('mcp-config-dialog')?.addEventListener('click', e => {
      if (e.target === $('mcp-config-dialog')) closeDialogById('mcp-config-dialog');
    });
    $('mcp-copy-endpoint-btn')?.addEventListener('click', async () => {
      try {
        await copyToClipboard(currentMcpEndpointUrl());
        text('mcp-config-message', t('mcpCopiedEndpoint'));
      } catch {
        text('mcp-config-message', t('errorUnavailable'));
      }
    });
    $('mcp-mode-ro')?.addEventListener('change', () => {
      if ($('mcp-mode-ro')?.checked) {
        void mutateMcp({ action: 'configure', enabled: Boolean(mcpSnapshot?.enabled ?? true), read_only: true }, 'mcpUpdated');
      }
    });
    $('mcp-mode-rw')?.addEventListener('change', () => {
      if ($('mcp-mode-rw')?.checked) {
        void mutateMcp({ action: 'configure', enabled: Boolean(mcpSnapshot?.enabled ?? true), read_only: false }, 'mcpUpdated');
      }
    });
    $('mcp-reveal-token-btn')?.addEventListener('click', () => {
      void mutateMcp({ action: 'reveal_token' }, 'mcpTokenRevealed');
    });
    $('mcp-copy-token-btn')?.addEventListener('click', async () => {
      let token = mcpRevealedToken;
      if (!token) {
        const res = await mutateMcp({ action: 'reveal_token' }, '');
        token = (typeof res?.token === 'string' && res.token.trim()) ? res.token.trim() : mcpRevealedToken;
      }
      if (!token) return;
      try {
        await copyToClipboard(token);
        text('mcp-config-message', t('mcpCopiedToken'));
      } catch {
        text('mcp-config-message', t('errorUnavailable'));
      }
    });
    $('mcp-rotate-token-btn')?.addEventListener('click', () => {
      if (!window.confirm(t('mcpRotateConfirm'))) return;
      void mutateMcp({ action: 'rotate_token' }, 'mcpTokenRotated');
    });
    $('mcp-copy-snippet-btn')?.addEventListener('click', async () => {
      const textVal = $('mcp-client-snippet')?.textContent || '';
      if (!textVal) return;
      try {
        await copyToClipboard(textVal);
        text('mcp-config-message', t('mcpCopiedSnippet'));
      } catch {
        text('mcp-config-message', t('errorUnavailable'));
      }
    });
    $('mcp-toggle-btn')?.addEventListener('click', () => {
      const enabled = Boolean(mcpSnapshot?.enabled);
      void mutateMcp({
        action: 'configure',
        enabled: !enabled,
        read_only: mcpSnapshot?.read_only !== false
      }, 'mcpUpdated');
    });
    $('mcp-uninstall-btn')?.addEventListener('click', () => {
      const entry = normalizeSolutions(solutionsSnapshot).find(e => isMcpId(String(e.id ?? '')));
      void uninstallCatalogSolution(entry?.id || 'mcp-server');
    });

    // Cooling 3-Mode Selector Cards & Manual PWM controls
    for (const card of document.querySelectorAll('.cooling-mode-card[data-cooling-ui-mode]')) {
      card.addEventListener('click', () => {
        applyCoolingUiMode(card.dataset.coolingUiMode, true);
      });
    }
    $('cooling-mode-save-btn')?.addEventListener('click', () => void saveCoolingModeSelection());
    const manualRange = $('cooling-manual-pwm-range');
    const manualInput = $('cooling-manual-pwm-input');
    if (manualRange && manualInput) {
      manualRange.addEventListener('input', () => {
        manualInput.value = manualRange.value;
        if ($('cooling-min-pwm')) $('cooling-min-pwm').value = manualRange.value;
        if ($('cooling-manual-pwm-value')) text('cooling-manual-pwm-value', `${manualRange.value}%`);
        coolingFormDirty = true;
      });
      manualInput.addEventListener('input', () => {
        const clamped = clampInt(manualInput.value, 20, 100, 60);
        manualRange.value = String(clamped);
        if ($('cooling-min-pwm')) $('cooling-min-pwm').value = String(clamped);
        if ($('cooling-manual-pwm-value')) text('cooling-manual-pwm-value', `${clamped}%`);
        coolingFormDirty = true;
      });
    }

    // Cooling tab & curve controls
    const coolingSignIn = $('cooling-sign-in-btn');
    if (coolingSignIn) coolingSignIn.addEventListener('click', () => void triggerSignIn('cooling-save-message'));
    const coolingForm = $('cooling-control-form');
    if (coolingForm) {
      coolingForm.addEventListener('input', () => { coolingFormDirty = true; });
      coolingForm.addEventListener('change', () => { coolingFormDirty = true; });
      coolingForm.addEventListener('submit', event => void saveCooling(event));
    }
    const coolingMode = $('cooling-mode-select');
    if (coolingMode) {
      coolingMode.addEventListener('change', () => {
        coolingUiMode = deriveCoolingUiMode(coolingMode.value, coolingCurveEnabled);
        updateCoolingModeHint();
        renderCoolingModeSelector();
      });
    }
    const refreshFormBtn = $('cooling-refresh-form-btn');
    if (refreshFormBtn) {
      refreshFormBtn.addEventListener('click', () => {
        coolingFormDirty = false;
        coolingCurveDirty = false;
        coolingLivePwmDirty = false;
        text('cooling-save-message', '');
        text('cooling-curve-message', '');
        text('cooling-live-pwm-message', '');
        void loadCooling(false);
      });
    }
    const addPointBtn = $('cooling-curve-add-btn');
    if (addPointBtn) addPointBtn.addEventListener('click', addCoolingCurvePoint);
    const curveSaveBtn = $('cooling-curve-save-btn');
    if (curveSaveBtn) curveSaveBtn.addEventListener('click', () => void saveCoolingCurve());
    const curveToggleBtn = $('cooling-curve-toggle-btn');
    if (curveToggleBtn) curveToggleBtn.addEventListener('click', () => void toggleCoolingCurve());
    const livePwmForm = $('cooling-live-pwm-form');
    if (livePwmForm) {
      livePwmForm.addEventListener('submit', event => void applyLiveCoolingPwm(event));
    }
    const livePwmInput = $('cooling-live-pwm-input');
    if (livePwmInput) livePwmInput.addEventListener('input', () => { coolingLivePwmDirty = true; });
    bindCoolingCurveDrag();
  }

  window.renderInitialPasswordBanner = renderInitialPasswordBanner;
  window.loadUsers = loadUsers;
  window.loadCatalogSolutions = loadCatalogSolutions;
  window.renderCatalogSolutions = renderCatalogSolutions;
  window.toggleCatalogSolution = toggleCatalogSolution;
  window.loadDevfee = loadDevfee;
  window.renderDevfeeCard = renderDevfeeCard;
  window.loadSshService = loadSshService;
  window.loadCooling = loadCooling;
  window.renderCoolingCard = renderCoolingCard;
  window.getCoolingSnapshot = () => coolingSnapshot;
  window.bindServices = bindServices;
})();
