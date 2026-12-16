'use strict';

// Keep the published catalog separate from a customer's unsaved selections.
let priceRevision = -1;
async function requestPrices(payload) {
  const editing = !!payload;
  const url = LINE_CONFIG.backendUrl + (editing ? '/api/admin/service-prices' : '/api/service-prices');
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 25000);
  try {
    const response = await fetch(url, {
      cache: 'no-store', signal: controller.signal,
      ...(editing ? {method:'POST', headers:{'Content-Type':'application/json', ...(cur.sessionToken ? {Authorization:'Bearer '+cur.sessionToken} : {})}, body:JSON.stringify(payload)} : {})
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.ok || !Number.isSafeInteger(data.revision) || data.revision < 0 ||
        !Array.isArray(data.services) || !data.services.length) {
      throw Object.assign(new Error(data.error || '無法取得最新價目表，請稍後再試。'), {code:data.code || 'PRICE_UNAVAILABLE'});
    }
    if (data.revision >= priceRevision) {
      SVCS = data.services;
      priceRevision = data.revision;
    }
    return {revision:priceRevision, services:SVCS};
  } catch (error) {
    if (error.name === 'AbortError' || error instanceof TypeError)
      throw new Error(editing ? '未收到更新結果，請重新載入價目表核對。' : '暫時無法連線核對價目，請再試一次。');
    throw error;
  } finally { clearTimeout(timeout); }
}
function getServiceCatalog() { return requestPrices(); }
async function saveServicePrices({serviceId, prices, revision, recoveryCode}) {
  if (!isBossSession()) throw new Error('請使用店長帳號登入。');
  const actor = {id:cur.user.id, password:cur.user.pw};
  return requestPrices({serviceId, prices, revision, recoveryCode, actor});
}

function manualServiceOptions() {
  const options = SVCS.flatMap(service => service.prices.map((price, i) =>
    '<option value="' + service.id + '_' + i + '_' + price.p + '_' + esc(price.l) + '">' +
    esc(service.name) + ' ' + esc(price.l) + ' / $' + price.p + '</option>'));
  for (const row of customSvcs) options.push('<option value="custom_' + Number(row.id) + '">' +
    esc(row.name) + ' ' + Number(row.dur) + '分 / $' + Number(row.price) + '</option>');
  return '<option value="">-- 選擇服務項目 --</option>' + options.join('');
}

function samePublishedOption(selected) {
  const service = SVCS.find(row => row.id === selected.id);
  const price = service?.prices.find(row =>
    row.p === selected.selectedPrice?.p && row.l === selected.selectedPrice?.l);
  return !!price && service.name === selected.name &&
    selectedSvcDurationMinutes({...service,selectedPrice:price}) === selectedSvcDurationMinutes(selected);
}

async function verifyBookingPrices(selected) {
  const session = cur, draft = bookState, services = draft.svcs;
  const quote = JSON.stringify([draft.date,draft.time,draft.bed,draft.therapist,draft.couponId,services]);
  try { await getServiceCatalog(); }
  catch (error) { alert(error.message); return false; }
  if (cur !== session || draft !== bookState || bookState.step !== 4 || draft.svcs !== services ||
      quote !== JSON.stringify([draft.date,draft.time,draft.bed,draft.therapist,draft.couponId,draft.svcs])) return false;
  if (selected.every(samePublishedOption)) return true;
  // Never substitute a new price or duration without the customer's review.
  bookState.svcs = selected.filter(samePublishedOption);
  bookState.svc = bookState.svcs[0] || null;
  bookState.price = bookState.svc?.selectedPrice || null;
  bookState.time = bookState.bed = null;
  bookState.therapist = 'none';
  bookState.catFilter = 'all';
  filterCat('all');
  showStep(1);
  alert('店家已更新價目，這次尚未送出。請重新選擇有變動的服務與時長。');
  return false;
}

async function refreshBookingPrices() {
  const session = cur, draft = bookState;
  try {
    await getServiceCatalog();
    if (session === cur && draft === bookState && cur.type === 'cust' && bookState.step === 1) {
      renderSvcs();
    }
  } catch (error) {
    if (session === cur && draft === bookState) toast(error.message, 'sys', '價目表尚未更新');
  }
}

async function refreshManualPrices(select) {
  try {
    const previous = priceRevision;
    await getServiceCatalog();
    if (previous !== priceRevision && select.isConnected) {
      const selected = select.value;
      select.innerHTML = manualServiceOptions();
      select.value = selected;
      if (selected && !select.value) toast('請重新選擇有變動的服務項目。', 'sys', '價目表已更新');
    }
  } catch (error) {
    if (select.isConnected) toast(error.message, 'sys', '價目表尚未更新');
  }
}
