'use strict';

let pendingLineBindHandoff = null;
let pendingDeepLinkView = null;
let customerLineStatusCache = null;
let customerLineReminderDismissed = false;
let bossLineStatusCache = null;
let bossLineRecoveryCodeCache = '';
let customerAvailabilityByDate = {};
const customerAvailabilityInFlight = new Set();
let authSessionEpoch = 0;
let authenticatedSyncTimer = null;
let authenticatedSyncActive = false;
let authenticatedSyncInFlight = false;
let activeSyncAbortController = null;
let staffNotifiedBookingIds = null;

(function captureLineUrlParams() {
  if (typeof window === 'undefined' || !window.location) return;
  try {
    const params = new URLSearchParams(window.location.search || '');
    const bindToken = params.get('lineBind');
    const view = params.get('view');
    if (bindToken) {
      pendingLineBindHandoff = bindToken;
      params.delete('lineBind');
    }
    if (view === 'my-bookings') {
      pendingDeepLinkView = 'my-bookings';
    }
    if (bindToken && window.history && typeof window.history.replaceState === 'function') {
      const qs = params.toString();
      const cleanUrl = window.location.pathname + (qs ? '?' + qs : '') + (window.location.hash || '');
      window.history.replaceState({}, document.title, cleanUrl);
    }
  } catch (e) {
    // Ignore URL parsing errors in non-browser contexts
  }
})();

function captureSessionSnapshot() {
  const activeCur = typeof cur !== 'undefined' ? cur : null;
  return {
    epoch: authSessionEpoch,
    type: activeCur ? activeCur.type : null,
    userId: activeCur && activeCur.user ? activeCur.user.id : null,
    sessionToken: activeCur ? (activeCur.sessionToken || '') : ''
  };
}

function isSessionSnapshotCurrent(snap) {
  if (!snap || snap.epoch !== authSessionEpoch) return false;
  const activeCur = typeof cur !== 'undefined' ? cur : null;
  if (!activeCur || !activeCur.type || !activeCur.user) return false;
  return activeCur.type === snap.type
    && activeCur.user.id === snap.userId
    && (activeCur.sessionToken || '') === snap.sessionToken;
}

function bumpAuthSessionEpoch() {
  authSessionEpoch += 1;
  staffNotifiedBookingIds = null;
  stopAuthenticatedSyncLoop();
  if (activeSyncAbortController) {
    try { activeSyncAbortController.abort(); } catch (e) {}
    activeSyncAbortController = null;
  }
  authenticatedSyncInFlight = false;
  customerAvailabilityByDate = {};
  customerAvailabilityInFlight.clear();
  return authSessionEpoch;
}

async function lineApiRequest(path, payload, options = {}) {
  const headers = { 'Content-Type': 'application/json' };
  const token = options && typeof options.sessionToken === 'string'
    ? options.sessionToken
    : (typeof cur !== 'undefined' && cur && cur.sessionToken ? cur.sessionToken : '');
  if (token) {
    headers['Authorization'] = 'Bearer ' + token;
  }
  const fetchOpts = {
    method: 'POST',
    headers,
    body: JSON.stringify(payload || {})
  };
  if (options && options.signal) {
    fetchOpts.signal = options.signal;
  }
  const response = await fetch(LINE_CONFIG.backendUrl + path, fetchOpts);
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    const fallback = response.status === 404 && !result.code && !result.error
      ? 'LINE 與預約後端尚未更新，請先部署新版後端'
      : (result.error || '連線失敗，請稍後再試');
    const err = new Error(fallback);
    err.status = response.status;
    err.code = result.code || '';
    err.publicMessage = fallback;
    throw err;
  }
  return result;
}

function lineCurrentActor() {
  if (typeof cur === 'undefined' || !cur || !cur.user) return null;
  if (cur.sessionToken) return { id: cur.user.id };
  return { id: cur.user.id, password: cur.user.pw || '' };
}

async function fetchSessionDirectory(scope = 'all', options = {}) {
  if (typeof cur === 'undefined' || !cur || !cur.sessionToken) return null;
  const payload = scope && scope !== 'all' ? { scope } : {};
  return lineApiRequest('/api/auth/directory', payload, options);
}

async function revokeServerSessionOnLogout(explicitToken) {
  const token = explicitToken || (typeof cur !== 'undefined' && cur && cur.sessionToken ? cur.sessionToken : '');
  if (!token) return;
  try {
    await lineApiRequest('/api/auth/logout', {}, { sessionToken: token });
  } catch (e) {
    // Ignore logout revocation errors
  }
}

async function verifyActiveServerSession(options = {}) {
  if (typeof cur === 'undefined' || !cur || !cur.sessionToken || !cur.user) return null;
  const snap = captureSessionSnapshot();
  try {
    const res = await lineApiRequest('/api/auth/me', {}, { ...options, sessionToken: snap.sessionToken });
    if (!isSessionSnapshotCurrent(snap)) return null;
    if (res && res.account) {
      cur.user = { ...cur.user, ...res.account };
    }
    return res;
  } catch (e) {
    if (!isSessionSnapshotCurrent(snap) || (e && e.name === 'AbortError')) return null;
    if (e && e.status === 401 && typeof logout === 'function') {
      alert(e.message || '登入狀態已失效或密碼已變更，請重新登入。');
      logout();
    }
    return null;
  }
}

async function fetchCustomerBookings(options = {}) {
  const res = await lineApiRequest('/api/bookings/mine', {}, options);
  return Array.isArray(res && res.bookings) ? res.bookings : [];
}

async function fetchStaffBookings(options = {}) {
  const res = await lineApiRequest('/api/bookings/staff-list', {}, options);
  return Array.isArray(res && res.bookings) ? res.bookings : [];
}

