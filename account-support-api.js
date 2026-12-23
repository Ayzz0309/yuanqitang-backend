'use strict';
const { createStaffList } = require('./staff-live-list');
const crypto = require('node:crypto');
const { createAuthSessionService } = require('./auth-session-service');

function fail(status, code, message) {
  return Object.assign(new Error(code), { status, code, publicMessage: message });
}
function equal(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string' || !right) return false;
  const a = Buffer.from(left), b = Buffer.from(right);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function accountId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(value) ? value : '';
}
function cleanText(value, maxLength = 80) {
  return String(value == null ? '' : value).replace(/[<>\u0000-\u001f\u007f]/g, '').trim().slice(0, maxLength);
}
function phoneKey(value) {
  let digits = String(value || '').normalize('NFKC').replace(/\D/g, '');
  if (digits.startsWith('8869') && digits.length === 12) digits = '0' + digits.slice(3);
  if (digits.startsWith('9') && digits.length === 9) digits = '0' + digits;
  return digits;
}
function phoneBindingDocId(phone) {
  return crypto.createHash('sha256').update(`phone|${phone}`, 'utf8').digest('hex').slice(0, 48);
}
function publicAccount(snapshot) {
  const data = snapshot.data() || {}, keys = [
    'name', 'phone', 'role', 'therapistId', 'lineId', 'cases', 'clockIn', 'clockOut',
    'clockLog', 'coupons', 'isMember', 'memberSince', 'accountType', 'registeredAt',
    'createdAt', 'phoneVerified', 'phoneCompletedAt', 'passwordRevision', 'bookCount',
    'isVip', 'isNew', 'lineBound', 'lineFollowStatus', 'lineNotifyEnabled',
    'lineReminderEnabled', 'lineBoundAt', 'legacyPhoneCompletedAt'
  ];
  const result = { id: snapshot.id };
  for (const key of keys) if (data[key] !== undefined) result[key] = data[key];
  if (data.hasLoginAccount === true || (typeof data.pw === 'string' && data.pw.length > 0)) {
    result.hasLoginAccount = true;
  }
  return result;
}

