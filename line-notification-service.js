'use strict';

const crypto = require('node:crypto');
const axios = require('axios');
const { command, createMemberMenu } = require('./line-member-menu');
const { groups: priceGroups } = require('./line-member-faq');
const { readCatalog } = require('./service-prices-api');
const C = require('./booking-correction');
const { createAuthSessionService } = require('./auth-session-service');

const TAIPEI_OFFSET_MS = 8 * 60 * 60 * 1000;
const WEEKDAYS_ZH = ['日', '一', '二', '三', '四', '五', '六'];
const DEFAULT_EVENTS = Object.freeze({
  booking_created: true,
  booking_confirmed: true,
  booking_rescheduled: true,
  booking_cancelled: true,
  booking_declined: true,
  booking_reminder: true,
  staff_notifications: true
});
const VALID_DELIVERY_MODES = new Set(['dry_run', 'allowlist', 'live']);
const MODE_RANK = Object.freeze({ dry_run: 0, allowlist: 1, live: 2 });
const DEFAULT_LEASE_MS = 120 * 1000;
const DEFAULT_LINK_TTL_MS = 10 * 60 * 1000;
const DEFAULT_NONCE_TTL_MS = 10 * 60 * 1000;
const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_REMINDER_LEAD_MINUTES = 120;
const DEFAULT_STORE_PHONE = '0987-450-468';

function fail(status, code, message) {
  return Object.assign(new Error(code), { status, code, publicMessage: message });
}

function safeEqual(left, right) {
  const a = Buffer.from(String(left || ''), 'utf8');
  const b = Buffer.from(String(right || ''), 'utf8');
  return b.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value || ''), 'utf8').digest('hex');
}

function cleanId(value, maxLength = 100) {
  const text = String(value || '').trim();
  return text && text.length <= maxLength && /^[A-Za-z0-9_-]+$/.test(text) ? text : '';
}

function cleanText(value, maxLength = 300) {
  return String(value == null ? '' : value).replace(/[<>\u0000-\u001f\u007f]/g, '').trim().slice(0, maxLength);
}

function parseTaipeiDateTimeMs(dateKey, timeStr) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateKey || ''))) return NaN;
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(String(timeStr || ''));
  if (!match) return NaN;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  const second = Number(match[3] || 0);
  if (hour > 23 || minute > 59 || second > 59) return NaN;
  const [y, m, d] = String(dateKey).split('-').map(Number);
  const utcCheck = new Date(Date.UTC(y, m - 1, d));
  if (utcCheck.getUTCFullYear() !== y || utcCheck.getUTCMonth() !== m - 1 || utcCheck.getUTCDate() !== d) return NaN;
  return Date.UTC(y, m - 1, d, hour, minute, second) - TAIPEI_OFFSET_MS;
}

function formatTaipeiDateTime(dateKey, timeStr) {
  const ms = parseTaipeiDateTimeMs(dateKey, timeStr);
  if (!Number.isFinite(ms)) return `${cleanText(dateKey, 20)} ${cleanText(timeStr, 10)}`.trim();
  const local = new Date(ms + TAIPEI_OFFSET_MS);
  const month = String(local.getUTCMonth() + 1).padStart(2, '0');
  const day = String(local.getUTCDate()).padStart(2, '0');
  const wd = WEEKDAYS_ZH[local.getUTCDay()];
  const hh = String(local.getUTCHours()).padStart(2, '0');
  const mm = String(local.getUTCMinutes()).padStart(2, '0');
  return `${month}/${day}（${wd}）${hh}:${mm}`;
}

function formatServiceSummary(booking) {
  if (!booking) return '預約服務';
  if (Array.isArray(booking.items) && booking.items.length > 0) {
    return booking.items.map(item => {
      const name = cleanText(item.name || '服務', 80);
      const mins = Number(item.durationMinutes) || C.duration(item.durationLabel, 60);
      return `${name} ${mins} 分鐘`;
    }).join('＋');
  }
  const name = cleanText(booking.svc || '服務', 160);
  const mins = C.bookingMinutes(booking);
  return `${name} ${mins} 分鐘`;
}

function bookingDateKeyOf(booking) {
  return C.dateKey(booking || {});
}

function bookingBusinessVersion(booking) {
  const explicit = Number(booking && booking.notificationVersion);
  if (Number.isInteger(explicit) && explicit > 0) return explicit;
  const corr = Number(booking && booking.correctionRevision) || 0;
  return corr + 1;
}

function normalizeUrl(url) {
  const clean = String(url || '').trim();
  if (!clean) return 'https://ayzz0309.github.io/yuanqitang-backend/';
  return clean.endsWith('/') ? clean : `${clean}/`;
}

function myBookingsUrl(publicAppUrl) {
  return `${normalizeUrl(publicAppUrl)}?view=my-bookings`;
}

function maskCustomerNameForStaff(name) {
  const text = cleanText(name, 40);
  return text || '客人';
}

function sanitizeJobKey(raw) {
  const safe = String(raw || '').replace(/[^A-Za-z0-9_.-]/g, '_');
  if (safe.length <= 120) return safe;
  return `${safe.slice(0, 70)}_${sha256Hex(safe).slice(0, 32)}`;
}

function parseList(value) {
  if (Array.isArray(value)) {
    return [...new Set(value.map(v => String(v || '').trim()).filter(Boolean))];
  }
  return [...new Set(String(value || '').split(',').map(v => v.trim()).filter(Boolean))];
}

function backoffDelayMs(attempt) {
  const step = Math.max(1, Number(attempt) || 1);
  return Math.min(30 * 60 * 1000, Math.pow(2, step - 1) * 60 * 1000);
}

function createLineHttpClient({ channelAccessToken, httpClient = axios }) {
  function authHeaders(extra = {}) {
    return {
      Authorization: `Bearer ${channelAccessToken}`,
      'Content-Type': 'application/json',
      ...extra
    };
  }
  return {
    async issueLinkToken(userId) {
      const resp = await httpClient.post(
        `https://api.line.me/v2/bot/user/${encodeURIComponent(userId)}/linkToken`,
        {},
        { headers: authHeaders(), timeout: 10000 }
      );
      return resp.data && resp.data.linkToken;
    },
    async replyMessage(replyToken, messages) {
      const resp = await httpClient.post(
        'https://api.line.me/v2/bot/message/reply',
        { replyToken, messages },
        { headers: authHeaders(), timeout: 10000 }
      );
      return resp.data || {};
    },
    async pushMessage({ to, messages, retryKey }) {
      const headers = authHeaders(retryKey ? { 'X-Line-Retry-Key': retryKey } : {});
      const resp = await httpClient.post(
        'https://api.line.me/v2/bot/message/push',
        { to, messages },
        { headers, timeout: 10000 }
      );
      return { status: resp.status || 200, data: resp.data || {} };
    },
    async getQuota() {
      const resp = await httpClient.get('https://api.line.me/v2/bot/message/quota', {
        headers: authHeaders(),
        timeout: 10000
      });
      return resp.data || {};
    },
    async getQuotaConsumption() {
      const resp = await httpClient.get('https://api.line.me/v2/bot/message/quota/consumption', {
        headers: authHeaders(),
        timeout: 10000
      });
      return resp.data || {};
    },
    async getBotInfo() {
      const resp = await httpClient.get('https://api.line.me/v2/bot/info', {
        headers: authHeaders(),
        timeout: 10000
      });
      return resp.data || {};
    }
  };
}

function buildCustomerMessage(eventType, context) {
  const { booking, previousBooking, publicAppUrl, storePhone = DEFAULT_STORE_PHONE } = context;
  const dateKey = bookingDateKeyOf(booking);
  const when = formatTaipeiDateTime(dateKey, booking.time);
  const service = formatServiceSummary(booking);
  const portal = myBookingsUrl(publicAppUrl);
  const therapist = cleanText(booking.therapistName || '', 40);
  const therapistPart = therapist ? `，師傅：${therapist}` : '';

  switch (eventType) {
    case 'booking_created':
      return `【元氣堂｜已收到預約】${when}，${service}。目前為待店家確認狀態，確認後會再通知您。查看或修改請開啟『我的預約』：${portal}。聯絡元氣堂 ${storePhone}。`;
    case 'booking_confirmed':
      return `【元氣堂｜預約已確認】${when}，${service}${therapistPart}。查看或修改請開啟『我的預約』：${portal}。聯絡元氣堂 ${storePhone}。`;
    case 'booking_rescheduled': {
      const prevWhen = previousBooking ? formatTaipeiDateTime(bookingDateKeyOf(previousBooking), previousBooking.time) : '';
      const prevService = previousBooking ? formatServiceSummary(previousBooking) : '';
      const prevPart = prevWhen ? `原預約：${prevWhen}${prevService ? `（${prevService}）` : ''}；` : '';
      return `【元氣堂｜預約已異動】${prevPart}新預約：${when}，${service}${therapistPart}。請以新的預約資訊為準。查看或修改請開啟『我的預約』：${portal}。聯絡元氣堂 ${storePhone}。`;
    }
    case 'booking_cancelled':
      return `【元氣堂｜預約已取消】原訂 ${when}，${service} 已取消。如需重新預約請開啟『我的預約』：${portal}。聯絡元氣堂 ${storePhone}。`;
    case 'booking_declined':
      return `【元氣堂｜預約未能承接】很抱歉，${when}（${service}）目前無法安排，已釋出原保留名額與優惠券。歡迎透過『我的預約』改選其他時段：${portal}。聯絡元氣堂 ${storePhone}。`;
    case 'booking_reminder':
      return `【元氣堂｜到店提醒】提醒您，預約時間為 ${when}，${service}${therapistPart}。查看或修改請開啟『我的預約』：${portal}。聯絡元氣堂 ${storePhone}。`;
    default:
      return `【元氣堂｜預約通知】${when}，${service}。查看請開啟『我的預約』：${portal}。聯絡元氣堂 ${storePhone}。`;
  }
}

