'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const express = require('express');

const { createAuthSessionService } = require('../auth-session-service');
const { createRateLimiters, RATE_LIMIT_CONFIGS } = require('../rate-limiters');
const { migrateCollection } = require('../migrate-account-credentials');
const { createLineNotificationService, installLineRoutes, formatTaipeiDateTime } = require('../line-notification-service');
const { createBookingWriteService, installBookingWriteRoutes } = require('../booking-write-api');
const { createBookingCorrectionService } = require('../booking-correction-api');
const { createAccountSupportService, installAccountSupportRoutes } = require('../account-support-api');
const C = require('../booking-correction');

const TEST_SECRET = 'test-only-line-channel-secret';
const TEST_TOKEN = 'test-only-line-channel-token';
const TEST_ADMIN_CODE = 'test-only-boss-code';
const BOSS = { id: 'boss', password: 'test-boss-password' };
const MANAGER = { id: 'manager', password: 'test-manager-password' };
const STAFF = { id: 'staff26', password: 'test-staff-password' };
const CUST_A = { id: 'CA', password: 'pw-customer-a' };
const CUST_B = { id: 'CB', password: 'pw-customer-b' };
const FOOT_ITEM = { id: 7, name: '腳底按摩筋膜調理放鬆', price: 900, durationMinutes: 60, durationLabel: '60分' };
const BACK_ITEM = { id: 1, name: '全背徒手調理放鬆', price: 800, durationMinutes: 60, durationLabel: '60分' };

