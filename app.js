(() => {
  'use strict';

  const DATA = window.COUPLE_DATA || {};
  const CONFIG = window.APP_CONFIG || {};
  const TEST_MODE = new URLSearchParams(location.search).has('test');
  const STORAGE_KEY = TEST_MODE ? 'noi-insieme:test:v1' : 'noi-insieme:v1';
  const IDENTITY_KEY = TEST_MODE ? 'noi-insieme:test:identity' : 'noi-insieme:identity';
  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
  const clone = value => JSON.parse(JSON.stringify(value));

  let state = null;
  let cloud = null;
  let cloudUser = null;
  let realtimeChannel = null;
  let saveTimer = null;
  let toastTimer = null;
  let countdownTimer = null;
  let currentView = 'home';
  let currentMonth = new Date(2027, 1, 1);
  let selectedDate = null;
  let planFilter = 'all';
  let deviceIdentity = localStorage.getItem(IDENTITY_KEY) || 'roma';
  let editingTasks = [];
  let confirmCallback = null;

  window.__APP_ERRORS__ = [];
  window.addEventListener('error', event => {
    window.__APP_ERRORS__.push(String(event.error?.stack || event.message || 'Errore sconosciuto'));
  });
  window.addEventListener('unhandledrejection', event => {
    window.__APP_ERRORS__.push(String(event.reason?.stack || event.reason || 'Promise rifiutata'));
  });

  function makeInitialState() {
    return {
      version: 1,
      couple: clone(DATA.defaultCouple || {
        roma: { name: 'Roma', city: 'Roma', color: '#ff6f91' },
        torino: { name: 'Torino', city: 'Torino', color: '#6c8cff' },
        anniversary: ''
      }),
      plans: clone(DATA.seedPlans || []),
      ideas: clone(DATA.seedIdeas || []),
      schedule: clone(DATA.schedule || []),
      updatedAt: new Date().toISOString()
    };
  }

  function normalizeState(input) {
    const base = makeInitialState();
    if (!input || typeof input !== 'object') return base;
    return {
      version: 1,
      couple: {
        roma: { ...base.couple.roma, ...(input.couple?.roma || {}) },
        torino: { ...base.couple.torino, ...(input.couple?.torino || {}) },
        anniversary: input.couple?.anniversary || ''
      },
      plans: Array.isArray(input.plans) ? input.plans : base.plans,
      ideas: Array.isArray(input.ideas) ? input.ideas : base.ideas,
      schedule: Array.isArray(input.schedule) ? input.schedule : base.schedule,
      updatedAt: input.updatedAt || new Date().toISOString()
    };
  }

  function loadLocalState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      return normalizeState(raw ? JSON.parse(raw) : null);
    } catch (error) {
      window.__APP_ERRORS__.push(`Caricamento locale: ${error.message}`);
      return makeInitialState();
    }
  }

  function writeLocalState() {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  }

  function isCloudConfigured() {
    return Boolean(CONFIG.cloudEnabled && CONFIG.supabaseUrl && CONFIG.supabaseAnonKey);
  }

  async function init() {
    bindStaticEvents();
    registerServiceWorker();

    if (isCloudConfigured()) {
      if (!window.supabase?.createClient) {
        showAuth('Connessione al servizio non disponibile. Ricarica la pagina quando sei online.');
        return;
      }
      cloud = window.supabase.createClient(CONFIG.supabaseUrl, CONFIG.supabaseAnonKey, {
        auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true }
      });
      cloud.auth.onAuthStateChange((event, session) => {
        if (event === 'PASSWORD_RECOVERY' && session?.user) {
          cloudUser = session.user;
          showPasswordSetup();
        }
      });
      const authType = new URLSearchParams(location.hash.slice(1)).get('type') || new URLSearchParams(location.search).get('type');
      const { data } = await cloud.auth.getSession();
      if (data.session?.user) {
        cloudUser = data.session.user;
        if (['invite', 'recovery'].includes(authType)) showPasswordSetup();
        else await loadCloudState();
      } else {
        showAuth();
      }
    } else {
      state = loadLocalState();
      showApp();
    }
  }

  function showAuth(message = '') {
    $('#app').classList.add('hidden');
    $('#password-screen').classList.add('hidden');
    $('#auth-screen').classList.remove('hidden');
    $('#auth-message').textContent = message;
  }

  function showPasswordSetup(message = '') {
    $('#app').classList.add('hidden');
    $('#auth-screen').classList.add('hidden');
    $('#password-screen').classList.remove('hidden');
    $('#password-message').textContent = message;
  }

  function showApp() {
    $('#auth-screen').classList.add('hidden');
    $('#password-screen').classList.add('hidden');
    $('#app').classList.remove('hidden');
    renderAll();
    startCountdown();
    window.__APP_READY__ = true;
    window.__APP_STATE__ = () => clone(state);
  }

  async function loadCloudState() {
    setSyncState('syncing', 'Caricamento');
    const table = CONFIG.stateTable || 'couple_state';
    const { data, error } = await cloud
      .from(table)
      .select('payload,updated_at')
      .eq('owner_id', cloudUser.id)
      .maybeSingle();

    if (error) {
      showAuth('Impossibile caricare lo spazio condiviso. Controlla la configurazione.');
      window.__APP_ERRORS__.push(`Cloud load: ${error.message}`);
      return;
    }

    state = normalizeState(data?.payload || makeInitialState());
    writeLocalState();
    showApp();
    setSyncState('cloud', 'Sincronizzato');

    if (!data) await saveCloudNow();
    subscribeRealtime();
  }

  function subscribeRealtime() {
    if (!cloud || !cloudUser) return;
    const table = CONFIG.stateTable || 'couple_state';
    if (realtimeChannel) cloud.removeChannel(realtimeChannel);
    realtimeChannel = cloud
      .channel('couple-state-live')
      .on('postgres_changes', {
        event: '*', schema: 'public', table, filter: `owner_id=eq.${cloudUser.id}`
      }, payload => {
        const incoming = payload.new?.payload;
        if (!incoming || incoming.updatedAt === state.updatedAt) return;
        state = normalizeState(incoming);
        writeLocalState();
        renderAll();
        setSyncState('cloud', 'Aggiornato');
        toast('Aggiornato dall’altro dispositivo');
      })
      .subscribe();
  }

  function scheduleSave() {
    state.updatedAt = new Date().toISOString();
    writeLocalState();
    setSyncState(isCloudConfigured() ? 'syncing' : 'local', isCloudConfigured() ? 'Salvataggio' : 'Sul dispositivo');
    clearTimeout(saveTimer);
    saveTimer = setTimeout(async () => {
      if (isCloudConfigured() && cloudUser) await saveCloudNow();
      else setSyncState('local', 'Locale');
    }, 350);
  }

  async function saveCloudNow() {
    const table = CONFIG.stateTable || 'couple_state';
    const { error } = await cloud.from(table).upsert({
      owner_id: cloudUser.id,
      payload: state,
      updated_at: new Date().toISOString()
    });
    if (error) {
      setSyncState('error', 'Errore sync');
      toast('Dati salvati sul dispositivo; sincronizzazione non riuscita');
      window.__APP_ERRORS__.push(`Cloud save: ${error.message}`);
    } else {
      setSyncState('cloud', 'Sincronizzato');
    }
  }

  function setSyncState(mode, label) {
    const pill = $('#sync-pill');
    if (!pill) return;
    pill.className = `sync-pill ${mode === 'cloud' ? 'cloud' : ''}`;
    $('span', pill).textContent = label;
  }

  function bindStaticEvents() {
    $$('[data-view-target]').forEach(button => {
      button.addEventListener('click', () => switchView(button.dataset.viewTarget));
    });
    $$('[data-open-plan]').forEach(button => button.addEventListener('click', () => openPlanDialog()));
    $$('[data-open-seed-plan]').forEach(button => button.addEventListener('click', () => openPlanDialog(button.dataset.openSeedPlan)));
    $$('[data-close-dialog]').forEach(button => button.addEventListener('click', () => button.closest('dialog').close()));

    $('#auth-form').addEventListener('submit', handleLogin);
    $('#send-recovery').addEventListener('click', handleRecoveryRequest);
    $('#password-form').addEventListener('submit', handlePasswordSetup);
    $('#month-prev').addEventListener('click', () => changeMonth(-1));
    $('#month-next').addEventListener('click', () => changeMonth(1));
    $('#plan-filters').addEventListener('click', event => {
      const chip = event.target.closest('[data-filter]');
      if (!chip) return;
      planFilter = chip.dataset.filter;
      $$('.filter-chip').forEach(item => item.classList.toggle('active', item === chip));
      renderPlans();
    });
    $('#plans-grid').addEventListener('click', handlePlansClick);
    $('#upcoming-grid').addEventListener('click', event => {
      const card = event.target.closest('[data-plan-id]');
      if (card) openPlanDialog(card.dataset.planId);
    });
    $('#calendar-grid').addEventListener('click', event => {
      const day = event.target.closest('[data-date]');
      if (!day) return;
      selectedDate = day.dataset.date;
      renderCalendar();
      if (window.matchMedia('(max-width: 790px)').matches) {
        requestAnimationFrame(() => $('#day-panel').scrollIntoView({ behavior: 'smooth', block: 'start' }));
      }
    });
    $('#day-panel').addEventListener('click', event => {
      const plan = event.target.closest('[data-plan-id]');
      if (plan) openPlanDialog(plan.dataset.planId);
    });
    $('#ideas-grid').addEventListener('click', handleIdeasClick);
    $('#open-idea').addEventListener('click', () => $('#idea-dialog').showModal());
    $('#idea-form').addEventListener('submit', handleIdeaSubmit);
    $('#plan-form').addEventListener('submit', handlePlanSubmit);
    $('#add-task').addEventListener('click', addEditingTask);
    $('#task-list').addEventListener('input', handleTaskEdit);
    $('#task-list').addEventListener('change', handleTaskEdit);
    $('#task-list').addEventListener('click', handleTaskRemove);
    $$('.type-toggle [data-plan-type]').forEach(button => button.addEventListener('click', () => selectPlanType(button.dataset.planType)));
    $('#delete-plan').addEventListener('click', requestPlanDelete);
    $('#couple-form').addEventListener('submit', handleCoupleSubmit);
    $('#identity-choices').addEventListener('click', event => {
      const choice = event.target.closest('[data-identity]');
      if (choice) setIdentity(choice.dataset.identity);
    });
    $('#identity-button').addEventListener('click', () => switchView('settings'));
    $('#export-button').addEventListener('click', exportData);
    $('#import-input').addEventListener('change', importData);
    $('#reset-button').addEventListener('click', requestReset);
    $('#logout-button').addEventListener('click', logout);
    $('#confirm-cancel').addEventListener('click', closeConfirm);
    $('#confirm-ok').addEventListener('click', runConfirm);

    document.addEventListener('keydown', event => {
      if (event.key === 'Escape') $$('.modal[open]').forEach(dialog => dialog.close());
    });
  }

  async function handleLogin(event) {
    event.preventDefault();
    const email = $('#auth-email').value.trim();
    const password = $('#auth-pin').value;
    const message = $('#auth-message');
    message.textContent = 'Accesso in corso…';
    const { data, error } = await cloud.auth.signInWithPassword({ email, password });
    $('#auth-pin').value = '';
    if (error || !data.user) {
      message.textContent = 'Email o PIN non corretti. Per il primo accesso usa il collegamento qui sotto.';
      return;
    }
    cloudUser = data.user;
    await loadCloudState();
  }

  async function handleRecoveryRequest() {
    const email = $('#auth-email').value.trim();
    const message = $('#auth-message');
    if (!email) {
      message.textContent = 'Inserisci prima l’email condivisa.';
      $('#auth-email').focus();
      return;
    }
    message.textContent = 'Invio del collegamento in corso…';
    const redirectTo = `${location.origin}${location.pathname}`;
    const { error } = await cloud.auth.resetPasswordForEmail(email, { redirectTo });
    message.textContent = error
      ? 'Non è stato possibile inviare il collegamento. Riprova tra poco.'
      : 'Controlla l’email: apri il collegamento ricevuto per impostare il PIN.';
  }

  async function handlePasswordSetup(event) {
    event.preventDefault();
    const pin = $('#new-pin').value;
    const confirmation = $('#confirm-pin').value;
    const message = $('#password-message');
    if (!/^\d{6}$/.test(pin)) {
      message.textContent = 'Il PIN deve contenere esattamente sei cifre.';
      return;
    }
    if (pin !== confirmation) {
      message.textContent = 'I due PIN non coincidono.';
      return;
    }
    message.textContent = 'Salvataggio del PIN…';
    const { data, error } = await cloud.auth.updateUser({ password: pin });
    $('#new-pin').value = '';
    $('#confirm-pin').value = '';
    if (error || !data.user) {
      message.textContent = 'Il collegamento potrebbe essere scaduto. Richiedine uno nuovo dalla schermata di accesso.';
      return;
    }
    cloudUser = data.user;
    history.replaceState({}, document.title, location.pathname);
    await loadCloudState();
    toast('PIN impostato correttamente');
  }

  async function logout() {
    if (!cloud) return;
    await cloud.auth.signOut();
    cloudUser = null;
    if (realtimeChannel) cloud.removeChannel(realtimeChannel);
    showAuth('Sessione chiusa.');
  }

  function switchView(view) {
    currentView = view;
    $$('.view').forEach(section => section.classList.toggle('active', section.dataset.view === view));
    $$('[data-view-target]').forEach(button => button.classList.toggle('active', button.dataset.viewTarget === view));
    $('#floating-add').classList.toggle('hidden', view === 'settings');
    if (view === 'calendar') renderCalendar();
    if (view === 'plans') renderPlans();
    if (view === 'ideas') renderIdeas();
    if (view === 'settings') renderSettings();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function renderAll() {
    renderNames();
    renderHome();
    renderCalendar();
    renderPlans();
    renderIdeas();
    renderSettings();
    setSyncState(isCloudConfigured() ? 'cloud' : 'local', isCloudConfigured() ? 'Sincronizzato' : 'Locale');
  }

  function renderNames() {
    $('#legend-roma').textContent = state.couple.roma.name;
    $('#legend-torino').textContent = state.couple.torino.name;
    const person = state.couple[deviceIdentity] || state.couple.roma;
    $('#identity-button').textContent = initial(person.name);
    $('#identity-button').title = `Questo dispositivo: ${person.name}`;
  }

  function renderHome() {
    const next = getNextPlan();
    if (next) {
      $('#next-plan-title').textContent = next.title;
      $('#next-plan-meta').textContent = `${formatDateRange(next.startDate, next.endDate)} · ${next.destination}`;
      $('#next-plan-label').textContent = next.status === 'prenotato' ? 'Prossimo viaggio prenotato' : 'Prossima proposta';
      $('#hero-subtitle').textContent = `${formatDateRange(next.startDate, next.endDate)}: ${directionLabel(next.direction)}.`;
    } else {
      $('#next-plan-title').textContent = 'Da scegliere insieme';
      $('#next-plan-meta').textContent = `${state.couple.roma.city} ↔ ${state.couple.torino.city}`;
      $('#hero-subtitle').textContent = 'Aggiungete il prossimo incontro e iniziate il conto alla rovescia.';
    }

    const basePlans = state.plans.filter(plan => !plan.optional && plan.status !== 'completato');
    const romaTrips = basePlans.filter(plan => plan.direction === 'roma-torino').length;
    const torinoTrips = basePlans.filter(plan => plan.direction === 'torino-roma').length;
    const leaveDays = basePlans.filter(plan => plan.leaveDate).length;
    const stats = [
      ['♡', basePlans.length, 'incontri proposti'],
      ['↔', `${romaTrips} + ${torinoTrips}`, 'viaggi alternati'],
      ['◷', '≈ 35', 'giorni insieme'],
      ['☀', leaveDays, 'giorni di ferie totali']
    ];
    $('#stats-grid').innerHTML = stats.map(item => `<article class="stat-card"><span>${item[0]}</span><strong>${item[1]}</strong><small>${item[2]}</small></article>`).join('');

    const upcoming = state.plans
      .filter(plan => ['proposta','confermato','prenotato'].includes(plan.status) && new Date(`${plan.endDate}T23:59:59`) >= new Date())
      .sort(planSort)
      .slice(0, 3);
    $('#upcoming-grid').innerHTML = upcoming.length
      ? upcoming.map((plan, index) => momentCard(plan, index)).join('')
      : '<div class="empty-state"><span>♡</span><h2>Nessun incontro in arrivo</h2><p>La prossima data può iniziare da una nuova proposta.</p></div>';
  }

  function getNextPlan() {
    const now = new Date();
    const active = state.plans.filter(plan => !['completato','annullato','idea'].includes(plan.status) && new Date(`${plan.endDate}T23:59:59`) >= now);
    const priority = active.filter(plan => ['prenotato','confermato'].includes(plan.status));
    return (priority.length ? priority : active).sort(planSort)[0] || null;
  }

  function startCountdown() {
    clearInterval(countdownTimer);
    updateCountdown();
    countdownTimer = setInterval(updateCountdown, 30000);
  }

  function updateCountdown() {
    const plan = getNextPlan();
    if (!plan) {
      ['days','hours','minutes'].forEach(unit => $(`#cd-${unit}`).textContent = '--');
      return;
    }
    const target = new Date(`${plan.startDate}T00:00:00`);
    let diff = Math.max(0, target - new Date());
    const days = Math.floor(diff / 86400000); diff -= days * 86400000;
    const hours = Math.floor(diff / 3600000); diff -= hours * 3600000;
    const minutes = Math.floor(diff / 60000);
    $('#cd-days').textContent = String(days);
    $('#cd-hours').textContent = String(hours).padStart(2, '0');
    $('#cd-minutes').textContent = String(minutes).padStart(2, '0');
  }

  function momentCard(plan, index) {
    const themes = ['pink','blue','gold'];
    return `<article class="moment-card ${themes[index % themes.length]}" data-plan-id="${escapeHtml(plan.id)}">
      <div class="moment-card-top"><span class="date-badge">${escapeHtml(formatDateRange(plan.startDate, plan.endDate))}</span><span class="status-badge">${escapeHtml(statusLabel(plan.status))}</span></div>
      <div><h3>${escapeHtml(plan.title)}</h3><p>${escapeHtml(directionLabel(plan.direction))} · ${escapeHtml(plan.destination)}</p></div>
    </article>`;
  }

  function changeMonth(delta) {
    currentMonth = new Date(currentMonth.getFullYear(), currentMonth.getMonth() + delta, 1);
    selectedDate = null;
    renderCalendar();
  }

  function renderCalendar() {
    if (!state) return;
    const year = currentMonth.getFullYear();
    const month = currentMonth.getMonth();
    $('#month-label').textContent = new Intl.DateTimeFormat('it-IT', { month: 'long', year: 'numeric' }).format(currentMonth);
    const first = new Date(year, month, 1);
    const mondayOffset = (first.getDay() + 6) % 7;
    const start = new Date(year, month, 1 - mondayOffset);
    const scheduleMap = new Map((state.schedule || []).map(day => [day.date, day]));
    const today = isoDate(new Date());
    const days = [];

    for (let i = 0; i < 42; i++) {
      const date = new Date(start);
      date.setDate(start.getDate() + i);
      const iso = isoDate(date);
      const schedule = scheduleMap.get(iso);
      const plans = plansOnDate(iso);
      const outside = date.getMonth() !== month;
      const romaShift = schedule?.romaShift || '—';
      const torinoShift = schedule?.torinoShift || '—';
      days.push(`<button class="calendar-day ${outside ? 'outside' : ''} ${iso === today ? 'today' : ''} ${iso === selectedDate ? 'selected' : ''}" data-date="${iso}">
        <span class="day-number"><b>${date.getDate()}</b>${plans.length ? '<i class="plan-heart">♥</i>' : ''}</span>
        <span class="shift-lines">
          <span class="shift-line ${romaShift === 'RIPOSO' ? 'off' : ''}"><i class="roma"></i><b>${escapeHtml(shortShift(romaShift))}</b></span>
          <span class="shift-line ${torinoShift === 'RIPOSO' ? 'off' : ''}"><i class="torino"></i><b>${escapeHtml(shortShift(torinoShift))}</b></span>
        </span>
      </button>`);
    }
    $('#calendar-grid').innerHTML = days.join('');
    renderDayPanel(selectedDate, scheduleMap);
  }

  function renderDayPanel(dateIso, scheduleMap) {
    const panel = $('#day-panel');
    if (!dateIso) {
      panel.innerHTML = '<p class="eyebrow">DETTAGLIO GIORNO</p><h2>Scegli una data</h2><p class="muted">Tocca un giorno del calendario per vedere turni, ferie e piani.</p>';
      return;
    }
    const date = new Date(`${dateIso}T12:00:00`);
    const schedule = scheduleMap.get(dateIso);
    const plans = plansOnDate(dateIso);
    const leavePlans = state.plans.filter(plan => plan.leaveDate === dateIso);
    panel.innerHTML = `<p class="eyebrow">${escapeHtml(new Intl.DateTimeFormat('it-IT',{weekday:'long'}).format(date))}</p>
      <h2>${escapeHtml(new Intl.DateTimeFormat('it-IT',{day:'numeric',month:'long'}).format(date))}</h2>
      <div class="day-shift"><span><i style="background:var(--pink)"></i>${escapeHtml(state.couple.roma.name)}</span><b>${escapeHtml(schedule?.romaShift || 'Non disponibile')}</b></div>
      <div class="day-shift"><span><i style="background:var(--blue)"></i>${escapeHtml(state.couple.torino.name)}</span><b>${escapeHtml(schedule?.torinoShift || 'Non disponibile')}</b></div>
      ${leavePlans.map(plan => `<p class="mini-facts"><span>☀ Ferie: ${escapeHtml(personName(plan.leaveWho))}</span></p>`).join('')}
      ${plans.length ? plans.map(plan => `<div class="day-plan" data-plan-id="${escapeHtml(plan.id)}"><strong>${escapeHtml(plan.title)}</strong><small>${escapeHtml(statusLabel(plan.status))} · ${escapeHtml(plan.destination)}</small></div>`).join('') : '<p class="muted">Nessun incontro programmato in questa data.</p>'}`;
  }

  function plansOnDate(dateIso) {
    return state.plans.filter(plan => plan.startDate <= dateIso && plan.endDate >= dateIso && plan.status !== 'annullato');
  }

  function renderPlans() {
    if (!state) return;
    const filtered = state.plans
      .filter(plan => planFilter === 'all' || plan.status === planFilter)
      .sort(planSort);
    $('#plans-grid').innerHTML = filtered.map(planCard).join('');
    $('#plans-empty').classList.toggle('hidden', filtered.length > 0);
  }

  function planCard(plan) {
    const tasks = plan.tasks || [];
    const done = tasks.filter(task => task.done).length;
    const progress = tasks.length ? Math.round(done / tasks.length * 100) : 0;
    const votes = plan.votes || [];
    return `<article class="plan-card ${plan.optional ? 'featured' : ''}" data-plan-id="${escapeHtml(plan.id)}">
      <div class="plan-top"><span class="plan-type">${plan.type === 'viaggio' ? '✈' : '♡'}</span><span class="status-badge">${escapeHtml(statusLabel(plan.status))}</span></div>
      <h3>${escapeHtml(plan.title)}</h3>
      <div class="plan-meta"><span>◷ ${escapeHtml(formatDateRange(plan.startDate, plan.endDate))}</span><span>⌖ ${escapeHtml(plan.destination)}</span><span>↔ ${escapeHtml(directionLabel(plan.direction))}</span>${plan.leaveDate ? `<span>☀ ${escapeHtml(personName(plan.leaveWho))}: ${escapeHtml(formatShortDate(plan.leaveDate))}</span>` : ''}</div>
      <p class="plan-note">${escapeHtml(plan.notes || 'Aggiungete note, orari e dettagli del viaggio.')}</p>
      <div class="plan-footer">
        <div class="vote-group">
          <button class="vote-button ${votes.includes('roma') ? 'voted' : ''}" data-vote-plan="${escapeHtml(plan.id)}" data-person="roma">♥ ${escapeHtml(state.couple.roma.name)}</button>
          <button class="vote-button ${votes.includes('torino') ? 'voted' : ''}" data-vote-plan="${escapeHtml(plan.id)}" data-person="torino">♥ ${escapeHtml(state.couple.torino.name)}</button>
        </div>
        <span class="progress-ring"><span class="progress-bar"><i style="width:${progress}%"></i></span>${done}/${tasks.length}</span>
      </div>
    </article>`;
  }

  function handlePlansClick(event) {
    const vote = event.target.closest('[data-vote-plan]');
    if (vote) {
      event.stopPropagation();
      togglePlanVote(vote.dataset.votePlan, vote.dataset.person);
      return;
    }
    const card = event.target.closest('[data-plan-id]');
    if (card) openPlanDialog(card.dataset.planId);
  }

  function togglePlanVote(id, person) {
    const plan = state.plans.find(item => item.id === id);
    if (!plan) return;
    plan.votes = plan.votes || [];
    const index = plan.votes.indexOf(person);
    if (index >= 0) plan.votes.splice(index, 1); else plan.votes.push(person);
    plan.updatedAt = new Date().toISOString();
    scheduleSave();
    renderPlans();
    renderHome();
    if (plan.votes.includes('roma') && plan.votes.includes('torino')) {
      burstHearts();
      toast('Scelta da entrambi ♥');
    }
  }

  function openPlanDialog(id = '', prefill = null) {
    const plan = id ? state.plans.find(item => item.id === id) : null;
    const source = plan || prefill || {};
    $('#plan-id').value = plan?.id || '';
    $('#plan-modal-title').textContent = plan ? 'Dettagli del piano' : 'Nuovo piano';
    $('#plan-title').value = source.title || '';
    $('#plan-destination').value = source.destination || '';
    $('#plan-start').value = source.startDate || '';
    $('#plan-end').value = source.endDate || source.startDate || '';
    $('#plan-direction').value = source.direction || 'roma-torino';
    $('#plan-status').value = source.status || 'proposta';
    $('#plan-budget').value = source.budget || '';
    $('#plan-actual').value = source.actualCost || '';
    $('#plan-leave-who').value = source.leaveWho || '';
    $('#plan-leave-date').value = source.leaveDate || '';
    $('#plan-notes').value = source.notes || '';
    $('#plan-transport').value = source.transportUrl || '';
    $('#plan-accommodation').value = source.accommodationUrl || '';
    editingTasks = clone(source.tasks || []);
    selectPlanType(source.type || 'incontro');
    renderTaskEditor();
    $('#delete-plan').classList.toggle('hidden', !plan);
    $('#plan-dialog').showModal();
  }

  function selectPlanType(type) {
    $('#plan-type').value = type;
    $$('.type-toggle [data-plan-type]').forEach(button => button.classList.toggle('active', button.dataset.planType === type));
  }

  function renderTaskEditor() {
    $('#task-list').innerHTML = editingTasks.map((task, index) => `<div class="task-row" data-task-index="${index}"><input type="checkbox" ${task.done ? 'checked' : ''} aria-label="Completata"><input type="text" value="${escapeAttribute(task.text || '')}" placeholder="Cosa dobbiamo fare?"><button type="button" class="task-remove" aria-label="Rimuovi">×</button></div>`).join('');
  }

  function addEditingTask() {
    editingTasks.push({ id: makeId('task'), text: '', done: false });
    renderTaskEditor();
    $('#task-list .task-row:last-child input[type=text]')?.focus();
  }

  function handleTaskEdit(event) {
    const row = event.target.closest('[data-task-index]');
    if (!row) return;
    const index = Number(row.dataset.taskIndex);
    if (event.target.matches('input[type=checkbox]')) editingTasks[index].done = event.target.checked;
    if (event.target.matches('input[type=text]')) editingTasks[index].text = event.target.value;
  }

  function handleTaskRemove(event) {
    const button = event.target.closest('.task-remove');
    if (!button) return;
    const row = button.closest('[data-task-index]');
    editingTasks.splice(Number(row.dataset.taskIndex), 1);
    renderTaskEditor();
  }

  function handlePlanSubmit(event) {
    event.preventDefault();
    const startDate = $('#plan-start').value;
    const endDate = $('#plan-end').value;
    if (endDate < startDate) {
      toast('La data finale deve essere successiva a quella iniziale');
      return;
    }
    const id = $('#plan-id').value;
    const existing = state.plans.find(item => item.id === id);
    const oldStatus = existing?.status;
    const plan = {
      ...(existing || {}),
      id: existing?.id || makeId('plan'),
      title: $('#plan-title').value.trim(),
      type: $('#plan-type').value,
      startDate,
      endDate,
      destination: $('#plan-destination').value.trim(),
      direction: $('#plan-direction').value,
      status: $('#plan-status').value,
      budget: Number($('#plan-budget').value || 0),
      actualCost: Number($('#plan-actual').value || 0),
      leaveWho: $('#plan-leave-who').value,
      leaveDate: $('#plan-leave-date').value,
      notes: $('#plan-notes').value.trim(),
      transportUrl: safeUrl($('#plan-transport').value),
      accommodationUrl: safeUrl($('#plan-accommodation').value),
      tasks: editingTasks.filter(task => task.text.trim()).map(task => ({ ...task, text: task.text.trim() })),
      votes: existing?.votes || [],
      optional: existing?.optional || false,
      createdBy: existing?.createdBy || deviceIdentity,
      updatedAt: new Date().toISOString()
    };
    if (existing) Object.assign(existing, plan); else state.plans.push(plan);
    scheduleSave();
    $('#plan-dialog').close();
    renderAll();
    startCountdown();
    toast(existing ? 'Piano aggiornato' : 'Nuovo piano aggiunto');
    if (plan.status === 'prenotato' && oldStatus !== 'prenotato') burstHearts();
  }

  function requestPlanDelete() {
    const id = $('#plan-id').value;
    const plan = state.plans.find(item => item.id === id);
    if (!plan) return;
    askConfirm('Eliminare questo piano?', `“${plan.title}” verrà rimosso per entrambi.`, () => {
      state.plans = state.plans.filter(item => item.id !== id);
      scheduleSave();
      $('#plan-dialog').close();
      renderAll();
      toast('Piano eliminato');
    });
  }

  function renderIdeas() {
    if (!state) return;
    $('#ideas-grid').innerHTML = state.ideas.map((idea, index) => {
      const voted = (idea.votes || []).includes(deviceIdentity);
      return `<article class="idea-card" data-idea-id="${escapeHtml(idea.id)}">
        <div class="idea-visual"><span>${['⌂','♨','❄','✦'][index % 4]}</span></div>
        <span class="idea-tag">${escapeHtml(idea.tag || 'Da scoprire')}</span>
        <h3>${escapeHtml(idea.title)}</h3><span class="idea-place">⌖ ${escapeHtml(idea.place)}</span>
        <p class="idea-description">${escapeHtml(idea.description || '')}</p>
        <div class="idea-bottom"><strong class="idea-price">${idea.price ? `${Number(idea.price).toLocaleString('it-IT')} €` : 'Da definire'}</strong><button class="heart-button ${voted ? 'voted' : ''}" data-vote-idea="${escapeHtml(idea.id)}" aria-label="Vota">♥</button></div>
        <div class="idea-actions">${idea.url ? `<a class="button soft" href="${escapeAttribute(safeUrl(idea.url))}" target="_blank" rel="noopener">Apri link</a>` : ''}<button class="button primary" data-idea-to-plan="${escapeHtml(idea.id)}">Crea viaggio</button></div>
      </article>`;
    }).join('');
  }

  function handleIdeasClick(event) {
    const vote = event.target.closest('[data-vote-idea]');
    if (vote) {
      toggleIdeaVote(vote.dataset.voteIdea);
      return;
    }
    const convert = event.target.closest('[data-idea-to-plan]');
    if (convert) ideaToPlan(convert.dataset.ideaToPlan);
  }

  function toggleIdeaVote(id) {
    const idea = state.ideas.find(item => item.id === id);
    if (!idea) return;
    idea.votes = idea.votes || [];
    const index = idea.votes.indexOf(deviceIdentity);
    if (index >= 0) idea.votes.splice(index, 1); else idea.votes.push(deviceIdentity);
    idea.updatedAt = new Date().toISOString();
    scheduleSave();
    renderIdeas();
    if (idea.votes.includes('roma') && idea.votes.includes('torino')) {
      burstHearts();
      toast('Questa piace a entrambi ♥');
    }
  }

  function ideaToPlan(id) {
    const idea = state.ideas.find(item => item.id === id);
    if (!idea) return;
    openPlanDialog('', {
      title: `Viaggio a ${idea.title}`,
      type: 'viaggio',
      destination: idea.place,
      status: 'idea',
      budget: idea.price,
      notes: idea.description,
      accommodationUrl: idea.url,
      direction: 'insieme',
      tasks: [
        { id: makeId('task'), text: 'Scegliere le date', done: false },
        { id: makeId('task'), text: 'Controllare il prezzo', done: false }
      ]
    });
  }

  function handleIdeaSubmit(event) {
    event.preventDefault();
    state.ideas.push({
      id: makeId('idea'),
      title: $('#idea-title').value.trim(),
      place: $('#idea-place').value.trim(),
      price: Number($('#idea-price').value || 0),
      tag: $('#idea-tag').value.trim() || 'Da scoprire',
      description: $('#idea-description').value.trim(),
      url: safeUrl($('#idea-url').value),
      votes: [],
      createdBy: deviceIdentity,
      updatedAt: new Date().toISOString()
    });
    scheduleSave();
    event.target.reset();
    $('#idea-dialog').close();
    renderIdeas();
    toast('Nuova destinazione aggiunta');
  }

  function renderSettings() {
    if (!state) return;
    $('#setting-roma-name').value = state.couple.roma.name;
    $('#setting-torino-name').value = state.couple.torino.name;
    $('#setting-roma-city').value = state.couple.roma.city;
    $('#setting-torino-city').value = state.couple.torino.city;
    $('#setting-anniversary').value = state.couple.anniversary || '';
    $('#identity-choices').innerHTML = ['roma','torino'].map(id => `<button type="button" class="identity-choice ${deviceIdentity === id ? 'active' : ''}" data-identity="${id}"><strong>${escapeHtml(state.couple[id].name)}</strong><small>${escapeHtml(state.couple[id].city)}</small></button>`).join('');
    $('#cloud-description').textContent = isCloudConfigured()
      ? 'I dati vengono sincronizzati in tempo reale tra i dispositivi collegati allo stesso account.'
      : 'Modalità locale attiva: i dati restano in questo browser finché il sito non viene pubblicato e collegato al cloud.';
    $('#logout-button').classList.toggle('hidden', !isCloudConfigured());
  }

  function handleCoupleSubmit(event) {
    event.preventDefault();
    state.couple.roma.name = $('#setting-roma-name').value.trim();
    state.couple.torino.name = $('#setting-torino-name').value.trim();
    state.couple.roma.city = $('#setting-roma-city').value.trim();
    state.couple.torino.city = $('#setting-torino-city').value.trim();
    state.couple.anniversary = $('#setting-anniversary').value;
    scheduleSave();
    renderAll();
    toast('Impostazioni salvate');
  }

  function setIdentity(identity) {
    deviceIdentity = identity;
    localStorage.setItem(IDENTITY_KEY, identity);
    renderNames();
    renderIdeas();
    renderPlans();
    renderSettings();
    toast(`Questo dispositivo ora usa il profilo ${state.couple[identity].name}`);
  }

  function exportData() {
    const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `noi-insieme-backup-${isoDate(new Date())}.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast('Copia di sicurezza esportata');
  }

  function importData(event) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const imported = normalizeState(JSON.parse(reader.result));
        askConfirm('Importare questa copia?', 'I dati attuali verranno sostituiti su entrambi i dispositivi.', () => {
          state = imported;
          scheduleSave();
          renderAll();
          toast('Copia importata');
        });
      } catch {
        toast('Il file selezionato non è valido');
      }
    };
    reader.readAsText(file, 'utf-8');
  }

  function requestReset() {
    askConfirm('Ripristinare i dati iniziali?', 'Le modifiche, i voti e i nuovi piani verranno rimossi per entrambi.', () => {
      state = makeInitialState();
      scheduleSave();
      renderAll();
      startCountdown();
      toast('Dati iniziali ripristinati');
    });
  }

  function askConfirm(title, text, callback) {
    $('#confirm-title').textContent = title;
    $('#confirm-text').textContent = text;
    confirmCallback = callback;
    $('#confirm-dialog').showModal();
  }

  function closeConfirm() {
    confirmCallback = null;
    $('#confirm-dialog').close();
  }

  function runConfirm() {
    const callback = confirmCallback;
    closeConfirm();
    if (callback) callback();
  }

  function toast(message) {
    const element = $('#toast');
    element.textContent = message;
    element.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => element.classList.remove('show'), 2600);
  }

  function burstHearts() {
    const container = $('#heart-burst');
    container.innerHTML = '';
    for (let i = 0; i < 14; i++) {
      const heart = document.createElement('span');
      heart.className = 'burst-heart';
      heart.textContent = '♥';
      const angle = Math.PI * 2 * i / 14;
      const distance = 70 + Math.random() * 95;
      heart.style.setProperty('--x', `${Math.cos(angle) * distance}px`);
      heart.style.setProperty('--y', `${Math.sin(angle) * distance}px`);
      heart.style.setProperty('--r', `${Math.random() * 150 - 75}deg`);
      heart.style.animationDelay = `${Math.random() * .12}s`;
      container.appendChild(heart);
    }
    setTimeout(() => container.innerHTML = '', 1300);
  }

  function directionLabel(direction) {
    if (direction === 'roma-torino') return `${state.couple.roma.name} → ${state.couple.torino.name}`;
    if (direction === 'torino-roma') return `${state.couple.torino.name} → ${state.couple.roma.name}`;
    return 'Partenza insieme';
  }

  function personName(id) {
    return state.couple[id]?.name || 'Da definire';
  }

  function statusLabel(status) {
    const labels = { idea: 'Idea', proposta: 'Proposta', confermato: 'Confermato', prenotato: 'Prenotato', completato: 'Completato', annullato: 'Annullato' };
    return labels[status] || status;
  }

  function planSort(a, b) {
    return a.startDate.localeCompare(b.startDate) || a.title.localeCompare(b.title);
  }

  function formatDateRange(startIso, endIso) {
    if (!startIso) return 'Date da scegliere';
    const start = new Date(`${startIso}T12:00:00`);
    const end = new Date(`${(endIso || startIso)}T12:00:00`);
    if (startIso === endIso || !endIso) return new Intl.DateTimeFormat('it-IT', { day:'numeric', month:'short' }).format(start);
    if (start.getMonth() === end.getMonth()) return `${start.getDate()}–${new Intl.DateTimeFormat('it-IT',{day:'numeric',month:'short'}).format(end)}`;
    return `${new Intl.DateTimeFormat('it-IT',{day:'numeric',month:'short'}).format(start)} – ${new Intl.DateTimeFormat('it-IT',{day:'numeric',month:'short'}).format(end)}`;
  }

  function formatShortDate(iso) {
    if (!iso) return '';
    return new Intl.DateTimeFormat('it-IT',{day:'numeric',month:'short'}).format(new Date(`${iso}T12:00:00`));
  }

  function isoDate(date) {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }

  function shortShift(shift) {
    if (shift === 'RIPOSO') return 'Riposo';
    if (shift === 'NON INDICATO') return '—';
    return shift;
  }

  function initial(name) {
    return String(name || '?').trim().charAt(0).toUpperCase();
  }

  function makeId(prefix) {
    if (crypto.randomUUID) return `${prefix}-${crypto.randomUUID()}`;
    return `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  }

  function safeUrl(value) {
    const raw = String(value || '').trim();
    if (!raw) return '';
    try {
      const url = new URL(raw);
      return ['http:','https:'].includes(url.protocol) ? url.href : '';
    } catch { return ''; }
  }

  function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>'"]/g, char => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', "'":'&#39;', '"':'&quot;' })[char]);
  }

  function escapeAttribute(value) {
    return escapeHtml(value).replace(/`/g, '&#96;');
  }

  function registerServiceWorker() {
    if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }
  }

  window.__APP_TEST__ = {
    switchView,
    openPlan: openPlanDialog,
    getState: () => clone(state),
    setIdentity,
    renderAll
  };

  init().catch(error => {
    window.__APP_ERRORS__.push(String(error.stack || error));
    showAuth('Si è verificato un errore durante l’avvio.');
  });
})();
