'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');

const { createLineNotificationService, installLineRoutes, formatTaipeiDateTime } = require('../line-notification-service');
const { createBookingWriteService, installBookingWriteRoutes } = require('../booking-write-api');
const { createBookingCorrectionService } = require('../booking-correction-api');
const { createAccountSupportService } = require('../account-support-api');
const C = require('../booking-correction');

const TEST_SECRET = 'test-only-line-channel-secret';
const TEST_TOKEN = 'test-only-line-channel-token';
const TEST_ADMIN_CODE = 'test-only-boss-code';
const BOSS = { id: 'boss', password: 'test-boss-password' };
const MANAGER = { id: 'manager', password: 'test-manager-password' };
const CUST_A = { id: 'CA', password: 'pw-customer-a' };
const CUST_B = { id: 'CB', password: 'pw-customer-b' };
const FOOT_ITEM = { id: 7, name: '腳底按摩筋膜調理放鬆', price: 900, durationMinutes: 60, durationLabel: '60分' };
const BACK_ITEM = { id: 1, name: '全背徒手調理放鬆', price: 800, durationMinutes: 60, durationLabel: '60分' };

class MemoryDb {
  constructor(seed = {}) {
    this.records = new Map(Object.entries({
      'employees/boss': { id: 'boss', pw: BOSS.password, role: 'boss', name: '郭老師', therapistId: 'T_GUO' },
      'employees/manager': { id: 'manager', pw: MANAGER.password, role: 'manager', name: '櫃檯管理', therapistId: 'T026' },
      'customers/CA': { id: 'CA', name: '王小明', phone: '0911111111', pw: CUST_A.password, isMember: true, coupons: [] },
      'customers/CB': { id: 'CB', name: '陳小華', phone: '0922222222', pw: CUST_B.password, isMember: true, coupons: [] },
      'customers/C_UNBOUND': { id: 'C_UNBOUND', name: '未綁定客', phone: '0933333333', pw: 'pw-unbound', isMember: true, coupons: [] },
      ...seed
    }).map(([k, v]) => [k, structuredClone(v)]));
    this.lock = Promise.resolve();
  }

  snap(docPath) {
    const val = this.records.get(docPath);
    return {
      id: docPath.split('/').pop(),
      exists: val !== undefined,
      data: () => structuredClone(val)
    };
  }

  query(q) {
    let keys = [...this.records.keys()].filter(k => k.startsWith(q.name + '/'));
    for (const cond of q.filters || []) {
      assert.equal(cond.op, '==');
      keys = keys.filter(k => this.records.get(k)[cond.field] === cond.value);
    }
    if (q.limitCount) keys = keys.slice(0, q.limitCount);
    return { docs: keys.map(k => this.snap(k)), empty: keys.length === 0, size: keys.length };
  }

  collection(name) {
    const db = this;
    const makeQuery = (filters = [], limitCount = null) => ({
      name,
      query: true,
      filters,
      limitCount,
      get: async () => db.query({ name, filters, limitCount }),
      where(field, op, value) {
        return makeQuery([...filters, { field, op, value }], limitCount);
      },
      limit(n) {
        return makeQuery(filters, n);
      },
      doc(id) {
        const docPath = `${name}/${id}`;
        return {
          id,
          path: docPath,
          get: async () => db.snap(docPath),
          set: async (data, opts) => {
            if (opts && opts.merge && db.records.has(docPath)) {
              db.records.set(docPath, { ...db.records.get(docPath), ...structuredClone(data) });
            } else {
              db.records.set(docPath, structuredClone(data));
            }
          },
          delete: async () => { db.records.delete(docPath); }
        };
      }
    });
    return makeQuery();
  }

  async runTransaction(action) {
    const prior = this.lock;
    let release;
    this.lock = new Promise(resolve => { release = resolve; });
    await prior;
    const writes = [];
    try {
      const res = await action({
        get: async ref => {
          assert.equal(writes.length, 0, 'Firestore transaction reads must precede writes');
          return ref.query ? this.query(ref) : this.snap(ref.path);
        },
        set: (ref, data, opts) => {
          writes.push({ op: 'set', path: ref.path, data: structuredClone(data), merge: !!(opts && opts.merge) });
        },
        update: (ref, data) => {
          assert.ok(this.records.has(ref.path));
          writes.push({ op: 'update', path: ref.path, data: structuredClone(data) });
        },
        delete: ref => {
          writes.push({ op: 'delete', path: ref.path });
        }
      });
      for (const w of writes) {
        if (w.op === 'delete') this.records.delete(w.path);
        else if ((w.op === 'update' || w.merge) && this.records.has(w.path)) {
          this.records.set(w.path, { ...this.records.get(w.path), ...w.data });
        } else {
          this.records.set(w.path, w.data);
        }
      }
      return res;
    } finally {
      release();
    }
  }
}