async function fetchBookingAvailability(dateKey, options = {}) {
  if (!dateKey || !/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) return null;
  if (typeof cur === 'undefined' || !cur || !cur.sessionToken) return null;
  const cached = customerAvailabilityByDate[dateKey];
  if (!options.force && cached && Date.now() - cached.fetchedAt < 30000) {
    return cached;
  }
  const snap = captureSessionSnapshot();
  const res = await lineApiRequest('/api/bookings/availability', { dateKey }, { ...options, sessionToken: snap.sessionToken });
  if (!isSessionSnapshotCurrent(snap)) return null;
  const entry = {
    dateKey: res.dateKey || dateKey,
    bedBuffer: Number.isFinite(Number(res.bedBuffer)) ? Number(res.bedBuffer) : 10,
    bedSlots: Array.isArray(res.bedSlots) ? res.bedSlots : [],
    staffSlots: Array.isArray(res.staffSlots) ? res.staffSlots : [],
    fetchedAt: Date.now()
  };
  customerAvailabilityByDate[dateKey] = entry;
  if (typeof bedBuffer !== 'undefined' && typeof normalizeBedBuffer === 'function') {
    bedBuffer = normalizeBedBuffer(entry.bedBuffer);
  }
  return entry;
}

function invalidateBookingAvailability(dateKey) {
  if (dateKey) delete customerAvailabilityByDate[dateKey];
  else customerAvailabilityByDate = {};
}

function ensureCustomerAvailability(dateKey) {
  if (!dateKey || !/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) return;
  if (typeof cur === 'undefined' || !cur || !cur.sessionToken || cur.type !== 'cust') return;
  const cached = customerAvailabilityByDate[dateKey];
  if (cached && Date.now() - cached.fetchedAt < 30000) return;
  if (customerAvailabilityInFlight.has(dateKey)) return;
  const snap = captureSessionSnapshot();
  customerAvailabilityInFlight.add(dateKey);
  fetchBookingAvailability(dateKey, { force: true }).then(entry => {
    if (!entry || !isSessionSnapshotCurrent(snap)) return;
    if (typeof bookState === 'undefined' || !bookState) return;
    if (String(bookState.step) === '2' && typeof renderTimes === 'function') renderTimes();
    if (String(bookState.step) === '2c' && typeof renderBeds === 'function') renderBeds();
    if (String(bookState.step) === '2b' && typeof renderTherapists === 'function') renderTherapists();
  }).catch(() => {}).finally(() => {
    customerAvailabilityInFlight.delete(dateKey);
  });
}

function customerAvailabilityBedConflict({ dateKey, bed, start, end }) {
  if (!dateKey || !bed) return null;
  const entry = customerAvailabilityByDate[dateKey];
  if (!entry) {
    ensureCustomerAvailability(dateKey);
    return null;
  }
  const hit = entry.bedSlots.some(slot => Number(slot.bed) === Number(bed) && start < Number(slot.endMins) && Number(slot.startMins) < end);
  return hit ? [{ occupied: true }] : [];
}

function customerAvailabilityBusyStaff(candidate) {
  if (!candidate || !candidate.therapistId) return false;
  const dateKey = candidate.dateKey || (typeof BookingCorrection !== 'undefined' ? BookingCorrection.dateKey(candidate) : '');
  if (!dateKey) return null;
  const entry = customerAvailabilityByDate[dateKey];
  if (!entry) {
    ensureCustomerAvailability(dateKey);
    return null;
  }
  const win = typeof TherapistSchedule !== 'undefined' ? TherapistSchedule.windowFor(candidate) : null;
  if (!win) return false;
  return entry.staffSlots.some(slot => slot.therapistId === candidate.therapistId && win.start < Number(slot.endMs) && Number(slot.startMs) < win.end);
}

async function refreshCustomerBookingsAndRender(options = {}) {
  if (typeof cur === 'undefined' || !cur || !cur.sessionToken || cur.type !== 'cust') return null;
  const snap = captureSessionSnapshot();
  try {
    const mine = await fetchCustomerBookings({ ...options, sessionToken: snap.sessionToken });
    if (!isSessionSnapshotCurrent(snap)) return { discarded: true };
    if (typeof bookings !== 'undefined' && typeof migrateBookingInMemory === 'function') {
      bookings = mine.map(migrateBookingInMemory).sort((a, b) => String(b.id || '').localeCompare(String(a.id || '')));
    }
    if (typeof renderMyBookings === 'function') renderMyBookings();
    return { updated: true, count: mine.length };
  } catch (e) {
    if (!isSessionSnapshotCurrent(snap) || (e && e.name === 'AbortError')) return { discarded: true };
    if (e && e.status === 401 && typeof logout === 'function') {
      alert(e.message || '登入狀態已失效，請重新登入。');
      logout();
    }
    return { error: true };
  }
}

function seedStaffBookingNotifications(rows) {
  staffNotifiedBookingIds = new Set((rows || []).map(b => b.id));
}

function rememberStaffBookingNotification(booking) {
  if (staffNotifiedBookingIds && booking && booking.id) staffNotifiedBookingIds.add(booking.id);
}

function notifyStaffNewBookings(rows) {
  if (!staffNotifiedBookingIds) {
    seedStaffBookingNotifications(rows);
    return;
  }
  const added = (rows || []).filter(b => b.id && !staffNotifiedBookingIds.has(b.id) && ['new', 'accepted'].includes(b.status));
  (rows || []).forEach(rememberStaffBookingNotification);
  if (!added.length || typeof toast !== 'function') return;
  if (added.length > 3) {
    toast('新增 ' + added.length + ' 筆預約，請查看待接單與已確認列表。', 'sys', '新預約通知');
    return;
  }
  added.forEach(b => toast(
    (b.name || '客人') + '｜' + (b.dateKey || b.date || '') + ' ' + (b.time || '') + '｜' + (b.svc || '')
      + (b.status === 'new' ? '（待店家確認）' : '（已確認，請查看已確認列表）'),
    'sys', b.bookingSource === 'manual' ? '手動新增預約' : '新預約通知'
  ));
}

const STAFF_BOOKING_SYNC_TABS = new Set(['pending', 'accepted', 'today', 'timeline', 'liveboard', 'stats']);

