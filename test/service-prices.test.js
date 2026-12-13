'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { createAccountSupportService } = require('../account-support-api');
const { readCatalog, installServicePriceRoutes } = require('../service-prices-api');
const defaults = require('../service-catalog');

const actor = { id: 'owner', password: randomUUID() };
const recoveryCode = randomUUID();
const manager = { id: 'manager', password: randomUUID() };
const prices = [{ l: '60分', p: 900 }, { l: '90分', p: 1200 }, { l: '120分', p: 1600 }];

function fixture() {
  const records = new Map([
    ['employees/owner', { pw: actor.password, role: 'boss' }],
    ['employees/manager', { pw: manager.password, role: 'manager' }],
    ['bookings/B1', { status: 'accepted', durationMinutes: 60, price: 800 }]
  ]);
  const db = {
    collection(name) {
      return { doc(id) {
        const path = name + '/' + id;
        return { path, get: async () => ({ id, exists: records.has(path), data: () => structuredClone(records.get(path)) }) };
      } };
    },
    async runTransaction(action) {
      const writes = new Map();
      const result = await action({
        get(ref) { assert.equal(writes.size, 0); return ref.get(); },
        set(ref, row) { writes.set(ref.path, structuredClone(row)); }
      });
      for (const [path, row] of writes) records.set(path, row);
      return result;
    }
  };
  const limiter = () => {};
  const app = {
    get(path, handler) { assert.equal(path, '/api/service-prices'); this.read = handler; },
    post(path, middleware, handler) {
      assert.equal(path, '/api/admin/service-prices');
      assert.equal(middleware, limiter);
      this.save = handler;
    }
  };
  const { authorizeBoss } = createAccountSupportService({ db, managementCode: recoveryCode });
  installServicePriceRoutes({ app, db, authorizeBoss, limiter });
  async function request(handler, body) {
    const res = {
      statusCode: 200,
      setHeader(key, val) { this[key] = val; },
      status(code) { this.statusCode = code; return this; },
      json(value) { this.body = value; }
    };
    await handler({ body }, res);
    assert.equal(res['Cache-Control'], 'no-store');
    return { status: res.statusCode, body: res.body };
  }
  const get = () => request(app.read);
  const save = patch => request(app.save, { actor, recoveryCode, revision: 0, serviceId: 1, prices, ...patch });
  return { db, records, get, save };
}

test('GET serves isolated defaults and uses the caller’s Firestore transaction for corrections', async () => {
  const { get, db } = fixture();
  const { body } = await get();
  assert.deepEqual(body, { ok: true, revision: 0, services: defaults });
  body.services[0].prices[0].p = 10;
  assert.equal(defaults[0].prices[0].p, 800);
  let reads = 0;
  const catalog = await readCatalog(db, { get(ref) { reads++; return ref.get(); } });
  assert.equal(reads, 1);
  assert.deepEqual(catalog.services, defaults);
  await assert.rejects(readCatalog(null), /DATABASE_UNAVAILABLE/);
});

test('only a live boss account and management code can change prices', async () => {
  const { save, records } = fixture();
  const before = structuredClone(records);
  for (const patch of [
    { actor: undefined }, { actor: { ...manager, role: 'boss' } },
    { actor: { ...actor, password: 'wrong' } }, { recoveryCode: '' }
  ]) assert.equal((await save(patch)).status, 403);
  assert.deepEqual(records, before);
});

test('updates one service at a time without changing identity, history or old bookings', async () => {
  const { records, save, get } = fixture();
  const original = structuredClone(defaults);
  const first = await save({ name: '忽略名稱', cat: 'half', prices: prices.map(p => ({ ...p, extra: '忽略' })) });
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.services, original.map(s => s.id === 1 ? { ...s, prices } : s));
  assert.equal(first.body.revision, 1);
  assert.deepEqual(first, await get());
  const stale = await save({ serviceId: 2 });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'CATALOG_CHANGED');
  assert.deepEqual(await get(), first);
  const second = await save({ revision: 1, serviceId: 2, prices: [{ l: '1分', p: 1 }, { l: '240分', p: 100000 }] });
  assert.equal(second.body.revision, 2);
  assert.deepEqual(second.body.services[0].prices, prices);
  assert.deepEqual(await get(), second);
  const audit = records.get('servicePriceHistory/1');
  assert.deepEqual(audit.before, original[0].prices);
  assert.deepEqual(audit.after, prices);
  assert.equal(audit.byId, actor.id);
  assert.equal(records.get('servicePriceHistory/2').serviceId, 2);
  assert.deepEqual(records.get('bookings/B1'), { status: 'accepted', durationMinutes: 60, price: 800 });
  assert.deepEqual(defaults, original);
  for (const secret of [actor.password, recoveryCode]) {
    assert.ok(!JSON.stringify([first, second, audit, records.get('servicePrices/current')]).includes(secret));
  }
});

test('invalid amounts, durations, duplicate options and unknown identities never commit', async () => {
  const { records, save } = fixture();
  const before = structuredClone(records);
  for (const patch of [
    { serviceId: 17 }, { serviceId: '1' }, { revision: null }, { revision: -1 },
    { prices: [] }, { prices: [null] }, { prices: [prices[0], prices[0]] },
    { prices: Array.from({ length: 9 }, (_, i) => ({ l: (i + 1) + '分', p: 800 })) },
    ...[0, -1, 900.5, '900', null, false, 100001].map(p => ({ prices: [{ l: '90分', p }] })),
    ...['0分', '090分', '241分', '30.5分', '約60分', '優惠', '60+40分', '<b>60分</b>'].map(l => ({ prices: [{ l, p: 900 }] })),
    { serviceId: 9, prices: [{ l: '約60分', p: 1300 }, { l: '60分', p: 1500 }] },
    { serviceId: 8, prices: [{ l: '60+40分', p: 1400 }, { l: '100分', p: 900 }] }
  ]) assert.equal((await save(patch)).status, 400, JSON.stringify(patch));
  assert.deepEqual(records, before);
});

test('preserve special labels on their service and anchor discount duration to the original first option', async () => {
  for (const serviceId of [8, 9, 11, 12, 13]) {
    const { save } = fixture();
    const special = defaults.find(s => s.id === serviceId).prices.map(row => ({ ...row, p: row.p + 50 }));
    if (serviceId === 12 || serviceId === 13) {
      for (const invalid of [[special[1]], [special[1], special[0]], [{ l: '30分', p: 900 }, special[1]]]) {
        assert.equal((await save({ serviceId, prices: invalid })).body.code, 'DISCOUNT_DURATION_CHANGED');
      }
    }
    const result = await save({ serviceId, prices: special });
    assert.deepEqual(result.body.services.find(s => s.id === serviceId).prices, special);
  }
});

test('a database error does not silently quote old prices or disclose internal details', async () => {
  const { db, get, save } = fixture();
  db.collection = () => { throw new Error('internal'); };
  for (const result of [await get(), await save()]) {
    assert.equal(result.status, 500);
    assert.equal(result.body.code, 'CATALOG_UNAVAILABLE');
    assert.ok(!JSON.stringify(result).includes('internal'));
  }
});