function createFakeLineClient(overrides = {}) {
  const sentPushes = [];
  const sentReplies = [];
  let linkSeq = 0;
  return {
    sentPushes,
    sentReplies,
    async issueLinkToken(userId) {
      linkSeq += 1;
      return `fake_link_token_${userId}_${linkSeq}`;
    },
    async replyMessage(replyToken, messages) {
      sentReplies.push({ replyToken, messages });
      return {};
    },
    async pushMessage({ to, messages, retryKey }) {
      if (overrides.pushMessage) return overrides.pushMessage({ to, messages, retryKey, sentPushes });
      sentPushes.push({ to, messages, retryKey });
      return { status: 200, data: {} };
    },
    async getQuota() {
      return overrides.quota || { type: 'limited', value: 1000 };
    },
    async getQuotaConsumption() {
      return overrides.consumption || { totalUsage: 850 };
    },
    async getBotInfo() {
      return { userId: 'U_BOT', displayName: '元氣堂測試OA' };
    }
  };
}

function signBody(obj) {
  const raw = Buffer.from(JSON.stringify(obj), 'utf8');
  const signature = crypto.createHmac('sha256', TEST_SECRET).update(raw).digest('base64');
  return { raw, signature, body: obj };
}

function buildFixture({
  seed = {},
  deliveryMode = 'dry_run',
  allowlistUserIds = '',
  cutoffAtIso = '',
  nowMs = Date.parse('2026-12-08T02:00:00Z'),
  lineOverrides = {}
} = {}) {
  let currentNow = nowMs;
  const clock = () => currentNow;
  const setNow = ms => { currentNow = ms; };
  const db = new MemoryDb(seed);
  const fakeLine = createFakeLineClient(lineOverrides);
  const lineService = createLineNotificationService({
    db,
    channelAccessToken: TEST_TOKEN,
    channelSecret: TEST_SECRET,
    staffGroupId: 'G_STAFF_REAL',
    testStaffGroupId: 'G_STAFF_TEST',
    publicAppUrl: 'https://ayzz0309.github.io/yuanqitang-backend/',
    defaultDeliveryMode: deliveryMode,
    defaultAllowlistUserIds: allowlistUserIds,
    cutoffAtIso,
    lineClient: fakeLine,
    clock
  });
  const bookingWrite = createBookingWriteService({ db, lineService, clock });
  const correction = createBookingCorrectionService({ db, managementCode: TEST_ADMIN_CODE, lineService, clock });
  const accountSupport = createAccountSupportService({ db, managementCode: TEST_ADMIN_CODE, clock });
  return { db, fakeLine, lineService, bookingWrite, correction, accountSupport, clock, setNow };
}

async function bindUser(f, { customer, lineUserId }) {
  const reqPayload = signBody({
    events: [{
      webhookEventId: `evt_bind_req_${customer.id}_${crypto.randomBytes(4).toString('hex')}`,
      type: 'message',
      replyToken: `rt_${customer.id}`,
      source: { type: 'user', userId: lineUserId },
      message: { type: 'text', text: '綁定會員' }
    }]
  });
  await f.lineService.handleWebhook({ rawBody: reqPayload.raw, signature: reqPayload.signature, body: reqPayload.body });
  const replyText = f.fakeLine.sentReplies.at(-1).messages[0].text;
  const m = /\?lineBind=([A-Za-z0-9_-]+)/.exec(replyText);
  assert.ok(m, 'handoff URL issued in reply');
  const prepared = await f.lineService.prepareAccountLink({
    customerId: customer.id,
    password: customer.password,
    handoffId: m[1],
    confirmConsent: true
  });
  const url = new URL(prepared.accountLinkUrl);
  const nonce = url.searchParams.get('nonce');
  assert.ok(nonce);
  const linkEvt = signBody({
    events: [{
      webhookEventId: `evt_link_ok_${customer.id}_${crypto.randomBytes(4).toString('hex')}`,
      type: 'accountLink',
      replyToken: `rt_ok_${customer.id}`,
      source: { type: 'user', userId: lineUserId },
      link: { result: 'ok', nonce }
    }]
  });
  const res = await f.lineService.handleWebhook({ rawBody: linkEvt.raw, signature: linkEvt.signature, body: linkEvt.body });
  assert.equal(res.outcomes[0].ok, true);
  return { nonce, handoffId: m[1] };
}

