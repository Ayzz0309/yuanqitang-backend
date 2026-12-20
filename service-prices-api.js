'use strict';

const defaults = require('./service-catalog');
const { duration } = require('./booking-correction');

function fail(status, code, publicMessage) {
  return Object.assign(new Error(code), { status, publicMessage });
}

// Only the price options are editable. The service identities, coupon scope
// and descriptions always come from the shared catalog.
function validatePrices(service, rows) {
  if (!Array.isArray(rows) || !rows.length || rows.length > 8) {
    throw fail(400, 'INVALID_OPTION_COUNT', '每個服務請保留 1 到 8 個價格選項');
  }
  const minutes = new Set();
  return rows.map(row => {
    const { l, p } = row || {};
    if (!Number.isInteger(p) || p < 1 || p > 100000) {
      throw fail(400, 'INVALID_PRICE', '價格請輸入 1 到 100000 元的整數');
    }
    const standard = typeof l === 'string' && /^[1-9]\d{0,2}分$/.test(l) && duration(l) <= 240;
    if (!standard && !service.prices.some(option => option.l === l)) {
      throw fail(400, 'INVALID_DURATION', '請輸入 1 到 240 分鐘，或保留原項目的特殊選項');
    }
    // Both the booking form and correction logic use the first option as
    // the duration for a label without digits, such as 優惠.
    if (l === '優惠' && rows[0]?.l !== service.prices[0].l) {
      throw fail(400, 'DISCOUNT_DURATION_CHANGED', '保留優惠時，第一個時長須維持原本的' + service.prices[0].l);
    }
    const key = l === '優惠' ? l : duration(l);
    if (minutes.has(key)) throw fail(400, 'DUPLICATE_DURATION', '同一服務的分鐘數或優惠選項不能重複');
    minutes.add(key);
    return { l, p };
  });
}

function currentRef(db) {
  if (!db) throw fail(503, 'DATABASE_UNAVAILABLE', '價目表尚未連線，請稍後再試');
  return db.collection('servicePrices').doc('current');
}

async function readRecord(db, tx) {
  const ref = currentRef(db);
  const snap = await (tx ? tx.get(ref) : ref.get());
  if (!snap.exists) return { revision: 0, overrides: {} };
  const { revision, overrides } = snap.data();
  if (!Number.isSafeInteger(revision) || revision < 1 || !overrides ||
      typeof overrides !== 'object' || Array.isArray(overrides)) {
    throw fail(503, 'CATALOG_INVALID', '價目表資料異常，請聯絡網站管理者');
  }
  return { revision, overrides };
}

function asCatalog({ revision, overrides }) {
  const services = defaults.map(service => {
    const prices = Object.hasOwn(overrides, service.id) ? overrides[service.id] : service.prices;
    return { ...service, prices: validatePrices(service, prices) };
  });
  return { revision, services };
}

async function readCatalog(db, tx) {
  return asCatalog(await readRecord(db, tx));
}

function installServicePriceRoutes({ app, db, authorizeBoss, limiter }) {
  async function save(body, req) {
    const ref = currentRef(db);
    return db.runTransaction(async tx => {
      const boss = await authorizeBoss(tx, body, req);
      const service = defaults.find(row => row.id === body.serviceId);
      if (!service || !Number.isSafeInteger(body.revision) || body.revision < 0) {
        throw fail(400, 'INVALID_CATALOG_REQUEST', '請重新選擇服務並確認價目表版本');
      }
      const prices = validatePrices(service, body.prices);
      const current = await readRecord(db, tx);
      if (current.revision !== body.revision) {
        throw fail(409, 'CATALOG_CHANGED', '價目表已在其他裝置更新，請重新載入後再修改');
      }
      const revision = current.revision + 1;
      const before = current.overrides[service.id] || service.prices;
      const updated = { revision, overrides: { ...current.overrides, [service.id]: prices } };
      const catalog = asCatalog(updated);
      tx.set(ref, updated);
      tx.set(db.collection('servicePriceHistory').doc(String(revision)), {
        revision, at: new Date().toISOString(), byId: boss.id, serviceId: service.id, before, after: prices
      });
      return catalog;
    });
  }

  const route = action => async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      res.json({ ok: true, ...await action(req.body || {}, req) });
    } catch (error) {
      if (error.publicMessage && error.status) {
        return res.status(error.status).json({ code: error.message, error: error.publicMessage });
      }
      res.status(500).json({ code: 'CATALOG_UNAVAILABLE', error: '價目表暫時無法使用，請稍後再試' });
    }
  };
  app.get('/api/service-prices', route(() => readCatalog(db)));
  app.post('/api/admin/service-prices', limiter, route(save));
}

module.exports = { installServicePriceRoutes, readCatalog };