class MemoryDb {
  constructor(seed = {}) {
    this.records = new Map(Object.entries({
      'employees/boss': { id: 'boss', pw: BOSS.password, role: 'boss', name: '郭老師', therapistId: 'T_GUO' },
      'employees/manager': { id: 'manager', pw: MANAGER.password, role: 'manager', name: '櫃檯管理', therapistId: 'T026' },
      'employees/staff26': { id: 'staff26', pw: STAFF.password, role: 'staff', name: '26號', therapistId: 'T043' },
      'customers/CA': { id: 'CA', name: '王小明', phone: '0911111111', pw: CUST_A.password, isMember: true, coupons: [] },
      'customers/CB': { id: 'CB', name: '陳小華', phone: '0922222222', pw: CUST_B.password, isMember: true, coupons: [] },
      'customers/C_LEGACY': { id: 'C_LEGACY', name: '舊會員老王', phone: '', pw: 'pw-legacy-old', isMember: true, coupons: [] },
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
  reminderLeadMinutes = 120,
  nowMs = Date.parse('2026-12-08T02:00:00Z'),
  lineOverrides = {},
  migrateOnLogin = false,
  allowLegacyActorPassword = true
} = {}) {
  let currentNow = nowMs;
  const clock = () => currentNow;
  const setNow = ms => { currentNow = ms; };
  // Explicit working shifts: the integrated booking API validates real capacity.
  const shifts = Object.fromEntries(require('../therapist-schedule').roster.map(t => [t.id, Object.fromEntries(Array.from({length:31}, (_,i) => [i+1, '10:00-22:00']))]));
  const db = new MemoryDb({'schedules/month_2026_12': shifts, ...seed});
  const fakeLine = createFakeLineClient(lineOverrides);
  const authService = createAuthSessionService({ db, clock, migrateOnLogin, allowLegacyActorPassword });
  const lineService = createLineNotificationService({
    db,
    channelAccessToken: TEST_TOKEN,
    channelSecret: TEST_SECRET,
    staffGroupId: 'G_STAFF_REAL',
    testStaffGroupId: 'G_STAFF_TEST',
    publicAppUrl: 'https://ayzz0309.github.io/yuanqitang-backend/',
    defaultDeliveryMode: deliveryMode,
    defaultReminderLeadMinutes: reminderLeadMinutes,
    defaultAllowlistUserIds: allowlistUserIds,
    cutoffAtIso,
    authService,
    autoDrain: false,
    lineClient: fakeLine,
    clock
  });
  const bookingWrite = createBookingWriteService({ db, lineService, authService, clock });
  const correction = createBookingCorrectionService({ db, managementCode: TEST_ADMIN_CODE, lineService, authService, clock });
  const accountSupport = createAccountSupportService({ db, managementCode: TEST_ADMIN_CODE, authService, clock, migrateOnLogin });
  return { db, fakeLine, authService, lineService, bookingWrite, correction, accountSupport, clock, setNow };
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
  const replyText = memberActions(f.fakeLine.sentReplies.at(-1).messages[0]).find(a => a.label === '登入並確認綁定').uri;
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

test('Render env dry_run is a hard kill switch: zero LINE pushes even when Firestore lineSettings is live', async () => {
  const f = buildFixture({
    deliveryMode: 'dry_run',
    seed: {
      'lineSettings/config': {
        enabled: true,
        deliveryMode: 'live',
        reminderLeadMinutes: 120
      }
    }
  });
  await bindUser(f, { customer: CUST_A, lineUserId: 'U_LINE_A' });

  // Also explicitly switch DB settings to live via admin API
  await f.lineService.updateAdminSettings({ enabled: true, deliveryMode: 'live' });
  assert.equal(f.db.records.get('lineSettings/config').deliveryMode, 'live');
  assert.equal(f.lineService.effectiveDeliveryModeFor('live'), 'dry_run');

  await f.bookingWrite.createCustomerBooking({
    actor: CUST_A,
    booking: { id: 'B_HARD_DRY', dateKey: '2026-12-08', time: '15:00', bed: 1, items: [FOOT_ITEM] }
  });
  const run = await f.lineService.processDueJobs({ limit: 20 });
  assert.equal(run.processed, 2);
  assert.equal(f.fakeLine.sentPushes.length, 0, 'Render env dry_run must force zero LINE push calls even if DB is live');

  const jobs = [...f.db.records.values()].filter(v => v && v.bookingId === 'B_HARD_DRY');
  assert.equal(jobs.length, 2);
  for (const job of jobs) {
    assert.equal(job.status, 'dry_run_logged');
    assert.equal(job.forcedByEnv, true);
  }

  const adminStatus = await f.lineService.getAdminStatus();
  assert.equal(adminStatus.settings.deliveryMode, 'live');
  assert.equal(adminStatus.settings.effectiveDeliveryMode, 'dry_run');
  assert.equal(adminStatus.settings.envDryRunLocked, true);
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

test('Lifecycle: accept -> 2h reminder -> reschedule cancels old reminder -> cancel/decline; isolate walk-in manual booking from prior booking', async () => {
  const f = buildFixture({ deliveryMode: 'live' });
  await bindUser(f, { customer: CUST_A, lineUserId: 'U_LINE_A' });

  await f.bookingWrite.createCustomerBooking({
    actor: CUST_A,
    booking: { id: 'B_LIFE', dateKey: '2026-12-08', time: '15:00', bed: 1, items: [FOOT_ITEM] }
  });
  await f.lineService.processDueJobs();
  f.fakeLine.sentPushes.length = 0;

  await f.bookingWrite.acceptBooking({ actor: MANAGER, bookingId: 'B_LIFE', therapistId: 'none' });
  assert.notEqual(f.db.records.get('bookings/B_LIFE').bookingSource, 'manual', 'accepting an online booking must preserve its source');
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

  // Last-minute booking (15:30, 25 mins away): drain its confirmation cleanly before testing walk-in isolation
  f.fakeLine.sentPushes.length = 0;
  await f.bookingWrite.createCustomerBooking({
    actor: CUST_A,
    booking: { id: 'B_LASTMIN', dateKey: '2026-12-08', time: '15:30', bed: 2, items: [FOOT_ITEM] }
  });
  await f.bookingWrite.acceptBooking({ actor: MANAGER, bookingId: 'B_LASTMIN', therapistId: 'T026' });
  await f.lineService.processDueJobs();
  const lastMinJobs = [...f.db.records.values()].filter(v => v && v.bookingId === 'B_LASTMIN');
  assert.equal(lastMinJobs.filter(j => j.eventType === 'booking_reminder').length, 0, 'last-minute booking skips reminder');
  assert.equal(lastMinJobs.filter(j => j.eventType === 'booking_confirmed' && j.status === 'accepted_by_line').length, 1);

  // Walk-in manual booking (isolated by bookingId B_WALKIN) must enqueue & send zero notifications to CA
  f.fakeLine.sentPushes.length = 0;
  const walkinRes = await f.bookingWrite.createManualBooking({
    actor: MANAGER,
    booking: { id: 'B_WALKIN', name: '王小明', phone: '0911111111', dateKey: '2026-12-09', time: '14:00', bed: 1, items: [FOOT_ITEM] }
  });
  assert.equal(walkinRes.booking.custId, 'MANUAL');
  assert.equal(walkinRes.notificationJobs.length, 1);
  await f.lineService.processDueJobs();
  const walkinJobs = [...f.db.records.values()].filter(v => v && v.bookingId === 'B_WALKIN');
  assert.equal(walkinJobs.length, 1);
  assert.equal(walkinJobs[0].recipientRole, 'staff_group');
  assert.equal(f.fakeLine.sentPushes.filter(p => p.to === 'G_STAFF_REAL' && /手動新增預約/.test(p.messages[0].text)).length, 1);
  await f.lineService.processDueJobs();
  assert.equal(f.fakeLine.sentPushes.length, 1, 'manual internal notice must not resend on repeated drain');
  assert.equal(f.fakeLine.sentPushes.filter(p => p.to === 'U_LINE_A').length, 0);

  // Explicit member manual booking sends one customer confirmation plus one staff notice
  f.fakeLine.sentPushes.length = 0;
  await f.bookingWrite.createManualBooking({
    actor: MANAGER,
    booking: { id: 'B_MEM_MAN', memberCustomerId: 'CA', name: '王小明', phone: '0911111111', dateKey: '2026-12-09', time: '16:00', bed: 1, items: [FOOT_ITEM] }
  });
  await f.lineService.processDueJobs();
  const memManualJobs = [...f.db.records.values()].filter(v => v && v.bookingId === 'B_MEM_MAN' && v.eventType === 'booking_confirmed');
  assert.equal(memManualJobs.length, 2);
  assert.equal(memManualJobs[0].status, 'accepted_by_line');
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

test('Concurrent workers finish all due jobs without duplicate sends, retry timeouts with same X-Line-Retry-Key & 409, stop on 429 quota, and respect cutoff', async () => {
  const attemptsByRetryKey = new Map();
  let triggerQuotaError = false;
  const f = buildFixture({
    deliveryMode: 'live',
    cutoffAtIso: '2026-12-08T01:00:00Z',
    lineOverrides: {
      async pushMessage({ to, messages, retryKey, sentPushes }) {
        const count = (attemptsByRetryKey.get(retryKey) || 0) + 1;
        attemptsByRetryKey.set(retryKey, count);
        if (triggerQuotaError) {
          const err = new Error('quota');
          err.response = { status: 429, data: { message: 'You have reached your monthly limit.' } };
          throw err;
        }
        if (to === 'U_LINE_A') {
          if (count === 1) {
            const err = new Error('timeout');
            err.code = 'ETIMEDOUT';
            throw err;
          }
          if (count === 2) {
            const err = new Error('conflict');
            err.response = { status: 409, data: { message: 'The request with the same retry key has already been accepted' } };
            throw err;
          }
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

  // Two competing workers (limit 1 each) must claim & process both due jobs with zero overlap
  const [w1, w2] = await Promise.all([
    f.lineService.processDueJobs({ workerId: 'W1', limit: 1 }),
    f.lineService.processDueJobs({ workerId: 'W2', limit: 1 })
  ]);
  assert.equal(w1.claimed + w2.claimed, 2);
  const claimedKeys = [...w1.results, ...w2.results].map(r => r.jobKey);
  assert.equal(new Set(claimedKeys).size, 2, 'two workers must never claim the same job');

  const staffJobAfterRace = [...f.db.records.values()].find(v => v && v.bookingId === 'B_RETRY' && v.recipientRole === 'staff_group');
  const custJobAfterRace = [...f.db.records.values()].find(v => v && v.bookingId === 'B_RETRY' && v.recipientRole === 'customer');
  assert.equal(staffJobAfterRace.status, 'accepted_by_line');
  assert.equal(attemptsByRetryKey.get(staffJobAfterRace.retryKey), 1, 'staff notification sent exactly once');
  assert.equal(custJobAfterRace.status, 'pending', 'timed-out customer job rescheduled with backoff');

  // Advance clock past backoff so timed-out customer job retries with SAME retryKey and gets 409 -> accepted_by_line
  f.setNow(f.clock() + 5 * 60 * 1000);
  await f.lineService.processDueJobs({ workerId: 'W3', limit: 10 });
  const custJobAfterRetry = [...f.db.records.values()].find(v => v && v.bookingId === 'B_RETRY' && v.recipientRole === 'customer');
  assert.equal(custJobAfterRetry.status, 'accepted_by_line');
  assert.equal(attemptsByRetryKey.get(custJobAfterRetry.retryKey), 2, 'customer job retried with identical retryKey');

  // Running another worker round must NOT resend either already-accepted notification
  const extraRun = await f.lineService.processDueJobs({ workerId: 'W_EXTRA', limit: 10 });
  assert.equal(extraRun.claimed, 0);
  assert.equal(attemptsByRetryKey.get(staffJobAfterRace.retryKey), 1);
  assert.equal(attemptsByRetryKey.get(custJobAfterRetry.retryKey), 2);

  // Trigger 429 monthly quota exceeded -> failed immediately without blind retry
  triggerQuotaError = true;
  await f.bookingWrite.acceptBooking({ actor: MANAGER, bookingId: 'B_RETRY', therapistId: 'T026' });
  await f.lineService.processDueJobs({ workerId: 'W4', limit: 10 });
  const confirmJob = [...f.db.records.values()].find(v => v && v.bookingId === 'B_RETRY' && v.eventType === 'booking_confirmed');
  assert.equal(confirmJob.status, 'failed');
  assert.equal(confirmJob.lastErrorCode, 'LINE_429_QUOTA_EXCEEDED');

  // Cutoff check: historical booking created before cutoff must NOT enqueue any jobs
  triggerQuotaError = false;
  f.setNow(Date.parse('2026-12-07T00:00:00Z'));
  const histRes = await f.bookingWrite.createCustomerBooking({
    actor: CUST_A,
    booking: { id: 'B_OLD_HIST', dateKey: '2026-12-09', time: '12:00', bed: 1, items: [FOOT_ITEM] }
  });
  assert.equal(histRes.notificationJobs.length, 0);

  assert.equal(formatTaipeiDateTime('2026-12-31', '23:30'), '12/31（四）23:30');
  assert.equal(formatTaipeiDateTime('2027-01-01', '00:15'), '01/01（五）00:15');
});

test('Trusted backend sessions, legacy login migration, directory isolation, in-store start/add-time/finish, and revocation', async t => {
  const f = buildFixture({ deliveryMode: 'dry_run', migrateOnLogin: true, allowLegacyActorPassword: false });

  // 1. Legacy customer without phone logs in by unique name -> auto-migrates plaintext pw to private accountCredentials & issues Bearer session
  const legacyLogin = await f.accountSupport.login({ kind: 'customer', account: '舊會員老王', password: 'pw-legacy-old' });
  assert.ok(legacyLogin.sessionToken);
  assert.equal(legacyLogin.account.id, 'C_LEGACY');
  assert.equal(legacyLogin.account.hasLoginAccount, true);
  assert.equal('pw' in f.db.records.get('customers/C_LEGACY'), false, 'plaintext pw stripped from public customers doc');
  assert.ok(f.db.records.get('accountCredentials/customer_C_LEGACY').passwordHash.startsWith('scrypt$'));

  // 2. Batch migration script migrates remaining legacy employees & customers cleanly
  const dryRes = await migrateCollection({ db: f.db, authService: f.authService, collectionName: 'employees', kind: 'employee', apply: false });
  assert.equal(dryRes.migrated, 3);
  const applyEmp = await migrateCollection({ db: f.db, authService: f.authService, collectionName: 'employees', kind: 'employee', apply: true });
  assert.equal(applyEmp.migrated, 3);
  assert.equal('pw' in f.db.records.get('employees/boss'), false);
  assert.ok(f.db.records.get('accountCredentials/employee_boss').passwordHash.startsWith('scrypt$'));

  // 3. HTTP routes enforce Bearer session when allowLegacyActorPassword is false, isolate customer directory, and support in-store punch-in/checkout
  const app = express();
  app.use(express.json({ verify(req, res, buf) { req.rawBody = Buffer.from(buf); } }));
  const pass = (req, res, next) => next();
  installAccountSupportRoutes({ app, service: f.accountSupport, loginLimiter: pass, adminLimiter: pass, recoveryLimiter: pass });
  installBookingWriteRoutes({ app, service: f.bookingWrite, customerLimiter: pass, staffLimiter: pass });
  installLineRoutes({
    app,
    lineService: f.lineService,
    accountSupportService: f.accountSupport,
    db: f.db,
    customerLimiter: pass,
    adminLimiter: pass,
    webhookLimiter: pass
  });
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = 'http://127.0.0.1:' + server.address().port;
  const post = (p, body, token) => fetch(url + p, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body)
  });

  // Login customer A and employee manager
  const loginA = await (await post('/api/auth/login', { kind: 'customer', account: '0911111111', password: CUST_A.password })).json();
  const loginMgr = await (await post('/api/auth/login', { kind: 'employee', account: MANAGER.id, password: MANAGER.password })).json();
  const loginBoss = await (await post('/api/auth/login', { kind: 'employee', account: BOSS.id, password: BOSS.password })).json();
  assert.ok(loginA.sessionToken && loginMgr.sessionToken && loginBoss.sessionToken);

  // Without Bearer session, raw actor password is rejected when allowLegacyActorPassword=false
  const noSession = await post('/api/bookings/create', {
    actor: CUST_A,
    booking: { id: 'B_NO_SESS', dateKey: '2026-12-08', time: '14:00', bed: 1, items: [FOOT_ITEM] }
  });
  assert.equal(noSession.status, 401);

  // Customer directory ONLY returns self, never other customers or employees
  const dirA = await (await post('/api/auth/directory', {}, loginA.sessionToken)).json();
  assert.equal(dirA.employees.length, 0);
  assert.equal(dirA.customers.length, 1);
  assert.equal(dirA.customers[0].id, 'CA');
  assert.ok(!JSON.stringify(dirA).includes('陳小華'));

  // Employee directory returns employees & customers WITHOUT any password fields
  const dirMgr = await (await post('/api/auth/directory', {}, loginMgr.sessionToken)).json();
  assert.ok(dirMgr.employees.length >= 3);
  assert.ok(dirMgr.customers.length >= 4);
  assert.ok(!JSON.stringify(dirMgr).includes('"pw"'));

  // Full Bearer-authenticated booking -> accept -> in-store start -> add-time -> finish (checkout)
  const created = await post('/api/bookings/create', {
    booking: { id: 'B_SESS_FLOW', dateKey: '2026-12-08', time: '14:00', bed: 1, items: [FOOT_ITEM] }
  }, loginA.sessionToken);
  assert.equal(created.status, 200);
  const accepted = await post('/api/bookings/accept', { bookingId: 'B_SESS_FLOW', therapistId: 'T026' }, loginMgr.sessionToken);
  assert.equal(accepted.status, 200);
  const started = await post('/api/bookings/start', { bookingId: 'B_SESS_FLOW' }, loginMgr.sessionToken);
  assert.equal(started.status, 200);
  assert.ok((await started.json()).booking.startTime);
  const added = await post('/api/bookings/add-time', { bookingId: 'B_SESS_FLOW', mins: 30 }, loginMgr.sessionToken);
  assert.equal(added.status, 200);
  assert.equal((await added.json()).booking.extraMins, 30);
  const finished = await post('/api/bookings/finish', { bookingId: 'B_SESS_FLOW' }, loginMgr.sessionToken);
  assert.equal(finished.status, 200);
  const finishedData = await finished.json();
  assert.equal(finishedData.booking.status, 'done');
  assert.equal(finishedData.booking.finalPrice, 900);

  // Boss password reset immediately revokes old customer session
  const resetRes = await post('/api/admin/reset-account-password', {
    kind: 'customer', targetId: 'CA', password: 'brand-new-password', passwordConfirm: 'brand-new-password', recoveryCode: TEST_ADMIN_CODE
  }, loginBoss.sessionToken);
  assert.equal(resetRes.status, 200);
  const afterResetMe = await post('/api/auth/me', {}, loginA.sessionToken);
  assert.equal(afterResetMe.status, 401);

  // Explicit logout revokes session
  const logoutRes = await post('/api/auth/logout', {}, loginMgr.sessionToken);
  assert.equal(logoutRes.status, 200);
  const afterLogoutMe = await post('/api/auth/me', {}, loginMgr.sessionToken);
  assert.equal(afterLogoutMe.status, 401);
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

test('Customer A/B booking isolation, unauthenticated read blocks, and anonymized availability with zero PII', async t => {
  const f = buildFixture({ deliveryMode: 'dry_run', allowLegacyActorPassword: false });
  const app = express();
  app.use(express.json({ verify(req, res, buf) { req.rawBody = Buffer.from(buf); } }));
  const pass = (req, res, next) => next();
  installAccountSupportRoutes({ app, service: f.accountSupport, loginLimiter: pass, adminLimiter: pass, recoveryLimiter: pass, registrationLimiter: pass });
  installBookingWriteRoutes({ app, service: f.bookingWrite, customerLimiter: pass, staffLimiter: pass });

  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = 'http://127.0.0.1:' + server.address().port;
  const post = (p, body = {}, token = '') => fetch(url + p, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body)
  });

  // Unauthenticated reads must ALL be rejected with 401
  for (const endpoint of ['/api/bookings/mine', '/api/bookings/staff-list', '/api/bookings/availability', '/api/auth/directory', '/api/auth/me']) {
    const resp = await post(endpoint, { dateKey: '2026-12-08' });
    assert.equal(resp.status, 401, `unauthenticated ${endpoint} must return 401`);
  }

  const loginA = await (await post('/api/auth/login', { kind: 'customer', account: '0911111111', password: CUST_A.password })).json();
  const loginB = await (await post('/api/auth/login', { kind: 'customer', account: '0922222222', password: CUST_B.password })).json();
  const loginMgr = await (await post('/api/auth/login', { kind: 'employee', account: MANAGER.id, password: MANAGER.password })).json();

  // Customer A & Customer B create bookings with distinct PII & private notes
  const cA = await post('/api/bookings/create', {
    booking: { id: 'B_ISO_A', dateKey: '2026-12-08', time: '14:00', bed: 1, therapistId: 'T026', items: [FOOT_ITEM], note: 'A專屬私密備註' }
  }, loginA.sessionToken);
  assert.equal(cA.status, 200);
  const cB = await post('/api/bookings/create', {
    booking: { id: 'B_ISO_B', dateKey: '2026-12-08', time: '16:00', bed: 2, therapistId: 'T043', items: [BACK_ITEM], note: 'B專屬私密備註' }
  }, loginB.sessionToken);
  assert.equal(cB.status, 200);

  // Customer A only sees B_ISO_A; Customer B only sees B_ISO_B
  const mineA = await (await post('/api/bookings/mine', {}, loginA.sessionToken)).json();
  const mineB = await (await post('/api/bookings/mine', {}, loginB.sessionToken)).json();
  assert.deepEqual(mineA.bookings.map(b => b.id), ['B_ISO_A']);
  assert.deepEqual(mineB.bookings.map(b => b.id), ['B_ISO_B']);
  assert.ok(!JSON.stringify(mineA).includes('陳小華'));
  assert.ok(!JSON.stringify(mineA).includes('B專屬私密備註'));
  assert.ok(!JSON.stringify(mineB).includes('王小明'));
  assert.ok(!JSON.stringify(mineB).includes('A專屬私密備註'));

  // Cross-role isolation: customer cannot read staff-list, employee cannot read customer mine
  assert.equal((await post('/api/bookings/staff-list', {}, loginA.sessionToken)).status, 403);
  assert.equal((await post('/api/bookings/mine', {}, loginMgr.sessionToken)).status, 403);

  // Staff list returns both store bookings for authenticated employee
  const staffList = await (await post('/api/bookings/staff-list', {}, loginMgr.sessionToken)).json();
  assert.equal(staffList.bookings.length, 2);

  // Availability returns bed & staff occupancy WITHOUT any customer PII
  const availResp = await post('/api/bookings/availability', { dateKey: '2026-12-08' }, loginA.sessionToken);
  assert.equal(availResp.status, 200);
  const availText = await availResp.text();
  for (const forbidden of ['王小明', '陳小華', '0911111111', '0922222222', 'B_ISO_A', 'B_ISO_B', 'A專屬私密備註', 'B專屬私密備註', 'CA', 'CB', '腳底按摩']) {
    assert.ok(!availText.includes(forbidden), `availability must not leak ${forbidden}`);
  }
  const avail = JSON.parse(availText);
  assert.equal(avail.dateKey, '2026-12-08');
  assert.equal(avail.bedSlots.length, 2);
  assert.ok(avail.bedSlots.some(s => s.bed === 1 && s.startMins === 840 && s.endMins === 910));
  assert.ok(avail.staffSlots.some(s => s.therapistId === 'T026'));
  assert.ok(avail.staffSlots.some(s => s.therapistId === 'T043'));
});

test('Legacy no-password customer cannot be claimed by phone alone; boss verification supports direct claim and history merge', async t => {
  const f = buildFixture({
    deliveryMode: 'dry_run',
    allowLegacyActorPassword: false,
    seed: {
      'customers/C_WALKIN_OLD': {
        id: 'C_WALKIN_OLD',
        name: '現場舊客阿明',
        phone: '0955123456',
        accountType: 'manual',
        isMember: true,
        bookCount: 4,
        coupons: [{ id: 'CP_OLD', code: 'VIP10', status: 'available' }]
      },
      'customers/C_WALKIN_MERGE': {
        id: 'C_WALKIN_MERGE',
        name: '舊會員老王',
        phone: '0966123456',
        accountType: 'manual',
        isMember: false,
        bookCount: 2,
        coupons: []
      },
      'bookings/B_OLD_1': {
        id: 'B_OLD_1',
        custId: 'C_WALKIN_OLD',
        name: '現場舊客阿明',
        phone: '0955123456',
        status: 'done',
        dateKey: '2026-11-01',
        time: '14:00',
        svc: FOOT_ITEM.name,
        price: 900,
        finalPrice: 900
      },
      'bookings/B_OLD_MERGE': {
        id: 'B_OLD_MERGE',
        custId: 'C_WALKIN_MERGE',
        name: '舊會員老王',
        phone: '0966123456',
        status: 'done',
        dateKey: '2026-11-05',
        time: '15:00',
        svc: BACK_ITEM.name,
        price: 800,
        finalPrice: 800
      }
    }
  });

  const app = express();
  app.use(express.json());
  const pass = (req, res, next) => next();
  installAccountSupportRoutes({ app, service: f.accountSupport, loginLimiter: pass, adminLimiter: pass, recoveryLimiter: pass, registrationLimiter: pass });
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = 'http://127.0.0.1:' + server.address().port;
  const post = (p, body = {}, token = '') => fetch(url + p, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body)
  });

  // 1. Self-registration with phone matching legacy no-password record MUST be blocked (no takeover)
  const hijackAttempt = await post('/api/register/customer', {
    name: '冒名註冊者',
    phone: '0955-123-456',
    password: 'attacker-password'
  });
  assert.equal(hijackAttempt.status, 409);
  const hijackBody = await hijackAttempt.json();
  assert.equal(hijackBody.code, 'LEGACY_ACCOUNT_REQUIRES_BOSS_LINK');
  assert.equal(f.db.records.get('customers/C_WALKIN_OLD').name, '現場舊客阿明');
  assert.equal(f.db.records.has('accountCredentials/customer_C_WALKIN_OLD'), false);

  // 2. Brand-new phone self-registration still succeeds cleanly
  const freshReg = await post('/api/register/customer', {
    name: '全新會員',
    phone: '0977888999',
    password: 'fresh-member-pw'
  });
  assert.equal(freshReg.status, 201);
  const freshData = await freshReg.json();
  assert.ok(freshData.sessionToken);
  assert.equal(freshData.account.phone, '0977888999');

  const loginBoss = await (await post('/api/auth/login', { kind: 'employee', account: BOSS.id, password: BOSS.password })).json();
  const loginMgr = await (await post('/api/auth/login', { kind: 'employee', account: MANAGER.id, password: MANAGER.password })).json();

  // 3. Non-boss or wrong recovery code cannot claim legacy customer
  const deniedMgr = await post('/api/admin/claim-legacy-customer', {
    legacyCustomerId: 'C_WALKIN_OLD',
    password: 'verified-password',
    passwordConfirm: 'verified-password',
    recoveryCode: TEST_ADMIN_CODE
  }, loginMgr.sessionToken);
  assert.equal(deniedMgr.status, 403);

  // 4. Boss-verified claim activates C_WALKIN_OLD preserving coupons and bookings
  const claimed = await post('/api/admin/claim-legacy-customer', {
    legacyCustomerId: 'C_WALKIN_OLD',
    password: 'verified-password',
    passwordConfirm: 'verified-password',
    recoveryCode: TEST_ADMIN_CODE
  }, loginBoss.sessionToken);
  assert.equal(claimed.status, 200);
  assert.equal(f.db.records.get('customers/C_WALKIN_OLD').coupons.length, 1);
  assert.equal(f.db.records.get('customers/C_WALKIN_OLD').hasLoginAccount, true);
  assert.equal('pw' in f.db.records.get('customers/C_WALKIN_OLD'), false);
  const loginClaimed = await post('/api/auth/login', { kind: 'customer', account: '0955123456', password: 'verified-password' });
  assert.equal(loginClaimed.status, 200);

  // 5. Boss-verified linkCustomerHistory merges legacy no-password record (C_WALKIN_MERGE) into existing login account (C_LEGACY)
  const merged = await post('/api/admin/link-customer-history', {
    targetCustomerId: 'C_LEGACY',
    legacyCustomerId: 'C_WALKIN_MERGE',
    bookingIds: ['B_OLD_MERGE'],
    recoveryCode: TEST_ADMIN_CODE
  }, loginBoss.sessionToken);
  assert.equal(merged.status, 200);
  const mergedBody = await merged.json();
  assert.equal(mergedBody.mergedLegacyCustomerId, 'C_WALKIN_MERGE');
  assert.equal(mergedBody.linkedPhone, '0966123456');
  assert.equal(f.db.records.has('customers/C_WALKIN_MERGE'), false, 'merged legacy shell removed');
  assert.equal(f.db.records.get('customers/C_LEGACY').phone, '0966123456');
  assert.equal(f.db.records.get('bookings/B_OLD_MERGE').custId, 'C_LEGACY');
});

test('Staff scheduling conflicts, overnight availability, and in-store punch-in/add-time/checkout regression', async () => {
  const f = buildFixture({
    deliveryMode: 'dry_run',
    allowLegacyActorPassword: false,
    seed: {
      'customers/CA': {
        id: 'CA',
        name: '王小明',
        phone: '0911111111',
        pw: CUST_A.password,
        isMember: true,
        coupons: [{ id: 'CP_TEST', code: 'YUANQI100', name: '折抵100', type: 'fixed', value: 100, minSpend: 100, status: 'available', used: false }]
      }
    }
  });
  const loginA = await f.accountSupport.login({ kind: 'customer', account: '0911111111', password: CUST_A.password });
  const loginB = await f.accountSupport.login({ kind: 'customer', account: '0922222222', password: CUST_B.password });
  const loginMgr = await f.accountSupport.login({ kind: 'employee', account: MANAGER.id, password: MANAGER.password });
  const loginStaff = await f.accountSupport.login({ kind: 'employee', account: STAFF.id, password: STAFF.password });
  const reqOf = token => ({ headers: { authorization: `Bearer ${token}` } });

  // Customer A books T043 on bed 1 at 10:00 with coupon
  await f.bookingWrite.createCustomerBooking({
    booking: { id: 'B_SCHED_1', dateKey: '2026-12-08', time: '10:00', bed: 1, therapistId: 'T043', couponId: 'CP_TEST', items: [FOOT_ITEM] }
  }, reqOf(loginA.sessionToken));
  assert.equal(f.db.records.get('customers/CA').coupons[0].status, 'reserved');

  // Customer B cannot book same therapist T043 on bed 2 at overlapping 10:30
  await assert.rejects(
    f.bookingWrite.createCustomerBooking({
      booking: { id: 'B_SCHED_CONFLICT', dateKey: '2026-12-08', time: '10:30', bed: 2, therapistId: 'T043', items: [FOOT_ITEM] }
    }, reqOf(loginB.sessionToken)),
    err => err.code === 'therapist-conflict'
  );

  // Customer B CAN book consecutive 11:00 with T043 on bed 2
  await f.bookingWrite.createCustomerBooking({
    booking: { id: 'B_SCHED_2', dateKey: '2026-12-08', time: '11:00', bed: 2, therapistId: 'T043', items: [FOOT_ITEM] }
  }, reqOf(loginB.sessionToken));

  // Accept both for T043 (assigned to staff26)
  await f.bookingWrite.acceptBooking({ bookingId: 'B_SCHED_1', therapistId: 'T043' }, reqOf(loginMgr.sessionToken));
  await f.bookingWrite.acceptBooking({ bookingId: 'B_SCHED_2', therapistId: 'T043' }, reqOf(loginMgr.sessionToken));

  // Staff26 punches in B_SCHED_1 at 10:00 Taipei
  f.setNow(Date.parse('2026-12-08T02:00:00Z'));
  const started1 = await f.bookingWrite.startBooking({ bookingId: 'B_SCHED_1' }, reqOf(loginStaff.sessionToken));
  assert.equal(started1.booking.startTime, '10:00');

  // Concurrent second start for same therapist must be rejected until first checks out
  await assert.rejects(
    f.bookingWrite.startBooking({ bookingId: 'B_SCHED_2' }, reqOf(loginStaff.sessionToken)),
    err => err.code === 'therapist-conflict'
  );

  // Add time rejected if it overlaps B_SCHED_2 (10:00 + 60 + 15 = 11:15 > 11:00)
  await assert.rejects(
    f.bookingWrite.addTimeBooking({ bookingId: 'B_SCHED_1', mins: 15 }, reqOf(loginStaff.sessionToken)),
    err => err.code === 'therapist-conflict'
  );

  // Checkout B_SCHED_1 consumes coupon and frees T043 for B_SCHED_2
  f.setNow(Date.parse('2026-12-08T03:00:00Z'));
  const finished1 = await f.bookingWrite.finishBooking({ bookingId: 'B_SCHED_1' }, reqOf(loginStaff.sessionToken));
  assert.equal(finished1.booking.status, 'done');
  assert.equal(finished1.booking.finalPrice, 800);
  assert.equal(f.db.records.get('customers/CA').coupons[0].status, 'used');

  // Now staff26 can punch in B_SCHED_2
  const started2 = await f.bookingWrite.startBooking({ bookingId: 'B_SCHED_2' }, reqOf(loginStaff.sessionToken));
  assert.equal(started2.booking.startTime, '11:00');

  // Overnight spillover: active service started 23:30 on 2026-12-08 appears in 2026-12-09 availability staffSlots
  f.db.records.set('bookings/B_NIGHT', {
    id: 'B_NIGHT', status: 'accepted', dateKey: '2026-12-08', time: '23:30',
    startTime: '23:30', startTimestamp: Date.parse('2026-12-08T23:30:00+08:00'),
    durationMinutes: 60, therapistId: 'T026', bed: 3
  });
  const nextDayAvail = await f.bookingWrite.getAvailability({ dateKey: '2026-12-09' }, reqOf(loginA.sessionToken));
  assert.ok(nextDayAvail.staffSlots.some(s => s.therapistId === 'T026'), 'overnight service blocks next day early slot');
});

test('integrated booking API preserves 22:00 intake, rejects 22:01, and reads published prices', async () => {
  const f = buildFixture({seed: {'servicePrices/current': {revision:1, overrides:{7:[{l:'90分',p:1300}]}}}});
  const item = {...FOOT_ITEM, price:1300, durationMinutes:90, durationLabel:'90分'};
  const result = await f.bookingWrite.createCustomerBooking({actor:CUST_A, booking:{id:'LATE',dateKey:'2026-12-08',time:'22:00',bed:1,therapistId:'T043',items:[item]}});
  assert.equal(result.booking.price,1300);
  assert.equal(result.booking.durationMinutes,90);
  await assert.rejects(f.bookingWrite.createCustomerBooking({actor:CUST_B,booking:{id:'TOO_LATE',dateKey:'2026-12-08',time:'22:01',bed:2,items:[item]}}), error=>error.code==='OUTSIDE_BUSINESS_HOURS');
  await assert.rejects(f.bookingWrite.createCustomerBooking({actor:CUST_B,booking:{id:'OLD_PRICE',dateKey:'2026-12-08',time:'20:00',bed:2,items:[FOOT_ITEM]}}), error=>error.code==='SERVICE_OPTION_INVALID');
  assert.equal(f.db.records.has('bookings/TOO_LATE'),false);
  assert.equal(f.db.records.has('bookings/OLD_PRICE'),false);
});

test('integrated booking API prevents cross-midnight bed conflicts while allowing boss overtime', async () => {
  const f=buildFixture();
  await f.bookingWrite.createManualBooking({actor:BOSS,booking:{id:'NIGHT_BOSS',name:'測試',dateKey:'2026-12-08',time:'23:30',bed:1,therapistId:'T043',items:[FOOT_ITEM]}});
  assert.equal(f.db.records.get('bookings/NIGHT_BOSS').flexibleHours,true);
  await assert.rejects(f.bookingWrite.createManualBooking({actor:BOSS,booking:{id:'NEXT_DAY',name:'測試',dateKey:'2026-12-09',time:'00:15',bed:1,therapistId:'T026',items:[FOOT_ITEM]}}),error=>error.code==='bed-conflict');
  assert.equal(f.db.records.has('bookings/NEXT_DAY'),false);
});

test('Firestore rules block client access to private auth, LINE, and final bookings/bedLocks/accounts; index.html removes store-wide bookings read/listen', () => {
  const privateCols = [
    'accountCredentials', 'authSessions',
    'lineBindings', 'lineUserIndex', 'lineLinkSessions',
    'lineLinkNonces', 'lineNotificationJobs', 'lineWebhookEvents', 'lineSettings'
  ];
  for (const filename of ['firestore.rules', 'firestore.rules.strict']) {
    const content = fs.readFileSync(path.join(__dirname, '..', filename), 'utf8');
    for (const col of privateCols) {
      assert.match(content, new RegExp(`match\\s+/${col}/\\{id\\}\\s*\\{[\\s\\S]*?allow\\s+read,\\s*write:\\s*if\\s+false;`), `${filename} protects ${col}`);
    }
    assert.match(content, /match\s+\/\{document=\*\*\}\s*\{[\s\S]*?allow\s+read,\s*write:\s*if\s+false;/, `${filename} default deny`);
  }
  const strictContent = fs.readFileSync(path.join(__dirname, '..', 'firestore.rules.strict'), 'utf8');
  assert.match(strictContent, /match\s+\/employees\/\{employeeId\}\s*\{\s*allow\s+read,\s*write:\s*if\s+false;\s*\}/);
  assert.match(strictContent, /match\s+\/customers\/\{id\}\s*\{\s*allow\s+read,\s*write:\s*if\s+false;\s*\}/);
  assert.match(strictContent, /match\s+\/bookings\/\{id\}\s*\{\s*allow\s+read,\s*write:\s*if\s+false;\s*\}/);
  assert.match(strictContent, /match\s+\/bedLocks\/\{id\}\s*\{\s*allow\s+read,\s*write:\s*if\s+false;\s*\}/);

  const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  assert.equal(indexHtml.includes("fbGetAll('bookings')"), false, 'index.html must not call fbGetAll(bookings)');
  assert.equal(indexHtml.includes("fbListen('bookings'"), false, 'index.html must not call fbListen(bookings)');
});


class ClockRateLimitStore {
  constructor(clock, windowMs) {
    this.clock = clock;
    this.windowMs = windowMs;
    this.hits = new Map();
    this.localKeys = true;
  }
  init(options) {
    if (options && options.windowMs) this.windowMs = options.windowMs;
  }
  increment(key) {
    const now = this.clock();
    let entry = this.hits.get(key);
    if (!entry || now >= entry.resetAtMs) {
      entry = { totalHits: 0, resetAtMs: now + this.windowMs };
      this.hits.set(key, entry);
    }
    entry.totalHits += 1;
    return { totalHits: entry.totalHits, resetTime: new Date(entry.resetAtMs) };
  }
  decrement(key) {
    const entry = this.hits.get(key);
    if (entry && entry.totalHits > 0) entry.totalHits -= 1;
  }
  resetKey(key) {
    this.hits.delete(key);
  }
}

test('Shared store Wi-Fi: 3 devices syncing continuously for 30 minutes still allow login, accept, start, finish, while preserving login brute-force protection', async t => {
  const f = buildFixture({ deliveryMode: 'dry_run', allowLegacyActorPassword: false });
  const stores = new Map();
  const limiters = createRateLimiters({
    storeFactory: (name, windowMs) => {
      const store = new ClockRateLimitStore(f.clock, windowMs);
      stores.set(name, store);
      return store;
    }
  });

  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ verify(req, res, buf) { req.rawBody = Buffer.from(buf); } }));
  installAccountSupportRoutes({
    app,
    service: f.accountSupport,
    loginLimiter: limiters.loginLimiter,
    readLimiter: limiters.sessionReadLimiter,
    adminLimiter: limiters.adminLimiter,
    recoveryLimiter: limiters.recoveryLimiter,
    registrationLimiter: limiters.registrationLimiter
  });
  installBookingWriteRoutes({
    app,
    service: f.bookingWrite,
    readLimiter: limiters.sessionReadLimiter,
    writeLimiter: limiters.bookingWriteLimiter
  });
  installLineRoutes({
    app,
    lineService: f.lineService,
    accountSupportService: f.accountSupport,
    db: f.db,
    readLimiter: limiters.sessionReadLimiter,
    customerLimiter: limiters.notificationLimiter,
    adminLimiter: limiters.adminLimiter,
    webhookLimiter: limiters.webhookLimiter
  });

  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = 'http://127.0.0.1:' + server.address().port;
  const SHARED_WIFI_IP = '203.0.113.10';
  const post = (p, body = {}, token = '') => fetch(url + p, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Forwarded-For': SHARED_WIFI_IP,
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    },
    body: JSON.stringify(body)
  });

  // 3 store devices log in behind the same Wi-Fi NAT IP
  const dev1Login = await (await post('/api/auth/login', { kind: 'employee', account: BOSS.id, password: BOSS.password })).json();
  const dev2Login = await (await post('/api/auth/login', { kind: 'employee', account: MANAGER.id, password: MANAGER.password })).json();
  const dev3Login = await (await post('/api/auth/login', { kind: 'employee', account: STAFF.id, password: STAFF.password })).json();
  assert.ok(dev1Login.sessionToken && dev2Login.sessionToken && dev3Login.sessionToken);

  // Customer creates a pending booking to be accepted & started after 30 minutes of continuous sync
  const custLogin = await (await post('/api/auth/login', { kind: 'customer', account: '0911111111', password: CUST_A.password })).json();
  const createRes = await post('/api/bookings/create', {
    booking: { id: 'B_WIFI_30M', dateKey: '2026-12-08', time: '14:00', bed: 1, therapistId: 'T043', items: [FOOT_ITEM] }
  }, custLogin.sessionToken);
  assert.equal(createRes.status, 200);

  // Simulate 30 full minutes of 3 devices syncing every 15 seconds (120 ticks x 3 devices = 360 scoped sync calls)
  // Device 1: pending tab (/api/bookings/staff-list)
  // Device 2: accepted tab (/api/bookings/staff-list)
  // Device 3: customers tab (/api/auth/directory scope=customers)
  let totalSyncRequests = 0;
  for (let tick = 0; tick < 120; tick++) {
    const [r1, r2, r3] = await Promise.all([
      post('/api/bookings/staff-list', {}, dev1Login.sessionToken),
      post('/api/bookings/staff-list', {}, dev2Login.sessionToken),
      post('/api/auth/directory', { scope: 'customers' }, dev3Login.sessionToken)
    ]);
    assert.equal(r1.status, 200, `device 1 tick ${tick} should succeed`);
    assert.equal(r2.status, 200, `device 2 tick ${tick} should succeed`);
    assert.equal(r3.status, 200, `device 3 tick ${tick} should succeed`);
    totalSyncRequests += 3;
    f.setNow(f.clock() + 15 * 1000);
  }
  assert.equal(totalSyncRequests, 360);
  assert.ok([...stores.get('sessionRead').hits.keys()].some(k => k.includes(SHARED_WIFI_IP)), 'all 3 devices shared the same Wi-Fi IP bucket');

  // After 30 minutes of continuous syncing on shared Wi-Fi:
  // 1) Staff can still log in cleanly
  const freshLoginResp = await post('/api/auth/login', { kind: 'employee', account: MANAGER.id, password: MANAGER.password });
  assert.equal(freshLoginResp.status, 200, 'login must still succeed after 30 minutes of 3-device sync');
  const freshMgr = await freshLoginResp.json();
  assert.ok(freshMgr.sessionToken);

  // 2) Manager can still accept the booking
  const acceptResp = await post('/api/bookings/accept', { bookingId: 'B_WIFI_30M', therapistId: 'T043' }, freshMgr.sessionToken);
  assert.equal(acceptResp.status, 200, 'accept must still succeed after 30 minutes of sync');

  // 3) Therapist can still punch-in (打單) and checkout (切單)
  const startResp = await post('/api/bookings/start', { bookingId: 'B_WIFI_30M' }, dev3Login.sessionToken);
  assert.equal(startResp.status, 200, 'start (打單) must still succeed after 30 minutes of sync');
  const finishResp = await post('/api/bookings/finish', { bookingId: 'B_WIFI_30M' }, dev3Login.sessionToken);
  assert.equal(finishResp.status, 200, 'finish (切單) must still succeed after 30 minutes of sync');

  // 4) Login brute-force protection stays enforced and isolated from logged-in reads & writes
  f.setNow(f.clock() + 16 * 60 * 1000); // fresh window
  for (let i = 0; i < RATE_LIMIT_CONFIGS.login.max; i++) {
    const attempt = await post('/api/auth/login', { kind: 'employee', account: MANAGER.id, password: 'wrong-password' });
    assert.equal(attempt.status, 401);
  }
  const blockedLogin = await post('/api/auth/login', { kind: 'employee', account: MANAGER.id, password: MANAGER.password });
  assert.equal(blockedLogin.status, 429, 'login brute-force attempts must still be rate-limited');

  // Even while loginLimiter is at 429, logged-in staff can still read bookings and accept/start new bookings
  const readWhileLoginBlocked = await post('/api/bookings/staff-list', {}, freshMgr.sessionToken);
  assert.equal(readWhileLoginBlocked.status, 200);
  const createWhileLoginBlocked = await post('/api/bookings/create', {
    booking: { id: 'B_WIFI_ISO', dateKey: '2026-12-08', time: '16:00', bed: 2, therapistId: 'T026', items: [BACK_ITEM] }
  }, custLogin.sessionToken);
  assert.equal(createWhileLoginBlocked.status, 200);
  const acceptWhileLoginBlocked = await post('/api/bookings/accept', { bookingId: 'B_WIFI_ISO', therapistId: 'T026' }, freshMgr.sessionToken);
  assert.equal(acceptWhileLoginBlocked.status, 200);
});

test('Frontend sync fetches only current-tab data, prevents overlapping rounds, and discards stale responses after logout or account switch', async () => {
  const lineUiSource = fs.readFileSync(path.join(__dirname, '..', 'line-ui.js'), 'utf8');

  function makeSyncEnv(fetchImpl) {
    let renderNavCalls = 0;
    let renderStaffCalls = 0;
    let renderMyCalls = 0;
    let logoutCalls = 0;
    let alertMessages = [];
    const scheduledTimeouts = [];
    const clearedTimeouts = [];

    const context = vm.createContext({
      LINE_CONFIG: { backendUrl: 'https://example.invalid' },
      cur: { type: 'emp', sessionToken: 'tok_emp_A', user: { id: 'boss', name: '郭老師', role: 'boss' } },
      staffTab: 'pending',
      bookings: [],
      customers: [],
      employees: [],
      bookState: { step: 1, date: null, calY: 2026, calM: 11 },
      document: { visibilityState: 'visible', getElementById: () => null },
      AbortController,
      Date,
      Set,
      Map,
      URLSearchParams,
      esc: s => String(s == null ? '' : s),
      migrateBookingInMemory: row => row,
      renderStaffNav: () => { renderNavCalls += 1; },
      renderStaffContent: () => { renderStaffCalls += 1; },
      renderMyBookings: () => { renderMyCalls += 1; },
      alert: msg => { alertMessages.push(msg); },
      logout: () => {
        logoutCalls += 1;
        context.bumpAuthSessionEpoch();
        context.cur = { type: null, user: null, sessionToken: '' };
        context.bookings = [];
        context.customers = [];
        context.employees = [];
      },
      setTimeout: (fn, ms) => {
        const handle = { id: scheduledTimeouts.length + 1, fn, ms, cleared: false };
        scheduledTimeouts.push(handle);
        return handle;
      },
      clearTimeout: handle => {
        if (handle) { handle.cleared = true; clearedTimeouts.push(handle.id); }
      },
      fetch: fetchImpl
    });
    vm.runInContext(lineUiSource, context);
    return {
      context,
      scheduledTimeouts,
      clearedTimeouts,
      counts: () => ({ renderNavCalls, renderStaffCalls, renderMyCalls, logoutCalls, alertMessages })
    };
  }

  // 1. Scoped sync per tab
  const requested = [];
  const env1 = makeSyncEnv(async (url, opts) => {
    const body = JSON.parse(opts.body || '{}');
    requested.push({ path: url.replace('https://example.invalid', ''), body, auth: opts.headers.Authorization });
    if (url.endsWith('/api/bookings/staff-list')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, bookings: [{ id: 'B1', status: 'new' }] }) };
    }
    if (url.endsWith('/api/auth/directory')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          scope: body.scope || 'all',
          self: { id: 'boss', name: '郭老師', role: 'boss' },
          ...(body.scope === 'customers' ? { customers: [{ id: 'CA', name: '王小明' }] } : {}),
          ...(body.scope === 'employees' ? { employees: [{ id: 'boss', name: '郭老師', role: 'boss' }] } : {})
        })
      };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  });

  // pending tab -> ONLY /api/bookings/staff-list
  env1.context.staffTab = 'pending';
  await env1.context.pollAuthenticatedDataOnce();
  assert.deepEqual(requested.map(r => r.path), ['/api/bookings/staff-list']);

  // customers tab -> booking alerts plus /api/auth/directory { scope: 'customers' }
  requested.length = 0;
  env1.context.staffTab = 'customers';
  await env1.context.pollAuthenticatedDataOnce();
  assert.deepEqual(requested.map(r => [r.path, r.body]), [['/api/bookings/staff-list', {}], ['/api/auth/directory', { scope: 'customers' }]]);

  // employees tab -> booking alerts plus /api/auth/directory { scope: 'employees' }
  requested.length = 0;
  env1.context.staffTab = 'employees';
  await env1.context.pollAuthenticatedDataOnce();
  assert.deepEqual(requested.map(r => [r.path, r.body]), [['/api/bookings/staff-list', {}], ['/api/auth/directory', { scope: 'employees' }]]);

  // Form tabs keep booking alerts active without repainting the form
  requested.length = 0;
  for (const idleTab of ['manual', 'schedule', 'holidays', 'coupons', 'linelog']) {
    env1.context.staffTab = idleTab;
    const res = await env1.context.pollAuthenticatedDataOnce();
    assert.equal(res.updated, 'emp_bookings');
  }
  assert.equal(requested.length, 5);

  // 2. Non-overlapping polling & serial setTimeout chaining
  let resolveRound1;
  let fetchCount = 0;
  const env2 = makeSyncEnv(() => {
    fetchCount += 1;
    return new Promise(resolve => {
      resolveRound1 = () => resolve({ ok: true, status: 200, json: async () => ({ ok: true, bookings: [{ id: 'B_R1' }] }) });
    });
  });

  env2.context.startAuthenticatedSyncLoop();
  assert.equal(env2.scheduledTimeouts.length, 1, 'schedules first timeout');
  const firstTimerPromise = env2.scheduledTimeouts[0].fn();
  assert.equal(fetchCount, 1);
  // While round 1 is still pending, next timer is NOT yet scheduled AND manual re-entry is skipped
  assert.equal(env2.scheduledTimeouts.length, 1, 'next round must NOT be scheduled before round 1 completes');
  const overlapRes = await env2.context.pollAuthenticatedDataOnce();
  assert.equal(overlapRes.skipped, 'in_flight');
  assert.equal(fetchCount, 1);

  resolveRound1();
  await firstTimerPromise;
  assert.equal(env2.scheduledTimeouts.length, 2, 'next timeout scheduled only after round 1 completed');

  // 3. Stale response discard after logout AND after account switch
  let resolveSlowStaffFetch;
  let signalAborted = false;
  const env3 = makeSyncEnv((url, opts) => new Promise(resolve => {
    if (opts && opts.signal) {
      opts.signal.addEventListener('abort', () => { signalAborted = true; });
    }
    resolveSlowStaffFetch = () => resolve({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, bookings: [{ id: 'B_SENSITIVE_OLD_STAFF', name: '其他客人機密' }] })
    });
  }));

  const slowRoundAfterLogout = env3.context.pollAuthenticatedDataOnce();
  env3.context.logout();
  assert.equal(signalAborted, true, 'logout aborts in-flight sync signal');
  resolveSlowStaffFetch();
  const logoutResult = await slowRoundAfterLogout;
  assert.equal(logoutResult.discarded, true);
  assert.deepEqual(env3.context.bookings, [], 'stale response must NOT repopulate bookings after logout');

  // Account switch: Staff A starts sync, switches to Customer B before Staff A's response returns
  let resolveSwitchFetch;
  const env4 = makeSyncEnv(() => new Promise(resolve => {
    resolveSwitchFetch = () => resolve({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, bookings: [{ id: 'B_LEAKED_FROM_STAFF_A', custId: 'CA' }] })
    });
  }));

  const staffRound = env4.context.pollAuthenticatedDataOnce();
  env4.context.bumpAuthSessionEpoch();
  env4.context.cur = { type: 'cust', sessionToken: 'tok_cust_B', user: { id: 'CB', name: '陳小華' } };
  env4.context.bookings = [{ id: 'B_ONLY_CUST_B', custId: 'CB' }];

  resolveSwitchFetch();
  const switchResult = await staffRound;
  assert.equal(switchResult.discarded, true);
  assert.deepEqual(env4.context.bookings.map(b => b.id), ['B_ONLY_CUST_B'], 'account switch discards stale response from prior account');

  // Stale 401 from old account must NOT log out the newly switched account
  let resolveStale401;
  const env5 = makeSyncEnv(() => new Promise(resolve => {
    resolveStale401 = () => resolve({
      ok: false,
      status: 401,
      json: async () => ({ error: '舊憑證失效' })
    });
  }));
  const stale401Round = env5.context.pollAuthenticatedDataOnce();
  env5.context.bumpAuthSessionEpoch();
  env5.context.cur = { type: 'emp', sessionToken: 'tok_emp_B', user: { id: 'manager', name: '櫃檯管理', role: 'manager' } };
  resolveStale401();
  const stale401Res = await stale401Round;
  assert.equal(stale401Res.discarded, true);
  assert.equal(env5.counts().logoutCalls, 0, 'stale 401 must not log out the new active account');
  assert.equal(env5.context.cur.user.id, 'manager');
});