test('Account Linking verifies customer, consumes nonce once, stores lineUserId only in private collection, and blocks conflicts', async () => {
  const f = buildFixture();
  const { nonce } = await bindUser(f, { customer: CUST_A, lineUserId: 'U_LINE_A' });

  assert.equal(f.db.records.get('lineBindings/CA').lineUserId, 'U_LINE_A');
  assert.equal(f.db.records.get('customers/CA').lineBound, true);
  assert.equal('lineUserId' in f.db.records.get('customers/CA'), false);

  const replay = await f.lineService.completeAccountLinkEvent({
    source: { type: 'user', userId: 'U_LINE_A' },
    link: { result: 'ok', nonce }
  });
  assert.equal(replay.ok, false);
  assert.equal(replay.reason, 'nonce_already_used');

  const handoffB = await f.lineService.createLinkHandoffForUser('U_LINE_A', null);
  await assert.rejects(
    f.lineService.prepareAccountLink({
      customerId: CUST_B.id,
      password: CUST_B.password,
      handoffId: handoffB.handoffId,
      confirmConsent: true
    }),
    err => err.status === 409 && err.code === 'LINE_ALREADY_BOUND'
  );

  const handoffExp = await f.lineService.createLinkHandoffForUser('U_LINE_B', null);
  f.setNow(f.clock() + 15 * 60 * 1000);
  await assert.rejects(
    f.lineService.prepareAccountLink({
      customerId: CUST_B.id,
      password: CUST_B.password,
      handoffId: handoffExp.handoffId,
      confirmConsent: true
    }),
    err => err.status === 410 && err.code === 'HANDOFF_EXPIRED'
  );
});

test('Webhook validates signature, deduplicates webhookEventId, and handles follow/unfollow/unbind/delete cleanup', async () => {
  const f = buildFixture({ deliveryMode: 'live' });
  await bindUser(f, { customer: CUST_A, lineUserId: 'U_LINE_A' });

  await assert.rejects(
    f.lineService.handleWebhook({ rawBody: Buffer.from('{}'), signature: 'invalid', body: { events: [] } }),
    err => err.status === 401
  );

  const verifyReq = signBody({ events: [] });
  const verifyRes = await f.lineService.handleWebhook({ rawBody: verifyReq.raw, signature: verifyReq.signature, body: verifyReq.body });
  assert.equal(verifyRes.ok, true);
  assert.equal(verifyRes.verified, true);

  const unfollowPayload = signBody({
    events: [{ webhookEventId: 'evt_unfollow_1', type: 'unfollow', source: { type: 'user', userId: 'U_LINE_A' } }]
  });
  const r1 = await f.lineService.handleWebhook({ rawBody: unfollowPayload.raw, signature: unfollowPayload.signature, body: unfollowPayload.body });
  assert.equal(r1.processed, 1);
  assert.equal(f.db.records.get('lineBindings/CA').followStatus, 'unfollowed');

  const r2 = await f.lineService.handleWebhook({ rawBody: unfollowPayload.raw, signature: unfollowPayload.signature, body: unfollowPayload.body });
  assert.equal(r2.duplicates, 1);
  assert.equal(r2.processed, 0);

  const followPayload = signBody({
    events: [{ webhookEventId: 'evt_follow_1', type: 'follow', source: { type: 'user', userId: 'U_LINE_A' } }]
  });
  await f.lineService.handleWebhook({ rawBody: followPayload.raw, signature: followPayload.signature, body: followPayload.body });
  assert.equal(f.db.records.get('lineBindings/CA').followStatus, 'following');

  await f.bookingWrite.createCustomerBooking({
    actor: CUST_A,
    booking: { id: 'B_UNBIND', dateKey: '2026-12-08', time: '15:00', bed: 1, items: [FOOT_ITEM] }
  });
  const unbindRes = await f.lineService.unbindCustomer({ customerId: CUST_A.id, password: CUST_A.password });
  assert.equal(unbindRes.unbound, true);
  assert.equal(f.db.records.get('lineBindings/CA').status, 'unbound');
  assert.equal(f.db.records.get('lineBindings/CA').lineUserId, null);

  await bindUser(f, { customer: CUST_B, lineUserId: 'U_LINE_B' });
  await f.bookingWrite.createCustomerBooking({
    actor: CUST_B,
    booking: { id: 'B_DEL', dateKey: '2026-12-08', time: '16:00', bed: 2, items: [FOOT_ITEM] }
  });
  const delClean = await f.lineService.cleanupDeletedCustomer('CB');
  assert.equal(delClean.unbound, true);
  assert.equal(f.db.records.get('lineBindings/CB').status, 'unbound');
});

