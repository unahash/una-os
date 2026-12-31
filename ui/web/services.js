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
  // 3. Catalog Services & Solutions (/overview/components)
  // ---------------------------------------------------------------------------
  function normalizeSolutions(payload) {
    if (Array.isArray(payload)) return payload;
    if (Array.isArray(payload?.solutions)) return payload.solutions;
    if (Array.isArray(payload?.items)) return payload.items;
    return [];
  }

  function solutionKindLabel(kind) {
    return kind === 'service' ? t('catalogKindService') : t('catalogKindSolution');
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

  function solutionTitle(entry) {
    const id = String(entry.id ?? '');
    if (isSshId(id)) return t('catalogSshTitle');
    if (isTelemetryId(id)) return t('catalogTelemetryTitle');
    if (isDebugId(id)) return t('catalogDebugTitle');
    return entry.name || entry.title || id;
  }

  function solutionDescription(entry) {
    const id = String(entry.id ?? '');
    if (entry.summary) return entry.summary;
    if (isSshId(id)) {
      const port = entry.port ?? 2244;
      const keys = entry.keys_count ?? entry.authorized_keys_count ?? 0;
      const pw = entry.password_auth === false ? t('sshPasswordDisabledShort') : t('sshPasswordEnabledShort');
      return t('catalogSshSummary', { port: String(port), keys: String(keys), passwordState: pw });
    }
    if (isTelemetryId(id)) return t('catalogTelemetryDesc');
    if (isDebugId(id)) return t('catalogDebugDesc');
    return entry.description || '';
  }

  function renderCatalogSolutions() {
    const section = $('catalog-solutions-section');
    const authBox = $('catalog-solutions-auth');
    const grid = $('catalog-solutions-grid');
    if (!section || !grid) return;

    if (authBox) authBox.hidden = !solutionsAuthRequired;
    const entries = normalizeSolutions(solutionsSnapshot);
    section.hidden = !solutionsAuthRequired && solutionsSnapshot === null;
    grid.replaceChildren();

    if (solutionsAuthRequired) return;
    if (!entries.length) {
      grid.append(element('p', 'muted', t('catalogSolutionsEmpty')));
      return;
    }

    for (const entry of entries) {
      const id = String(entry.id ?? '');
      const kind = String(entry.kind ?? 'solution');
      const enabled = Boolean(entry.enabled);
      const running = entry.running !== undefined ? Boolean(entry.running) : enabled;
      const busy = solutionsBusy.has(id);

      const card = element('article', 'panel solution-card');
      card.dataset.solutionId = id;

      const head = element('div', 'solution-card-head');
      const titleWrap = element('div', 'solution-card-title');
      titleWrap.append(
        element('span', 'solution-kind', solutionKindLabel(kind)),
        element('h3', '', solutionTitle(entry))
      );

      const statusText = kind === 'service'
        ? t(running ? 'catalogStatusRunning' : 'catalogStatusStopped')
        : t(enabled ? 'catalogStatusActive' : 'catalogStatusDisabled');
      const statusBadge = element('span', `tag ${running || enabled ? 'tag-good' : ''}`.trim(), statusText);
      head.append(titleWrap, statusBadge);

      const desc = element('p', 'solution-summary', solutionDescription(entry));

      const footer = element('div', 'solution-card-actions');
      const toggleBtn = element('button', 'secondary-button', t(enabled ? 'catalogDisable' : 'catalogEnable'));
      toggleBtn.type = 'button';
      toggleBtn.disabled = busy;
      toggleBtn.addEventListener('click', () => void toggleCatalogSolution(id, !enabled));
      footer.append(toggleBtn);

      if (isSshId(id)) {
        const cfgLink = element('a', 'secondary-button', t('catalogConfigureSsh'));
        cfgLink.href = ($('una-ssh-nav-link')?.getAttribute('href') || '/overview/components?tab=ssh');
        cfgLink.dataset.goto = 'components';
        cfgLink.dataset.unaTab = 'ssh';
        footer.append(cfgLink);
        const ovSsh = $('una-overview-ssh-summary');
        if (ovSsh) ovSsh.textContent = solutionDescription(entry);
      } else if (isTelemetryId(id)) {
        const metricsLink = element('a', 'text-button', '/metrics');
        metricsLink.href = '/metrics';
        metricsLink.target = '_blank';
        metricsLink.rel = 'noopener noreferrer';
        const chartsLink = element('a', 'text-button', t('catalogOpenCharts'));
        chartsLink.href = ($('summary-nav-link')?.getAttribute('href') || '/overview/summary');
        chartsLink.dataset.goto = 'overview';
        footer.append(metricsLink, chartsLink);
        const ovTel = $('una-overview-telemetry-summary');
        if (ovTel) ovTel.textContent = entry.summary || t(enabled ? 'catalogStatusActive' : 'catalogStatusDisabled');
      } else if (isDebugId(id)) {
        const debugLink = element('a', 'secondary-button', t('catalogOpenDebug'));
        debugLink.href = ($('debug-nav-link')?.getAttribute('href') || '/overview/debug');
        debugLink.dataset.goto = 'debug';
        footer.append(debugLink);
        const ovDbg = $('una-overview-debug-summary');
        if (ovDbg) ovDbg.textContent = entry.summary || t(enabled ? 'catalogStatusActive' : 'catalogStatusDisabled');
      }

      card.append(head, desc, footer);
      grid.append(card);
    }
    if (typeof renderComponentPresence === 'function') renderComponentPresence();
  }

  async function loadCatalogSolutions(authenticate = false) {
    if (solutionsLoading) return;
    solutionsLoading = true;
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
  // 4. Managed SSH Service Panel (in System -> Device)
  // ---------------------------------------------------------------------------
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
    const port = sshSnapshot.port ?? 2244;
    const passwordAuth = sshSnapshot.password_auth !== false;
    const keys = Array.isArray(sshSnapshot.authorized_keys) ? sshSnapshot.authorized_keys : [];
    const sshSummaryText = t('catalogSshSummary', {
      port: String(port),
      keys: String(keys.length),
      passwordState: passwordAuth ? t('sshPasswordEnabledShort') : t('sshPasswordDisabledShort')
    });
    const ovSsh = $('una-overview-ssh-summary');
    if (ovSsh) ovSsh.textContent = sshSummaryText;
    const sysSsh = $('system-ssh-summary');
    if (sysSsh) sysSsh.textContent = `${t(running ? 'catalogStatusRunning' : 'catalogStatusStopped')} · ${sshSummaryText}`;

    const badge = $('ssh-status-badge');
    if (badge) {
      badge.textContent = t(running ? 'catalogStatusRunning' : 'catalogStatusStopped');
      badge.className = `tag ${running ? 'tag-good' : ''}`.trim();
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
        meta.append(top, element('code', 'ssh-key-fp', fp));
        const removeBtn = element('button', 'secondary-button danger-button btn-sm', t('sshRemoveKey'));
        removeBtn.type = 'button';
        removeBtn.disabled = sshBusy || !isAdmin;
        removeBtn.addEventListener('click', () => void removeSshKey(item));
        li.append(meta, removeBtn);
        list.append(li);
      }
    }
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

    // Catalog solutions
    const catalogSignIn = $('catalog-solutions-sign-in');
    if (catalogSignIn) catalogSignIn.addEventListener('click', () => void triggerSignIn('catalog-solutions-message'));
    const boardCheckBtn = $('board-support-check');
    if (boardCheckBtn) {
      boardCheckBtn.addEventListener('click', () => {
        if (typeof loadBoardSupport === 'function') void loadBoardSupport(false);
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
  window.toggleCatalogSolution = toggleCatalogSolution;
  window.loadSshService = loadSshService;
  window.loadCooling = loadCooling;
  window.getCoolingSnapshot = () => coolingSnapshot;
  window.bindServices = bindServices;
})();