test('Zero reminder lead disables scheduled reminders while immediate booking notices still deliver', async () => {
  const f = buildFixture({ deliveryMode: 'live', reminderLeadMinutes: 0 });
  await bindUser(f, { customer: CUST_A, lineUserId: 'U_LINE_A' });
  const status = await f.lineService.getBindingStatus({customerId: CUST_A.id, password: CUST_A.password});
  assert.equal(status.reminderAvailable, false);
  await f.bookingWrite.createCustomerBooking({actor: CUST_A, booking: {id:'B_NO_REMINDER',dateKey:'2026-12-08',time:'15:00',bed:1,items:[FOOT_ITEM]}});
  await f.lineService.processDueJobs();
  await f.bookingWrite.acceptBooking({actor:MANAGER,bookingId:'B_NO_REMINDER',therapistId:'none'});
  await f.lineService.processDueJobs();
  const jobs = [...f.db.records.values()].filter(j=>j && j.bookingId==='B_NO_REMINDER' && j.recipientRole==='customer');
  assert.equal(jobs.filter(j=>j.eventType==='booking_reminder').length,0);
  assert.equal(jobs.filter(j=>j.eventType==='booking_created' && j.status==='accepted_by_line').length,1);
  assert.equal(jobs.filter(j=>j.eventType==='booking_confirmed' && j.status==='accepted_by_line').length,1);
  f.setNow(Date.parse('2026-12-08T07:00:00Z'));
  const result = await f.lineService.processDueJobs();
  assert.equal(result.processed,0);
});

