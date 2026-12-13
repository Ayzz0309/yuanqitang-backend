'use strict';

// Existing labels such as 約90分 and 60+40分 keep their original meaning.
function priceEditorPrices(service, rows) {
  if (rows.length < 1 || rows.length > 8) throw new Error('每個服務請保留 1 至 8 個方案。');
  const seen = new Set();
  const prices = rows.map(({ l, p }) => {
    const standard = /^[1-9]\d{0,2}分$/.test(l);
    if (!standard && !service.prices.some(price => price.l === l)) throw new Error('請輸入 1 至 240 的整數分鐘。');
    const key = l === '優惠' ? l : BookingCorrection.duration(l);
    if (standard && key > 240) throw new Error('服務時間最多 240 分鐘。');
    if (seen.has(key)) throw new Error('同一服務不能重複設定相同的分鐘數或優惠。');
    if (!Number.isInteger(p) || p < 1 || p > 100000) throw new Error('金額請填 1 至 100,000 元的整數。');
    seen.add(key);
    return { l, p };
  });
  if (seen.has('優惠')) {
    if (prices[0].l !== service.prices[0].l) throw new Error('保留優惠時，第一個方案須維持 ' + service.prices[0].l + '。');
  } else {
    prices.sort((a, b) => BookingCorrection.duration(a.l) - BookingCorrection.duration(b.l));
  }
  return prices;
}

function priceEditorSummary(before, after) {
  const money = value => 'NT$' + value.toLocaleString('zh-TW');
  const changes = [];
  for (const row of before) {
    const updated = after.find(option => option.l === row.l);
    if (!updated) changes.push('移除 ' + row.l + '　' + money(row.p));
    else if (updated.p !== row.p) changes.push(row.l + '　' + money(row.p) + ' → ' + money(updated.p));
  }
  for (const row of after) {
    if (!before.some(option => option.l === row.l)) changes.push('新增 ' + row.l + '　' + money(row.p));
  }
  return changes.join('\n');
}

function renderPriceEditor() {
  if (!isBossSession()) return bossOnlyMessage();
  queueMicrotask(() => {
    const root = document.getElementById('price-editor');
    if (root && isBossSession()) loadPriceEditor(root);
  });
  return `<div class="section-title">預約價目表</div>
    <div id="price-editor" class="manual-form" style="font-size:14px;line-height:1.7">
      <div role="status">正在讀取最新價目表…</div>
    </div>`;
}

async function loadPriceEditor(root, serviceId) {
  root.innerHTML = '<div role="status">正在讀取最新價目表…</div>';
  try {
    const catalog = await getServiceCatalog();
    if (root.isConnected && isBossSession()) mountPriceEditor(root, catalog, serviceId);
  } catch (error) {
    if (!root.isConnected || !isBossSession()) return;
    root.innerHTML = '<div role="alert"></div><button type="button" class="sbtn">重新載入</button>';
    root.querySelector('[role=alert]').textContent = error.message || '價目表暫時無法讀取。';
    root.querySelector('button').onclick = () => loadPriceEditor(root, serviceId);
  }
}