function planAuthenticatedSync(overrideTab) {
  if (typeof cur === 'undefined' || !cur || !cur.sessionToken || !cur.user) {
    return { kind: 'none', reason: 'no_session' };
  }
  if (cur.type === 'emp') {
    const tab = overrideTab || (typeof staffTab !== 'undefined' ? staffTab : 'pending');
    if (STAFF_BOOKING_SYNC_TABS.has(tab)) {
      return { kind: 'emp_bookings', tab };
    }
    if (tab === 'customers') {
      return { kind: 'emp_directory', scope: 'customers', tab };
    }
    if (tab === 'employees') {
      return { kind: 'emp_directory', scope: 'employees', tab };
    }
    // Keep new-booking alerts active without repainting editable forms.
    return { kind: 'emp_bookings', tab };
  }
  if (cur.type === 'cust') {
    const historyEl = typeof document !== 'undefined' ? document.getElementById('cust-history') : null;
    if (historyEl && !historyEl.classList.contains('hidden')) {
      return { kind: 'cust_bookings' };
    }
    if (typeof bookState !== 'undefined' && bookState && bookState.date && ['2', '2c', '2b'].includes(String(bookState.step)) && typeof formatDateKey === 'function') {
      const dateKey = formatDateKey(bookState.calY, bookState.calM + 1, bookState.date);
      if (dateKey) return { kind: 'cust_availability', dateKey };
    }
    return { kind: 'cust_session' };
  }
  return { kind: 'none', reason: 'unknown_role' };
}

async function pollAuthenticatedDataOnce(options = {}) {
  if (authenticatedSyncInFlight) return { skipped: 'in_flight' };
  if (typeof cur === 'undefined' || !cur || !cur.sessionToken || !cur.user) return { skipped: 'no_session' };
  if (!options.ignoreVisibility && typeof document !== 'undefined' && document.visibilityState === 'hidden') {
    return { skipped: 'hidden' };
  }

  const plan = planAuthenticatedSync(options.tab);
  if (plan.kind === 'none') {
    return { skipped: plan.reason || 'noop', tab: plan.tab };
  }

  const snap = captureSessionSnapshot();
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  activeSyncAbortController = controller;
  authenticatedSyncInFlight = true;

  try {
    const reqOpts = { sessionToken: snap.sessionToken, signal: controller ? controller.signal : undefined };
    if (plan.kind === 'emp_bookings' || plan.kind === 'emp_directory') {
      const bks = await fetchStaffBookings(reqOpts);
      if (!isSessionSnapshotCurrent(snap)) return { discarded: true };
      notifyStaffNewBookings(bks);
      if (typeof bookings !== 'undefined' && typeof migrateBookingInMemory === 'function') {
        bookings = bks.map(migrateBookingInMemory).sort((a, b) => String(b.id || '').localeCompare(String(a.id || '')));
      }
      if (typeof renderStaffNav === 'function') renderStaffNav();
      const activeTab = typeof staffTab !== 'undefined' ? staffTab : plan.tab;
      if (STAFF_BOOKING_SYNC_TABS.has(activeTab) && typeof renderStaffContent === 'function') {
        renderStaffContent();
      }
      if (plan.kind === 'emp_bookings') return { updated: 'emp_bookings', tab: activeTab };
    }
    if (plan.kind === 'emp_directory') {
      const dir = await fetchSessionDirectory(plan.scope, reqOpts);
      if (!isSessionSnapshotCurrent(snap)) return { discarded: true };
      if (dir) {
        if (plan.scope === 'employees' && typeof employees !== 'undefined' && Array.isArray(dir.employees)) {
          employees = dir.employees.map(e => ({ clockIn: null, clockOut: null, clockLog: [], cases: [], ...e }));
        }
        if (plan.scope === 'customers' && typeof customers !== 'undefined' && Array.isArray(dir.customers)) {
          customers = dir.customers;
        }
        if (dir.self && cur.user && cur.user.id === dir.self.id) {
          cur.user = { ...cur.user, ...dir.self };
        }
      }
      const activeTab = typeof staffTab !== 'undefined' ? staffTab : plan.tab;
      if ((activeTab === 'customers' && plan.scope === 'customers') || (activeTab === 'employees' && plan.scope === 'employees')) {
        if (typeof renderStaffContent === 'function') renderStaffContent();
      }
      return { updated: 'emp_directory', scope: plan.scope, tab: activeTab };
    }
    if (plan.kind === 'cust_bookings') {
      return await refreshCustomerBookingsAndRender(reqOpts);
    }
    if (plan.kind === 'cust_availability') {
      const entry = await fetchBookingAvailability(plan.dateKey, { ...reqOpts, force: true });
      if (!entry || !isSessionSnapshotCurrent(snap)) return { discarded: true };
      if (typeof bookState !== 'undefined' && bookState) {
        if (String(bookState.step) === '2' && typeof renderTimes === 'function') renderTimes();
        if (String(bookState.step) === '2c' && typeof renderBeds === 'function') renderBeds();
        if (String(bookState.step) === '2b' && typeof renderTherapists === 'function') renderTherapists();
      }
      return { updated: 'cust_availability', dateKey: plan.dateKey };
    }
    if (plan.kind === 'cust_session') {
      const me = await verifyActiveServerSession(reqOpts);
      if (!isSessionSnapshotCurrent(snap)) return { discarded: true };
      return { updated: me ? 'cust_session' : 'none' };
    }
    return { skipped: 'noop' };
  } catch (e) {
    if (!isSessionSnapshotCurrent(snap) || (e && e.name === 'AbortError')) {
      return { discarded: true };
    }
    if (e && e.status === 401 && typeof logout === 'function') {
      alert(e.message || '登入狀態已失效，請重新登入。');
      logout();
    }
    return { error: true };
  } finally {
    if (activeSyncAbortController === controller) {
      activeSyncAbortController = null;
    }
    if (snap.epoch === authSessionEpoch) {
      authenticatedSyncInFlight = false;
    }
  }
}

async function syncOnStaffTabSwitch(tab) {
  if (typeof cur === 'undefined' || !cur || !cur.sessionToken || cur.type !== 'emp') return;
  if (tab === 'manual') {
    const snap = captureSessionSnapshot();
    try {
      const dir = await fetchSessionDirectory('customers', { sessionToken: snap.sessionToken });
      if (!isSessionSnapshotCurrent(snap) || !dir || !Array.isArray(dir.customers)) return;
      if (typeof customers !== 'undefined') customers = dir.customers;
      // 僅更新下拉選單選項，不重繪整張手動預約表單，避免清除輸入中欄位
      const sel = typeof document !== 'undefined' ? document.getElementById('mb-member-id') : null;
      if (sel && typeof staffTab !== 'undefined' && staffTab === 'manual') {
        const selectedVal = sel.value;
        sel.innerHTML = '<option value="">現場客／不指定會員帳號（不自動發 LINE）</option>'
          + dir.customers.filter(c => c && (c.hasLoginAccount || c.pw)).map(c =>
            '<option value="' + esc(c.id) + '">' + esc(c.name) + '（' + esc(c.phone || c.id) + '）' + (c.lineBound ? '・已綁LINE' : '') + '</option>'
          ).join('');
        sel.value = selectedVal;
      }
    } catch (e) {}
    return;
  }
  await pollAuthenticatedDataOnce({ tab, ignoreVisibility: true });
}