function buildStaffGroupMessage(eventType, context) {
  const { booking, previousBooking, publicAppUrl, actorRole } = context;
  const dateKey = bookingDateKeyOf(booking);
  const when = formatTaipeiDateTime(dateKey, booking.time);
  const service = formatServiceSummary(booking);
  const guest = maskCustomerNameForStaff(booking.name);
  const portal = normalizeUrl(publicAppUrl);
  const ref = cleanId(booking.id, 40) || '單據';

  switch (eventType) {
    case 'booking_confirmed':
      return `【元氣堂內部｜手動新增預約】編號 ${ref}｜${guest}｜${when}｜${service}（已確認）。請至後台已確認列表查看：${portal}`;
    case 'booking_created':
      return `【元氣堂內部｜待接單】編號 ${ref}｜${guest}｜${when}｜${service}。請至後台接單：${portal}`;
    case 'booking_rescheduled': {
      const prevWhen = previousBooking ? formatTaipeiDateTime(bookingDateKeyOf(previousBooking), previousBooking.time) : '';
      return `【元氣堂內部｜預約異動】編號 ${ref}｜${guest}｜${prevWhen ? `${prevWhen} → ` : ''}${when}｜${service}。請至後台確認：${portal}`;
    }
    case 'booking_cancelled':
      return `【元氣堂內部｜預約取消】編號 ${ref}｜${guest}｜原訂 ${when}｜${service}（${actorRole === 'customer' ? '客人自行取消' : '店家取消'}）。詳情請看後台：${portal}`;
    case 'booking_declined':
      return `【元氣堂內部｜已婉拒】編號 ${ref}｜${guest}｜原訂 ${when}｜${service}。`;
    default:
      return `【元氣堂內部｜通知】編號 ${ref}｜${guest}｜${when}｜${service}。`;
  }
}