test('Interleaved bookings isolate customers A and B, mask staff group messages, and honor dry_run default', async () => {
  const f = buildFixture({ deliveryMode: 'dry_run' });
  await bindUser(f, { customer: CUST_A, lineUserId: 'U_LINE_A' });
  await bindUser(f, { customer: CUST_B, lineUserId: 'U_LINE_B' });

  await f.bookingWrite.createCustomerBooking({
    actor: CUST_A,
    booking: { id: 'BA1', dateKey: '2026-12-08', time: '15:00', bed: 1, items: [FOOT_ITEM], note: '私密備註不可進群' }
  });
  await f.bookingWrite.createCustomerBooking({
    actor: CUST_B,
    booking: { id: 'BB1', dateKey: '2026-12-08', time: '15:00', bed: 2, items: [BACK_ITEM] }
  });

  const run = await f.lineService.processDueJobs({ limit: 20 });
  assert.equal(run.processed, 4);
  assert.equal(f.fakeLine.sentPushes.length, 0, 'dry_run must not call LINE push API');

  const jobs = [...f.db.records.entries()].filter(([k]) => k.startsWith('lineNotificationJobs/')).map(([, v]) => v);
  const custAJob = jobs.find(j => j.bookingId === 'BA1' && j.recipientRole === 'customer');
  const custBJob = jobs.find(j => j.bookingId === 'BB1' && j.recipientRole === 'customer');
  const staffAJob = jobs.find(j => j.bookingId === 'BA1' && j.recipientRole === 'staff_group');

  assert.equal(custAJob.status, 'dry_run_logged');
  assert.equal(custAJob.customerId, 'CA');
  assert.match(custAJob.messageText, /12\/08（二）15:00/);
  assert.match(custAJob.messageText, /腳底按摩筋膜調理放鬆 60 分鐘/);
  assert.match(custAJob.messageText, /\?view=my-bookings/);
  assert.ok(!custAJob.messageText.includes('陳小華'));
  assert.ok(!custBJob.messageText.includes('王小明'));
  assert.ok(!staffAJob.messageText.includes('0911111111'));
  assert.ok(!staffAJob.messageText.includes('私密備註不可進群'));
});