function createAccountSupportService({ db, managementCode, authService = null, clock = Date.now, migrateOnLogin = false }) {
  const auth = authService || createAuthSessionService({ db, clock, migrateOnLogin });

  function ready() {
    if (!db) throw fail(503, 'DATABASE_UNAVAILABLE', '帳號服務尚未連線，請聯絡網站管理者');
  }
  function checkCode(code) {
    if (!managementCode) throw fail(503, 'MANAGEMENT_NOT_CONFIGURED', '店長管理碼尚未設定，請聯絡網站管理者設定後再操作');
    if (!equal(code, managementCode)) throw fail(403, 'MANAGEMENT_CODE_INVALID', '店長管理碼不正確；請使用網站管理者提供的管理碼');
  }
  async function bossIn(tx, body, req = null) {
    checkCode(body.recoveryCode);
    const token = auth.extractBearerToken(req, body);
    if (token) {
      const verified = await auth.authenticateInTx(tx, { req, body, expectedKind: 'employee', allowedRoles: ['boss'] });
      return { id: verified.id, exists: true, data: () => verified.data };
    }
    if (!auth.allowLegacyActorPassword) {
      throw fail(401, 'SESSION_REQUIRED', '請重新登入店長帳號以取得安全驗證憑證');
    }
    const actor = body.actor || {};
    if (!accountId(actor.id) || typeof actor.password !== 'string' || actor.password.length > 128) {
      throw fail(403, 'BOSS_REQUIRED', '請重新登入店長帳號後再操作');
    }
    const snapshot = await tx.get(db.collection('employees').doc(actor.id));
    if (!snapshot.exists || snapshot.data().role !== 'boss') {
      throw fail(403, 'BOSS_REQUIRED', '店長登入已失效，請重新登入後再操作');
    }
    const check = await auth.verifyAccountPassword(tx, 'employee', actor.id, actor.password, snapshot.data());
    if (!check.ok) {
      throw fail(403, 'BOSS_REQUIRED', '店長登入已失效，請重新登入後再操作');
    }
    return snapshot;
  }

  async function login(body) {
    ready();
    const account = typeof body.account === 'string' ? body.account.normalize('NFKC').trim() : '';
    const password = body.password;
    if (!account || account.length > 100 || typeof password !== 'string' || !password || password.length > 128) {
      throw fail(400, 'LOGIN_INPUT_INVALID', '請填寫帳號與密碼');
    }
    let snapshot;
    let kind;
    if (body.kind === 'employee') {
      kind = 'employee';
      if (!accountId(account)) throw fail(401, 'LOGIN_FAILED', '員工帳號或密碼錯誤，請確認使用員工登入');
      snapshot = await db.collection('employees').doc(account).get();
      if (!snapshot.exists) {
        throw fail(401, 'LOGIN_FAILED', '員工帳號或密碼錯誤；忘記密碼請由店長協助重設');
      }
      const verified = await auth.verifyAccountPassword(null, 'employee', snapshot.id, password, snapshot.data());
      if (!verified.ok) {
        throw fail(401, 'LOGIN_FAILED', '員工帳號或密碼錯誤；忘記密碼請由店長協助重設');
      }
      if (auth.migrateOnLogin && verified.source === 'legacy_plaintext') {
        await auth.migrateLegacyAccountPassword({ kind: 'employee', accountId: snapshot.id, plainPassword: password });
        snapshot = await db.collection('employees').doc(snapshot.id).get();
      }
    } else if (body.kind === 'customer') {
      kind = 'customer';
      const phone = phoneKey(account), isPhone = /^09\d{8}$/.test(phone);
      const all = await db.collection('customers').get();
      const candidates = [];
      for (const doc of all.docs) {
        const row = doc.data() || {};
        const matchesIdentifier = isPhone
          ? phoneKey(row.phone) === phone
          : (!/^09\d{8}$/.test(phoneKey(row.phone)) && (doc.id === account || row.name === account));
        if (!matchesIdentifier) continue;
        const hasCred = await auth.hasStoredLoginCredential(null, 'customer', doc.id, row);
        if (hasCred) candidates.push(doc);
      }
      if (candidates.length > 1) throw fail(409, 'ACCOUNT_AMBIGUOUS', '有多筆相同帳號資料，請聯絡店長核對後再登入');
      snapshot = candidates[0];
      if (!snapshot) {
        throw fail(401, 'LOGIN_FAILED', '手機號碼／舊會員姓名或密碼錯誤；忘記密碼請聯絡店家');
      }
      const verified = await auth.verifyAccountPassword(null, 'customer', snapshot.id, password, snapshot.data());
      if (!verified.ok) {
        throw fail(401, 'LOGIN_FAILED', '手機號碼／舊會員姓名或密碼錯誤；忘記密碼請聯絡店家');
      }
      if (auth.migrateOnLogin && verified.source === 'legacy_plaintext') {
        await auth.migrateLegacyAccountPassword({ kind: 'customer', accountId: snapshot.id, plainPassword: password });
        snapshot = await db.collection('customers').doc(snapshot.id).get();
      }
    } else throw fail(400, 'ACCOUNT_TYPE_INVALID', '請選擇客人或員工登入');

    const accData = snapshot.data() || {};
    const session = await auth.issueSession({
      kind,
      accountId: snapshot.id,
      role: kind === 'employee' ? accData.role : 'customer',
      passwordRevision: Number(accData.passwordRevision) || 0
    });
    return {
      account: publicAccount(snapshot),
      sessionToken: session.sessionToken,
      sessionExpiresAt: session.sessionExpiresAt
    };
  }

  // Self-registration: strictly forbids claiming/taking over an existing legacy no-password record by phone alone.
  async function registerCustomer(body = {}) {
    ready();
    const name = cleanText(body.name, 80);
    const phone = phoneKey(body.phone);
    const lineId = cleanText(body.lineId || '', 80);
    const password = String(body.password || '');
    if (!name || !/^09\d{8}$/.test(phone)) {
      throw fail(400, 'REGISTER_INPUT_INVALID', '請填寫姓名與正確的 09 開頭 10 碼手機號碼');
    }
    if (password.length < 6 || password.length > 128) {
      throw fail(400, 'PASSWORD_INVALID', '密碼長度需為 6 至 128 位');
    }
    const bindingRef = db.collection('phoneBindings').doc(phoneBindingDocId(phone));
    const result = await db.runTransaction(async tx => {
      const allCustomers = await tx.get(db.collection('customers'));
      const bindingSnap = await tx.get(bindingRef);
      const matched = (allCustomers.docs || []).filter(doc => phoneKey(doc.data() && doc.data().phone) === phone);
      if (matched.length > 1) throw fail(409, 'ACCOUNT_AMBIGUOUS', '此手機有多筆會員資料，請聯絡店長核對');
      if (matched.length > 0) {
        for (const doc of matched) {
          const hasCred = await auth.hasStoredLoginCredential(tx, 'customer', doc.id, doc.data());
          if (hasCred) {
            throw fail(409, 'PHONE_ALREADY_REGISTERED', '此手機號碼已註冊，請直接登入；忘記密碼請聯絡店家');
          }
        }
        // Existing customer record with same phone but NO login password: NEVER auto-claim by phone!
        throw fail(
          409,
          'LEGACY_ACCOUNT_REQUIRES_BOSS_LINK',
          '此手機號碼已有店內舊客紀錄，為保護個人資料與消費紀錄，禁止僅憑手機號碼直接認領。請聯絡店家（0987-450-468）核對身分後，由店長協助連結或開通帳號。'
        );
      }
      if (bindingSnap.exists) {
        const boundId = accountId(bindingSnap.data() && bindingSnap.data().customerId);
        if (boundId && (allCustomers.docs || []).some(d => d.id === boundId)) {
          throw fail(409, 'PHONE_ALREADY_BOUND', '此手機號碼已綁定其他會員，請聯絡店家協助確認');
        }
      }

      const id = `C${clock().toString(36).toUpperCase()}${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
      const nowIso = new Date(clock()).toISOString();
      const customerDoc = {
        id,
        name,
        phone,
        lineId,
        coupons: [],
        createdAt: nowIso,
        registeredAt: nowIso,
        accountType: 'registered',
        hasLoginAccount: true,
        passwordRevision: 0,
        authMigratedAt: nowIso,
        isMember: true,
        memberSince: nowIso,
        phoneVerified: false,
        _updated: nowIso
      };
      tx.set(db.collection('customers').doc(id), customerDoc);
      auth.writeAccountCredential(tx, { kind: 'customer', accountId: id, password, passwordRevision: 0, nowIso });
      tx.set(bindingRef, {
        customerId: id,
        phoneHash: bindingRef.id,
        boundAt: nowIso,
        source: 'customer_registration'
      }, { merge: true });
      return { account: publicAccount({ id, data: () => customerDoc }), isNewMembership: true };
    });

    const session = await auth.issueSession({
      kind: 'customer',
      accountId: result.account.id,
      role: 'customer',
      passwordRevision: 0
    });
    return {
      account: result.account,
      isNewMembership: result.isNewMembership,
      sessionToken: session.sessionToken,
      sessionExpiresAt: session.sessionExpiresAt
    };
  }

  // Boss-verified activation for a legacy no-password customer record after verifying identity in person.
  async function claimLegacyCustomer(body = {}, req = null) {
    ready();
    const legacyCustomerId = accountId(body.legacyCustomerId);
    const password = body.password;
    if (!legacyCustomerId) throw fail(400, 'LEGACY_CUSTOMER_REQUIRED', '請指定要開通的舊客資料');
    if (typeof password !== 'string' || password.length < 6 || password.length > 128) {
      throw fail(400, 'PASSWORD_INVALID', '新密碼長度需為 6–128 位');
    }
    if (password !== body.passwordConfirm) {
      throw fail(400, 'PASSWORD_MISMATCH', '兩次新密碼不一致');
    }
    return db.runTransaction(async tx => {
      const boss = await bossIn(tx, body, req);
      const allCustomers = await tx.get(db.collection('customers'));
      const legacySnap = (allCustomers.docs || []).find(doc => doc.id === legacyCustomerId);
      if (!legacySnap) throw fail(404, 'ACCOUNT_NOT_FOUND', '找不到此舊客資料');
      const current = legacySnap.data() || {};
      const hasCred = await auth.hasStoredLoginCredential(tx, 'customer', legacyCustomerId, current);
      if (hasCred) {
        throw fail(409, 'ALREADY_HAS_LOGIN_ACCOUNT', '此帳號已設定登入密碼，請改用「重設密碼」功能');
      }

      const requestedPhone = body.phone !== undefined && String(body.phone).trim() !== '' ? phoneKey(body.phone) : phoneKey(current.phone);
      if (!/^09\d{8}$/.test(requestedPhone)) {
        throw fail(400, 'PHONE_INVALID', '開通登入帳號需有正確的 09 開頭 10 碼手機號碼');
      }
      const conflict = (allCustomers.docs || []).find(doc => doc.id !== legacyCustomerId && phoneKey(doc.data() && doc.data().phone) === requestedPhone);
      if (conflict) {
        throw fail(409, 'PHONE_DUPLICATED', `手機 ${requestedPhone} 已綁定其他會員「${cleanText((conflict.data() && conflict.data().name) || conflict.id, 80)}」，請先核對再連結`);
      }

      const bindingRef = db.collection('phoneBindings').doc(phoneBindingDocId(requestedPhone));
      const bindingSnap = await tx.get(bindingRef);
      if (bindingSnap.exists) {
        const boundId = accountId(bindingSnap.data() && bindingSnap.data().customerId);
        if (boundId && boundId !== legacyCustomerId && (allCustomers.docs || []).some(d => d.id === boundId)) {
          throw fail(409, 'PHONE_ALREADY_BOUND', '此手機號碼已綁定其他會員');
        }
      }

      const nowIso = new Date(clock()).toISOString();
      const revision = (Number(current.passwordRevision) || 0) + 1;
      const updated = {
        ...current,
        id: legacyCustomerId,
        name: cleanText(body.name || current.name || legacyCustomerId, 80),
        phone: requestedPhone,
        accountType: 'registered',
        hasLoginAccount: true,
        isMember: true,
        memberSince: current.memberSince || current.createdAt || nowIso,
        passwordRevision: revision,
        authMigratedAt: nowIso,
        claimedByBossAt: nowIso,
        claimedByBossId: boss.id,
        _updated: nowIso
      };
      delete updated.pw;

      tx.set(db.collection('customers').doc(legacyCustomerId), updated);
      auth.writeAccountCredential(tx, { kind: 'customer', accountId: legacyCustomerId, password, passwordRevision: revision, nowIso });
      tx.set(bindingRef, {
        customerId: legacyCustomerId,
        phoneHash: bindingRef.id,
        boundAt: nowIso,
        source: 'boss_legacy_claim'
      }, { merge: true });
      tx.set(db.collection('accountResets').doc(crypto.randomUUID()), {
        kind: 'legacy_customer_claim',
        targetId: legacyCustomerId,
        byId: boss.id,
        at: nowIso,
        revision
      });
      return {
        customerId: legacyCustomerId,
        account: publicAccount({ id: legacyCustomerId, data: () => updated }),
        passwordRevision: revision
      };
    });
  }

  // Boss-verified link of historical bookings (and optional legacy no-password customer record) into an existing login account.
  async function linkCustomerHistory(body = {}, req = null) {
    ready();
    const targetCustomerId = accountId(body.targetCustomerId);
    const legacyCustomerId = accountId(body.legacyCustomerId || '');
    const bookingIds = [...new Set((Array.isArray(body.bookingIds) ? body.bookingIds : [])
      .map(value => accountId(value))
      .filter(Boolean))].slice(0, 100);
    if (!targetCustomerId) throw fail(400, 'TARGET_REQUIRED', '請選擇要連結的會員帳號');
    if (!bookingIds.length && !legacyCustomerId) throw fail(400, 'HISTORY_REQUIRED', '找不到要連結的歷史紀錄或舊客資料');
    if (Array.isArray(body.bookingIds) && body.bookingIds.length > 100) {
      throw fail(400, 'TOO_MANY_BOOKINGS', '單次最多可連結 100 筆歷史紀錄');
    }
    if (legacyCustomerId && legacyCustomerId === targetCustomerId) {
      throw fail(400, 'SAME_CUSTOMER', '來源舊客與目標會員帳號不可相同');
    }

    return db.runTransaction(async tx => {
      const boss = await bossIn(tx, body, req);
      const customerList = await tx.get(db.collection('customers'));
      const targetSnapshot = (customerList.docs || []).find(snapshot => snapshot.id === targetCustomerId);
      if (!targetSnapshot) {
        throw fail(404, 'TARGET_CUSTOMER_NOT_FOUND', '找不到選擇的會員帳號，可能已被刪除');
      }
      const target = targetSnapshot.data() || {};
      const targetHasCred = await auth.hasStoredLoginCredential(tx, 'customer', targetCustomerId, target);
      if (!targetHasCred) {
        throw fail(409, 'TARGET_NOT_LOGIN_ACCOUNT', '只能連結到已有密碼、可登入的會員帳號');
      }

      let legacySnapshot = null;
      let legacyData = null;
      let legacyExtraBookingSnaps = [];
      if (legacyCustomerId) {
        legacySnapshot = (customerList.docs || []).find(snapshot => snapshot.id === legacyCustomerId);
        if (!legacySnapshot) {
          throw fail(404, 'LEGACY_CUSTOMER_NOT_FOUND', '找不到要連結的舊客資料，可能已處理');
        }
        legacyData = legacySnapshot.data() || {};
        const legacyHasCred = await auth.hasStoredLoginCredential(tx, 'customer', legacyCustomerId, legacyData);
        if (legacyHasCred) {
          throw fail(409, 'LEGACY_ALREADY_REGISTERED', '來源帳號已有登入密碼，不能直接合併，請由店長人工核對');
        }
        const byLegacy = await tx.get(db.collection('bookings').where('custId', '==', legacyCustomerId));
        legacyExtraBookingSnaps = byLegacy.docs || [];
      }

      const bookingMap = new Map();
      for (const bookingId of bookingIds) {
        const snap = await tx.get(db.collection('bookings').doc(bookingId));
        if (!snap.exists) {
          throw fail(409, 'HISTORY_BOOKING_NOT_FOUND', '部分歷史紀錄已變更，請重新整理畫面後再連結');
        }
        bookingMap.set(snap.id, snap);
      }
      for (const snap of legacyExtraBookingSnaps) {
        if (snap.exists && !bookingMap.has(snap.id)) bookingMap.set(snap.id, snap);
      }
      const bookingSnapshots = [...bookingMap.values()];

      const phonesFromHistory = bookingSnapshots
        .map(snapshot => phoneKey(snapshot.data().phone))
        .filter(phone => /^09\d{8}$/.test(phone));
      if (legacyData && /^09\d{8}$/.test(phoneKey(legacyData.phone))) {
        phonesFromHistory.push(phoneKey(legacyData.phone));
      }
      const validHistoryPhones = [...new Set(phonesFromHistory)];
      if (validHistoryPhones.length > 1) {
        throw fail(409, 'MULTIPLE_HISTORY_PHONES', '這組歷史紀錄含有不同手機號碼，請先修正預約資料再連結');
      }
      const historyPhone = validHistoryPhones[0] || '';
      const targetPhone = phoneKey(target.phone);
      if (historyPhone && /^09\d{8}$/.test(targetPhone) && targetPhone !== historyPhone) {
        throw fail(409, 'TARGET_PHONE_MISMATCH', `歷史手機 ${historyPhone} 與選擇帳號的手機 ${targetPhone} 不同，為避免連錯人已停止`);
      }
      const linkedPhone = historyPhone || (/^09\d{8}$/.test(targetPhone) ? targetPhone : '');

      if (linkedPhone) {
        const duplicate = (customerList.docs || []).find(snapshot =>
          snapshot.id !== targetCustomerId
          && snapshot.id !== legacyCustomerId
          && phoneKey(snapshot.data().phone) === linkedPhone
        );
        if (duplicate) {
          const duplicateName = cleanText((duplicate.data() && duplicate.data().name) || duplicate.id, 80);
          throw fail(409, 'PHONE_DUPLICATED', `手機 ${linkedPhone} 已綁定其他會員「${duplicateName}」，不可重複連結`);
        }
      }

      const activeCustomerIds = new Set((customerList.docs || []).map(snapshot => snapshot.id));
      const conflictingBooking = bookingSnapshots.find(snapshot => {
        const currentId = accountId(snapshot.data().custId);
        return currentId && currentId !== 'MANUAL' && currentId !== targetCustomerId && currentId !== legacyCustomerId && activeCustomerIds.has(currentId);
      });
      if (conflictingBooking) {
        throw fail(409, 'BOOKING_ALREADY_LINKED', '其中一筆預約已連結其他存在的會員帳號，未進行覆蓋');
      }

      let bindingRef = null;
      let staleBindingReclaimed = false;
      if (linkedPhone) {
        bindingRef = db.collection('phoneBindings').doc(phoneBindingDocId(linkedPhone));
        const bindingSnapshot = await tx.get(bindingRef);
        if (bindingSnapshot.exists) {
          const boundCustomerId = accountId(bindingSnapshot.data().customerId);
          if (boundCustomerId && boundCustomerId !== targetCustomerId && boundCustomerId !== legacyCustomerId && activeCustomerIds.has(boundCustomerId)) {
            const owner = (customerList.docs || []).find(snapshot => snapshot.id === boundCustomerId);
            throw fail(409, 'PHONE_ALREADY_BOUND', `手機 ${linkedPhone} 已綁定其他會員「${cleanText((owner && owner.data().name) || boundCustomerId, 80)}」，不可重複連結`);
          }
          staleBindingReclaimed = !!(boundCustomerId && boundCustomerId !== targetCustomerId && (!activeCustomerIds.has(boundCustomerId) || boundCustomerId === legacyCustomerId));
        }
      }

      const nowIso = new Date(clock()).toISOString();
      const targetNext = {
        ...target,
        id: targetCustomerId,
        historyLinkedAt: nowIso,
        historyLinkedBookingCount: (Number(target.historyLinkedBookingCount) || 0) + bookingSnapshots.length,
        historyLinkedBy: boss.id,
        _updated: nowIso
      };
      if (linkedPhone && !/^09\d{8}$/.test(targetPhone)) {
        targetNext.phone = linkedPhone;
        targetNext.phoneVerified = false;
        targetNext.phoneLinkedByBossAt = nowIso;
      }
      tx.set(db.collection('customers').doc(targetCustomerId), targetNext);
      if (bindingRef) {
        tx.set(bindingRef, {
          customerId: targetCustomerId,
          phoneHash: bindingRef.id,
          boundAt: nowIso,
          source: 'boss_history_link'
        }, { merge: true });
      }
      for (const snapshot of bookingSnapshots) {
        const nextBooking = {
          ...snapshot.data(),
          custId: targetCustomerId,
          customerAccountLinkedAt: nowIso,
          customerAccountLinkedBy: boss.id,
          _updated: nowIso
        };
        if (linkedPhone) nextBooking.phone = linkedPhone;
        tx.set(db.collection('bookings').doc(snapshot.id), nextBooking);
      }
      if (legacySnapshot) {
        tx.delete(db.collection('customers').doc(legacyCustomerId));
      }
      tx.set(db.collection('accountResets').doc(crypto.randomUUID()), {
        kind: 'legacy_customer_link',
        targetId: targetCustomerId,
        legacyCustomerId: legacyCustomerId || null,
        linkedBookingCount: bookingSnapshots.length,
        byId: boss.id,
        at: nowIso
      });

      return {
        targetCustomerId,
        targetCustomerName: cleanText(target.name || targetCustomerId, 80),
        mergedLegacyCustomerId: legacyCustomerId || null,
        linkedPhone,
        linkedBookingCount: bookingSnapshots.length,
        staleBindingReclaimed
      };
    });
  }

  async function reset(body, req = null) {

    ready();
    const collection = body.kind === 'customer' ? 'customers' : body.kind === 'employee' ? 'employees' : '';
    const targetId = accountId(body.targetId), password = body.password;
    if (!collection || !targetId) throw fail(400, 'TARGET_INVALID', '請從客人或員工名單選擇要重設的帳號');
    if (typeof password !== 'string' || password.length < 6 || password.length > 128) {
      throw fail(400, 'PASSWORD_INVALID', '新密碼長度需為 6–128 位');
    }
    if (password !== body.passwordConfirm) throw fail(400, 'PASSWORD_MISMATCH', '兩次新密碼不一致');
    const result = await db.runTransaction(async tx => {
      const boss = await bossIn(tx, body, req);
      const ref = db.collection(collection).doc(targetId);
      const target = await tx.get(ref);
      if (!target.exists) throw fail(404, 'ACCOUNT_NOT_FOUND', '找不到此帳號，可能已刪除；請重新整理名單');
      const current = target.data() || {};
      const hasCred = await auth.hasStoredLoginCredential(tx, body.kind, targetId, current);
      if (collection === 'employees' && current.role === 'boss') {
        throw fail(409, 'BOSS_RECOVERY_REQUIRED', '店長帳號請使用登入頁的「店長帳號救援」重設');
      }
      if (!hasCred) throw fail(409, 'NO_LOGIN_ACCOUNT', '這筆只有現場或歷史資料，尚未建立登入帳號，請先完成註冊或資料連結');
      const at = new Date(clock()).toISOString();
      const revision = (Number(current.passwordRevision) || 0) + 1;
      const cleaned = { ...current, hasLoginAccount: true, passwordRevision: revision, passwordResetAt: at, passwordResetBy: boss.id };
      delete cleaned.pw;
      tx.set(ref, cleaned);
      auth.writeAccountCredential(tx, { kind: body.kind, accountId: targetId, password, passwordRevision: revision, nowIso: at });
      tx.set(db.collection('accountResets').doc(crypto.randomUUID()), {
        kind: body.kind, targetId, byId: boss.id, at, revision
      });
      return { targetId, name: String(current.name || targetId), passwordRevision: revision };
    });
    await auth.revokeAccountSessions(body.kind, targetId).catch(() => {});
    return result;
  }

  async function recoverBoss(body) {
    ready(); checkCode(body.recoveryCode);
    const requestedId = typeof body.employeeId === 'string' ? body.employeeId.normalize('NFKC').trim() : '';
    if (requestedId && !accountId(requestedId)) throw fail(400, 'ACCOUNT_ID_INVALID', '請輸入正確的店長帳號');
    const password = body.password;
    if (typeof password !== 'string' || password.length < 6 || password.length > 128) throw fail(400, 'PASSWORD_INVALID', '新密碼長度需為 6–128 位');
    if (password !== body.passwordConfirm) throw fail(400, 'PASSWORD_MISMATCH', '兩次新密碼不一致');
    const result = await db.runTransaction(async tx => {
      let target;
      if (requestedId) {
        target = await tx.get(db.collection('employees').doc(requestedId));
        if (!target.exists) throw fail(404, 'ACCOUNT_NOT_FOUND', '找不到這個店長帳號，請核對帳號；不會自動建立新帳號');
        if (target.data().role !== 'boss') throw fail(409, 'NOT_BOSS', '這是員工帳號，請由店長登入「員工帳號管理」協助重設');
      } else {
        const bosses = await tx.get(db.collection('employees').where('role', '==', 'boss').limit(2));
        if (bosses.docs.length !== 1) throw fail(409, 'BOSS_ID_REQUIRED', '無法確認唯一的店長帳號，請填寫正確帳號或聯絡網站管理者');
        target = bosses.docs[0];
      }
      const current = target.data() || {};
      const at = new Date(clock()).toISOString(), revision = (Number(current.passwordRevision) || 0) + 1;
      const cleaned = { ...current, hasLoginAccount: true, passwordRevision: revision, passwordResetAt: at, passwordResetBy: 'boss_recovery' };
      delete cleaned.pw;
      tx.set(db.collection('employees').doc(target.id), cleaned);
      auth.writeAccountCredential(tx, { kind: 'employee', accountId: target.id, password, passwordRevision: revision, nowIso: at });
      tx.set(db.collection('accountResets').doc(crypto.randomUUID()), { kind: 'boss', targetId: target.id, byId: 'boss_recovery', at, revision });
      return { bossId: target.id, created: false };
    });
    await auth.revokeAccountSessions('employee', result.bossId).catch(() => {});
    return result;
  }

  async function me(body, req) {
    ready();
    const actor = await auth.authenticateAnySession(req, body);
    return {
      kind: actor.kind,
      role: actor.role,
      account: publicAccount({ id: actor.id, data: () => actor.data })
    };
  }

  async function logout(body, req) {
    const token = auth.extractBearerToken(req, body);
    if (!token) return { revoked: false };
    return auth.revokeSession(token);
  }

  const publicRows = snap => (snap.docs || []).map(publicAccount);
  const readEmployees = createStaffList(db, 'employees', publicRows);
  const readCustomers = createStaffList(db, 'customers', publicRows);

  async function directory(body = {}, req) {
    ready();
    const actor = await auth.authenticateAnySession(req, body);
    const selfAccount = publicAccount({ id: actor.id, data: () => actor.data });
    if (actor.kind === 'customer') {
      return { kind: 'customer', scope: 'self', self: selfAccount, employees: [], customers: [selfAccount] };
    }
    const rawScope = typeof body.scope === 'string' ? body.scope.trim() : 'all';
    const scope = ['all', 'employees', 'customers', 'self'].includes(rawScope) ? rawScope : 'all';
    if (scope === 'self') {
      return { kind: 'employee', scope: 'self', self: selfAccount };
    }
    const directory = { kind: 'employee', scope, self: selfAccount };
    if (scope === 'employees') return { ...directory, employees: await readEmployees() };
    if (scope === 'customers') return { ...directory, customers: await readCustomers() };
    const [employees, customers] = await Promise.all([readEmployees(), readCustomers()]);
    return { ...directory, employees, customers };
  }

  return {
    login,
    registerCustomer,
    claimLegacyCustomer,
    linkCustomerHistory,
    reset,
    recoverBoss,
    me,
    logout,
    directory,
    authorizeBoss: bossIn,
    authService: auth
  };
}

function installAccountSupportRoutes({ app, service, loginLimiter, readLimiter, adminLimiter, recoveryLimiter, registrationLimiter }) {
  const sessionRead = readLimiter || loginLimiter;
  const regLim = registrationLimiter || loginLimiter;
  const route = (action, successStatus = 200) => async (req, res) => {

    res.setHeader('Cache-Control', 'no-store');
    try { res.status(successStatus).json({ ok: true, ...await action(req.body || {}, req) }); }
    catch (error) {
      if (error.status && error.publicMessage) {
        return res.status(error.status).json({ error: error.publicMessage, code: error.code || error.message });
      }
      // No raw database messages, account names, credentials or tokens in logs.
      console.error('[account] request failed', action.name, Number.isInteger(error.code) ? error.code : 'unknown');
      if (error.code === 8 && /quota exceeded|daily limit|quota limit/i.test(error.message)) {
        res.setHeader('Retry-After', '300');
        return res.status(503).json({
          code: 'DATABASE_QUOTA_EXCEEDED',
          error: '系統資料庫額度已用完，暫時無法操作。請稍後再試，無需重設密碼。'
        });
      }
      return res.status(500).json({ error: '帳號服務暫時無法使用，請稍後再試', code: 'ACCOUNT_SERVICE_FAILED' });
    }
  };
  app.post('/api/auth/login', loginLimiter, route(service.login));
  app.post('/api/auth/me', sessionRead, route(service.me));
  app.post('/api/auth/logout', sessionRead, route(service.logout));
  app.post('/api/auth/directory', sessionRead, route(service.directory));
  app.post('/api/register/customer', regLim, route(service.registerCustomer, 201));
  app.post('/api/admin/claim-legacy-customer', adminLimiter, route(service.claimLegacyCustomer));
  app.post('/api/admin/link-customer-history', adminLimiter, route(service.linkCustomerHistory));

  app.post('/api/admin/reset-account-password', adminLimiter, route(service.reset));
  app.post('/api/admin/reset-boss-password', recoveryLimiter, route(service.recoverBoss));
}
module.exports = { createAccountSupportService, installAccountSupportRoutes, phoneKey, publicAccount };