function createLineNotificationService({
  db,
  channelAccessToken = process.env.LINE_CHANNEL_ACCESS_TOKEN || '',
  channelSecret = process.env.LINE_CHANNEL_SECRET || '',
  staffGroupId = process.env.STAFF_GROUP_ID || '',
  testStaffGroupId = process.env.LINE_TEST_STAFF_GROUP_ID || '',
  publicAppUrl = process.env.PUBLIC_APP_URL || 'https://ayzz0309.github.io/yuanqitang-backend/',
  addFriendUrl = process.env.LINE_OA_ADD_FRIEND_URL || '',
  defaultDeliveryMode = process.env.LINE_DELIVERY_MODE || 'dry_run',
  defaultAllowlistUserIds = process.env.LINE_TEST_ALLOWLIST_USER_IDS || '',
  cutoffAtIso = process.env.LINE_NOTIFICATION_CUTOFF_AT || '',
  defaultReminderLeadMinutes = Number(process.env.LINE_REMINDER_LEAD_MINUTES || DEFAULT_REMINDER_LEAD_MINUTES),
  webhookForwardUrl = process.env.LINE_WEBHOOK_FORWARD_URL || '',
  storePhone = DEFAULT_STORE_PHONE,
  authService = null,
  autoDrain = true,
  lineClient = null,
  httpClient = axios,
  clock = Date.now,
  uuid = () => crypto.randomUUID()
}) {
  const cards = createMemberMenu({
    home: normalizeUrl(publicAppUrl), bookings: myBookingsUrl(publicAppUrl), phone: storePhone
  });
  const api = lineClient || createLineHttpClient({ channelAccessToken, httpClient });
  const auth = authService || createAuthSessionService({ db, clock });
  const envDeliveryMode = VALID_DELIVERY_MODES.has(defaultDeliveryMode) ? defaultDeliveryMode : 'dry_run';
  const envDryRunLocked = envDeliveryMode === 'dry_run';
  const initialMode = envDeliveryMode;
  const envAllowlist = parseList(defaultAllowlistUserIds);
  const envCutoffMs = cutoffAtIso ? Date.parse(cutoffAtIso) : NaN;

  function effectiveDeliveryModeFor(dbMode) {
    const normalizedDb = VALID_DELIVERY_MODES.has(dbMode) ? dbMode : envDeliveryMode;
    // Render env acts as a strict upper ceiling; env=dry_run is a hard kill switch.
    return MODE_RANK[envDeliveryMode] <= MODE_RANK[normalizedDb] ? envDeliveryMode : normalizedDb;
  }

  function requireDb() {
    if (!db) throw fail(503, 'DATABASE_UNAVAILABLE', 'LINE 通知資料庫尚未連線');
  }

  function settingsRef() {
    return db.collection('lineSettings').doc('config');
  }

  function bindingRef(customerId) {
    return db.collection('lineBindings').doc(customerId);
  }

  function userIndexRef(lineUserId) {
    return db.collection('lineUserIndex').doc(sha256Hex(`line_user|${lineUserId}`));
  }

  function jobRef(jobKey) {
    return db.collection('lineNotificationJobs').doc(jobKey);
  }

  function defaultSettings() {
    return {
      enabled: true,
      deliveryMode: initialMode,
      reminderLeadMinutes: Number.isInteger(defaultReminderLeadMinutes) && defaultReminderLeadMinutes >= 0 && defaultReminderLeadMinutes <= 1440
        ? defaultReminderLeadMinutes
        : DEFAULT_REMINDER_LEAD_MINUTES,
      enabledEvents: { ...DEFAULT_EVENTS },
      allowlistUserIds: [...envAllowlist],
      testStaffGroupId: cleanText(testStaffGroupId, 120),
      cutoffAtIso: Number.isFinite(envCutoffMs) ? new Date(envCutoffMs).toISOString() : '',
      lastWebhookSuccessAt: null,
      lastWebhookEventAt: null,
      updatedAt: null
    };
  }

  async function readSettings(tx = null) {
    const base = defaultSettings();
    if (!db) return base;
    const snap = tx ? await tx.get(settingsRef()) : await settingsRef().get();
    if (!snap.exists) return base;
    const data = snap.data() || {};
    return {
      ...base,
      ...data,
      deliveryMode: VALID_DELIVERY_MODES.has(data.deliveryMode) ? data.deliveryMode : base.deliveryMode,
      reminderLeadMinutes: Number.isInteger(Number(data.reminderLeadMinutes)) && Number(data.reminderLeadMinutes) >= 0 && Number(data.reminderLeadMinutes) <= 1440
        ? Number(data.reminderLeadMinutes)
        : base.reminderLeadMinutes,
      enabledEvents: { ...DEFAULT_EVENTS, ...(data.enabledEvents || {}) },
      allowlistUserIds: Array.isArray(data.allowlistUserIds) ? parseList(data.allowlistUserIds) : base.allowlistUserIds,
      testStaffGroupId: data.testStaffGroupId !== undefined ? cleanText(data.testStaffGroupId, 120) : base.testStaffGroupId,
      cutoffAtIso: data.cutoffAtIso !== undefined ? String(data.cutoffAtIso || '') : base.cutoffAtIso
    };
  }

  function verifySignature(rawBody, signatureHeader) {
    if (!channelSecret || !rawBody) return false;
    const expected = crypto.createHmac('sha256', channelSecret).update(rawBody).digest('base64');
    return safeEqual(String(signatureHeader || ''), expected);
  }

  async function verifyCustomerCredential(tx, body = {}, req = null) {
    return auth.authenticateInTx(tx, {
      req,
      body,
      expectedKind: 'customer',
      legacyId: body && body.customerId,
      legacyPassword: body && body.password
    });
  }

  function cutoffMsFrom(settings) {
    const raw = settings && settings.cutoffAtIso ? settings.cutoffAtIso : cutoffAtIso;
    const parsed = raw ? Date.parse(raw) : NaN;
    return Number.isFinite(parsed) ? parsed : NaN;
  }

  function isBeforeCutoff(booking, settings) {
    const cutoff = cutoffMsFrom(settings);
    if (!Number.isFinite(cutoff)) return false;
    const candidateMs = Number(booking && booking.createdAtTimestamp)
      || Date.parse(String((booking && (booking.createdAt || booking._updated)) || ''))
      || clock();
    return Number.isFinite(candidateMs) && candidateMs < cutoff;
  }

  async function prepareBookingNotifications(tx, {
    eventType,
    booking,
    previousBooking = null,
    actorRole = 'system'
  }) {
    const settings = await readSettings(tx);
    const customerId = cleanId(booking && booking.custId);
    const eligibleCustomerId = customerId && customerId !== 'MANUAL' ? customerId : '';
    const bindingSnap = eligibleCustomerId ? await tx.get(bindingRef(eligibleCustomerId)) : null;
    const binding = bindingSnap && bindingSnap.exists ? bindingSnap.data() : null;

    let existingReminders = [];
    if (['booking_rescheduled', 'booking_cancelled', 'booking_declined', 'booking_confirmed'].includes(eventType) && booking && booking.id) {
      const remQuery = await tx.get(
        db.collection('lineNotificationJobs').where('bookingId', '==', booking.id)
      );
      existingReminders = (remQuery.docs || [])
        .map(doc => ({ id: doc.id, ref: db.collection('lineNotificationJobs').doc(doc.id), data: doc.data() }))
        .filter(item => item.data && item.data.eventType === 'booking_reminder' && ['pending', 'processing'].includes(item.data.status));
    }

    return {
      eventType,
      booking,
      previousBooking,
      actorRole,
      settings,
      eligibleCustomerId,
      binding,
      existingReminders
    };
  }

  function writeBookingNotifications(tx, prepared) {
    const {
      eventType,
      booking,
      previousBooking,
      actorRole,
      settings,
      eligibleCustomerId,
      binding,
      existingReminders
    } = prepared;
    const nowMs = clock();
    const version = bookingBusinessVersion(booking);
    const enqueuedJobKeys = [];

    for (const rem of existingReminders) {
      if (['booking_rescheduled', 'booking_cancelled', 'booking_declined', 'booking_confirmed'].includes(eventType)) {
        tx.set(rem.ref, {
          ...rem.data,
          status: 'cancelled',
          cancelReason: `superseded_by_${eventType}_v${version}`,
          updatedAtMs: nowMs
        });
      }
    }

    if (isBeforeCutoff(booking, settings)) {
      return { enqueuedJobKeys, skippedReason: 'before_cutoff' };
    }

    const startMs = parseTaipeiDateTimeMs(bookingDateKeyOf(booking), booking.time);
    const customerBoundAndActive = !!(
      eligibleCustomerId
      && binding
      && binding.status === 'active'
      && binding.followStatus !== 'unfollowed'
      && binding.notifyEnabled !== false
      && binding.lineUserId
    );

    const immediateExpiryMs = Number.isFinite(startMs)
      ? Math.max(nowMs + 2 * 60 * 60 * 1000, startMs)
      : nowMs + 6 * 60 * 60 * 1000;

    if (eventType !== 'booking_reminder' && customerBoundAndActive && settings.enabledEvents[eventType] !== false) {
      const key = sanitizeJobKey(`${booking.id}__v${version}__${eventType}__customer__${eligibleCustomerId}`);
      const text = buildCustomerMessage(eventType, { booking, previousBooking, publicAppUrl, storePhone });
      tx.set(jobRef(key), {
        jobKey: key,
        bookingId: booking.id,
        businessVersion: version,
        eventType,
        recipientRole: 'customer',
        customerId: eligibleCustomerId,
        status: 'pending',
        retryKey: uuid(),
        scheduledAtMs: nowMs,
        expiresAtMs: immediateExpiryMs,
        attempts: 0,
        maxAttempts: DEFAULT_MAX_ATTEMPTS,
        leaseOwner: null,
        leaseUntilMs: 0,
        lastErrorCode: null,
        lastErrorMessage: null,
        messageText: text,
        bookingDateKey: bookingDateKeyOf(booking),
        bookingTime: String(booking.time || ''),
        actorRole,
        createdAtMs: nowMs,
        updatedAtMs: nowMs
      });
      enqueuedJobKeys.push(key);
    }

    const shouldNotifyStaff = (
      (eventType === 'booking_created')
      || (eventType === 'booking_confirmed' && booking.bookingSource === 'manual' && !previousBooking)
      || (eventType === 'booking_cancelled' && actorRole === 'customer')
      || (eventType === 'booking_rescheduled')
    );
    if (shouldNotifyStaff && settings.enabledEvents.staff_notifications !== false) {
      const key = sanitizeJobKey(`${booking.id}__v${version}__${eventType}__staff_group__default`);
      const text = buildStaffGroupMessage(eventType, { booking, previousBooking, publicAppUrl, actorRole });
      tx.set(jobRef(key), {
        jobKey: key,
        bookingId: booking.id,
        businessVersion: version,
        eventType,
        recipientRole: 'staff_group',
        customerId: null,
        status: 'pending',
        retryKey: uuid(),
        scheduledAtMs: nowMs,
        expiresAtMs: immediateExpiryMs,
        attempts: 0,
        maxAttempts: DEFAULT_MAX_ATTEMPTS,
        leaseOwner: null,
        leaseUntilMs: 0,
        lastErrorCode: null,
        lastErrorMessage: null,
        messageText: text,
        bookingDateKey: bookingDateKeyOf(booking),
        bookingTime: String(booking.time || ''),
        actorRole,
        createdAtMs: nowMs,
        updatedAtMs: nowMs
      });
      enqueuedJobKeys.push(key);
    }

    const leadMinutes = Number(settings.reminderLeadMinutes);
    const shouldScheduleReminder = (
      ['booking_confirmed', 'booking_rescheduled'].includes(eventType)
      && booking.status === 'accepted'
      && !booking.startTime
      && customerBoundAndActive
      && binding.reminderEnabled !== false
      && settings.enabledEvents.booking_reminder !== false
      && Number.isFinite(leadMinutes) && leadMinutes > 0
      && Number.isFinite(startMs)
    );
    if (shouldScheduleReminder) {
      const remindAtMs = startMs - leadMinutes * 60 * 1000;
      if (remindAtMs > nowMs && startMs > nowMs) {
        const key = sanitizeJobKey(`${booking.id}__v${version}__booking_reminder__customer__${eligibleCustomerId}`);
        const text = buildCustomerMessage('booking_reminder', { booking, previousBooking: null, publicAppUrl, storePhone });
        tx.set(jobRef(key), {
          jobKey: key,
          bookingId: booking.id,
          businessVersion: version,
          eventType: 'booking_reminder',
          recipientRole: 'customer',
          customerId: eligibleCustomerId,
          status: 'pending',
          retryKey: uuid(),
          scheduledAtMs: remindAtMs,
          expiresAtMs: startMs,
          attempts: 0,
          maxAttempts: DEFAULT_MAX_ATTEMPTS,
          leaseOwner: null,
          leaseUntilMs: 0,
          lastErrorCode: null,
          lastErrorMessage: null,
          messageText: text,
          bookingDateKey: bookingDateKeyOf(booking),
          bookingTime: String(booking.time || ''),
          actorRole: 'scheduler',
          createdAtMs: nowMs,
          updatedAtMs: nowMs
        });
        enqueuedJobKeys.push(key);
      }
    }

    return { enqueuedJobKeys, skippedReason: null };
  }

  async function createLinkHandoffForUser(lineUserId, replyToken) {
    requireDb();
    const nowMs = clock();
    let linkToken = '';
    if (channelAccessToken && lineClient !== false) {
      linkToken = await api.issueLinkToken(lineUserId);
    } else if (initialMode === 'dry_run') {
      linkToken = `dryrun_link_${crypto.randomBytes(12).toString('hex')}`;
    }
    if (!linkToken) throw fail(502, 'LINE_LINK_TOKEN_FAILED', '無法取得 LINE 綁定權杖');

    const handoffId = crypto.randomBytes(24).toString('base64url');
    const handoffHash = sha256Hex(`handoff|${handoffId}`);
    await db.collection('lineLinkSessions').doc(handoffHash).set({
      handoffHash,
      expectedLineUserId: lineUserId,
      linkToken,
      used: false,
      createdAtMs: nowMs,
      expiresAtMs: nowMs + DEFAULT_LINK_TTL_MS
    });

    const linkUrl = `${normalizeUrl(publicAppUrl)}?lineBind=${encodeURIComponent(handoffId)}`;
    if (replyToken && channelAccessToken) {
      await api.replyMessage(replyToken, [{
        type: 'text',
        text: `請點擊以下連結登入元氣堂會員並完成 LINE 通知綁定（10 分鐘內有效）：\n${linkUrl}`
      }]);
    }
    return { handoffId, linkUrl };
  }

  async function prepareAccountLink(body = {}, req = null) {
    requireDb();
    const handoffId = String(body.handoffId || '').trim();
    const confirmConsent = body.confirmConsent === true;
    if (!handoffId || handoffId.length > 200) {
      throw fail(400, 'HANDOFF_REQUIRED', '綁定連結無效或已過期，請從元氣堂官方帳號重新點選「綁定會員」');
    }
    if (!confirmConsent) {
      throw fail(400, 'CONSENT_REQUIRED', '請勾選同意接收元氣堂預約狀態與到店提醒通知');
    }
    const handoffHash = sha256Hex(`handoff|${handoffId}`);
    const nowMs = clock();

    return db.runTransaction(async tx => {
      const { id: verifiedCustId, data: customer } = await verifyCustomerCredential(tx, body, req);
      const sessionRef = db.collection('lineLinkSessions').doc(handoffHash);
      const sessionSnap = await tx.get(sessionRef);
      if (!sessionSnap.exists) {
        throw fail(404, 'HANDOFF_NOT_FOUND', '綁定連結不存在，請從官方帳號重新發起綁定');
      }
      const session = sessionSnap.data();
      if (session.used === true) {
        throw fail(409, 'HANDOFF_USED', '此綁定連結已使用過，請從官方帳號重新發起綁定');
      }
      if (Number(session.expiresAtMs) <= nowMs) {
        throw fail(410, 'HANDOFF_EXPIRED', '綁定連結已逾時，請從官方帳號重新點選「綁定會員」');
      }

      const existingCustBindingSnap = await tx.get(bindingRef(verifiedCustId));
      const existingLineIndexSnap = await tx.get(userIndexRef(session.expectedLineUserId));

      if (existingCustBindingSnap.exists) {
        const existing = existingCustBindingSnap.data();
        if (existing.status === 'active' && existing.lineUserId && existing.lineUserId !== session.expectedLineUserId) {
          throw fail(409, 'CUSTOMER_ALREADY_BOUND', '此會員帳號已綁定其他 LINE 帳號，請先於會員頁解除原綁定後再重新綁定');
        }
      }
      if (existingLineIndexSnap.exists) {
        const idx = existingLineIndexSnap.data();
        if (idx.customerId && idx.customerId !== verifiedCustId) {
          const otherCustSnap = await tx.get(db.collection('customers').doc(idx.customerId));
          if (otherCustSnap.exists) {
            throw fail(409, 'LINE_ALREADY_BOUND', '此 LINE 帳號已綁定其他元氣堂會員，請先解除原會員綁定，禁止直接覆寫');
          }
        }
      }

      const nonce = crypto.randomBytes(24).toString('base64url');
      const nonceHash = sha256Hex(`nonce|${nonce}`);
      const nonceRef = db.collection('lineLinkNonces').doc(nonceHash);

      tx.set(sessionRef, { ...session, used: true, usedAtMs: nowMs, usedByCustomerId: verifiedCustId });
      tx.set(nonceRef, {
        nonceHash,
        customerId: verifiedCustId,
        expectedLineUserId: session.expectedLineUserId,
        passwordRevision: Number(customer.passwordRevision) || 0,
        used: false,
        createdAtMs: nowMs,
        expiresAtMs: nowMs + DEFAULT_NONCE_TTL_MS
      });

      const accountLinkUrl = `https://access.line.me/dialog/bot/accountLink?linkToken=${encodeURIComponent(session.linkToken)}&nonce=${encodeURIComponent(nonce)}`;
      return {
        accountLinkUrl,
        expiresAt: new Date(nowMs + DEFAULT_NONCE_TTL_MS).toISOString()
      };
    });
  }

  async function completeAccountLinkEvent(event) {
    requireDb();
    const link = event && event.link ? event.link : {};
    const source = event && event.source ? event.source : {};
    const lineUserId = String(source.userId || '').trim();
    const nonce = String(link.nonce || '').trim();
    if (link.result !== 'ok' || !lineUserId || !nonce) {
      return { ok: false, reason: 'invalid_link_result' };
    }
    const nonceHash = sha256Hex(`nonce|${nonce}`);
    const nowMs = clock();

    return db.runTransaction(async tx => {
      const nonceRef = db.collection('lineLinkNonces').doc(nonceHash);
      const nonceSnap = await tx.get(nonceRef);
      if (!nonceSnap.exists) {
        return { ok: false, reason: 'nonce_not_found' };
      }
      const nonceDoc = nonceSnap.data();
      if (nonceDoc.used === true) {
        return { ok: false, reason: 'nonce_already_used' };
      }
      if (Number(nonceDoc.expiresAtMs) <= nowMs) {
        return { ok: false, reason: 'nonce_expired' };
      }
      if (!safeEqual(nonceDoc.expectedLineUserId, lineUserId)) {
        return { ok: false, reason: 'line_user_mismatch' };
      }

      const custRef = db.collection('customers').doc(nonceDoc.customerId);
      const custSnap = await tx.get(custRef);
      if (!custSnap.exists) {
        return { ok: false, reason: 'customer_not_found' };
      }
      const existingCustBindingSnap = await tx.get(bindingRef(nonceDoc.customerId));
      const existingLineIndexSnap = await tx.get(userIndexRef(lineUserId));
      if (existingCustBindingSnap.exists) {
        const cur = existingCustBindingSnap.data();
        if (cur.status === 'active' && cur.lineUserId && cur.lineUserId !== lineUserId) {
          return { ok: false, reason: 'customer_already_bound' };
        }
      }
      if (existingLineIndexSnap.exists) {
        const idx = existingLineIndexSnap.data();
        if (idx.customerId && idx.customerId !== nonceDoc.customerId) {
          const otherSnap = await tx.get(db.collection('customers').doc(idx.customerId));
          if (otherSnap.exists) {
            return { ok: false, reason: 'line_already_bound' };
          }
        }
      }

      const boundAtIso = new Date(nowMs).toISOString();
      const prevBinding = existingCustBindingSnap.exists ? existingCustBindingSnap.data() : {};
      tx.set(nonceRef, { ...nonceDoc, used: true, consumedAtMs: nowMs });
      tx.set(bindingRef(nonceDoc.customerId), {
        customerId: nonceDoc.customerId,
        lineUserId,
        lineUserHash: sha256Hex(`line_user|${lineUserId}`),
        status: 'active',
        followStatus: 'following',
        notifyEnabled: prevBinding.notifyEnabled !== false,
        reminderEnabled: prevBinding.reminderEnabled !== false,
        boundAt: boundAtIso,
        updatedAt: boundAtIso
      });
      tx.set(userIndexRef(lineUserId), {
        customerId: nonceDoc.customerId,
        status: 'active',
        updatedAt: boundAtIso
      });
      tx.set(custRef, {
        ...custSnap.data(),
        lineBound: true,
        lineFollowStatus: 'following',
        lineNotifyEnabled: prevBinding.notifyEnabled !== false,
        lineReminderEnabled: prevBinding.reminderEnabled !== false,
        lineBoundAt: boundAtIso
      });
      return { ok: true, customerId: nonceDoc.customerId, notifyEnabled: prevBinding.notifyEnabled !== false };
    });
  }

  async function getBindingStatus(body = {}, req = null) {
    requireDb();
    const { id: customerId } = await verifyCustomerCredential(null, body, req);
    const snap = await bindingRef(customerId).get();
    const data = snap.exists ? snap.data() : null;
    const active = !!(data && data.status === 'active' && data.lineUserId);
    const settings = await readSettings();
    return {
      reminderAvailable: settings.enabled !== false && settings.enabledEvents.booking_reminder !== false && Number(settings.reminderLeadMinutes) > 0,
      bound: active,
      followStatus: active ? (data.followStatus || 'following') : 'unbound',
      notifyEnabled: active ? data.notifyEnabled !== false : false,
      reminderEnabled: active ? data.reminderEnabled !== false : false,
      boundAt: active ? (data.boundAt || null) : null,
      addFriendUrl: cleanText(addFriendUrl, 300)
    };
  }

  async function updateBindingPreferences(body = {}, req = null) {
    requireDb();
    const nowIso = new Date(clock()).toISOString();
    return db.runTransaction(async tx => {
      const { id: customerId, data: customer, ref: custRef } = await verifyCustomerCredential(tx, body, req);
      const bRef = bindingRef(customerId);
      const bSnap = await tx.get(bRef);
      if (!bSnap.exists || bSnap.data().status !== 'active') {
        throw fail(409, 'NOT_BOUND', '尚未完成 LINE 通知綁定');
      }
      const current = bSnap.data();
      const notifyEnabled = typeof body.notifyEnabled === 'boolean' ? body.notifyEnabled : (current.notifyEnabled !== false);
      const reminderEnabled = typeof body.reminderEnabled === 'boolean' ? body.reminderEnabled : (current.reminderEnabled !== false);
      tx.set(bRef, { ...current, notifyEnabled, reminderEnabled, updatedAt: nowIso });
      tx.set(custRef, { ...customer, lineBound: true, lineNotifyEnabled: notifyEnabled, lineReminderEnabled: reminderEnabled });
      return { bound: true, notifyEnabled, reminderEnabled };
    });
  }

  async function unbindCustomerInternal(tx, customerId, reason = 'customer_unbind') {
    const nowMs = clock();
    const nowIso = new Date(nowMs).toISOString();
    const bRef = bindingRef(customerId);
    const bSnap = await tx.get(bRef);
    const custRef = db.collection('customers').doc(customerId);
    const custSnap = await tx.get(custRef);
    const pendingJobsSnap = await tx.get(
      db.collection('lineNotificationJobs').where('customerId', '==', customerId)
    );
    const pendingJobs = (pendingJobsSnap.docs || [])
      .map(doc => ({ ref: db.collection('lineNotificationJobs').doc(doc.id), data: doc.data() }))
      .filter(item => item.data && ['pending', 'processing'].includes(item.data.status));

    const prev = bSnap.exists ? bSnap.data() : null;
    if (prev && prev.lineUserId) {
      tx.set(userIndexRef(prev.lineUserId), {
        customerId: null,
        status: 'unbound',
        unboundAt: nowIso,
        reason
      });
    }
    if (prev) {
      tx.set(bRef, {
        customerId,
        lineUserId: null,
        lineUserHash: null,
        status: 'unbound',
        followStatus: 'unbound',
        notifyEnabled: false,
        reminderEnabled: false,
        unboundAt: nowIso,
        unboundReason: reason,
        updatedAt: nowIso
      });
    }
    if (custSnap.exists && reason !== 'customer_deleted') {
      tx.set(custRef, {
        ...custSnap.data(),
        lineBound: false,
        lineFollowStatus: 'unbound',
        lineNotifyEnabled: false,
        lineReminderEnabled: false,
        lineBoundAt: null
      });
    }
    for (const job of pendingJobs) {
      tx.set(job.ref, {
        ...job.data,
        status: 'cancelled',
        cancelReason: reason,
        updatedAtMs: nowMs
      });
    }
    return { unbound: !!prev, cancelledJobs: pendingJobs.length };
  }

  async function unbindCustomer(body = {}, req = null) {
    requireDb();
    return db.runTransaction(async tx => {
      const { id: customerId } = await verifyCustomerCredential(tx, body, req);
      return unbindCustomerInternal(tx, customerId, 'customer_unbind');
    });
  }

  async function cleanupDeletedCustomer(customerId) {
    requireDb();
    const safeId = cleanId(customerId);
    if (!safeId) return { unbound: false, cancelledJobs: 0 };
    return db.runTransaction(async tx => unbindCustomerInternal(tx, safeId, 'customer_deleted'));
  }

  async function handleFollowChange(lineUserId, isFollowing) {
    requireDb();
    const nowIso = new Date(clock()).toISOString();
    return db.runTransaction(async tx => {
      const idxRef = userIndexRef(lineUserId);
      const idxSnap = await tx.get(idxRef);
      if (!idxSnap.exists || idxSnap.data().status !== 'active' || !idxSnap.data().customerId) {
        return { matched: false };
      }
      const customerId = idxSnap.data().customerId;
      const bRef = bindingRef(customerId);
      const bSnap = await tx.get(bRef);
      const custRef = db.collection('customers').doc(customerId);
      const custSnap = await tx.get(custRef);
      if (!bSnap.exists || bSnap.data().status !== 'active' || !safeEqual(bSnap.data().lineUserId, lineUserId)) {
        return { matched: false };
      }
      if (!custSnap.exists) {
        tx.set(bRef, { ...bSnap.data(), status: 'unbound', lineUserId: null, updatedAt: nowIso });
        tx.set(idxRef, { customerId: null, status: 'unbound', updatedAt: nowIso });
        return { matched: false, cleanedOrphan: true };
      }
      const followStatus = isFollowing ? 'following' : 'unfollowed';
      tx.set(bRef, {
        ...bSnap.data(),
        followStatus,
        updatedAt: nowIso,
        ...(isFollowing ? { refollowedAt: nowIso } : { unfollowedAt: nowIso })
      });
      tx.set(custRef, {
        ...custSnap.data(),
        lineBound: true,
        lineFollowStatus: followStatus
      });
      return { matched: true, customerId, followStatus };
    });
  }

  // Read only the two private binding records. Never send a customer ID,
  // booking, name, phone number or LINE ID back to the chat.
  async function memberBinding(userId) {
    const index = (await userIndexRef(userId).get()).data();
    if (index?.status !== 'active' || !index.customerId) return null;
    const binding = (await bindingRef(index.customerId).get()).data();
    if (binding?.status !== 'active' || !safeEqual(binding.lineUserId, userId)) return null;
    return { notifyEnabled: binding.notifyEnabled !== false };
  }

  async function replyCard(token, card, fallback = card.altText) {
    try {
      await api.replyMessage(token, [card]);
    } catch (err) {
      // Only retry a rejected message payload, never an ambiguous send.
      if (err.response?.status !== 400 || !err.response.data?.details?.some(d => d.property?.includes('messages'))) throw err;
      await api.replyMessage(token, [{ type: 'text', text: fallback }]);
    }
  }

  // Best-effort, per-process cooldown. Retain no chat text or raw LINE IDs.
  const guidance = new Map();
  function chooseGuide(userId, key) {
    const now = clock();
    const id = sha256Hex('guide|' + userId);
    const before = guidance.get(id);
    const stage = before && before.until > now ? before.stage : 0;
    if (key === 'clarify' && stage >= 2) return 'quiet';
    const stageNext = key === 'faq_human' ? 2 : key === 'clarify' ? stage + 1 : 0;
    guidance.delete(id);
    if (stageNext) {
      if (guidance.size >= 512) guidance.delete(guidance.keys().next().value);
      guidance.set(id, { stage: stageNext, until: now + 5 * 60 * 1000 });
    }
    return key === 'clarify' && stage === 1 ? 'staff_help' : key;
  }

  async function replyToMember(event, key) {
    const userId = event.source.userId;
    key = chooseGuide(userId, key);
    if (key === 'quiet') return 'left_for_staff';
    let card;
    let fallback;
    let status = 'replied';
    try {
      if (['test_ack', 'intro', 'clarify', 'staff_help'].includes(key)) {
        card = cards.guide(key);
      } else if (key === 'faq') {
        card = cards.faqHome();
      } else if (key.startsWith('faq_')) {
        card = cards.answer(key.slice(4));
      } else if (key === 'prices' || key.startsWith('price_')) {
        const { services } = await readCatalog(db);
        const ids = priceGroups[key.slice(6)];
        const items = ids ? services.filter(s => ids.includes(s.id)) : services;
        card = cards.prices(items.length ? items : services);
      } else if (key === 'menu' || key === 'bind' || key === 'status') {
        const binding = await memberBinding(userId);
        if (key === 'menu') card = cards.menu(!!binding);
        else if (key === 'status' || binding) card = cards.binding(binding);
        else {
          const { linkUrl } = await createLinkHandoffForUser(userId, null);
          card = cards.handoff(linkUrl);
          fallback = '請在 10 分鐘內登入會員並確認綁定，連結請勿轉傳。\\n' + linkUrl;
          status = 'handoff_issued';
        }
      } else {
        card = cards.info(key);
      }
    } catch {
      // Do not return a stale catalog or expose provider errors.
      card = cards.unavailable(key.startsWith('price_') ? 'prices' : key);
      status = 'unavailable';
    }
    await replyCard(event.replyToken, card, fallback);
    return status;
  }

  async function handleWebhook({ rawBody, signature, body }) {
    if (!channelSecret) throw fail(503, 'LINE_SECRET_MISSING', 'LINE_CHANNEL_SECRET 尚未設定');
    if (!verifySignature(rawBody, signature)) throw fail(401, 'INVALID_SIGNATURE', 'LINE 簽章驗證失敗');

    const events = body && Array.isArray(body.events) ? body.events : [];
    const nowMs = clock();
    const nowIso = new Date(nowMs).toISOString();

    if (events.length === 0) {
      if (db) {
        const current = await readSettings();
        await settingsRef().set({ ...current, lastWebhookSuccessAt: nowIso, updatedAt: nowIso });
      }
      return { ok: true, processed: 0, verified: true };
    }

    requireDb();
    let processed = 0;
    let duplicates = 0;
    const outcomes = [];

    for (const event of events) {
      const eventId = String(event && event.webhookEventId || '').trim()
        || sha256Hex(JSON.stringify(event || {}));
      const eventDocId = sanitizeJobKey(`evt_${eventId}`);
      const eventRef = db.collection('lineWebhookEvents').doc(eventDocId);
      const key = command(event);

      const claimed = await db.runTransaction(async tx => {
        const snap = await tx.get(eventRef);
        // A redelivery may arrive before the first LINE reply finishes.
        // Only lease menu events. A crashed handler can be retried after expiry.
        const previous = snap.exists ? snap.data() : null;
        if (previous?.status === 'processed' ||
            (key && previous?.status === 'received' && previous.menuLeaseUntilMs > nowMs)) {
          return false;
        }
        tx.set(eventRef, {
          eventId,
          type: cleanText(event && event.type, 40),
          sourceType: cleanText(event && event.source && event.source.type, 20),
          timestamp: Number(event && event.timestamp) || nowMs,
          redelivery: !!(event && event.deliveryContext && event.deliveryContext.isRedelivery),
          status: 'received',
          ...(key ? { menuLeaseUntilMs: nowMs + 30000 } : {}),
          receivedAt: nowIso
        });
        return true;
      });

      if (!claimed) {
        duplicates += 1;
        outcomes.push({ eventId, status: 'duplicate_skipped' });
        continue;
      }

      let outcome = { eventId, type: event.type, status: 'ignored' };
      const src = event.source || {};
      const canReply = src.type === 'user' && src.userId && event.replyToken && channelAccessToken && event.mode !== 'standby';

      if (event.type === 'accountLink') {
        const linkRes = await completeAccountLinkEvent(event);
        outcome = { eventId, type: 'accountLink', ...linkRes };
        if (canReply && linkRes.ok) {
          await replyCard(event.replyToken, cards.binding({ notifyEnabled: linkRes.notifyEnabled }, true)).catch(() => {});
        } else if (canReply && ['nonce_expired', 'invalid_link_result'].includes(linkRes.reason)) {
          await replyCard(event.replyToken, cards.unavailable('bind')).catch(() => {});
        }
      } else if (event.type === 'unfollow' && src.type === 'user' && src.userId) {
        const res = await handleFollowChange(src.userId, false);
        outcome = { eventId, type: 'unfollow', ...res };
      } else if (event.type === 'follow' && src.type === 'user' && src.userId) {
        const res = await handleFollowChange(src.userId, true);
        outcome = { eventId, type: 'follow', ...res };
        if (canReply) {
          await replyCard(event.replyToken, cards.menu(res.matched, true));
        }
      } else if (canReply && key) {
        try {
          const status = await replyToMember(event, key);
          outcome = { eventId, type: key + '_request', status };
        } catch (err) {
          await eventRef.set({ status: 'reply_failed', menuLeaseUntilMs: 0 }, { merge: true });
          throw err;
        }
      } else if (src.type === 'group' && src.groupId) {
        outcome = { eventId, type: event.type, status: 'group_observed', groupSuffix: String(src.groupId).slice(-6) };
      }

      await eventRef.set({
        eventId,
        type: cleanText(event && event.type, 40),
        sourceType: cleanText(src.type, 20),
        timestamp: Number(event && event.timestamp) || nowMs,
        status: 'processed',
        outcomeStatus: outcome.status || (outcome.ok ? 'ok' : 'handled'),
        processedAt: new Date(clock()).toISOString()
      });
      processed += 1;
      outcomes.push(outcome);
    }

    await settingsRef().set({
      lastWebhookSuccessAt: nowIso,
      lastWebhookEventAt: nowIso,
      updatedAt: nowIso
    }, { merge: true });

    if (webhookForwardUrl && rawBody) {
      httpClient.post(webhookForwardUrl, rawBody, {
        headers: {
          'Content-Type': 'application/json',
          'X-Line-Signature': signature || ''
        },
        timeout: 5000
      }).catch(err => {
        console.warn('Webhook 轉接失敗（不影響主流程）:', err && err.message ? err.message : err);
      });
    }

    return { ok: true, processed, duplicates, outcomes };
  }

  async function claimDueJobs({ workerId, limit = 50, leaseMs = DEFAULT_LEASE_MS }) {
    requireDb();
    const nowMs = clock();
    const [pendingSnap, processingSnap] = await Promise.all([
      db.collection('lineNotificationJobs').where('status', '==', 'pending').get(),
      db.collection('lineNotificationJobs').where('status', '==', 'processing').get()
    ]);
    const candidates = [...(pendingSnap.docs || []), ...(processingSnap.docs || [])]
      .map(doc => ({ id: doc.id, data: doc.data() }))
      .filter(({ data }) => {
        if (!data) return false;
        if (data.status === 'pending' && Number(data.scheduledAtMs) <= nowMs) return true;
        if (data.status === 'processing' && Number(data.leaseUntilMs) <= nowMs) return true;
        return false;
      })
      .sort((a, b) => Number(a.data.scheduledAtMs || 0) - Number(b.data.scheduledAtMs || 0))
      .slice(0, Math.max(limit * 4, limit + 25));

    const claimed = [];
    for (const candidate of candidates) {
      if (claimed.length >= limit) break;
      const ref = jobRef(candidate.id);
      const job = await db.runTransaction(async tx => {
        const snap = await tx.get(ref);
        if (!snap.exists) return null;
        const cur = snap.data();
        const duePending = cur.status === 'pending' && Number(cur.scheduledAtMs) <= nowMs;
        const expiredLease = cur.status === 'processing' && Number(cur.leaseUntilMs) <= nowMs;
        if (!duePending && !expiredLease) return null;
        const next = {
          ...cur,
          status: 'processing',
          leaseOwner: workerId,
          leaseUntilMs: nowMs + leaseMs,
          attempts: (Number(cur.attempts) || 0) + 1,
          lastAttemptAtMs: nowMs,
          updatedAtMs: nowMs
        };
        tx.set(ref, next);
        return next;
      });
      if (job) claimed.push(job);
    }
    return claimed;
  }

  async function finalizeJob(jobKey, workerId, patch) {
    const ref = jobRef(jobKey);
    const nowMs = clock();
    return db.runTransaction(async tx => {
      const snap = await tx.get(ref);
      if (!snap.exists) return null;
      const cur = snap.data();
      if (cur.status === 'processing' && cur.leaseOwner && cur.leaseOwner !== workerId) {
        return null;
      }
      const next = { ...cur, ...patch, leaseOwner: null, leaseUntilMs: 0, updatedAtMs: nowMs };
      tx.set(ref, next);
      return next;
    });
  }

  function classifyPushError(error) {
    const status = Number(error && error.response && error.response.status) || 0;
    const bodyMsg = String(
      (error && error.response && error.response.data && error.response.data.message)
      || (error && error.message)
      || ''
    );
    if (status === 409) return { kind: 'accepted_409', code: 'LINE_409_ALREADY_ACCEPTED', message: bodyMsg || 'LINE 已受理同一 Retry-Key' };
    if (status === 429) {
      if (/monthly|limit|quota/i.test(bodyMsg)) {
        return { kind: 'quota_exceeded', code: 'LINE_429_QUOTA_EXCEEDED', message: bodyMsg || 'LINE 月推播額度已用盡' };
      }
      return { kind: 'retryable', code: 'LINE_429_RATE_LIMITED', message: bodyMsg || 'LINE API 頻率限制' };
    }
    if (status >= 500 || status === 0 || error && ['ECONNABORTED', 'ETIMEDOUT', 'ECONNRESET', 'ENOTFOUND'].includes(error.code)) {
      return { kind: 'retryable', code: status ? `LINE_${status}` : 'NETWORK_OR_TIMEOUT', message: bodyMsg || '網路或 LINE 伺服器暫時逾時' };
    }
    return { kind: 'permanent', code: `LINE_${status || 'ERROR'}`, message: bodyMsg || 'LINE 設定或收件帳號錯誤，請人工排查' };
  }

  async function executeSingleJob(job, workerId) {
    const nowMs = clock();
    const settings = await readSettings();

    if (settings.enabled === false) {
      return finalizeJob(job.jobKey, workerId, {
        status: 'skipped',
        lastErrorCode: 'MASTER_SWITCH_OFF',
        lastErrorMessage: '通知總開關已關閉'
      });
    }

    if (Number(job.expiresAtMs) > 0 && nowMs > Number(job.expiresAtMs)) {
      return finalizeJob(job.jobKey, workerId, {
        status: 'skipped',
        lastErrorCode: 'EXPIRED_WINDOW',
        lastErrorMessage: '已超過有效通知或預約時段，不補發'
      });
    }

    if (job.bookingId && job.eventType !== 'admin_test') {
      const bSnap = await db.collection('bookings').doc(job.bookingId).get();
      if (!bSnap.exists) {
        return finalizeJob(job.jobKey, workerId, { status: 'skipped', lastErrorCode: 'BOOKING_MISSING', lastErrorMessage: '預約資料不存在' });
      }
      const booking = { id: bSnap.id, ...bSnap.data() };
      const latestVersion = bookingBusinessVersion(booking);
      if (latestVersion > Number(job.businessVersion || 0)) {
        return finalizeJob(job.jobKey, workerId, { status: 'skipped', lastErrorCode: 'SUPERSEDED_VERSION', lastErrorMessage: '預約已有更新版本，略過舊事件' });
      }
      if (job.eventType === 'booking_reminder') {
        const startMs = parseTaipeiDateTimeMs(bookingDateKeyOf(booking), booking.time);
        if (booking.status !== 'accepted' || booking.startTime || !Number.isFinite(startMs) || startMs <= nowMs) {
          return finalizeJob(job.jobKey, workerId, { status: 'skipped', lastErrorCode: 'REMINDER_NOT_APPLICABLE', lastErrorMessage: '預約已取消、已開始或已逾時，不發提醒' });
        }
      }
      if (job.eventType === 'booking_confirmed' && booking.status === 'declined') {
        return finalizeJob(job.jobKey, workerId, { status: 'skipped', lastErrorCode: 'BOOKING_CANCELLED', lastErrorMessage: '預約已取消，略過確認通知' });
      }
    }

    let destination = '';
    if (job.recipientRole === 'customer') {
      if (!job.customerId) {
        return finalizeJob(job.jobKey, workerId, { status: 'skipped', lastErrorCode: 'NO_CUSTOMER_ID', lastErrorMessage: '缺少會員識別碼' });
      }
      const bSnap = await bindingRef(job.customerId).get();
      if (!bSnap.exists || bSnap.data().status !== 'active' || !bSnap.data().lineUserId) {
        return finalizeJob(job.jobKey, workerId, { status: 'skipped', lastErrorCode: 'CUSTOMER_UNBOUND', lastErrorMessage: '會員尚未綁定或已解除綁定' });
      }
      const binding = bSnap.data();
      if (binding.followStatus === 'unfollowed') {
        return finalizeJob(job.jobKey, workerId, { status: 'skipped', lastErrorCode: 'CUSTOMER_UNFOLLOWED', lastErrorMessage: '會員已封鎖官方帳號' });
      }
      if (binding.notifyEnabled === false) {
        return finalizeJob(job.jobKey, workerId, { status: 'skipped', lastErrorCode: 'NOTIFY_DISABLED', lastErrorMessage: '會員已關閉預約通知' });
      }
      if (job.eventType === 'booking_reminder' && binding.reminderEnabled === false) {
        return finalizeJob(job.jobKey, workerId, { status: 'skipped', lastErrorCode: 'REMINDER_DISABLED', lastErrorMessage: '會員已關閉到店提醒' });
      }
      destination = binding.lineUserId;
    } else if (job.recipientRole === 'staff_group') {
      const resolvedForStaff = effectiveDeliveryModeFor(settings.deliveryMode);
      destination = resolvedForStaff === 'allowlist'
        ? (settings.testStaffGroupId || testStaffGroupId || '')
        : (staffGroupId || '');
    }

    const mode = effectiveDeliveryModeFor(settings.deliveryMode);
    if (mode === 'dry_run') {
      return finalizeJob(job.jobKey, workerId, {
        status: 'dry_run_logged',
        deliveryMode: 'dry_run',
        forcedByEnv: envDryRunLocked && settings.deliveryMode !== 'dry_run',
        deliveredAtMs: nowMs,
        lastErrorCode: null,
        lastErrorMessage: null
      });
    }

    if (!destination) {
      return finalizeJob(job.jobKey, workerId, {
        status: 'skipped',
        deliveryMode: mode,
        lastErrorCode: job.recipientRole === 'staff_group' ? 'STAFF_GROUP_NOT_CONFIGURED' : 'DESTINATION_MISSING',
        lastErrorMessage: job.recipientRole === 'staff_group' ? '尚未設定店員群組 ID' : '無有效收件目的地'
      });
    }

    if (mode === 'allowlist' && job.recipientRole === 'customer') {
      const allowlist = new Set(settings.allowlistUserIds || []);
      if (!allowlist.has(destination)) {
        return finalizeJob(job.jobKey, workerId, {
          status: 'skipped',
          deliveryMode: 'allowlist',
          lastErrorCode: 'NOT_IN_ALLOWLIST',
          lastErrorMessage: '測試名單模式：非指定測試帳號，已略過外送'
        });
      }
    }

    if (!channelAccessToken && lineClient === null) {
      return finalizeJob(job.jobKey, workerId, {
        status: 'failed',
        deliveryMode: mode,
        lastErrorCode: 'LINE_TOKEN_MISSING',
        lastErrorMessage: '尚未設定 LINE_CHANNEL_ACCESS_TOKEN'
      });
    }

    try {
      await api.pushMessage({
        to: destination,
        messages: [{ type: 'text', text: job.messageText }],
        retryKey: job.retryKey
      });
      return finalizeJob(job.jobKey, workerId, {
        status: 'accepted_by_line',
        deliveryMode: mode,
        deliveredAtMs: clock(),
        lastErrorCode: null,
        lastErrorMessage: null
      });
    } catch (error) {
      const classified = classifyPushError(error);
      if (classified.kind === 'accepted_409') {
        return finalizeJob(job.jobKey, workerId, {
          status: 'accepted_by_line',
          deliveryMode: mode,
          deliveredAtMs: clock(),
          lastErrorCode: classified.code,
          lastErrorMessage: classified.message
        });
      }
      if (classified.kind === 'retryable') {
        const nextDelay = backoffDelayMs(job.attempts);
        const nextRunAt = clock() + nextDelay;
        if (job.attempts < (Number(job.maxAttempts) || DEFAULT_MAX_ATTEMPTS) && nextRunAt < Number(job.expiresAtMs || Infinity)) {
          return finalizeJob(job.jobKey, workerId, {
            status: 'pending',
            deliveryMode: mode,
            scheduledAtMs: nextRunAt,
            lastErrorCode: classified.code,
            lastErrorMessage: classified.message
          });
        }
        return finalizeJob(job.jobKey, workerId, {
          status: 'failed',
          deliveryMode: mode,
          lastErrorCode: 'RETRY_WINDOW_EXPIRED',
          lastErrorMessage: classified.message
        });
      }
      return finalizeJob(job.jobKey, workerId, {
        status: 'failed',
        deliveryMode: mode,
        lastErrorCode: classified.code,
        lastErrorMessage: classified.message
      });
    }
  }

  async function processDueJobs({ workerId = `worker_${uuid().slice(0, 8)}`, limit = 50, leaseMs = DEFAULT_LEASE_MS } = {}) {
    requireDb();
    const claimed = await claimDueJobs({ workerId, limit, leaseMs });
    const results = [];
    for (const job of claimed) {
      const finished = await executeSingleJob(job, workerId);
      if (finished) results.push(finished);
    }
    return { workerId, claimed: claimed.length, processed: results.length, results };
  }

  function triggerImmediateDrain() {
    if (!db || !autoDrain) return;
    setImmediate(() => {
      processDueJobs({ limit: 15 }).catch(err => {
        console.warn('即時通知派送失敗（將由排程補償）:', err && err.message ? err.message : err);
      });
    });
  }

  async function fetchQuotaSummary() {
    const mode = effectiveDeliveryModeFor((await readSettings()).deliveryMode);
    if (!channelAccessToken && lineClient === null) {
      return { configured: false, mode, type: 'unknown', limit: null, used: null, usagePercent: null, alertLevel: 'none' };
    }
    try {
      const [quota, consumption] = await Promise.all([api.getQuota(), api.getQuotaConsumption()]);
      const limit = quota && quota.type === 'limited' ? Number(quota.value) : null;
      const used = Number(consumption && consumption.totalUsage) || 0;
      const usagePercent = limit && limit > 0 ? Math.round((used / limit) * 1000) / 10 : null;
      const alertLevel = usagePercent !== null && usagePercent >= 95 ? 'critical_95'
        : usagePercent !== null && usagePercent >= 80 ? 'warning_80' : 'ok';
      return { configured: true, mode, type: quota.type || 'unknown', limit, used, usagePercent, alertLevel };
    } catch (error) {
      return { configured: true, mode, type: 'error', limit: null, used: null, usagePercent: null, alertLevel: 'error', error: error.message };
    }
  }

  function publicJobSummary(job) {
    return {
      jobKey: job.jobKey,
      bookingId: job.bookingId,
      businessVersion: job.businessVersion,
      eventType: job.eventType,
      recipientRole: job.recipientRole,
      customerId: job.customerId || null,
      status: job.status,
      deliveryMode: job.deliveryMode || null,
      attempts: Number(job.attempts) || 0,
      scheduledAt: job.scheduledAtMs ? new Date(job.scheduledAtMs).toISOString() : null,
      deliveredAt: job.deliveredAtMs ? new Date(job.deliveredAtMs).toISOString() : null,
      createdAt: job.createdAtMs ? new Date(job.createdAtMs).toISOString() : null,
      lastErrorCode: job.lastErrorCode || null,
      lastErrorMessage: job.lastErrorMessage || null,
      messagePreview: cleanText(job.messageText || '', 120)
    };
  }

  async function getAdminStatus() {
    requireDb();
    const [settings, bindingsSnap, jobsSnap, quota] = await Promise.all([
      readSettings(),
      db.collection('lineBindings').get(),
      db.collection('lineNotificationJobs').get(),
      fetchQuotaSummary()
    ]);

    const activeBindings = (bindingsSnap.docs || [])
      .map(d => d.data())
      .filter(b => b && b.status === 'active' && b.lineUserId);
    const followingCount = activeBindings.filter(b => b.followStatus !== 'unfollowed').length;
    const jobs = (jobsSnap.docs || [])
      .map(d => d.data())
      .filter(Boolean)
      .sort((a, b) => Number(b.updatedAtMs || b.createdAtMs || 0) - Number(a.updatedAtMs || a.createdAtMs || 0));

    const counts = { pending: 0, processing: 0, accepted_by_line: 0, dry_run_logged: 0, skipped: 0, failed: 0, cancelled: 0 };
    for (const j of jobs) {
      if (j.status in counts) counts[j.status] += 1;
    }

    return {
      config: {
        tokenConfigured: !!channelAccessToken,
        secretConfigured: !!channelSecret,
        staffGroupConfigured: !!staffGroupId,
        testStaffGroupConfigured: !!(settings.testStaffGroupId || testStaffGroupId),
        addFriendUrlConfigured: !!addFriendUrl,
        publicAppUrl: normalizeUrl(publicAppUrl),
        webhookUrl: 'https://yuanqitang-backend.onrender.com/webhook'
      },
      settings: {
        enabled: settings.enabled !== false,
        deliveryMode: settings.deliveryMode,
        effectiveDeliveryMode: effectiveDeliveryModeFor(settings.deliveryMode),
        envDeliveryMode,
        envDryRunLocked,
        reminderLeadMinutes: settings.reminderLeadMinutes,
        enabledEvents: settings.enabledEvents,
        allowlistCount: (settings.allowlistUserIds || []).length,
        cutoffAtIso: settings.cutoffAtIso || '',
        lastWebhookSuccessAt: settings.lastWebhookSuccessAt || null,
        lastWebhookEventAt: settings.lastWebhookEventAt || null
      },
      bindings: {
        activeCount: activeBindings.length,
        followingCount,
        boundCustomerIds: activeBindings.map(b => b.customerId).slice(0, 200)
      },
      quota,
      counts,
      recentJobs: jobs.slice(0, 40).map(publicJobSummary)
    };
  }

  async function updateAdminSettings(patch = {}) {
    requireDb();
    const nowIso = new Date(clock()).toISOString();
    return db.runTransaction(async tx => {
      const current = await readSettings(tx);
      const next = { ...current };
      if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled;
      if (patch.deliveryMode !== undefined) {
        if (!VALID_DELIVERY_MODES.has(patch.deliveryMode)) {
          throw fail(400, 'INVALID_DELIVERY_MODE', '投遞模式僅限 dry_run、allowlist 或 live');
        }
        next.deliveryMode = patch.deliveryMode;
      }
      if (patch.reminderLeadMinutes !== undefined) {
        const mins = Number(patch.reminderLeadMinutes);
        if (!Number.isInteger(mins) || mins < 0 || mins > 1440) {
          throw fail(400, 'INVALID_REMINDER_MINUTES', '到店提醒提前分鐘數需為 0 至 1440 的整數');
        }
        next.reminderLeadMinutes = mins;
      }
      if (patch.enabledEvents && typeof patch.enabledEvents === 'object') {
        const merged = { ...current.enabledEvents };
        for (const key of Object.keys(DEFAULT_EVENTS)) {
          if (typeof patch.enabledEvents[key] === 'boolean') merged[key] = patch.enabledEvents[key];
        }
        next.enabledEvents = merged;
      }
      if (patch.cutoffAtIso !== undefined) {
        const raw = String(patch.cutoffAtIso || '').trim();
        if (raw && !Number.isFinite(Date.parse(raw))) {
          throw fail(400, 'INVALID_CUTOFF_TIME', '歷史單界線時間格式不正確');
        }
        next.cutoffAtIso = raw ? new Date(Date.parse(raw)).toISOString() : '';
      }
      next.updatedAt = nowIso;
      tx.set(settingsRef(), next);
      return {
        enabled: next.enabled,
        deliveryMode: next.deliveryMode,
        reminderLeadMinutes: next.reminderLeadMinutes,
        enabledEvents: next.enabledEvents,
        cutoffAtIso: next.cutoffAtIso
      };
    });
  }

  async function enqueueAdminTestSend({ targetRole = 'customer', customerId = '', message = '' } = {}) {
    requireDb();
    const nowMs = clock();
    const safeRole = targetRole === 'staff_group' ? 'staff_group' : 'customer';
    const safeCustomerId = safeRole === 'customer' ? cleanId(customerId) : '';
    if (safeRole === 'customer' && !safeCustomerId) {
      throw fail(400, 'TEST_CUSTOMER_REQUIRED', '請指定一位已綁定的測試會員 ID');
    }
    if (safeRole === 'customer') {
      const bSnap = await bindingRef(safeCustomerId).get();
      if (!bSnap.exists || bSnap.data().status !== 'active') {
        throw fail(409, 'TEST_CUSTOMER_UNBOUND', '指定的測試會員尚未完成 LINE 綁定');
      }
    }
    const key = sanitizeJobKey(`TEST_${nowMs}_${uuid().slice(0, 8)}__${safeRole}`);
    const text = cleanText(message, 250) || `【元氣堂｜系統試送測試】這是一則由店長後台發出的測試通知（${new Date(nowMs).toLocaleString('zh-TW', { timeZone: 'Asia/Taipei' })}）。`;
    await jobRef(key).set({
      jobKey: key,
      bookingId: 'ADMIN_TEST',
      businessVersion: 1,
      eventType: 'admin_test',
      recipientRole: safeRole,
      customerId: safeCustomerId || null,
      status: 'pending',
      retryKey: uuid(),
      scheduledAtMs: nowMs,
      expiresAtMs: nowMs + 15 * 60 * 1000,
      attempts: 0,
      maxAttempts: 2,
      leaseOwner: null,
      leaseUntilMs: 0,
      lastErrorCode: null,
      lastErrorMessage: null,
      messageText: text,
      actorRole: 'boss',
      createdAtMs: nowMs,
      updatedAtMs: nowMs
    });
    const run = await processDueJobs({ limit: 5 });
    const jobSnap = await jobRef(key).get();
    return { job: publicJobSummary(jobSnap.data()), runProcessed: run.processed };
  }

  async function retryJob({ jobKey }) {
    requireDb();
    const safeKey = cleanText(jobKey, 140);
    if (!safeKey) throw fail(400, 'JOB_KEY_REQUIRED', '請指定要重試的工作編號');
    const nowMs = clock();
    await db.runTransaction(async tx => {
      const ref = jobRef(safeKey);
      const snap = await tx.get(ref);
      if (!snap.exists) throw fail(404, 'JOB_NOT_FOUND', '找不到這筆通知工作');
      const cur = snap.data();
      if (!['failed', 'skipped'].includes(cur.status)) {
        throw fail(409, 'JOB_NOT_RETRYABLE', '目前狀態不允許重試（僅失敗或略過工作可安全重試）');
      }
      if (cur.eventType === 'booking_reminder' && Number(cur.expiresAtMs) > 0 && nowMs >= Number(cur.expiresAtMs)) {
        throw fail(409, 'REMINDER_EXPIRED', '預約時間已過，到店提醒不可補發');
      }
      tx.set(ref, {
        ...cur,
        status: 'pending',
        scheduledAtMs: nowMs,
        expiresAtMs: Math.max(Number(cur.expiresAtMs) || 0, nowMs + 30 * 60 * 1000),
        maxAttempts: Math.max(Number(cur.maxAttempts) || DEFAULT_MAX_ATTEMPTS, (Number(cur.attempts) || 0) + 2),
        leaseOwner: null,
        leaseUntilMs: 0,
        updatedAtMs: nowMs
      });
    });
    const run = await processDueJobs({ limit: 5 });
    const afterSnap = await jobRef(safeKey).get();
    return { job: publicJobSummary(afterSnap.data()), runProcessed: run.processed };
  }

  return {
    verifySignature,
    parseTaipeiDateTimeMs,
    formatTaipeiDateTime,
    formatServiceSummary,
    buildCustomerMessage,
    buildStaffGroupMessage,
    readSettings,
    effectiveDeliveryModeFor,
    prepareBookingNotifications,
    writeBookingNotifications,
    createLinkHandoffForUser,
    prepareAccountLink,
    completeAccountLinkEvent,
    getBindingStatus,
    updateBindingPreferences,
    unbindCustomer,
    cleanupDeletedCustomer,
    handleWebhook,
    processDueJobs,
    triggerImmediateDrain,
    getAdminStatus,
    updateAdminSettings,
    enqueueAdminTestSend,
    retryJob,
    fetchQuotaSummary
  };
}