function stopAuthenticatedSyncLoop() {
  authenticatedSyncActive = false;
  if (authenticatedSyncTimer) {
    clearTimeout(authenticatedSyncTimer);
    authenticatedSyncTimer = null;
  }
}

function scheduleNextAuthenticatedSync(loopEpoch) {
  if (!authenticatedSyncActive || loopEpoch !== authSessionEpoch) return;
  if (typeof cur === 'undefined' || !cur || !cur.sessionToken) return;
  const intervalMs = cur.type === 'emp' ? 15000 : 30000;
  authenticatedSyncTimer = setTimeout(async () => {
    authenticatedSyncTimer = null;
    if (!authenticatedSyncActive || loopEpoch !== authSessionEpoch) return;
    await pollAuthenticatedDataOnce();
    scheduleNextAuthenticatedSync(loopEpoch);
  }, intervalMs);
}

function startAuthenticatedSyncLoop() {
  stopAuthenticatedSyncLoop();
  if (typeof cur === 'undefined' || !cur || !cur.sessionToken) return;
  if (cur.type === 'emp' && !staffNotifiedBookingIds) seedStaffBookingNotifications(typeof bookings !== 'undefined' ? bookings : []);
  authenticatedSyncActive = true;
  const loopEpoch = authSessionEpoch;
  scheduleNextAuthenticatedSync(loopEpoch);
}

function lineJobStatusLabel(status) {
  const map = {
    pending: '等待派送',
    processing: '處理中',
    accepted_by_line: 'LINE 已受理',
    dry_run_logged: '模擬記錄（dry_run）',
    skipped: '已略過',
    failed: '失敗',
    cancelled: '已撤銷'
  };
  return map[status] || status || '未知';
}

function lineEventTypeLabel(eventType) {
  const map = {
    booking_created: '新預約待確認',
    booking_confirmed: '預約已確認',
    booking_rescheduled: '改期／更換項目',
    booking_cancelled: '預約取消',
    booking_declined: '預約婉拒',
    booking_reminder: '到店前提醒',
    admin_test: '店長試送測試'
  };
  return map[eventType] || eventType || '';
}

function lineDeliveryModeLabel(mode) {
  if (mode === 'live') return '正式推播（live）';
  if (mode === 'allowlist') return '測試名單（allowlist）';
  return '模擬模式（dry_run）';
}

function formatIsoTaipei(iso) {
  if (!iso) return '尚無紀錄';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return String(iso);
  return dt.toLocaleString('zh-TW', { timeZone: 'Asia/Taipei', hour12: false });
}

async function refreshCustomerLineStatus() {
  if (!cur || cur.type !== 'cust' || !cur.user || (!cur.sessionToken && !cur.user.pw)) return null;
  const snap = captureSessionSnapshot();
  try {
    const res = await lineApiRequest('/api/line/binding/status', cur.sessionToken ? {
      customerId: cur.user.id
    } : {
      customerId: cur.user.id,
      password: cur.user.pw
    }, { sessionToken: snap.sessionToken });
    if (!isSessionSnapshotCurrent(snap)) return null;
    customerLineStatusCache = res;
    renderCustomerLineCard();
    renderCustomerLineReminder();
    return res;
  } catch (e) {
    if (!isSessionSnapshotCurrent(snap)) return null;
    renderCustomerLineCard(e.message || '無法載入 LINE 綁定狀態');
    const reminder = document.getElementById('cust-line-reminder');
    if (reminder) reminder.innerHTML = '';
    return null;
  }
}

// Login reminder stays outside the history tab and never blocks booking.
function renderCustomerLineReminder() {
  let host = document.getElementById('cust-line-reminder');
  const st = customerLineStatusCache;
  if (!cur || cur.type !== 'cust' || !cur.user || !st || st.bound || customerLineReminderDismissed || pendingLineBindHandoff) {
    if (host) host.innerHTML = '';
    return;
  }
  if (!host) {
    const nav = document.querySelector('#cust-app .customer-nav');
    if (!nav) return;
    host = document.createElement('div');
    host.id = 'cust-line-reminder';
    host.style.cssText = 'max-width:430px;margin:0 auto';
    nav.insertAdjacentElement('afterend', host);
  }
  host.innerHTML = '<section aria-label="LINE 綁定提醒" style="margin:0 .9rem 1rem;padding:1rem;background:#edfaf3;border:1px solid #a8e0c0;border-radius:12px">'
    + '<strong>麻煩綁定 LINE，方便接收預約通知</strong>'
    + '<p style="font-size:13px;line-height:1.7;margin:8px 0">您尚未綁定 LINE。綁定後即可收到預約建立、確認、改期與取消通知。現在不綁也能繼續預約。</p>'
    + '<div style="display:flex;gap:8px"><button type="button" class="pbtn" style="margin:0;flex:1" onclick="showCustomerLineBindingOptions()">前往綁定 LINE</button>'
    + '<button type="button" class="sbtn" style="margin:0;flex:1" onclick="dismissCustomerLineReminder()">稍後再說</button></div></section>';
}

function dismissCustomerLineReminder() {
  customerLineReminderDismissed = true;
  const host = document.getElementById('cust-line-reminder');
  if (host) host.innerHTML = '';
}

function showCustomerLineBindingOptions() {
  if (!cur || cur.type !== 'cust' || !cur.user) return;
  const button = document.getElementById('cn-history');
  if (button && typeof custNav === 'function') custNav('history', button);
  const card = document.getElementById('cust-line-card');
  if (card && typeof card.scrollIntoView === 'function') card.scrollIntoView({ block: 'start', behavior: 'smooth' });
}

