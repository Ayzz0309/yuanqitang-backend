'use strict';

const { createStaffList } = require('./staff-live-list');
const crypto = require('node:crypto');
const C = require('./booking-correction');
const staffSchedule = require('./therapist-schedule');
const {readCatalog} = require('./service-prices-api');
const { createAuthSessionService } = require('./auth-session-service');

const TAIPEI_OFFSET_MS = 8 * 60 * 60 * 1000;

function fail(status, code, message) {
  return Object.assign(new Error(code), { status, code, publicMessage: message });
}

function cleanId(value, maxLength = 100) {
  const text = String(value || '').trim();
  return text && text.length <= maxLength && /^[A-Za-z0-9_-]+$/.test(text) ? text : '';
}

function cleanText(value, maxLength = 300) {
  return String(value == null ? '' : value).replace(/[<>\u0000-\u001f\u007f]/g, '').trim().slice(0, maxLength);
}

function normalizePhone(value) {
  let digits = String(value || '').normalize('NFKC').replace(/\D/g, '');
  if (digits.startsWith('8869') && digits.length === 12) digits = '0' + digits.slice(3);
  if (digits.startsWith('9') && digits.length === 9) digits = '0' + digits;
  return digits;
}

function validDateKey(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ''))) return false;
  const [y, m, d] = String(value).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function validTime(value) {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(String(value || ''));
}

function timeToMinutes(value) {
  const m = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(String(value || ''));
  return m && Number(m[1]) < 24 && Number(m[2]) < 60 ? Number(m[1]) * 60 + Number(m[2]) : NaN;
}

function taipeiClockString(ms) {
  const d = new Date(ms + TAIPEI_OFFSET_MS);
  return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
}