function installLineRoutes({
  app,
  lineService,
  accountSupportService,
  db,
  readLimiter,
  customerLimiter,
  adminLimiter,
  webhookLimiter
}) {
  const statusReadLimiter = readLimiter || customerLimiter;
  const wrap = fn => async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const data = await fn(req);
      return res.json({ ok: true, ...data });
    } catch (error) {
      const status = error && error.status ? error.status : 500;
      return res.status(status).json({
        error: error && error.publicMessage ? error.publicMessage : 'LINE 通知服務暫時無法使用，請稍後再試',
        code: error && error.status ? (error.code || error.message) : 'LINE_SERVICE_FAILED'
      });
    }
  };

  async function requireBossReq(req) {
    if (!db) throw fail(503, 'DATABASE_UNAVAILABLE', '資料庫尚未連線');
    await db.runTransaction(async tx => {
      await accountSupportService.authorizeBoss(tx, req.body || {}, req);
    });
  }

  app.post('/webhook', webhookLimiter, async (req, res) => {
    try {
      const result = await lineService.handleWebhook({
        rawBody: req.rawBody,
        signature: req.get('x-line-signature'),
        body: req.body
      });
      return res.status(200).json(result);
    } catch (error) {
      const status = error && error.status ? error.status : 500;
      if (status >= 500) {
        console.error('LINE Webhook 處理失敗:', error && error.message ? error.message : error);
      }
      return res.status(status).json({ error: error && error.publicMessage ? error.publicMessage : 'Webhook 處理失敗' });
    }
  });

  app.post('/api/line/binding/status', statusReadLimiter, wrap(req => lineService.getBindingStatus(req.body || {}, req)));
  app.post('/api/line/binding/prepare-link', customerLimiter, wrap(req => lineService.prepareAccountLink(req.body || {}, req)));
  app.post('/api/line/binding/preferences', customerLimiter, wrap(req => lineService.updateBindingPreferences(req.body || {}, req)));
  app.post('/api/line/binding/unbind', customerLimiter, wrap(req => lineService.unbindCustomer(req.body || {}, req)));

  app.post('/api/admin/line/status', adminLimiter, wrap(async req => {
    await requireBossReq(req);
    return lineService.getAdminStatus();
  }));
  app.post('/api/admin/line/settings', adminLimiter, wrap(async req => {
    await requireBossReq(req);
    const settings = await lineService.updateAdminSettings(req.body && req.body.settings ? req.body.settings : req.body);
    return { settings };
  }));
  app.post('/api/admin/line/test-send', adminLimiter, wrap(async req => {
    await requireBossReq(req);
    return lineService.enqueueAdminTestSend(req.body || {});
  }));
  app.post('/api/admin/line/retry-job', adminLimiter, wrap(async req => {
    await requireBossReq(req);
    return lineService.retryJob(req.body || {});
  }));
  app.post('/api/admin/line/run-worker', adminLimiter, wrap(async req => {
    await requireBossReq(req);
    const run = await lineService.processDueJobs({ limit: 25 });
    return { claimed: run.claimed, processed: run.processed };
  }));
}

module.exports = {
  createLineNotificationService,
  installLineRoutes,
  parseTaipeiDateTimeMs,
  formatTaipeiDateTime,
  formatServiceSummary,
  buildCustomerMessage,
  buildStaffGroupMessage,
  DEFAULT_EVENTS
};