function renderCustomerLineCard(errorMsg) {
  const host = document.getElementById('cust-line-card');
  if (!host) return;
  if (!cur || cur.type !== 'cust' || !cur.user) {
    host.innerHTML = '';
    return;
  }
  const st = customerLineStatusCache;
  if (!st && !errorMsg) {
    host.innerHTML = '<div style="margin:0 .9rem 1rem;background:#fff;border:1px solid var(--border);border-radius:14px;padding:1rem;font-size:12px;color:var(--text3)">正在讀取 LINE 通知綁定狀態…</div>';
    return;
  }
  if (errorMsg && !st) {
    host.innerHTML = '<div style="margin:0 .9rem 1rem;background:#fff;border:1px solid var(--border);border-radius:14px;padding:1rem;font-size:12px;color:var(--text2)">LINE 通知狀態暫時無法讀取：' + esc(errorMsg) + '</div>';
    return;
  }
  const bound = !!(st && st.bound);
  const blocked = bound && st.followStatus === 'unfollowed';
  const badge = !bound
    ? '<span style="background:#f5f5f5;color:var(--text3);border-radius:20px;padding:2px 9px;font-size:11px;font-weight:700">尚未綁定</span>'
    : blocked
      ? '<span style="background:#fff5f5;color:var(--red);border-radius:20px;padding:2px 9px;font-size:11px;font-weight:700">已封鎖官方帳號</span>'
      : '<span style="background:#edf9f0;color:var(--green);border-radius:20px;padding:2px 9px;font-size:11px;font-weight:700">已綁定通知</span>';

  const addFriendBtn = st && st.addFriendUrl
    ? '<a href="' + esc(st.addFriendUrl) + '" target="_blank" rel="noopener noreferrer" class="sbtn" style="display:block;text-align:center;text-decoration:none;margin-top:8px">加入元氣堂 LINE 官方帳號</a>'
    : '';

  let bodyHtml = '';
  if (!bound) {
    bodyHtml = '<div style="font-size:12px;color:var(--text2);line-height:1.75;margin-top:8px">'
      + '綁定後即可在 LINE 收到預約建立、確認、改期與取消通知；未綁定仍可正常使用線上預約。<br>'
      + '<strong>綁定方式：</strong>加入元氣堂 LINE 官方帳號，在聊天室點「<strong>綁定會員</strong>」，或直接輸入「綁定會員」。請在 10 分鐘內登入並確認，收到綁定成功訊息就完成了。連結過期可回聊天室重新取得。'
      + '</div>' + addFriendBtn;
  } else {
    bodyHtml = '<div style="font-size:12px;color:var(--text2);line-height:1.8;margin-top:8px">'
      + '綁定時間：' + esc(formatIsoTaipei(st.boundAt)) + '<br>'
      + (blocked ? '<span style="color:var(--red)">偵測到您已封鎖官方帳號，解除封鎖後系統會重新核對通知設定。</span><br>' : '')
      + '</div>'
      + '<div style="display:flex;flex-direction:column;gap:8px;margin-top:10px;font-size:12px">'
      + '<label style="display:flex;align-items:center;gap:8px;cursor:pointer"><input type="checkbox" ' + (st.notifyEnabled ? 'checked' : '') + ' onchange="updateCustomerLinePref(\'notifyEnabled\', this.checked)"> 接收預約狀態通知（確認、改期、取消）</label>'
      + (st.reminderAvailable ? '<label style="display:flex;align-items:center;gap:8px;cursor:pointer"><input type="checkbox" ' + (st.reminderEnabled ? 'checked' : '') + ' onchange="updateCustomerLinePref(\'reminderEnabled\', this.checked)"> 接收預約到店前提醒</label>' : '')
      + '</div>'
      + '<div style="margin-top:10px;display:flex;gap:8px">'
      + '<button type="button" class="sbtn" style="margin:0;color:var(--red);border-color:#e8b0b0" onclick="unbindCustomerLine()">解除 LINE 綁定</button>'
      + '</div>';
  }

  host.innerHTML = '<div style="margin:0 .9rem 1rem;background:#fff;border:1.5px solid ' + (bound && !blocked ? '#06c755' : 'var(--border)') + ';border-radius:14px;padding:1rem">'
    + '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px">'
    + '<div style="font-size:14px;font-weight:700;color:var(--text)">LINE 個人預約通知</div>'
    + badge
    + '</div>'
    + bodyHtml
    + '</div>';
}

async function updateCustomerLinePref(field, checked) {
  if (!cur || cur.type !== 'cust' || !cur.user) return;
  try {
    const payload = cur.sessionToken ? { customerId: cur.user.id } : { customerId: cur.user.id, password: cur.user.pw };
    payload[field] = !!checked;
    const res = await lineApiRequest('/api/line/binding/preferences', payload);
    if (customerLineStatusCache) {
      customerLineStatusCache.notifyEnabled = res.notifyEnabled;
      customerLineStatusCache.reminderEnabled = res.reminderEnabled;
    }
    renderCustomerLineCard();
    toast('LINE 通知偏好已更新', 'sys', '通知設定');
  } catch (e) {
    alert(e.message || '通知偏好更新失敗');
    refreshCustomerLineStatus();
  }
}

async function unbindCustomerLine() {
  if (!cur || cur.type !== 'cust' || !cur.user) return;
  if (!confirm('確定解除 LINE 通知綁定？解除後將立即停止傳送預約通知，原有預約資料不受影響。')) return;
  try {
    await lineApiRequest('/api/line/binding/unbind', cur.sessionToken ? {
      customerId: cur.user.id
    } : {
      customerId: cur.user.id,
      password: cur.user.pw
    });
    customerLineStatusCache = {
      bound: false,
      followStatus: 'unbound',
      notifyEnabled: false,
      reminderEnabled: false,
      boundAt: null,
      addFriendUrl: customerLineStatusCache ? customerLineStatusCache.addFriendUrl : ''
    };
    renderCustomerLineCard();
    toast('已解除 LINE 綁定並停止後續通知', 'sys', '解除成功');
  } catch (e) {
    alert(e.message || '解除綁定失敗');
  }
}