test('Staff alerts detect new online/manual bookings on form tabs without resets, repeats, or historical alerts', async () => {
  let rows = [{id:'OLD',status:'new'}];
  const notices=[];
  let renders=0;
  const context=vm.createContext({
    LINE_CONFIG:{backendUrl:'https://example.invalid'},
    cur:{type:'emp',sessionToken:'staff-token',user:{id:'boss',role:'boss'}},
    staffTab:'manual',bookings:rows,document:{visibilityState:'visible',getElementById:()=>null},
    AbortController,URLSearchParams,Date,Set,Map,
    fetch:async()=>({ok:true,status:200,json:async()=>({bookings:rows})}),
    migrateBookingInMemory:b=>b,renderStaffNav:()=>{},renderStaffContent:()=>{renders++;},
    toast:(message,type,title)=>notices.push({message,title}),
    setTimeout:()=>1,clearTimeout:()=>{}
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname,'..','line-ui.js'),'utf8'),context);
  context.startAuthenticatedSyncLoop();
  await context.pollAuthenticatedDataOnce();
  assert.equal(notices.length,0,'initial existing bookings are not new alerts');
  rows=[...rows,{id:'ONLINE',status:'new',name:'測試客',dateKey:'2026-12-09',time:'15:00',svc:'測試服務'},
    {id:'MANUAL',status:'accepted',bookingSource:'manual',name:'手動測試客'}];
  await context.pollAuthenticatedDataOnce();
  assert.equal(notices.length,2);
  assert.equal(notices[1].title,'手動新增預約');
  assert.match(notices[0].message,/待店家確認/);
  assert.equal(renders,0,'polling must not repaint the manual form');
  await context.pollAuthenticatedDataOnce();
  assert.equal(notices.length,2,'repeated poll must not repeat alerts');
  context.rememberStaffBookingNotification({id:'OWN'});
  rows.push({id:'OWN',status:'accepted',bookingSource:'manual'});
  await context.pollAuthenticatedDataOnce();
  assert.equal(notices.length,2,'the saving device already showed a success toast');
  context.document.visibilityState='hidden';
  rows.push({id:'HIDDEN',status:'new'});
  await context.pollAuthenticatedDataOnce();
  assert.equal(notices.length,2);
  context.document.visibilityState='visible';
  await context.pollAuthenticatedDataOnce();
  assert.equal(notices.length,3,'new bookings surface when returning to the page');
  context.bumpAuthSessionEpoch();
  context.startAuthenticatedSyncLoop();
  await context.pollAuthenticatedDataOnce();
  assert.equal(notices.length,3,'re-login does not replay old bookings');
});