function taipeiDateKey(ms) {
  const d = new Date(ms + TAIPEI_OFFSET_MS);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

function displayDateFromKey(dateKey) {
  const parts = String(dateKey || '').split('-');
  return parts.length === 3 ? `${Number(parts[1])}/${Number(parts[2])}` : String(dateKey || '');
}

function bookingInterval(b, buffer) {
  const start = timeToMinutes(b.startTime || b.time);
  const dur = C.bookingMinutes(b) + Number(b.extraMins || 0);
  return { start, end: start + dur + buffer };
}

function bookingPayablePrice(b) {
  const payable = b && b.payablePrice !== undefined ? Number(b.payablePrice)
    : Math.max(0, Number(b && b.price || 0) - Number(b && b.discountAmount || 0));
  return Number.isFinite(payable) && payable >= 0 ? payable : 0;
}

function couponWalletKey(item, index) {
  return (item && item.id) || `LEGACY_${String((item && item.code) || 'COUPON').toUpperCase()}_${index}`;
}

function employeeTherapistId(employee) {
  if (!employee) return null;
  if (employee.therapistId) return employee.therapistId;
  const found = staffSchedule.roster.find(t => t.name === employee.name || t.id === employee.id);
  return found ? found.id : null;
}

function createBookingWriteService({ db, lineService = null, authService = null, clock = Date.now }) {
  const auth = authService || createAuthSessionService({ db, clock });

  function requireDb() {
    if (!db) throw fail(503, 'DATABASE_UNAVAILABLE', '預約寫入服務尚未連線');
  }

  async function readBedBuffer(tx) {
    const snap = await tx.get(db.collection('settings').doc('appConfig'));
    const configured = snap.exists ? Number(snap.data().bedBuffer) : NaN;
    return Number.isFinite(configured) ? Math.max(0, Math.min(120, configured)) : 10;
  }

  async function verifyCustomer(tx, body, req = null) {
    return auth.authenticateInTx(tx, { req, body, actor: body && body.actor, expectedKind: 'customer' });
  }

  async function verifyEmployee(tx, body, allowedRoles = ['boss', 'manager', 'staff'], req = null) {
    const verified = await auth.authenticateInTx(tx, { req, body, actor: body && body.actor, expectedKind: 'employee', allowedRoles });
    return { ...verified, name: cleanText((verified.data && verified.data.name) || verified.id, 80) };
  }

  async function checkBedConflictAndPrepare(tx, { booking, previousBooking = null, force = false, releaseOnly = false, buffer }) {
    const keyOf = b => (b && b.bed && C.dateKey(b) ? `${C.dateKey(b)}_bed${b.bed}` : '');
    const beforeKey = keyOf(previousBooking);
    const afterKey = releaseOnly ? '' : keyOf(booking);
    const keys = [...new Set([beforeKey, afterKey].filter(Boolean))];
    if (!keys.length) return () => {};

    const writes = [];
    const nowIso = new Date(clock()).toISOString();
    for (const lockId of keys) {
      const ref = db.collection('bedLocks').doc(lockId);
      const snap = await tx.get(ref);
      const data = snap.exists ? snap.data() : {};
      const kept = (Array.isArray(data.reservations) ? data.reservations : [])
        .filter(row => row && row.bookingId !== booking.id);
      if (lockId === afterKey) {
        const nextInterval = bookingInterval(booking, buffer);
        if (!force) {
          await staffSchedule.checkAdjacentBedDays(booking, nextInterval, buffer, async day =>
            (await tx.get(db.collection('bedLocks').doc(day + '_bed' + booking.bed))).data()?.reservations);
          const dayBookingsSnap = await tx.get(db.collection('bookings').where('dateKey', '==', C.dateKey(booking)));
          const otherBookings = (dayBookingsSnap.docs || [])
            .filter(d => d.id !== booking.id)
            .map(d => d.data())
            .filter(row => row && row.status !== 'declined' && Number(row.bed) === Number(booking.bed))
            .map(row => bookingInterval(row, buffer));
          const comparisons = kept.filter(r => r.status !== 'declined').concat(otherBookings);
          const conflict = comparisons.some(other => nextInterval.start < Number(other.end) && nextInterval.end > Number(other.start));
          if (conflict) throw fail(409, 'BED_CONFLICT', '這個床位與其他預約時段重疊，請重新選擇床位或時間');
        }
        kept.push({
          bookingId: booking.id,
          start: nextInterval.start,
          end: nextInterval.end,
          status: booking.status || 'new',
          updatedAt: nowIso
        });
        writes.push([ref, { ...data, dateKey: C.dateKey(booking), bed: booking.bed, reservations: kept, _updated: nowIso }]);
      } else {
        writes.push([ref, { ...data, reservations: kept, _updated: nowIso }]);
      }
    }
    return () => {
      for (const [ref, payload] of writes) tx.set(ref, payload);
    };
  }

  async function guardStaffInTx(tx, current, next) {
    const lockRef = key => db.collection('bedLocks').doc(key);
    const bumps = [];
    await staffSchedule.guard(current, next, {
      async clock(id) { return (await tx.get(db.collection('clocks').doc(id))).data(); },
      async scheduleDoc(key) { return (await tx.get(db.collection('schedules').doc(key))).data(); },
      async revision(key) {
        const snap = await tx.get(lockRef(key));
        return Number(snap.exists && snap.data() && snap.data().revision) || 0;
      },
      async openBookings() {
        const results = await Promise.all(['new', 'accepted'].map(status =>
          tx.get(db.collection('bookings').where('status', '==', status))
        ));
        return results.flatMap(r => (r.docs || []).map(doc => ({ ...doc.data(), id: doc.id })));
      },
      async employee(id) {
        const snap = await tx.get(db.collection('employees').doc(id));
        return snap.exists ? snap.data() : null;
      },
      bump(key, revision) {
        bumps.push([lockRef(key), { revision }]);
      }
    });
    return () => {
      for (const [ref, payload] of bumps) tx.set(ref, payload);
    };
  }

  async function validateServiceItems(tx, rawItems, { allowCustomPrice = false } = {}) {
    const items = C.normalizeItems(rawItems);
    const {services: catalog} = await readCatalog(db, tx);
    const customSnap = await tx.get(db.collection('settings').doc('customSvcs'));
    const customs = customSnap.exists && Array.isArray(customSnap.data().list) ? customSnap.data().list : [];
    for (const row of items) {
      const preset = typeof row.id === 'number' ? catalog.find(s => s.id === row.id) : null;
      const custom = typeof row.id === 'string' ? customs.find(s => `custom_${s.id}` === row.id) : null;
      if ((preset && row.name !== preset.name) || (custom && row.name !== custom.name)) {
        throw fail(400, 'SERVICE_ID_MISMATCH', '服務編號與名稱不符，請重新選擇服務');
      }
      if (!allowCustomPrice) {
        const presetMatch = preset && preset.prices.some(p => p.p === row.price && C.duration(p.l, C.duration(preset.prices[0].l)) === row.durationMinutes);
        const customMatch = custom && Number(custom.price) === row.price && Number(custom.dur) === row.durationMinutes;
        if (!presetMatch && !customMatch) {
          throw fail(400, 'SERVICE_OPTION_INVALID', '請選擇有效的服務項目與價格');
        }
      }
    }
    return items;
  }

  async function createCustomerBooking(body = {}, req = null) {
    requireDb();
    const bInput = body.booking && typeof body.booking === 'object' ? body.booking : body;
    const bookingId = cleanId(bInput.id || `B${clock().toString(36).toUpperCase()}`, 60);
    const dateKey = String(bInput.dateKey || '').trim();
    const time = String(bInput.time || '').trim();
    const bed = bInput.bed ? Number(bInput.bed) : null;
    if (!bookingId || !validDateKey(dateKey) || !validTime(time)) {
      throw fail(400, 'BOOKING_INPUT_INVALID', '預約日期或時段格式不正確');
    }
    if (bed !== null && (!Number.isInteger(bed) || bed < 1 || bed > 10)) {
      throw fail(400, 'BED_INVALID', '床位編號不正確');
    }

    const result = await db.runTransaction(async tx => {
      const customer = await verifyCustomer(tx, body, req);
      const bookingRef = db.collection('bookings').doc(bookingId);
      const existingSnap = await tx.get(bookingRef);
      if (existingSnap.exists) throw fail(409, 'BOOKING_EXISTS', '此預約編號已存在，請重新送出');

      const items = await validateServiceItems(tx, bInput.items, { allowCustomPrice: false });
      const durationMinutes = items.reduce((sum, row) => sum + row.durationMinutes, 0);
      const subtotal = items.reduce((sum, row) => sum + row.price, 0);
      const startMins = timeToMinutes(time);
      if (!staffSchedule.fitsCustomerHours(time, durationMinutes)) {
        throw fail(409, 'OUTSIDE_BUSINESS_HOURS', '請選擇 10:00 至 22:00 開始的時段');
      }

      const therapistId = bInput.therapistId && bInput.therapistId !== 'none' ? cleanId(bInput.therapistId, 30) : null;
      const therapistObj = therapistId ? staffSchedule.roster.find(t => t.id === therapistId) : null;
      if (therapistId && !therapistObj) throw fail(400, 'THERAPIST_INVALID', '指定的師傅不存在');

      const nowMs = clock();
      const nowIso = new Date(nowMs).toISOString();
      const savedBooking = {
        id: bookingId,
        custId: customer.id,
        name: cleanText(customer.data.name || bInput.name, 80),
        phone: cleanText(customer.data.phone || bInput.phone, 30),
        svc: cleanText(items.map(r => r.name).join(' ＋ '), 500),
        items,
        dur: `${durationMinutes}分`,
        durationMinutes,
        price: subtotal,
        subtotalPrice: subtotal,
        originalPrice: subtotal,
        discountAmount: 0,
        payablePrice: subtotal,
        date: displayDateFromKey(dateKey),
        dateKey,
        year: Number(dateKey.slice(0, 4)),
        time,
        status: 'new',
        lineId: cleanText(customer.data.lineId || '', 80),
        note: cleanText(bInput.note || '', 500),
        bed,
        startTime: null,
        endTime: null,
        extraMins: 0,
        therapistId: therapistObj ? therapistObj.id : null,
        therapistName: therapistObj ? therapistObj.name : null,
        acceptedBy: null,
        acceptedAt: null,
        notificationVersion: 1,
        createdAt: nowIso,
        createdAtTimestamp: nowMs,
        _updated: nowIso
      };

      let savedCustomer = null;
      const couponId = cleanText(bInput.couponId || '', 80);
      if (couponId) {
        const wallet = Array.isArray(customer.data.coupons) ? customer.data.coupons.map(c => ({ ...c })) : [];
        const idx = wallet.findIndex((item, i) => couponWalletKey(item, i) === couponId);
        if (idx < 0) throw fail(409, 'COUPON_UNAVAILABLE', '找不到所選優惠券');
        const coupon = wallet[idx];
        if (coupon.used || coupon.status === 'used' || coupon.status === 'reserved' || coupon.status === 'void') {
          throw fail(409, 'COUPON_UNAVAILABLE', '此優惠券目前無法使用');
        }
        if (coupon.eligibility === 'new_member' && customer.data.isMember !== true) {
          throw fail(409, 'COUPON_UNAVAILABLE', '此券限已完成登記的會員使用');
        }
        const discount = C.discountFor(coupon, items, dateKey);
        if (discount <= 0) throw fail(409, 'COUPON_NO_DISCOUNT', '此優惠券無法套用於本次預約');
        const reserved = { ...coupon, id: coupon.id || couponId, status: 'reserved', used: false, reservedBookingId: bookingId, reservedAt: nowIso };
        wallet[idx] = reserved;
        savedCustomer = { ...customer.data, coupons: wallet, couponUpdatedAt: nowIso };
        savedBooking.discountAmount = discount;
        savedBooking.payablePrice = Math.max(0, subtotal - discount);
        savedBooking.coupon = {
          instanceId: reserved.id,
          campaignId: reserved.campaignId || reserved.code || '',
          code: reserved.code || '',
          name: reserved.name || reserved.desc || reserved.code || '優惠券',
          type: reserved.type,
          value: Number(reserved.value) || 0,
          minSpend: Number(reserved.minSpend) || 0,
          maxDiscount: Number(reserved.maxDiscount) || 0,
          eligibility: reserved.eligibility || '',
          validFrom: reserved.validFrom || '',
          validUntil: reserved.validUntil || '',
          validDays: Number(reserved.validDays) || 0,
          serviceScope: reserved.serviceScope || 'all',
          applicableServiceIds: Array.isArray(reserved.applicableServiceIds) ? reserved.applicableServiceIds : [],
          applicableServiceNames: Array.isArray(reserved.applicableServiceNames) ? reserved.applicableServiceNames : [],
          scopeLabel: reserved.scopeLabel || '全部服務項目',
          eligibleSubtotal: C.eligibleSubtotal(reserved, items),
          discountAmount: discount,
          status: 'reserved'
        };
        savedBooking.couponStatus = 'reserved';
      }

      const buffer = await readBedBuffer(tx);
      const writeBeds = await checkBedConflictAndPrepare(tx, { booking: savedBooking, buffer });
      const writeStaff = await guardStaffInTx(tx, null, savedBooking);
      const preparedNotice = lineService
        ? await lineService.prepareBookingNotifications(tx, { eventType: 'booking_created', booking: savedBooking, actorRole: 'customer' })
        : null;

      tx.set(bookingRef, savedBooking);
      if (savedCustomer) tx.set(customer.ref, savedCustomer);
      writeBeds();
      writeStaff();
      const noticeMeta = preparedNotice ? lineService.writeBookingNotifications(tx, preparedNotice) : { enqueuedJobKeys: [] };

      return {
        booking: savedBooking,
        customer: savedCustomer ? { id: customer.id, coupons: savedCustomer.coupons } : null,
        notificationJobs: noticeMeta.enqueuedJobKeys,
        lineBound: !!(preparedNotice && preparedNotice.binding && preparedNotice.binding.status === 'active')
      };
    });

    if (lineService && result.notificationJobs.length > 0) lineService.triggerImmediateDrain();
    return result;
  }

  async function createManualBooking(body = {}, req = null) {
    requireDb();
    const bInput = body.booking && typeof body.booking === 'object' ? body.booking : body;
    const bookingId = cleanId(bInput.id || `B${clock().toString(36).toUpperCase()}M`, 60);
    const dateKey = String(bInput.dateKey || '').trim();
    const time = String(bInput.time || '').trim();
    const name = cleanText(bInput.name, 80);
    const phone = normalizePhone(bInput.phone || '');
    const storedPhone = /^09\d{8}$/.test(phone) ? phone : cleanText(bInput.phone || '', 30);
    const bed = bInput.bed ? Number(bInput.bed) : null;
    if (!bookingId || !name || !validDateKey(dateKey) || !validTime(time)) {
      throw fail(400, 'MANUAL_INPUT_INVALID', '手動預約必填欄位不完整或格式不正確');
    }

    const result = await db.runTransaction(async tx => {
      const actor = await verifyEmployee(tx, body, ['boss', 'manager'], req);
      const bookingRef = db.collection('bookings').doc(bookingId);
      const existingSnap = await tx.get(bookingRef);
      if (existingSnap.exists) throw fail(409, 'BOOKING_EXISTS', '此預約編號已存在');

      const items = await validateServiceItems(tx, bInput.items, { allowCustomPrice: actor.role === 'boss' });
      const durationMinutes = items.reduce((sum, row) => sum + row.durationMinutes, 0);
      const subtotal = items.reduce((sum, row) => sum + row.price, 0);

      let verifiedCustId = 'MANUAL';
      const explicitMemberId = cleanId(bInput.memberCustomerId || '');
      if (explicitMemberId && explicitMemberId !== 'MANUAL') {
        const mSnap = await tx.get(db.collection('customers').doc(explicitMemberId));
        if (mSnap.exists) {
          const hasCred = await auth.hasStoredLoginCredential(tx, 'customer', explicitMemberId, mSnap.data());
          if (hasCred) verifiedCustId = mSnap.id;
        }
      }

      const therapistId = bInput.therapistId && bInput.therapistId !== 'none' ? cleanId(bInput.therapistId, 30) : null;
      const therapistObj = therapistId ? staffSchedule.roster.find(t => t.id === therapistId) : null;
      const supportId = bInput.supportId ? cleanId(bInput.supportId, 30) : null;
      const supportObj = supportId ? staffSchedule.roster.find(t => t.id === supportId) : null;

      let acceptEmpId = actor.id;
      let acceptEmpName = actor.name;
      if (therapistObj) {
        const empList = await tx.get(db.collection('employees'));
        const matched = (empList.docs || []).find(d => employeeTherapistId(d.data()) === therapistObj.id);
        if (matched) {
          acceptEmpId = matched.id;
          acceptEmpName = cleanText(matched.data().name || matched.id, 80);
        }
      }

      let customerWrite = null;
      let wasMember = false;
      if (bInput.syncCustomerRecord === true && storedPhone) {
        const allCustomers = await tx.get(db.collection('customers'));
        const matchedDoc = (allCustomers.docs || []).find(d => normalizePhone(d.data() && d.data().phone) === normalizePhone(storedPhone));
        const nowIsoForCust = new Date(clock()).toISOString();
        if (matchedDoc) {
          const curCust = matchedDoc.data() || {};
          wasMember = curCust.isMember === true;
          const nextBookCount = (Number(curCust.bookCount) || 0) + 1;
          const updatedCust = {
            ...curCust,
            bookCount: nextBookCount,
            ...(nextBookCount >= 3 ? { isVip: true } : {}),
            ...(bInput.isMember === true ? {
              isMember: true,
              memberSince: wasMember ? (curCust.memberSince || nowIsoForCust) : nowIsoForCust,
              phone: storedPhone,
              phoneVerified: curCust.phoneVerified === true
            } : {}),
            _updated: nowIsoForCust
          };
          customerWrite = { ref: db.collection('customers').doc(matchedDoc.id), id: matchedDoc.id, data: updatedCust };
        } else {
          const newCustId = `C${clock().toString(36).toUpperCase()}`;
          const newCust = {
            id: newCustId,
            name,
            phone: storedPhone,
            lineId: cleanText(bInput.lineId || '', 80),
            coupons: [],
            accountType: 'manual',
            hasLoginAccount: false,
            bookCount: 1,
            isNew: true,
            isMember: bInput.isMember === true,
            memberSince: bInput.isMember === true ? nowIsoForCust : null,
            phoneVerified: false,
            createdAt: nowIsoForCust,
            _updated: nowIsoForCust
          };
          customerWrite = { ref: db.collection('customers').doc(newCustId), id: newCustId, data: newCust };
        }
      }

      const nowMs = clock();
      const nowIso = new Date(nowMs).toISOString();
      const savedBooking = {
        id: bookingId,
        custId: verifiedCustId,
        name,
        phone: storedPhone,
        svc: cleanText(items.map(r => r.name).join(' ＋ '), 500),
        items,
        dur: `${durationMinutes}分`,
        durationMinutes,
        price: subtotal,
        subtotalPrice: subtotal,
        originalPrice: subtotal,
        discountAmount: 0,
        payablePrice: subtotal,
        date: displayDateFromKey(dateKey),
        dateKey,
        year: Number(dateKey.slice(0, 4)),
        time,
        bed,
        therapistId: therapistObj ? therapistObj.id : null,
        therapistName: therapistObj ? therapistObj.name : null,
        supportId: supportObj ? supportObj.id : null,
        supportName: supportObj ? supportObj.name : null,
        startTime: null,
        endTime: null,
        extraMins: 0,
        status: 'accepted',
        lineId: cleanText(bInput.lineId || '', 80),
        note: cleanText(bInput.note || '', 500),
        acceptedBy: acceptEmpId,
        acceptedByName: acceptEmpName,
        bookingSource: 'manual',
        managedBy: actor.id,
        managedByName: actor.name,
        acceptedAt: taipeiClockString(nowMs),
        acceptedAtTimestamp: nowMs,
        isNew: bInput.isNew === true,
        isMember: bInput.isMember === true,
        notificationVersion: 1,
        createdAt: nowIso,
        createdAtTimestamp: nowMs,
        _updated: nowIso
      };

      if (actor.role === 'boss') savedBooking.flexibleHours = !staffSchedule.fullyWithinHours(time, durationMinutes);
      const buffer = await readBedBuffer(tx);
      const writeBeds = await checkBedConflictAndPrepare(tx, { booking: savedBooking, buffer });
      const writeStaff = await guardStaffInTx(tx, null, savedBooking);
      const preparedNotice = lineService
        ? await lineService.prepareBookingNotifications(tx, { eventType: 'booking_confirmed', booking: savedBooking, actorRole: actor.role })
        : null;

      tx.set(bookingRef, savedBooking);
      if (customerWrite) tx.set(customerWrite.ref, customerWrite.data);
      writeBeds();
      writeStaff();
      const noticeMeta = preparedNotice ? lineService.writeBookingNotifications(tx, preparedNotice) : { enqueuedJobKeys: [] };

      let safeCustomer = null;
      if (customerWrite) {
        const { pw, ...rest } = customerWrite.data;
        safeCustomer = { id: customerWrite.id, ...rest };
      }

      return { booking: savedBooking, customer: safeCustomer, wasMember, notificationJobs: noticeMeta.enqueuedJobKeys };
    });

    if (lineService && result.notificationJobs.length > 0) lineService.triggerImmediateDrain();
    return result;
  }

  async function acceptBooking(body = {}, req = null) {
    requireDb();
    const bookingId = cleanId(body.bookingId);
    if (!bookingId) throw fail(400, 'BOOKING_ID_REQUIRED', '缺少預約編號');

    const result = await db.runTransaction(async tx => {
      const actor = await verifyEmployee(tx, body, ['boss', 'manager'], req);
      const ref = db.collection('bookings').doc(bookingId);
      const snap = await tx.get(ref);
      if (!snap.exists) throw fail(404, 'BOOKING_NOT_FOUND', '找不到這筆預約');
      const current = { id: bookingId, ...snap.data() };
      if (current.status !== 'new') throw fail(409, 'BOOKING_ALREADY_ACCEPTED', '此預約已被其他員工接走或狀態已變更');

      const requestedTh = body.therapistId !== undefined ? body.therapistId : current.therapistId;
      const therapistId = requestedTh && requestedTh !== 'none' ? cleanId(requestedTh, 30) : null;
      const therapistObj = therapistId ? staffSchedule.roster.find(t => t.id === therapistId) : null;

      let assigneeId = actor.id;
      let assigneeName = actor.name;
      if (therapistObj) {
        const empList = await tx.get(db.collection('employees'));
        const matched = (empList.docs || []).find(d => employeeTherapistId(d.data()) === therapistObj.id);
        if (matched) {
          assigneeId = matched.id;
          assigneeName = cleanText(matched.data().name || matched.id, 80);
        }
      }

      const nowMs = clock();
      const nowIso = new Date(nowMs).toISOString();
      const next = {
        ...current,
        status: 'accepted',
        acceptedBy: assigneeId,
        acceptedByName: assigneeName,
        therapistId: therapistObj ? therapistObj.id : null,
        therapistName: therapistObj ? therapistObj.name : null,
        managedBy: actor.id,
        managedByName: actor.name,
        acceptedAt: taipeiClockString(nowMs),
        acceptedAtTimestamp: nowMs,
        notificationVersion: (Number(current.notificationVersion) || 1) + 1,
        _updated: nowIso
      };

      const buffer = await readBedBuffer(tx);
      const writeBeds = next.bed
        ? await checkBedConflictAndPrepare(tx, { booking: next, previousBooking: current, force: false, buffer })
        : () => {};
      const writeStaff = await guardStaffInTx(tx, current, next);
      const preparedNotice = lineService
        ? await lineService.prepareBookingNotifications(tx, { eventType: 'booking_confirmed', booking: next, previousBooking: current, actorRole: actor.role })
        : null;

      tx.set(ref, next);
      writeBeds();
      writeStaff();
      const noticeMeta = preparedNotice ? lineService.writeBookingNotifications(tx, preparedNotice) : { enqueuedJobKeys: [] };

      return { booking: next, notificationJobs: noticeMeta.enqueuedJobKeys };
    });

    if (lineService && result.notificationJobs.length > 0) lineService.triggerImmediateDrain();
    return result;
  }

  async function editBooking(body = {}, req = null) {
    requireDb();
    const bookingId = cleanId(body.bookingId);
    const changes = body.changes && typeof body.changes === 'object' ? body.changes : body;
    const dateKey = String(changes.dateKey || '').trim();
    const time = String(changes.time || '').trim();
    if (!bookingId || !validDateKey(dateKey) || !validTime(time)) {
      throw fail(400, 'EDIT_INPUT_INVALID', '請填寫正確的預約日期與時間（HH:MM）');
    }

    const result = await db.runTransaction(async tx => {
      const actor = await verifyEmployee(tx, body, ['boss', 'manager'], req);
      const force = body.force === true && actor.role === 'boss';
      const ref = db.collection('bookings').doc(bookingId);
      const snap = await tx.get(ref);
      if (!snap.exists) throw fail(404, 'BOOKING_NOT_FOUND', '找不到這筆預約');
      const current = { id: bookingId, ...snap.data() };
      if (!['new', 'accepted'].includes(current.status)) {
        throw fail(409, 'BOOKING_STATE_CHANGED', '此狀態的預約無法修改');
      }
      if (body.expectedUpdated && current._updated && body.expectedUpdated !== current._updated) {
        throw fail(409, 'BOOKING_CHANGED', '預約已在其他裝置變更，請重新開啟後再修改');
      }
      if (current.coupon && ((current.coupon.validFrom && dateKey < current.coupon.validFrom) || (current.coupon.validUntil && dateKey > current.coupon.validUntil))) {
        throw fail(409, 'COUPON_DATE_OUT_OF_RANGE', '新日期超出已鎖定優惠券的有效期');
      }

      const newBed = changes.bed ? Number(changes.bed) : null;
      const newThId = changes.therapistId && changes.therapistId !== 'none' ? cleanId(changes.therapistId, 30) : null;
      const thObj = newThId ? staffSchedule.roster.find(t => t.id === newThId) : null;
      const nowMs = clock();
      const nowIso = new Date(nowMs).toISOString();

      let assigneePatch = {};
      if (current.status === 'accepted' && (current.therapistId || null) !== newThId) {
        const empList = await tx.get(db.collection('employees'));
        const matched = thObj ? (empList.docs || []).find(d => employeeTherapistId(d.data()) === thObj.id) : null;
        assigneePatch = {
          acceptedBy: matched ? matched.id : actor.id,
          acceptedByName: matched ? cleanText(matched.data().name || matched.id, 80) : actor.name
        };
      }

      const scheduleChanged = C.dateKey(current) !== dateKey || String(current.time || '') !== time;
      const next = {
        ...current,
        name: cleanText(changes.name || current.name, 80),
        phone: cleanText(changes.phone !== undefined ? changes.phone : current.phone, 30),
        date: displayDateFromKey(dateKey),
        dateKey,
        year: Number(dateKey.slice(0, 4)),
        time,
        bed: newBed,
        note: cleanText(changes.note !== undefined ? changes.note : current.note, 500),
        therapistId: thObj ? thObj.id : null,
        therapistName: thObj ? thObj.name : '',
        ...assigneePatch,
        notificationVersion: (Number(current.notificationVersion) || 1) + (scheduleChanged ? 1 : 0),
        _updated: nowIso
      };

      if (actor.role === 'boss') next.flexibleHours = !staffSchedule.fullyWithinHours(next.startTime || time, C.bookingMinutes(next) + Number(next.extraMins || 0));
      const buffer = await readBedBuffer(tx);
      const writeBeds = await checkBedConflictAndPrepare(tx, { booking: next, previousBooking: current, force, buffer });
      const writeStaff = await guardStaffInTx(tx, current, next);
      const preparedNotice = lineService && scheduleChanged
        ? await lineService.prepareBookingNotifications(tx, { eventType: 'booking_rescheduled', booking: next, previousBooking: current, actorRole: actor.role })
        : null;

      tx.set(ref, next);
      writeBeds();
      writeStaff();
      const noticeMeta = preparedNotice ? lineService.writeBookingNotifications(tx, preparedNotice) : { enqueuedJobKeys: [] };

      return { booking: next, scheduleChanged, notificationJobs: noticeMeta.enqueuedJobKeys };
    });

    if (lineService && result.notificationJobs.length > 0) lineService.triggerImmediateDrain();
    return result;
  }

  async function cancelOrDeclineBooking(body = {}, mode = 'cancel', req = null) {
    requireDb();
    const bookingId = cleanId(body.bookingId);
    if (!bookingId) throw fail(400, 'BOOKING_ID_REQUIRED', '缺少預約編號');
    const actorKind = body.actorKind === 'customer' ? 'customer' : 'employee';
    if (mode === 'decline' && actorKind !== 'employee') {
      throw fail(403, 'ROLE_DENIED', '只有店家可以婉拒預約');
    }

    const result = await db.runTransaction(async tx => {
      const actor = actorKind === 'customer'
        ? await verifyCustomer(tx, body, req)
        : await verifyEmployee(tx, body, mode === 'decline' ? ['boss', 'manager'] : ['boss', 'manager', 'staff'], req);

      const ref = db.collection('bookings').doc(bookingId);
      const snap = await tx.get(ref);
      if (!snap.exists) throw fail(404, 'BOOKING_NOT_FOUND', '找不到這筆預約');
      const current = { id: bookingId, ...snap.data() };

      if (mode === 'decline') {
        if (current.status !== 'new') throw fail(409, 'BOOKING_STATE_CHANGED', '預約狀態已被其他人更新，無法婉拒');
      } else if (actorKind === 'customer') {
        if (current.custId !== actor.id) throw fail(403, 'NOT_OWNER', '無法取消不屬於此帳號的預約');
        if (!['new', 'accepted'].includes(current.status) || current.startTime) {
          throw fail(409, 'BOOKING_STATE_CHANGED', '服務已開始或狀態已變更，請直接聯絡店家');
        }
      } else {
        const canManage = ['boss', 'manager'].includes(actor.role);
        if (!canManage && current.acceptedBy !== actor.id) {
          throw fail(403, 'NOT_OWNER', '只能取消自己承接的預約');
        }
        if (current.status !== 'accepted' || current.startTime) {
          throw fail(409, 'BOOKING_STATE_CHANGED', '預約已開始或狀態已變更，無法取消');
        }
      }

      const nowMs = clock();
      const nowIso = new Date(nowMs).toISOString();
      const next = {
        ...current,
        status: 'declined',
        ...(mode === 'decline'
          ? { declinedAt: taipeiClockString(nowMs), declinedTimestamp: nowMs, declinedBy: actor.id }
          : { cancelledAt: taipeiClockString(nowMs), cancelledTimestamp: nowMs, cancelledBy: actorKind === 'customer' ? 'customer' : actor.id }),
        notificationVersion: (Number(current.notificationVersion) || 1) + 1,
        _updated: nowIso
      };

      let customerRefToWrite = null;
      let savedCustomer = null;
      if (current.coupon && current.coupon.instanceId && current.custId && current.custId !== 'MANUAL') {
        const custRef = db.collection('customers').doc(current.custId);
        const custSnap = actorKind === 'customer' && current.custId === actor.id
          ? { exists: true, data: () => actor.data }
          : await tx.get(custRef);
        if (custSnap.exists) {
          const custData = custSnap.data();
          const wallet = Array.isArray(custData.coupons) ? custData.coupons.map(c => ({ ...c })) : [];
          const idx = wallet.findIndex((item, i) => couponWalletKey(item, i) === current.coupon.instanceId);
          if (idx >= 0 && wallet[idx].status === 'reserved' && wallet[idx].reservedBookingId === bookingId) {
            const released = { ...wallet[idx], status: 'available', used: false, releasedAt: nowIso };
            delete released.reservedBookingId;
            delete released.reservedAt;
            wallet[idx] = released;
            customerRefToWrite = custRef;
            savedCustomer = { ...custData, coupons: wallet, couponUpdatedAt: nowIso };
          }
        }
        next.coupon = { ...current.coupon, status: 'released' };
        next.couponStatus = 'released';
      }

      const buffer = await readBedBuffer(tx);
      const writeBeds = await checkBedConflictAndPrepare(tx, { booking: next, previousBooking: current, releaseOnly: true, buffer });
      const eventType = mode === 'decline' ? 'booking_declined' : 'booking_cancelled';
      const actorRole = actorKind === 'customer' ? 'customer' : actor.role;
      const preparedNotice = lineService
        ? await lineService.prepareBookingNotifications(tx, { eventType, booking: next, previousBooking: current, actorRole })
        : null;

      tx.set(ref, next);
      if (customerRefToWrite && savedCustomer) tx.set(customerRefToWrite, savedCustomer);
      writeBeds();
      const noticeMeta = preparedNotice ? lineService.writeBookingNotifications(tx, preparedNotice) : { enqueuedJobKeys: [] };

      return {
        booking: next,
        customer: savedCustomer ? { id: current.custId, coupons: savedCustomer.coupons } : null,
        notificationJobs: noticeMeta.enqueuedJobKeys
      };
    });

    if (lineService && result.notificationJobs.length > 0) lineService.triggerImmediateDrain();
    return result;
  }

  async function startBooking(body = {}, req = null) {
    requireDb();
    const bookingId = cleanId(body.bookingId);
    if (!bookingId) throw fail(400, 'BOOKING_ID_REQUIRED', '缺少預約編號');

    return db.runTransaction(async tx => {
      const actor = await verifyEmployee(tx, body, ['boss', 'manager', 'staff'], req);
      const ref = db.collection('bookings').doc(bookingId);
      const snap = await tx.get(ref);
      if (!snap.exists) throw fail(404, 'BOOKING_NOT_FOUND', '找不到這筆預約');
      const current = { id: bookingId, ...snap.data() };
      if (current.status !== 'accepted' || current.startTime) {
        throw fail(409, 'BOOKING_STATE_CHANGED', '此預約已在其他裝置開始或狀態已變更');
      }
      const canManage = ['boss', 'manager'].includes(actor.role);
      if (!canManage && current.acceptedBy !== actor.id) {
        throw fail(403, 'NOT_OWNER', '只能開始自己承接的服務');
      }
      const nowMs = clock();
      const nowIso = new Date(nowMs).toISOString();
      const duration = C.bookingMinutes(current);
      const next = {
        ...current,
        startTime: taipeiClockString(nowMs),
        startTimestamp: nowMs,
        startDateKey: taipeiDateKey(nowMs),
        endTime: null,
        endTimestamp: null,
        durMins: duration,
        durationMinutes: duration,
        extraMins: Number(current.extraMins) || 0,
        _updated: nowIso
      };
      const buffer = await readBedBuffer(tx);
      const writeBeds = next.bed
        ? await checkBedConflictAndPrepare(tx, { booking: next, previousBooking: current, force: true, buffer })
        : () => {};
      const writeStaff = await guardStaffInTx(tx, current, next);
      tx.set(ref, next);
      writeBeds();
      writeStaff();
      return { booking: next };
    });
  }

  async function addTimeBooking(body = {}, req = null) {
    requireDb();
    const bookingId = cleanId(body.bookingId);
    const mins = Number(body.mins);
    if (!bookingId) throw fail(400, 'BOOKING_ID_REQUIRED', '缺少預約編號');
    if (!Number.isInteger(mins) || mins <= 0 || mins > 720) {
      throw fail(400, 'MINS_INVALID', '加時分鐘需為 1 至 720 分鐘');
    }

    return db.runTransaction(async tx => {
      const actor = await verifyEmployee(tx, body, ['boss', 'manager', 'staff'], req);
      const ref = db.collection('bookings').doc(bookingId);
      const snap = await tx.get(ref);
      if (!snap.exists) throw fail(404, 'BOOKING_NOT_FOUND', '找不到這筆預約');
      const current = { id: bookingId, ...snap.data() };
      if (current.status !== 'accepted' || current.endTime) {
        throw fail(409, 'BOOKING_STATE_CHANGED', '服務已完成或狀態已變更，無法加時');
      }
      const canManage = ['boss', 'manager'].includes(actor.role);
      if (!canManage && current.acceptedBy !== actor.id) {
        throw fail(403, 'NOT_OWNER', '只能替自己承接的服務加時');
      }
      const extra = (Number(current.extraMins) || 0) + mins;
      if (extra > 1440) throw fail(409, 'TOO_MUCH_TIME', '累計加時不可超過 1440 分鐘');
      const nowIso = new Date(clock()).toISOString();
      const next = { ...current, extraMins: extra, _updated: nowIso };
      const buffer = await readBedBuffer(tx);
      const writeBeds = next.bed
        ? await checkBedConflictAndPrepare(tx, { booking: next, previousBooking: current, force: true, buffer })
        : () => {};
      const writeStaff = await guardStaffInTx(tx, current, next);
      tx.set(ref, next);
      writeBeds();
      writeStaff();
      return { booking: next };
    });
  }

  async function finishBooking(body = {}, req = null) {
    requireDb();
    const bookingId = cleanId(body.bookingId);
    if (!bookingId) throw fail(400, 'BOOKING_ID_REQUIRED', '缺少預約編號');

    return db.runTransaction(async tx => {
      const actor = await verifyEmployee(tx, body, ['boss', 'manager', 'staff'], req);
      const ref = db.collection('bookings').doc(bookingId);
      const snap = await tx.get(ref);
      if (!snap.exists) throw fail(404, 'BOOKING_NOT_FOUND', '找不到這筆預約');
      const current = { id: bookingId, ...snap.data() };
      if (current.status !== 'accepted' || !current.startTime || current.endTime) {
        throw fail(409, 'BOOKING_STATE_CHANGED', '此服務已在其他裝置結束或狀態已變更');
      }
      const canManage = ['boss', 'manager'].includes(actor.role);
      if (!canManage && current.acceptedBy !== actor.id) {
        throw fail(403, 'NOT_OWNER', '只能結束自己承接的服務');
      }

      const nowMs = clock();
      const nowIso = new Date(nowMs).toISOString();
      const startMs = Number(current.startTimestamp) || 0;
      const basePrice = bookingPayablePrice(current);
      const originalPrice = Number(current.subtotalPrice !== undefined ? current.subtotalPrice : current.price) || 0;
      const bookedMins = C.bookingMinutes(current) + (Number(current.extraMins) || 0);
      const actualElapsedMins = startMs > 0 ? Math.max(0, Math.round((nowMs - startMs) / 60000)) : bookedMins;
      const next = {
        ...current,
        endTime: taipeiClockString(nowMs),
        endTimestamp: nowMs,
        status: 'done',
        actualElapsedMins,
        actualMins: bookedMins,
        completedMins: bookedMins,
        finalPrice: basePrice,
        priceDiff: basePrice - originalPrice,
        _updated: nowIso
      };

      let custRef = null;
      let savedCustomer = null;
      if (current.coupon && current.coupon.instanceId && current.custId && current.custId !== 'MANUAL') {
        custRef = db.collection('customers').doc(current.custId);
        const custSnap = await tx.get(custRef);
        if (custSnap.exists) {
          const custData = custSnap.data();
          const wallet = Array.isArray(custData.coupons) ? custData.coupons.map(c => ({ ...c })) : [];
          const idx = wallet.findIndex((item, i) => couponWalletKey(item, i) === current.coupon.instanceId);
          if (idx >= 0 && wallet[idx].status === 'reserved' && wallet[idx].reservedBookingId === bookingId) {
            wallet[idx] = { ...wallet[idx], status: 'used', used: true, usedAt: nowIso, usedBookingId: bookingId };
            savedCustomer = { ...custData, coupons: wallet, couponUpdatedAt: nowIso };
          }
        }
        next.coupon = { ...current.coupon, status: 'used' };
        next.couponStatus = 'used';
      }

      const buffer = await readBedBuffer(tx);
      const writeBeds = next.bed
        ? await checkBedConflictAndPrepare(tx, { booking: next, previousBooking: current, force: true, buffer })
        : () => {};
      tx.set(ref, next);
      if (custRef && savedCustomer) tx.set(custRef, savedCustomer);
      writeBeds();
      return { booking: next, customer: savedCustomer ? { id: current.custId, coupons: savedCustomer.coupons } : null };
    });
  }

  // Authenticated read: customer ONLY receives their own bookings.
  async function listCustomerBookings(body = {}, req = null) {
    requireDb();
    const actor = await auth.authenticateAnySession(req, body);
    if (actor.kind !== 'customer') {
      throw fail(403, 'CUSTOMER_ONLY', '此查詢僅限客人帳號使用');
    }
    const snap = await db.collection('bookings').where('custId', '==', actor.id).get();
    const bookings = (snap.docs || [])
      .map(doc => ({ ...doc.data(), id: doc.id }))
      .filter(row => row.custId === actor.id)
      .sort((a, b) => String(b.id || '').localeCompare(String(a.id || '')));
    return { bookings };
  }

  const readStaffBookings = createStaffList(db, 'bookings', snap =>
    (snap.docs || [])
      .map(doc => ({ ...doc.data(), id: doc.id }))
      .sort((a, b) => String(b.id || '').localeCompare(String(a.id || '')))
  );

  // Authenticated read: employees receive store bookings for operational tabs.
  async function listStaffBookings(body = {}, req = null) {
    requireDb();
    const actor = await auth.authenticateAnySession(req, body);
    if (actor.kind !== 'employee') {
      throw fail(403, 'EMPLOYEE_ONLY', '此查詢僅限員工帳號使用');
    }
    return { bookings: await readStaffBookings() };
  }

  // Authenticated anonymized availability for time/bed/therapist selection: ZERO customer PII.
  async function getAvailability(body = {}, req = null) {
    requireDb();
    await auth.authenticateAnySession(req, body);
    const dateKey = String(body.dateKey || '').trim();
    if (!validDateKey(dateKey)) {
      throw fail(400, 'DATE_KEY_INVALID', '請提供正確的查詢日期（YYYY-MM-DD）');
    }
    const dayStartMs = Date.parse(`${dateKey}T00:00:00+08:00`);
    const dayEndMs = dayStartMs + 24 * 60 * 60 * 1000;
    const knownTherapistIds = new Set(staffSchedule.roster.map(t => t.id));

    const [cfgSnap, daySnap, newSnap, acceptedSnap, empSnap] = await Promise.all([
      db.collection('settings').doc('appConfig').get(),
      db.collection('bookings').where('dateKey', '==', dateKey).get(),
      db.collection('bookings').where('status', '==', 'new').get(),
      db.collection('bookings').where('status', '==', 'accepted').get(),
      db.collection('employees').get()
    ]);

    const configuredBuffer = cfgSnap.exists ? Number(cfgSnap.data().bedBuffer) : NaN;
    const bedBuffer = Number.isFinite(configuredBuffer) ? Math.max(0, Math.min(120, configuredBuffer)) : 10;

    const employeeMap = new Map((empSnap.docs || []).map(doc => [doc.id, doc.data() || {}]));
    const bedSlots = [];
    for (const doc of (daySnap.docs || [])) {
      const b = doc.data() || {};
      if (!b || b.status === 'declined' || !b.bed) continue;
      const bed = Number(b.bed);
      if (!Number.isInteger(bed) || bed < 1) continue;
      let startMins = b.startTime && Number(b.startTimestamp) > 0
        ? (() => { const d = new Date(Number(b.startTimestamp) + TAIPEI_OFFSET_MS); return d.getUTCHours() * 60 + d.getUTCMinutes(); })()
        : timeToMinutes(b.startTime || b.time);
      if (!Number.isFinite(startMins)) continue;
      let endMins;
      if (b.endTime) {
        endMins = Number(b.endTimestamp) > 0
          ? (() => { const d = new Date(Number(b.endTimestamp) + TAIPEI_OFFSET_MS); return d.getUTCHours() * 60 + d.getUTCMinutes(); })()
          : timeToMinutes(b.endTime);
        if (Number.isFinite(endMins) && endMins < startMins) endMins += 1440;
        endMins = Number.isFinite(endMins) ? endMins + bedBuffer : startMins + C.bookingMinutes(b) + Number(b.extraMins || 0) + bedBuffer;
      } else {
        endMins = startMins + C.bookingMinutes(b) + Number(b.extraMins || 0) + bedBuffer;
      }
      bedSlots.push({ bed, startMins, endMins });
    }

    const staffSlots = [];
    const openDocs = [...(newSnap.docs || []), ...(acceptedSnap.docs || [])];
    const seenOpenIds = new Set();
    for (const doc of openDocs) {
      if (seenOpenIds.has(doc.id)) continue;
      seenOpenIds.add(doc.id);
      const b = doc.data() || {};
      const win = staffSchedule.windowFor(b);
      if (!win || win.end <= dayStartMs || win.start >= dayEndMs) continue;
      let primary = b.therapistId && b.therapistId !== 'none' ? b.therapistId : null;
      if (!primary && b.acceptedBy) {
        primary = employeeTherapistId(employeeMap.get(b.acceptedBy));
      }
      const staffIds = [primary, b.supportId].filter(id => id && knownTherapistIds.has(id));
      for (const therapistId of [...new Set(staffIds)]) {
        staffSlots.push({ therapistId, startMs: win.start, endMs: win.end });
      }
    }

    return { dateKey, bedBuffer, bedSlots, staffSlots };
  }

  return {
    createCustomerBooking,
    createManualBooking,
    acceptBooking,
    editBooking,
    declineBooking: (body, req) => cancelOrDeclineBooking(body, 'decline', req),
    cancelBooking: (body, req) => cancelOrDeclineBooking(body, 'cancel', req),
    startBooking,
    addTimeBooking,
    finishBooking,
    listCustomerBookings,
    listStaffBookings,
    getAvailability
  };
}

function installBookingWriteRoutes({ app, service, readLimiter, writeLimiter, customerLimiter, staffLimiter }) {
  const reads = readLimiter || customerLimiter || staffLimiter;
  const writes = writeLimiter || staffLimiter || customerLimiter;
  const wrap = fn => async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const result = await fn(req.body || {}, req);
      return res.json({ ok: true, ...result });
    } catch (error) {
      const status = error && error.status ? error.status : 500;
      return res.status(status).json({
        error: error && error.publicMessage ? error.publicMessage : '預約操作失敗，請稍後再試',
        code: error && error.status ? (error.code || error.message) : 'BOOKING_WRITE_FAILED'
      });
    }
  };

  app.post('/api/bookings/mine', reads, wrap(service.listCustomerBookings));
  app.post('/api/bookings/staff-list', reads, wrap(service.listStaffBookings));
  app.post('/api/bookings/availability', reads, wrap(service.getAvailability));
  app.post('/api/bookings/create', writes, wrap(service.createCustomerBooking));
  app.post('/api/bookings/manual', writes, wrap(service.createManualBooking));
  app.post('/api/bookings/accept', writes, wrap(service.acceptBooking));
  app.post('/api/bookings/edit', writes, wrap(service.editBooking));
  app.post('/api/bookings/decline', writes, wrap(service.declineBooking));
  app.post('/api/bookings/cancel', writes, wrap(service.cancelBooking));
  app.post('/api/bookings/start', writes, wrap(service.startBooking));
  app.post('/api/bookings/add-time', writes, wrap(service.addTimeBooking));
  app.post('/api/bookings/finish', writes, wrap(service.finishBooking));
}

module.exports = { createBookingWriteService, installBookingWriteRoutes };