function openLineBindConfirmModal() {
  if (!pendingLineBindHandoff || !cur || cur.type !== 'cust' || !cur.user) return;
  let modal = document.getElementById('line-bind-modal');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'line-bind-modal';
    modal.className = 'modal-overlay hidden';
    modal.style.zIndex = '10250';
    modal.innerHTML = '<div class="modal-box" style="max-width:400px" id="line-bind-modal-body"></div>';
    document.body.appendChild(modal);
  }
  document.getElementById('line-bind-modal-body').innerHTML =
    '<div class="modal-title"><span>確認綁定 LINE 預約通知</span><button class="modal-close" onclick="closeLineBindModal()">✕</button></div>'
    + '<div style="font-size:13px;line-height:1.8;color:var(--text2);margin-bottom:12px">'
    + '請確認「<strong>' + esc(cur.user.name) + '</strong>」是您的元氣堂會員帳號，再與目前的 LINE 帳號綁定。若帳號不符，請先登出並切換會員。<br>'
    + '綁定後可接收預約通知，不會傳送廣告。您可以隨時在「我的預約」調整通知或解除綁定。'
    + '</div>'
    + '<label style="display:flex;align-items:flex-start;gap:8px;font-size:12px;line-height:1.6;margin-bottom:14px;cursor:pointer">'
    + '<input type="checkbox" id="line-bind-consent"> <span>我確認本人操作，並同意透過元氣堂 LINE 官方帳號接收預約狀態通知。</span>'
    + '</label>'
    + '<div id="line-bind-err" class="auth-err hidden" style="margin-bottom:10px"></div>'
    + '<button type="button" class="auth-submit" id="line-bind-submit" onclick="confirmLineAccountLink()">前往 LINE 完成綁定</button>'
    + '<button type="button" class="sbtn" style="margin-top:8px" onclick="closeLineBindModal()">先不要綁定</button>';
  modal.classList.remove('hidden');
}

function closeLineBindModal() {
  const modal = document.getElementById('line-bind-modal');
  if (modal) modal.classList.add('hidden');
  pendingLineBindHandoff = null;
}

async function confirmLineAccountLink() {
  const consentEl = document.getElementById('line-bind-consent');
  const errEl = document.getElementById('line-bind-err');
  const btn = document.getElementById('line-bind-submit');
  if (!consentEl || !consentEl.checked) {
    if (errEl) { errEl.textContent = '請先勾選同意接收預約通知'; errEl.classList.remove('hidden'); }
    return;
  }
  if (!pendingLineBindHandoff || !cur || cur.type !== 'cust' || !cur.user) return;
  if (btn) { btn.disabled = true; btn.textContent = '驗證中…'; }
  try {
    const res = await lineApiRequest('/api/line/binding/prepare-link', {
      customerId: cur.user.id,
      ...(cur.sessionToken ? {} : { password: cur.user.pw }),
      handoffId: pendingLineBindHandoff,
      confirmConsent: true
    });
    pendingLineBindHandoff = null;
    if (res && res.accountLinkUrl) {
      window.location.href = res.accountLinkUrl;
    }
  } catch (e) {
    if (errEl) { errEl.textContent = e.message || '綁定驗證失敗'; errEl.classList.remove('hidden'); }
    if (btn) { btn.disabled = false; btn.textContent = '前往 LINE 完成綁定'; }
  }
}

function handleCustomerAppLineHooks() {
  if (!cur || cur.type !== 'cust') return;
  refreshCustomerLineStatus();
  if (pendingDeepLinkView === 'my-bookings') {
    pendingDeepLinkView = null;
    const histBtn = document.getElementById('cn-history');
    if (histBtn && typeof custNav === 'function') {
      custNav('history', histBtn);
    }
  }
  if (pendingLineBindHandoff) {
    setTimeout(openLineBindConfirmModal, 120);
  }
}