test('Lifecycle: accept -> 2h reminder -> reschedule cancels old reminder -> cancel/decline; manual booking skips walk-ins', async () => {
  const f = buildFixture({ deliveryMode: 'live' });
  await bindUser(f, { customer: CUST_A, lineUserId: 'U_LINE_A' });

  await f.bookingWrite.createCustomerBooking({
    actor: CUST_A,
    booking: { id: 'B_LIFE', dateKey: '2026-12-08', time: '15:00', bed: 1, items: [FOOT_ITEM] }
  });
  await f.lineService.processDueJobs();
  f.fakeLine.sentPushes.length = 0;

  await f.bookingWrite.acceptBooking({ actor: MANAGER, bookingId: 'B_LIFE', therapistId: 'none' });
  await f.lineService.processDueJobs();
  assert.equal(f.fakeLine.sentPushes.length, 1);
  assert.equal(f.fakeLine.sentPushes[0].to, 'U_LINE_A');
  assert.match(f.fakeLine.sentPushes[0].messages[0].text, /預約已確認/);
  assert.ok(!f.fakeLine.sentPushes[0].messages[0].text.includes('師傅：'));

  f.fakeLine.sentPushes.length = 0;
  await f.bookingWrite.editBooking({
    actor: MANAGER,
    bookingId: 'B_LIFE',
    changes: { dateKey: '2026-12-08', time: '15:00', bed: 1, note: '僅內部備註更新', therapistId: null }
  });
  await f.lineService.processDueJobs();
  assert.equal(f.fakeLine.sentPushes.length, 0);

  await f.bookingWrite.editBooking({
    actor: MANAGER,
    bookingId: 'B_LIFE',
    changes: { dateKey: '2026-12-08', time: '17:00', bed: 1, note: '', therapistId: 'T026' }
  });
  const remindersBefore = [...f.db.records.values()].filter(v => v && v.eventType === 'booking_reminder' && v.bookingId === 'B_LIFE');
  assert.equal(remindersBefore.filter(r => r.status === 'cancelled').length, 1);
  assert.equal(remindersBefore.filter(r => r.status === 'pending').length, 1);

  await f.lineService.processDueJobs();
  const custReschedPush = f.fakeLine.sentPushes.find(p => p.to === 'U_LINE_A');
  assert.ok(custReschedPush);
  assert.match(custReschedPush.messages[0].text, /12\/08（二）15:00/);
  assert.match(custReschedPush.messages[0].text, /12\/08（二）17:00/);

  f.fakeLine.sentPushes.length = 0;
  f.setNow(Date.parse('2026-12-08T07:05:00Z'));
  await f.lineService.processDueJobs();
  assert.equal(f.fakeLine.sentPushes.length, 1);
  assert.match(f.fakeLine.sentPushes[0].messages[0].text, /到店提醒/);

  f.fakeLine.sentPushes.length = 0;
  await f.bookingWrite.createCustomerBooking({
    actor: CUST_A,
    booking: { id: 'B_LASTMIN', dateKey: '2026-12-08', time: '15:30', bed: 2, items: [FOOT_ITEM] }
  });
  await f.bookingWrite.acceptBooking({ actor: MANAGER, bookingId: 'B_LASTMIN', therapistId: 'T026' });
  const lastMinReminders = [...f.db.records.values()].filter(v => v && v.eventType === 'booking_reminder' && v.bookingId === 'B_LASTMIN');
  assert.equal(lastMinReminders.length, 0);

  f.fakeLine.sentPushes.length = 0;
  await f.bookingWrite.createManualBooking({
    actor: MANAGER,
    booking: { id: 'B_WALKIN', name: '王小明', phone: '0911111111', dateKey: '2026-12-09', time: '14:00', bed: 1, items: [FOOT_ITEM] }
  });
  await f.lineService.processDueJobs();
  assert.equal(f.fakeLine.sentPushes.filter(p => p.to === 'U_LINE_A').length, 0);

  await f.bookingWrite.createManualBooking({
    actor: MANAGER,
    booking: { id: 'B_MEM_MAN', memberCustomerId: 'CA', name: '王小明', phone: '0911111111', dateKey: '2026-12-09', time: '16:00', bed: 1, items: [FOOT_ITEM] }
  });
  await f.lineService.processDueJobs();
  assert.equal(f.fakeLine.sentPushes.filter(p => p.to === 'U_LINE_A').length, 1);

  f.fakeLine.sentPushes.length = 0;
  await f.bookingWrite.cancelBooking({ actorKind: 'customer', actor: CUST_A, bookingId: 'B_MEM_MAN' });
  await f.lineService.processDueJobs();
  assert.equal(f.fakeLine.sentPushes.filter(p => p.to === 'U_LINE_A' && /已取消/.test(p.messages[0].text)).length, 1);
  assert.equal(f.fakeLine.sentPushes.filter(p => p.to === 'G_STAFF_REAL' && /客人自行取消/.test(p.messages[0].text)).length, 1);
});