function mountPriceEditor(root, catalog, serviceId, saved = false) {
  const { services, revision } = catalog;
  const service = services.find(item => item.id === serviceId) || services[0];
  const find = selector => root.querySelector(selector);
  const grid = 'display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.25fr) 52px;gap:7px;align-items:center';
  root.innerHTML = `
    <div style="margin-bottom:14px;color:var(--text2)">儲存後，線上與手動預約都會使用新價目。已建立的預約保留原價。</div>
    <div role="status" style="color:var(--green);font-weight:700">${saved ? '已更新「' + esc(service.name) + '」的價目。' : ''}</div>
    <fieldset id="price-fields" style="border:0;padding:0;margin:0;min-width:0">
      <div class="fg">
        <label class="flbl" for="price-service">服務項目</label>
        <select id="price-service" class="finp">
          ${services.map(item => `<option value="${Number(item.id)}" ${item === service ? 'selected' : ''}>${esc(item.name)}</option>`).join('')}
        </select>
      </div>
      <div style="color:var(--pu);margin-bottom:14px">目前價目<br>${service.prices.map(row => esc(row.l) + ' NT$' + row.p.toLocaleString('zh-TW')).join('　')}</div>
      <div class="flbl" style="${grid}"><span>時間（分）</span><span>金額（元）</span></div>
      <div id="price-rows"></div>
      <button type="button" class="sbtn" id="price-add">＋ 新增時長</button>
      <button type="button" class="pbtn" style="margin-top:16px" id="price-review">核對變更</button>
    </fieldset>
    <div role="alert" style="color:var(--red);margin-top:8px"></div>
    <div id="price-confirm" hidden>
      <div style="background:var(--pu-pale);padding:12px;border-radius:12px;margin:10px 0 14px">
        <strong>${esc(service.name)}</strong>
        <div id="price-summary" style="white-space:pre-line"></div>
      </div>
      <div class="fg"><label class="flbl" for="price-code">店長管理碼</label>
        <input id="price-code" class="finp" type="password" autocomplete="off"></div>
      <button type="button" id="price-save" class="pbtn">確認更新價目表</button>
      <button type="button" id="price-back" class="sbtn">返回修改</button>
    </div>`;
  const container = find('#price-rows'), add = find('#price-add'), fields = find('#price-fields');
  const review = find('#price-confirm'), code = find('#price-code'), error = find('[role=alert]');
  const save = find('#price-save'), back = find('#price-back');
  let dirty = false, prices;
  function edited() {
    dirty = true;
    error.textContent = find('[role=status]').textContent = '';
  }
  function updateButtons() {
    add.disabled = container.children.length >= 8;
    container.querySelectorAll('button').forEach(button => { button.disabled = container.children.length <= 1; });
  }
  function addRow({ l = '', p = '' } = {}) {
    const row = document.createElement('div');
    row.style.cssText = grid + ';margin-bottom:8px';
    const special = l && !/^\d+分$/.test(l);
    row.innerHTML = `
      <input class="finp" aria-label="時間（分）" value="${esc(special ? l : l.replace(/分$/, ''))}"
        ${special ? 'readonly' : 'type="number" min="1" max="240" step="1" inputmode="numeric" placeholder="分鐘"'} style="padding:8px">
      <input class="finp" aria-label="金額（元）" type="number" inputmode="numeric" min="1" max="100000" step="1" value="${esc(p)}" placeholder="金額" style="padding:8px">
      <button class="mini-btn danger" type="button" style="min-height:44px;padding:5px">移除</button>`;
    row.querySelector('button').onclick = () => { row.remove(); edited(); updateButtons(); };
    container.appendChild(row);
    updateButtons();
    return row;
  }
  service.prices.forEach(addRow);
  container.oninput = edited;
  add.onclick = () => { edited(); addRow().querySelector('input').focus(); };
  find('#price-service').onchange = event => {
    if (dirty && !confirm('尚未儲存這個服務的變更，確定要捨棄並切換項目嗎？')) {
      event.target.value = String(service.id);
      return;
    }
    mountPriceEditor(root, catalog, Number(event.target.value));
  };
  find('#price-review').onclick = () => {
    error.textContent = '';
    try {
      prices = priceEditorPrices(service, Array.from(container.children, row => {
        const [label, price] = row.querySelectorAll('input');
        return { l: label.readOnly ? label.value : label.value + '分', p: Number(price.value) };
      }));
      const changes = priceEditorSummary(service.prices, prices);
      if (!changes) throw new Error('目前沒有變更。');
      find('#price-summary').textContent = changes;
      fields.disabled = true;
      review.hidden = false;
      code.focus();
    } catch (e) { error.textContent = e.message; }
  };
  back.onclick = () => {
    code.value = error.textContent = '';
    fields.disabled = false;
    review.hidden = true;
    find('#price-review').focus();
  };
  save.onclick = async () => {
    if (save.disabled || !requireBoss('更新價目表')) return;
    if (!code.value.trim()) { error.textContent = '請輸入店長管理碼。'; code.focus(); return; }
    save.disabled = back.disabled = code.disabled = true;
    save.textContent = '更新中…';
    error.textContent = '';
    try {
      const recoveryCode = code.value;
      code.value = '';
      const updated = await saveServicePrices({ serviceId: service.id, revision, prices, recoveryCode });
      if (root.isConnected && isBossSession()) mountPriceEditor(root, updated, service.id, true);
    } catch (e) {
      if (!root.isConnected || !isBossSession()) return;
      error.textContent = e.message || '無法確認儲存結果，請重新載入價目表核對。';
      if (e.code === 'CATALOG_CHANGED') {
        code.disabled = save.disabled = true;
        save.hidden = true;
        back.disabled = false;
        back.textContent = '捨棄草稿，載入最新價目表';
        back.onclick = () => loadPriceEditor(root, service.id);
      } else {
        save.disabled = back.disabled = code.disabled = false;
        save.textContent = '確認更新價目表';
        code.focus();
      }
    }
  };
}
