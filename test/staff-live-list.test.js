'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const vm = require('node:vm');
const { createStaffList } = require('../staff-live-list');
const { createBookingWriteService } = require('../booking-write-api');
const { createAccountSupportService, installAccountSupportRoutes } = require('../account-support-api');

function fixture() {
  const watches = [];
  const db = { collection(name) {
    return {
      get() { throw Error('unexpected collection scan'); },
      onSnapshot(next, fail) {
        const watch = { name, fail, closed: false, emit(rows) {
          next({ docs: rows.map(row => ({ id: row.id, data: () => row })) });
        } };
        watches.push(watch);
        return () => { watch.closed = true; };
      }
    };
  } };
  const authService = { calls: 0, async authenticateAnySession(req) {
    this.calls++;
    if (req === 'revoked') throw Error('revoked');
    return { kind: req || 'employee', id: 'self', data: { name: 'test' } };
  } };
  return { db, watches, authService };
}

test('1,000 authenticated polls share a subscription, update notifications and honor revocation', async () => {
  const f = fixture();
  const service = createBookingWriteService(f);
  const read = req => service.listStaffBookings({}, req).then(r => r.bookings);
  await assert.rejects(read('customer'), /EMPLOYEE_ONLY/);
  assert.equal(f.watches.length, 0);
  const first = Promise.all([read(), read()]);
  await new Promise(resolve => setImmediate(resolve));
  const w = f.watches[0];
  assert.equal(w.name, 'bookings');
  const original = { id: 'A', status: 'accepted' };
  w.emit([original]);
  assert.deepEqual(await first, [[original], [original]]);
  const alerts = [];
  const ui = vm.createContext({ toast: (...args) => alerts.push(args[2]) });
  vm.runInContext(readFileSync(require.resolve('../line-ui'), 'utf8'), ui);
  ui.seedStaffBookingNotifications([original]);
  const manual = { id: 'B', status: 'accepted', bookingSource: 'manual' };
  w.emit([original, manual, { id: 'C', status: 'new' }]);
  for (let i = 0; i < 1000; i++) {
    const rows = await read();
    assert.deepEqual(rows.map(r => r.id), ['C','B','A']);
    ui.notifyStaffNewBookings(rows);
  }
  assert.deepEqual(alerts, ['新預約通知', '手動新增預約']);
  assert.equal(f.authService.calls, 1003);
  assert.equal(f.watches.length, 1);
  w.emit([{ ...manual, status: 'cancelled' }]);
  assert.deepEqual(await read(), [{ ...manual, status: 'cancelled' }]);
  await assert.rejects(read('revoked'), /revoked/);
  await assert.rejects(read('customer'), /EMPLOYEE_ONLY/);
});

test('directory projections stay isolated, strip private fields and never leak to customers', async () => {
  const f = fixture();
  const service = createAccountSupportService(f);
  const result = service.directory({});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.watches.length, 2);
  f.watches.forEach(w => w.emit([{ id: w.name, pw: 'private', passwordHash: 'private' }]));
  const dir = await result;
  assert.equal(dir.employees[0].id, 'employees');
  assert.equal(dir.customers[0].id, 'customers');
  assert.ok(!JSON.stringify(dir).includes('private'));
  assert.deepEqual((await service.directory({}, 'customer')).customers, [{ id: 'self', name: 'test' }]);
  await assert.rejects(service.directory({}, 'revoked'), /revoked/);
  f.watches.find(w => w.name === 'customers').emit([]);
  assert.deepEqual((await service.directory({ scope: 'customers' })).customers, []);
  assert.equal(f.watches.length, 2);
});

test('failed listeners discard previous rows, reconnect once, and release idle subscriptions', async () => {
  const f = fixture();
  const read = createStaffList(f.db, 'bookings', s => s.docs.map(d => d.id), { idleMs: 15 });
  const first = read();
  f.watches[0].emit([{ id: 'old' }]);
  assert.deepEqual(await first, ['old']);
  f.watches[0].fail(new Error('disconnected'));
  assert.ok(f.watches[0].closed);
  const again = read();
  f.watches[0].emit([{ id: 'stale' }]);
  f.watches[1].emit([]);
  assert.deepEqual(await again, []);
  await new Promise(resolve => setTimeout(resolve, 35));
  assert.ok(f.watches[1].closed);
  const retry = read();
  f.watches[2].fail(new Error('initial error'));
  await assert.rejects(retry, /initial error/);
});

test('a first snapshot that never arrives times out for all waiters', async () => {
  const f = fixture();
  const read = createStaffList(f.db, 'bookings', s => s.docs, { timeoutMs: 10 });
  await Promise.all([assert.rejects(read(), /LIST_TIMEOUT/), assert.rejects(read(), /LIST_TIMEOUT/)]);
  assert.equal(f.watches.length, 1);
  assert.ok(f.watches[0].closed);
});

test('database quota is a temporary outage, not a rejected password or a session', async () => {
  const routes = {};
  const app = { post(path, limiter, handler) { routes[path] = handler; } };
  const db = { collection() { return { doc() { return { get: async () => {
    throw Object.assign(new Error('8 RESOURCE_EXHAUSTED: Quota exceeded. private'), { code: 8 });
  } }; } }; } };
  installAccountSupportRoutes({ app, service: createAccountSupportService({ db }) });
  const res = { setHeader() {}, status(s) { this.code = s; return this; }, json(data) { this.body = data; } };
  await routes['/api/auth/login']({ body: { kind: 'employee', account: 'fixture', password: 'fixture-only' } }, res);
  assert.equal(res.code, 503);
  assert.equal(res.body.code, 'DATABASE_QUOTA_EXCEEDED');
  assert.ok(!JSON.stringify(res.body).includes('private'));
  assert.ok(!res.body.sessionToken);
});