function memberActions(message) {
  const out = [];
  JSON.stringify(message, (k, v) => {
    if (k === 'action') out.push(v);
    return v;
  });
  return out;
}

async function memberEvent(f, input, extra = {}) {
  const msg = typeof input === 'string' ? { type: 'message', message: { type: 'text', text: input } } : input;
  const event = { webhookEventId: crypto.randomUUID(), replyToken: 'test_reply',
    source: { type: 'user', userId: 'U_LINE_A' }, ...msg, ...extra };
  const { raw, signature, body } = signBody({ events: [event] });
  const count = f.fakeLine.sentReplies.length;
  await f.lineService.handleWebhook({ rawBody: raw, signature, body });
  return f.fakeLine.sentReplies[count]?.messages[0];
}

test('Private welcome, menu, postback, deduplication, renewal and consent keep binding personal', async () => {
  const f = buildFixture();
  const welcome = await memberEvent(f, { type: 'follow' });
  assert.equal(welcome.type, 'flex');
  assert.match(welcome.altText, /歡迎加入/);
  assert.doesNotMatch(JSON.stringify(welcome), /lineBind=|U_LINE_A/);
  const keys = memberActions(welcome);
  const bind = keys.find(a => a.label === '綁定會員');
  assert.deepEqual(bind, {type:'postback', label:'綁定會員', data:'yqt:v1:bind'});
  assert.equal(keys.find(a => a.label === '我的預約').uri, 'https://ayzz0309.github.io/yuanqitang-backend/?view=my-bookings');
  const event = { type: 'postback', postback: { data: bind.data }, webhookEventId: 'bind_once' };
  const first = await memberEvent(f, event);
  const getId = msg => new URL(memberActions(msg)[0].uri).searchParams.get('lineBind');
  const handoffId = getId(first);
  assert.ok(handoffId);
  assert.doesNotMatch(first.altText, /lineBind|U_LINE_A/);
  assert.equal(await memberEvent(f, event), undefined);
  const renewal = memberActions(first).find(a => a.label === '重新取得連結');
  const renewed = await memberEvent(f, { type:'postback', postback:{data: renewal.data} });
  assert.notEqual(getId(renewed), handoffId);
  assert.equal(f.db.records.has('lineBindings/CA'), false);
  await assert.rejects(f.lineService.prepareAccountLink({ handoffId, confirmConsent: false }), {code: 'CONSENT_REQUIRED'});
  assert.equal(f.fakeLine.sentPushes.length, 0);
});