test('Booking correction notifies unfinished service changes but NEVER notifies completed accounting corrections', async () => {
  const f = buildFixture({ deliveryMode: 'live' });
  await bindUser(f, { customer: CUST_A, lineUserId: 'U_LINE_A' });

  await f.bookingWrite.createCustomerBooking({
    actor: CUST_A,
    booking: { id: 'B_CORR', dateKey: '2026-12-10', time: '14:00', bed: 1, items: [FOOT_ITEM] }
  });
  await f.bookingWrite.acceptBooking({ actor: MANAGER, bookingId: 'B_CORR', therapistId: 'T026' });
  await f.lineService.processDueJobs();
  f.fakeLine.sentPushes.length = 0;

  const current = f.db.records.get('bookings/B_CORR');
  await f.correction.correct({
    actor: MANAGER,
    bookingId: 'B_CORR',
    requestId: crypto.randomUUID(),
    expectedFingerprint: crypto.createHash('sha256').update(C.stateString(current)).digest('hex'),
    items: [BACK_ITEM],
    reason: '現場改選全背',
    note: ''
  });
  await f.lineService.processDueJobs();
  assert.equal(f.fakeLine.sentPushes.filter(p => p.to === 'U_LINE_A').length, 1);

  f.fakeLine.sentPushes.length = 0;
  const doneRec = { ...f.db.records.get('bookings/B_CORR'), status: 'done', finalPrice: 800 };
  f.db.records.set('bookings/B_CORR', doneRec);
  await f.correction.correct({
    actor: BOSS,
    recoveryCode: TEST_ADMIN_CODE,
    bookingId: 'B_CORR',
    requestId: crypto.randomUUID(),
    expectedFingerprint: crypto.createHash('sha256').update(C.stateString(doneRec)).digest('hex'),
    items: [FOOT_ITEM],
    reason: '帳務核對',
    note: '補記',
    finalPrice: 900,
    discountAmount: 0
  });
  await f.lineService.processDueJobs();
  assert.equal(f.fakeLine.sentPushes.length, 0);
});

test('Concurrent workers claim once, timeout retries keep identical X-Line-Retry-Key & handle 409, 429 quota stops retry, cutoff skips history', async () => {
  let pushCall = 0;
  const observedKeys = [];
  const f = buildFixture({
    deliveryMode: 'live',
    cutoffAtIso: '2026-12-08T01:00:00Z',
    lineOverrides: {
      async pushMessage({ to, messages, retryKey, sentPushes }) {
        pushCall += 1;
        observedKeys.push(retryKey);
        if (pushCall === 1) {
          const err = new Error('timeout');
          err.code = 'ETIMEDOUT';
          throw err;
        }
        if (pushCall === 2) {
          const err = new Error('conflict');
          err.response = { status: 409, data: { message: 'The request with the same retry key has already been accepted' } };
          throw err;
        }
        if (pushCall === 3) {
          const err = new Error('quota');
          err.response = { status: 429, data: { message: 'You have reached your monthly limit.' } };
          throw err;
        }
        sentPushes.push({ to, messages, retryKey });
        return { status: 200, data: {} };
      }
    }
  });
  await bindUser(f, { customer: CUST_A, lineUserId: 'U_LINE_A' });

  await f.bookingWrite.createCustomerBooking({
    actor: CUST_A,
    booking: { id: 'B_RETRY', dateKey: '2026-12-08', time: '18:00', bed: 1, items: [FOOT_ITEM] }
  });

  const [w1, w2] = await Promise.all([
    f.lineService.processDueJobs({ workerId: 'W1', limit: 1 }),
    f.lineService.processDueJobs({ workerId: 'W2', limit: 1 })
  ]);
  assert.equal(w1.claimed + w2.claimed, 2);

  f.setNow(f.clock() + 5 * 60 * 1000);
  await f.lineService.processDueJobs({ workerId: 'W3', limit: 10 });
  const custJob = [...f.db.records.values()].find(v => v && v.bookingId === 'B_RETRY' && v.recipientRole === 'customer');
  assert.equal(custJob.status, 'accepted_by_line');
  assert.equal(observedKeys[0], custJob.retryKey);

  await f.bookingWrite.acceptBooking({ actor: MANAGER, bookingId: 'B_RETRY', therapistId: 'T026' });
  await f.lineService.processDueJobs({ workerId: 'W4', limit: 10 });
  const confirmJob = [...f.db.records.values()].find(v => v && v.bookingId === 'B_RETRY' && v.eventType === 'booking_confirmed');
  assert.equal(confirmJob.status, 'failed');
  assert.equal(confirmJob.lastErrorCode, 'LINE_429_QUOTA_EXCEEDED');

  f.setNow(Date.parse('2026-12-07T00:00:00Z'));
  const histRes = await f.bookingWrite.createCustomerBooking({
    actor: CUST_A,
    booking: { id: 'B_OLD_HIST', dateKey: '2026-12-09', time: '12:00', bed: 1, items: [FOOT_ITEM] }
  });
  assert.equal(histRes.notificationJobs.length, 0);

  assert.equal(formatTaipeiDateTime('2026-12-31', '23:30'), '12/31（四）23:30');
  assert.equal(formatTaipeiDateTime('2027-01-01', '00:15'), '01/01（五）00:15');
});