function renderBossLineDashboardShell() {
  if (!isBossSession()) return bossOnlyMessage();
  if (!bossLineStatusCache) {
    return '<div class="section-title">LINE 通知管理與診斷</div>'
      + '<div style="margin:0 .9rem 1rem;background:#fff;border:1px solid var(--border);border-radius:14px;padding:1.1rem">'
      + '<div style="font-size:13px;color:var(--text2);line-height:1.75;margin-bottom:10px">'
      + '為保護會員綁定資料與推播配額，檢視 LINE 通知診斷與修改開關需要驗證店長管理碼。</div>'
      + '<button type="button" class="pbtn" style="margin:0" onclick="loadBossLineDashboard(true)">輸入店長管理碼並載入診斷面板</button>'
      + '</div>';
  }
  const st = bossLineStatusCache;
  const cfg = st.config || {};
  const set = st.settings || {};
  const quota = st.quota || {};
  const counts = st.counts || {};
  const jobs = Array.isArray(st.recentJobs) ? st.recentJobs : [];
  const boundIds = (st.bindings && st.bindings.boundCustomerIds) || [];

  const quotaAlertHtml = quota.alertLevel === 'critical_95'
    ? '<div style="margin-top:8px;padding:8px 10px;border-radius:8px;background:#fff5f5;color:var(--red);font-size:12px;font-weight:700">額度告警：本月用量已達 95% 以上，系統不會自動加購，請確認方案。</div>'
    : quota.alertLevel === 'warning_80'
      ? '<div style="margin-top:8px;padding:8px 10px;border-radius:8px;background:#fff8e0;color:#8a5a00;font-size:12px;font-weight:700">額度提醒：本月用量已達 80% 以上。</div>'
      : '';

  const quotaText = !quota.configured
    ? '尚未填入 LINE_CHANNEL_ACCESS_TOKEN（目前為模擬模式）'
    : quota.type === 'error'
      ? '查詢失敗：' + esc(quota.error || '')
      : quota.limit
        ? `${Number(quota.used || 0)} / ${Number(quota.limit)} 則（${quota.usagePercent}%）`
        : `本月已發 ${Number(quota.used || 0)} 則（類型：${esc(quota.type || 'unknown')}）`;

  const eventKeys = [
    ['booking_created', '新預約待確認'],
    ['booking_confirmed', '預約已確認'],
    ['booking_rescheduled', '改期／更換項目'],
    ['booking_cancelled', '預約取消'],
    ['booking_declined', '預約婉拒'],
    ['booking_reminder', '到店前提醒'],
    ['staff_notifications', '員工內部群通知']
  ];

  const eventCheckboxes = eventKeys.map(([k, label]) =>
    '<label style="display:inline-flex;align-items:center;gap:5px;margin:4px 10px 4px 0;font-size:12px">'
    + '<input type="checkbox" class="boss-line-evt" data-evt="' + k + '" ' + (set.enabledEvents && set.enabledEvents[k] !== false ? 'checked' : '') + '> ' + esc(label)
    + '</label>'
  ).join('');

  const boundOptions = boundIds.map(cid => {
    const c = (typeof customers !== 'undefined' ? customers : []).find(row => row.id === cid);
    const label = c ? `${c.name}（${cid}）` : cid;
    return '<option value="' + esc(cid) + '">' + esc(label) + '</option>';
  }).join('');

  const jobsHtml = !jobs.length
    ? '<div style="text-align:center;color:var(--text3);padding:1rem;font-size:12px">尚無通知工作紀錄</div>'
    : jobs.map(j => {
        const canRetry = j.status === 'failed' || j.status === 'skipped';
        const encodedKey = encodeURIComponent(String(j.jobKey || '')).replace(/'/g, '%27');
        return '<div style="padding:10px 0;border-bottom:1px solid var(--border);font-size:12px">'
          + '<div style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap">'
          + '<strong>' + esc(lineEventTypeLabel(j.eventType)) + '（' + (j.recipientRole === 'staff_group' ? '店員群' : '客人 ' + esc(j.customerId || '')) + '）</strong>'
          + '<span style="font-weight:700;color:' + (j.status === 'accepted_by_line' ? 'var(--green)' : j.status === 'failed' ? 'var(--red)' : 'var(--pu)') + '">' + esc(lineJobStatusLabel(j.status)) + '</span>'
          + '</div>'
          + '<div style="color:var(--text3);font-size:11px;margin-top:2px">預約：' + esc(j.bookingId) + ' v' + Number(j.businessVersion || 1) + ' ・ 嘗試：' + Number(j.attempts || 0) + ' 次 ・ 預定：' + esc(formatIsoTaipei(j.scheduledAt)) + '</div>'
          + '<div style="color:var(--text2);margin-top:4px;line-height:1.5">' + esc(j.messagePreview) + '</div>'
          + (j.lastErrorMessage ? '<div style="color:var(--red);font-size:11px;margin-top:3px">原因：' + esc(j.lastErrorCode || '') + ' ' + esc(j.lastErrorMessage) + '</div>' : '')
          + (canRetry ? '<button type="button" class="mini-btn" style="margin-top:6px" onclick="bossRetryLineJob(decodeURIComponent(\'' + encodedKey + '\'))">安全重試此工作</button>' : '')
          + '</div>';
      }).join('');

  return '<div class="section-title" style="display:flex;align-items:center;justify-content:space-between">'
    + '<span>LINE 通知管理與診斷</span>'
    + '<button type="button" class="mini-btn" onclick="loadBossLineDashboard(false)">重新整理</button>'
    + '</div>'
    + '<div style="margin:0 .9rem 1rem;background:#fff;border:1.5px solid ' + (set.enabled ? '#06c755' : 'var(--border)') + ';border-radius:14px;padding:1rem;font-size:12px;line-height:1.85">'
    + (set.envDryRunLocked ? '<div style="margin-bottom:8px;padding:8px 10px;border-radius:8px;background:#fff8e0;border:1px solid #ffe082;color:#7a5a00;font-size:12px;font-weight:700">Render 環境變數 LINE_DELIVERY_MODE 目前鎖定為 dry_run（強制停發），即使資料庫設為 live 也不會實際推播。</div>' : '')
    + '<div><strong>實際生效模式：</strong>' + esc(lineDeliveryModeLabel(set.effectiveDeliveryMode || set.deliveryMode)) + '（資料庫設定：' + esc(lineDeliveryModeLabel(set.deliveryMode)) + '） ｜ <strong>通知總開關：</strong>' + (set.enabled ? '<span style="color:var(--green)">開啟</span>' : '<span style="color:var(--red)">已關閉（不影響店內預約）</span>') + '</div>'
    + '<div><strong>Webhook 最近成功時間：</strong>' + esc(formatIsoTaipei(set.lastWebhookSuccessAt)) + '</div>'
    + '<div><strong>Webhook 網址：</strong><code>' + esc(cfg.webhookUrl || '') + '</code></div>'
    + '<div><strong>環境金鑰狀態：</strong>Token ' + (cfg.tokenConfigured ? '已設' : '未設') + ' ／ Secret ' + (cfg.secretConfigured ? '已設' : '未設') + ' ／ 正式店員群 ' + (cfg.staffGroupConfigured ? '已設' : '未設') + ' ／ 測試群 ' + (cfg.testStaffGroupConfigured ? '已設' : '未設') + '</div>'
    + '<div><strong>個人綁定數：</strong>有效綁定 <strong>' + Number((st.bindings && st.bindings.activeCount) || 0) + '</strong> 人（未封鎖 ' + Number((st.bindings && st.bindings.followingCount) || 0) + ' 人）</div>'
    + '<div><strong>本月用量／額度：</strong>' + quotaText + '</div>'
    + '<div><strong>佇列統計：</strong>LINE 已受理 ' + Number(counts.accepted_by_line || 0) + ' ・ 模擬 ' + Number(counts.dry_run_logged || 0) + ' ・ 待送 ' + Number(counts.pending || 0) + ' ・ 略過 ' + Number(counts.skipped || 0) + ' ・ 失敗 ' + Number(counts.failed || 0) + '</div>'
    + '<div style="font-size:11px;color:var(--text3);margin-top:4px">註：狀態「LINE 已受理」僅代表 LINE API 回傳 2xx，正式啟用前請依雙手機實收驗證結果為準。</div>'
    + quotaAlertHtml
    + '</div>'
    + '<div style="margin:0 .9rem 1rem;background:#fff;border:1px solid var(--border);border-radius:14px;padding:1rem">'
    + '<div style="font-size:13px;font-weight:700;color:var(--pu);margin-bottom:8px">總開關、投遞模式與到店提醒設定</div>'
    + '<label style="display:flex;align-items:center;gap:8px;font-size:13px;margin-bottom:10px;cursor:pointer"><input type="checkbox" id="boss-line-enabled" ' + (set.enabled ? 'checked' : '') + '> <strong>啟用 LINE 通知總開關</strong></label>'
    + '<div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:10px">'
    + '<div class="fg" style="margin:0"><label class="flbl" for="boss-line-mode">投遞模式</label><select class="finp" id="boss-line-mode">'
    + '<option value="dry_run"' + (set.deliveryMode === 'dry_run' ? ' selected' : '') + '>dry_run（僅模擬紀錄）</option>'
    + '<option value="allowlist"' + (set.deliveryMode === 'allowlist' ? ' selected' : '') + '>allowlist（僅測試名單）</option>'
    + '<option value="live"' + (set.deliveryMode === 'live' ? ' selected' : '') + '>live（正式對客人推播）</option>'
    + '</select></div>'
    + '<div class="fg" style="margin:0"><label class="flbl" for="boss-line-lead">到店提醒提前（分鐘，0=關閉）</label><input class="finp" id="boss-line-lead" type="number" min="0" max="1440" value="' + Number(set.reminderLeadMinutes ?? 120) + '"></div>'
    + '</div>'
    + '<div style="margin-bottom:10px"><div class="flbl">啟用通知事件</div>' + eventCheckboxes + '</div>'
    + '<div style="display:flex;gap:8px;flex-wrap:wrap">'
    + '<button type="button" class="pbtn" style="margin:0;flex:1" onclick="saveBossLineSettings()">儲存通知設定</button>'
    + '<button type="button" class="sbtn" style="margin:0;width:auto" onclick="bossTriggerLineWorker()">立即掃描到期提醒</button>'
    + '</div></div>'
    + '<div style="margin:0 .9rem 1rem;background:#fff;border:1px solid var(--border);border-radius:14px;padding:1rem">'
    + '<div style="font-size:13px;font-weight:700;color:var(--pu);margin-bottom:8px">店長指定試送（僅限已綁定測試帳號或測試群）</div>'
    + '<div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:8px">'
    + '<select class="finp" id="boss-line-test-role"><option value="customer">指定已綁定客人</option><option value="staff_group">店員群組</option></select>'
    + '<select class="finp" id="boss-line-test-cust"><option value="">選擇已綁定會員</option>' + boundOptions + '</select>'
    + '</div>'
    + '<button type="button" class="sbtn" style="margin:0" onclick="bossSendLineTest()">執行試送</button>'
    + '</div>'
    + '<div style="margin:0 .9rem 1.5rem;background:#fff;border:1px solid var(--border);border-radius:14px;padding:1rem">'
    + '<div style="font-size:13px;font-weight:700;color:var(--pu);margin-bottom:6px">近期通知工作狀態與失敗原因</div>'
    + jobsHtml
    + '</div>';
}

async function ensureBossCodeForLine(forcePrompt) {
  if (!requireBoss('管理 LINE 通知設定')) return '';
  if (!forcePrompt && bossLineRecoveryCodeCache) return bossLineRecoveryCodeCache;
  const code = await requestManagementCode('管理 LINE 通知');
  if (code) bossLineRecoveryCodeCache = code;
  return code || '';
}

async function loadBossLineDashboard(forcePrompt) {
  const code = await ensureBossCodeForLine(forcePrompt);
  if (!code) return;
  try {
    bossLineStatusCache = await lineApiRequest('/api/admin/line/status', {
      actor: lineCurrentActor(),
      recoveryCode: code
    });
    if (typeof renderStaffContent === 'function') renderStaffContent();
  } catch (e) {
    if (e.status === 403) bossLineRecoveryCodeCache = '';
    alert(e.message || '載入 LINE 診斷資料失敗');
  }
}

async function saveBossLineSettings() {
  const code = await ensureBossCodeForLine(false);
  if (!code) return;
  const enabled = !!document.getElementById('boss-line-enabled')?.checked;
  const deliveryMode = document.getElementById('boss-line-mode')?.value || 'dry_run';
  const reminderLeadMinutes = Number(document.getElementById('boss-line-lead')?.value || 0);
  if (deliveryMode === 'live' && !confirm('確定切換為 live 正式推播模式？請先確認雙手機實收驗證已完成。')) return;
  const enabledEvents = {};
  document.querySelectorAll('.boss-line-evt').forEach(el => {
    enabledEvents[el.dataset.evt] = !!el.checked;
  });
  try {
    await lineApiRequest('/api/admin/line/settings', {
      actor: lineCurrentActor(),
      recoveryCode: code,
      settings: { enabled, deliveryMode, reminderLeadMinutes, enabledEvents }
    });
    toast('LINE 通知設定已儲存', 'sys', '設定完成');
    await loadBossLineDashboard(false);
  } catch (e) {
    if (e.status === 403) bossLineRecoveryCodeCache = '';
    alert(e.message || '儲存設定失敗');
  }
}

async function bossSendLineTest() {
  const code = await ensureBossCodeForLine(false);
  if (!code) return;
  const targetRole = document.getElementById('boss-line-test-role')?.value || 'customer';
  const customerId = document.getElementById('boss-line-test-cust')?.value || '';
  try {
    const res = await lineApiRequest('/api/admin/line/test-send', {
      actor: lineCurrentActor(),
      recoveryCode: code,
      targetRole,
      customerId
    });
    toast('試送結果：' + lineJobStatusLabel(res.job && res.job.status), 'sys', 'LINE 試送');
    await loadBossLineDashboard(false);
  } catch (e) {
    alert(e.message || '試送失敗');
  }
}

async function bossRetryLineJob(jobKey) {
  const code = await ensureBossCodeForLine(false);
  if (!code) return;
  try {
    const res = await lineApiRequest('/api/admin/line/retry-job', {
      actor: lineCurrentActor(),
      recoveryCode: code,
      jobKey
    });
    toast('重試結果：' + lineJobStatusLabel(res.job && res.job.status), 'sys', 'LINE 重試');
    await loadBossLineDashboard(false);
  } catch (e) {
    alert(e.message || '重試失敗');
  }
}

async function bossTriggerLineWorker() {
  const code = await ensureBossCodeForLine(false);
  if (!code) return;
  try {
    const res = await lineApiRequest('/api/admin/line/run-worker', {
      actor: lineCurrentActor(),
      recoveryCode: code
    });
    toast('已掃描並處理 ' + Number(res.processed || 0) + ' 筆到期工作', 'sys', '排程掃描');
    await loadBossLineDashboard(false);
  } catch (e) {
    alert(e.message || '排程掃描失敗');
  }
}

function clearLineUiCaches() {
  customerLineStatusCache = null;
  customerLineReminderDismissed = false;
  const reminder = document.getElementById('cust-line-reminder');
  if (reminder) reminder.innerHTML = '';
  bossLineStatusCache = null;
  bossLineRecoveryCodeCache = '';
  customerAvailabilityByDate = {};
  customerAvailabilityInFlight.clear();
  stopAuthenticatedSyncLoop();
}