test('Bound customers can check status and return without exposing identity or issuing extra sessions', async () => {
  const f = buildFixture();
  await bindUser(f, {customer: CUST_A, lineUserId: 'U_LINE_A'});
  assert.match(f.fakeLine.sentReplies.at(-1).messages[0].altText, /已完成會員綁定/);
  const count = () => [...f.db.records.keys()].filter(k => k.startsWith('lineLinkSessions/')).length;
  const before = count();
  for (const input of ['選單', '綁定會員', '查詢綁定', {type:'follow'}]) {
    const card = await memberEvent(f, input);
    assert.match(JSON.stringify(card), /已綁定/);
    assert.doesNotMatch(JSON.stringify(card), /lineBind=|U_LINE_A|王小明|0911111111/);
  }
  assert.equal(count(), before);
  const other = await memberEvent(f, '綁定狀態', { source:{type:'user', userId:'U_LINE_B'} });
  assert.match(other.altText, /尚未綁定/);
});

test('Menu ignores groups, rooms, ordinary chat, unknown actions, standby and missing reply tokens', async () => {
  const f = buildFixture();
  for (const extra of [{source:{type:'group', groupId:'G', userId:'U'}}, {source:{type:'room', userId:'U'}},
    {mode:'standby'}, {replyToken:null}, {source:{type:'user'}}]) {
    assert.equal(await memberEvent(f, '綁定會員', extra), undefined);
    assert.equal(await memberEvent(f, {type:'postback', postback:{data:'yqt:v1:bind'}}, extra), undefined);
  }
  assert.equal(await memberEvent(f, '方便幫我改期嗎？'), undefined);
  assert.equal(await memberEvent(f, {type:'postback', postback:{data:'yqt:v1:bind:other'} }), undefined);
  assert.equal([...f.db.records.keys()].some(k => k.startsWith('lineLinkSessions/')), false);
  assert.equal(f.fakeLine.sentReplies.length, 0);
});