test('Allowlist mode restricts delivery to test users, boss routes require boss+code and hide raw lineUserId', async t => {
  const f = buildFixture({ deliveryMode: 'allowlist', allowlistUserIds: 'U_LINE_A' });
  await bindUser(f, { customer: CUST_A, lineUserId: 'U_LINE_A' });
  await bindUser(f, { customer: CUST_B, lineUserId: 'U_LINE_B' });

  await f.bookingWrite.createCustomerBooking({
    actor: CUST_A,
    booking: { id: 'B_ALLOW_A', dateKey: '2026-12-08', time: '14:00', bed: 1, items: [FOOT_ITEM] }
  });
  await f.bookingWrite.createCustomerBooking({
    actor: CUST_B,
    booking: { id: 'B_ALLOW_B', dateKey: '2026-12-08', time: '14:00', bed: 2, items: [FOOT_ITEM] }
  });
  await f.lineService.processDueJobs();

  assert.equal(f.fakeLine.sentPushes.filter(p => p.to === 'U_LINE_A').length, 1);
  assert.equal(f.fakeLine.sentPushes.filter(p => p.to === 'U_LINE_B').length, 0);
  assert.equal(f.fakeLine.sentPushes.filter(p => p.to === 'G_STAFF_TEST').length, 2);
  assert.equal(f.fakeLine.sentPushes.filter(p => p.to === 'G_STAFF_REAL').length, 0);

  const app = express();
  app.use(express.json({ verify(req, res, buf) { req.rawBody = Buffer.from(buf); } }));
  const pass = (req, res, next) => next();
  installLineRoutes({
    app,
    lineService: f.lineService,
    accountSupportService: f.accountSupport,
    db: f.db,
    customerLimiter: pass,
    adminLimiter: pass,
    webhookLimiter: pass
  });
  installBookingWriteRoutes({ app, service: f.bookingWrite, customerLimiter: pass, staffLimiter: pass });

  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = 'http://127.0.0.1:' + server.address().port;

  const denied = await fetch(url + '/api/admin/line/status', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ actor: MANAGER, recoveryCode: TEST_ADMIN_CODE })
  });
  assert.equal(denied.status, 403);

  const ok = await fetch(url + '/api/admin/line/status', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ actor: BOSS, recoveryCode: TEST_ADMIN_CODE })
  });
  assert.equal(ok.status, 200);
  const text = await ok.text();
  assert.ok(!text.includes('U_LINE_A'));
  assert.ok(!text.includes('U_LINE_B'));
  assert.ok(!text.includes(TEST_TOKEN));
  assert.ok(!text.includes(TEST_SECRET));
  const data = JSON.parse(text);
  assert.equal(data.bindings.activeCount, 2);
  assert.equal(data.quota.alertLevel, 'warning_80');
});

test('Firestore rules block client access to all private LINE collections and have default deny', () => {
  for (const filename of ['firestore.rules', 'firestore.rules.strict']) {
    const content = fs.readFileSync(path.join(__dirname, '..', filename), 'utf8');
    for (const col of ['lineBindings', 'lineUserIndex', 'lineLinkSessions', 'lineLinkNonces', 'lineNotificationJobs', 'lineWebhookEvents', 'lineSettings']) {
      assert.match(content, new RegExp(`match\\s+/${col}/\\{id\\}\\s*\\{[\\s\\S]*?allow\\s+read,\\s*write:\\s*if\\s+false;`), `${filename} protects ${col}`);
    }
    assert.match(content, /match\s+\/\{document=\*\*\}\s*\{[\s\S]*?allow\s+read,\s*write:\s*if\s+false;/, `${filename} default deny`);
  }
});