test('Published prices are read on demand, complete, bounded and never replaced by stale defaults on error', async () => {
  const f = buildFixture();
  const ref = f.db.collection('servicePrices').doc('current');
  await ref.set({revision:1, overrides:{1:[{l:'60分',p:1234}]}});
  const card = await memberEvent(f, '價目表');
  const json = JSON.stringify(card);
  assert.equal(card.contents.type, 'carousel');
  assert.match(json, /1,234 元/);
  for (const service of require('../service-catalog')) assert.ok(json.includes(service.name));
  assert.ok(Buffer.byteLength(json) < 50000);
  assert.ok(card.contents.contents.every(b => Buffer.byteLength(JSON.stringify(b)) < 30000));
  await ref.set({revision:-1, overrides:{}});
  const error = await memberEvent(f, { type:'postback', postback:{data:'yqt:v1:prices'} });
  assert.match(error.altText, /暫時無法使用/);
  assert.doesNotMatch(JSON.stringify(error), /1,234|CATALOG_INVALID|全背/);
});

test('Booking, map, phone and cancellation actions only navigate and never edit a reservation', async () => {
  const f = buildFixture({seed:{'bookings/test': {status:'confirmed'}}});
  const cancel = await memberEvent(f, '取消預約');
  assert.match(cancel.altText, /不會更動/);
  assert.match(memberActions(cancel)[0].uri, /view=my-bookings/);
  assert.equal(f.db.records.get('bookings/test').status, 'confirmed');
  const store = memberActions(await memberEvent(f, '門市資訊'));
  assert.ok(store.some(a => a.uri?.startsWith('tel:')));
  assert.ok(store.some(a => a.uri?.startsWith('https://www.google.com/maps/')));
  assert.equal(memberActions(await memberEvent(f, '預約'))[0].uri, 'https://ayzz0309.github.io/yuanqitang-backend/');
  assert.deepEqual(memberActions(await memberEvent(f, ' MENU ')), memberActions(await memberEvent(f, '選單')));
});

test('Concurrent delivery of one signed binding event produces only one handoff', async () => {
  const f = buildFixture();
  const event = { webhookEventId:'same_click', type:'postback', postback:{data:'yqt:v1:bind'} };
  await Promise.all([memberEvent(f, event), memberEvent(f, event)]);
  assert.equal(f.fakeLine.sentReplies.length, 1);
  assert.equal([...f.db.records.keys()].filter(k => k.startsWith('lineLinkSessions/')).length, 1);
});

test('If LINE rejects a card field, only a private fallback is attempted with the same handoff', async () => {
  const f = buildFixture();
  const capture = f.fakeLine.replyMessage;
  let original;
  f.fakeLine.replyMessage = async (token, messages) => {
    if (messages[0].type === 'flex') {
      original = memberActions(messages[0])[0].uri;
      throw Object.assign(new Error('bad flex'), {response:{status:400,data:{details:[{property:'messages[0]'}]}}});
    }
    return capture(token, messages);
  };
  const result = await memberEvent(f, '綁定會員');
  assert.equal(result.type, 'text');
  assert.ok(original && result.text.endsWith(original));
  assert.equal(f.fakeLine.sentReplies.length, 1);
});

test('Customer must explicitly confirm consent and can close the modal without binding', async () => {
  const modal = {classList:{add(){},remove(){}}};
  const body = {};
  const nodes = {'line-bind-modal':modal, 'line-bind-modal-body':body,
    'line-bind-consent': {checked:false}, 'line-bind-err': {classList:{remove(){}}}};
  const ctx = vm.createContext({window:{location:{search:'?lineBind=fake'}}, URLSearchParams,
    cur:{type:'cust',user:{id:'CA',name:'Test'}}, esc:String,
    document:{getElementById: id => nodes[id]}});
  vm.runInContext(fs.readFileSync(path.join(__dirname,'..','line-ui.js'),'utf8'),ctx);
  ctx.openLineBindConfirmModal();
  assert.match(body.innerHTML, /id="line-bind-consent">/);
  await ctx.confirmLineAccountLink();
  assert.match(nodes['line-bind-err'].textContent, /請先勾選/);
  ctx.closeLineBindModal();
  assert.equal(vm.runInContext('pendingLineBindHandoff',ctx), null);
});

test('A failed reply releases the menu claim so a later redelivery can retry', async () => {
  const f = buildFixture();
  const send = f.fakeLine.replyMessage;
  const event = { webhookEventId: 'retry_menu', type:'postback', postback:{data:'yqt:v1:menu'} };
  f.fakeLine.replyMessage = async () => { throw new Error('reply failed'); };
  await assert.rejects(memberEvent(f,event), /reply failed/);
  f.fakeLine.replyMessage = send;
  assert.equal((await memberEvent(f,event)).type, 'flex');
  assert.equal(await memberEvent(f,event), undefined);
  assert.equal(f.fakeLine.sentReplies.length, 1);
});

test('Conversational FAQ routes all published topics and price groups, with human and privacy exceptions', () => {
  const { command } = require('../line-member-menu');
  const { topics, groups } = require('../line-member-faq');
  const ask = text => command({type:'message', source:{type:'user',userId:'U'},replyToken:'t',message:{type:'text', text}});
  const cases = {
    human:['我想找真人客服','我要客訴，預約有問題','有人在嗎？'],
    suitability:['孕婦可以做腳底按摩嗎','我受傷了，能預約嗎'],
    late:['我會遲到五分鐘'], group:['兩位可以一起預約嗎','今晚六點兩位有空位嗎'],
    vacancy:['晚上十點還能約嗎','今天還有位置嗎','現在有空嗎？','可以約明天下午嗎','想約晚上8點','現在還有空嗎'],
    hours:['你好，請問最晚幾點可以預約？','幾點打烊','最晚幾點能預約'],
    opening:['請問今天有營業嗎？','禮拜日有開嗎'], reminder:['會有到店提醒嗎'],
    walkin:['能直接過去嗎','現場要等多久'], therapist:['可以指定師傅嗎','有女師傅嗎'],
    multiple:['可以一次選兩個項目嗎','可以加鐘嗎'], book:['怎麼預約呢','我想預約'],
    pending:['預約有成功嗎？','一直等待確認','預約後要等多久'],
    cancel:['我要取消預約','如果預約要取消怎麼辦'], change:['請問怎麼改期','如果我想改期怎麼辦'],
    register:['請問如何註冊','第一次預約要怎麼辦'],legacy:['舊會員還沒有手機怎麼登入'],
    password:['我忘記密碼了'],login:['我登不進去','會員無法登入'],
    bind:['LINE 要怎麼綁？','請問如何綁定會員'],optional:['一定要綁定嗎','不綁可以預約嗎'],
    expired:['連結過期了','綁定連結打不開'],unbind:['要怎麼解除綁定','綁錯帳號'],
    notices:['預約了但沒收到通知'],preferences:['可以關掉提醒嗎'],
    coupon:['優惠券怎麼用','我有活動碼'],couponBack:['取消預約後優惠券會退回嗎'],
    promotion:['早鳥優惠還有嗎'],parking:['附近有停車場嗎'],payment:['能用 LINE Pay 嗎','可以刷卡嗎']
  };
  assert.deepEqual(Object.keys(cases).sort(),Object.keys(topics).sort());
  for (const [key, inputs] of Object.entries(cases)) for (const text of inputs) assert.equal(ask(text),'faq_'+key,text);
  const serviceNames = {foot:'腳底按摩', oil:'全身油推', back:'全背', hands:'徒手', blade:'筋膜刀', bowl:'頌缽',
    sound:'頌缽音波',ear:'採耳',candle:'耳燭',belly:'腹燭',half:'半身',scrape:'拔罐',head:'頭眼臉',big:'大腳缽',local:'局部',body:'全身'};
  assert.deepEqual(Object.keys(serviceNames).sort(),Object.keys(groups).sort());
  for (const [key,name] of Object.entries(serviceNames)) {
    for (const text of ['請問'+name+'多少錢？',name+'有做多久',name+'的價格呢']) assert.equal(ask(text),'price_'+key,text);
  }
  for (const text of ['謝謝','我到囉','昨天服務很好','麻煩幫我改時間','我的地址是這裡','你太晚回我了','方便幫我改期嗎？','請幫我預約','我的密碼1234567','https://example.com/地址','今天還好嗎']) assert.equal(ask(text),undefined,text);
  assert.equal(ask('您好，請問你們在哪裡？'),'store');
  assert.equal(ask('你好！！'),'menu');
  assert.equal(ask('LINE 綁定成功了嗎？'),'status');
  assert.equal(ask('各種服務有哪些'),'prices');
});

test('FAQ cards and drill-down buttons use known actions, no customer lookup, no handoff, and no unsolicited push', async () => {
  const f = buildFixture();
  const menu = await memberEvent(f,'選單');
  const postback = action => memberEvent(f, {type:'postback', postback:{data:action.data}});
  const faq = await postback(memberActions(menu).find(a => a.label==='常見問題'));
  assert.equal(faq.contents.type, 'carousel');
  const actions = memberActions(faq).filter(a => a.data.startsWith('yqt:v1:faq_'));
  assert.equal(actions.length,18);
  for (const a of actions) assert.equal((await postback(a)).type, 'flex');
  assert.equal(await postback({data:'yqt:v1:faq_constructor'}),undefined);
  assert.equal(await memberEvent(f,'今天有空位嗎？',{source:{type:'group',groupId:'G'}}),undefined);
  const availability = await memberEvent(f,'今天有位置嗎？');
  assert.match(availability.altText,/空位要由店員確認/);
  assert.doesNotMatch(availability.altText,/目前有空|預約成功/);
  assert.equal([...f.db.records.keys()].some(k => k.startsWith('lineLinkSessions/')), false);
  assert.equal(f.fakeLine.sentPushes.length,0);
});

test('Natural price questions filter the live catalog and fail closed on bad records', async () => {
  const f = buildFixture();
  const ref = f.db.collection('servicePrices').doc('current');
  await ref.set({revision:1,overrides:{7:[{l:'40分',p:1234}]}});
  const msg = JSON.stringify(await memberEvent(f,'你好，想問腳底按摩四十分鐘多少錢？'));
  assert.match(msg,/腳底按摩/);
  assert.match(msg,/1,234 元/);
  assert.doesNotMatch(msg,/全背油推/);
  await ref.set({revision:0});
  const bad = await memberEvent(f,'腳底按摩怎麼收費？');
  assert.match(bad.altText,/價目表暫時無法使用/);
  assert.doesNotMatch(JSON.stringify(bad),/1234|CATALOG_INVALID/);
});

test('Testing, introductions and natural prompts provide working options without sending an unsolicited push', async () => {
  const f = buildFixture();
  for (const input of ['測試', '測試一下！', '測試123', '你好 測試', 'ＴＥＳＴ', 'test 123', '試試看']) {
    const card = await memberEvent(f,input);
    assert.match(card.altText,/有收到/);
    assert.match(card.altText,/自動小幫手/);
    const actions = memberActions(card);
    assert.ok(actions.some(a=>a.label==='詢問空位' && a.data==='yqt:v1:faq_vacancy'));
    assert.ok(actions.some(a=>a.label==='致電門市' && a.uri.startsWith('tel:')));
    assert.ok(actions.some(a=>a.label==='綁定會員' && a.data==='yqt:v1:bind'));
  }
  for (const input of ['在嗎？','請問一下','有人嗎','你會什麼','你是機器人嗎','你好 你能做什麼']) {
    assert.match((await memberEvent(f,input)).altText,/自動小幫手/);
  }
  assert.equal((await memberEvent(f,'我想問價格')).contents.type,'carousel');
  assert.equal(f.fakeLine.sentPushes.length,0);
  assert.equal([...f.db.records.keys()].some(k=>k.startsWith('lineLinkSessions/')), false);
});

test('Specific availability and walk-in questions require staff confirmation without booking or disclosing slots', async () => {
  const f = buildFixture();
  for (const input of ['今天還有位置','今天還有位置嗎？','今天晚上7點有位嗎','現在可以過去嗎','今天可以約嗎','下午三點還有空嗎','今晚10點能約嗎','明天兩位可以一起嗎','現在有師傅嗎','我想查空位','請問還能預約嗎','詢問空位','師傅今天有上班嗎',{type:'postback',postback:{data:'yqt:v1:faq_vacancy'}}]) {
    const card = await memberEvent(f,input);
    assert.match(card.altText,/店員確認/,String(input));
    assert.match(memberActions(card)[0].uri,/^tel:/);
    assert.doesNotMatch(card.altText,/預約成功|目前有空|已保留|已轉交|沒位置|已額滿/);
  }
  assert.match((await memberEvent(f, '最晚可以幾點預約')).altText,/10:00/);
  assert.equal(await memberEvent(f,'今天晚上7點，2位，腳底按摩60分鐘'),undefined);
  assert.equal([...f.db.records.keys()].some(k=>k.startsWith('bookings/')),false);
});

test('Ambiguous requests offer choices then leave room for staff, separately by chat and with expiry', async () => {
  const f=buildFixture();
  const other={source:{type:'user',userId:'U_LINE_B'}};
  const first=await memberEvent(f,'請問可以帶小狗嗎？');
  assert.match(first.altText,/還不太確定/);
  assert.doesNotMatch(JSON.stringify(first),/小狗|U_LINE/);
  assert.match((await memberEvent(f,'不是這個意思')).altText,/店員幫忙確認/);
  assert.equal(await memberEvent(f,'那能帶寵物嗎？'),undefined);
  assert.match((await memberEvent(f,'有包廂嗎',other)).altText,/還不太確定/);
  assert.match((await memberEvent(f,'今天還有位置嗎')).altText,/店員確認/);
  assert.match((await memberEvent(f,'能帶外食嗎')).altText,/還不太確定/);
  f.setNow(f.clock()+301000);
  assert.match((await memberEvent(f,'請問有淋浴間嗎？')).altText,/還不太確定/);
  assert.match((await memberEvent(f,'想找真人')).altText,/直接在這裡留下問題/);
  assert.equal(await memberEvent(f,'可以帶寵物嗎？'),undefined);
  assert.equal((await memberEvent(f,'價目表')).contents.type,'carousel');
  assert.doesNotMatch(JSON.stringify([...f.db.records.values()]),/小狗|寵物|淋浴間/);
});

test('New prompts ignore private details, groups and ordinary handoff conversation', async () => {
  const f=buildFixture();
  for(const input of ['謝謝！','我到了','我在門口','好喔','請問 0912-345-678 能查嗎？','我的密碼是什麼？','請問我的帳號是什麼？','方便幫我改期嗎？']) {
    assert.equal(await memberEvent(f,input),undefined,input);
  }
  for(const input of ['測試','有包廂嗎？','今天還有位置嗎？']) {
    assert.equal(await memberEvent(f,input,{source:{type:'group',groupId:'G',userId:'U'}}),undefined);
    assert.equal(await memberEvent(f,input,{mode:'standby'}),undefined);
  }
});
