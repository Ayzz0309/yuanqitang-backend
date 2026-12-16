'use strict';

const crypto = require('node:crypto');

const SCRYPT_PREFIX = 'scrypt$';
const EMPLOYEE_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const CUSTOMER_SESSION_TTL_MS = 24 * 60 * 60 * 1000;

function fail(status, code, message) {
  return Object.assign(new Error(code), { status, code, publicMessage: message });
}

function safeEqual(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string' || !right) return false;
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value || ''), 'utf8').digest('hex');
}

function cleanAccountId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(value) ? value : '';
}

function hashPassword(plainPassword) {
  const password = String(plainPassword || '');
  if (!password) throw fail(400, 'PASSWORD_EMPTY', '密碼不可空白');
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 32).toString('hex');
  return `${SCRYPT_PREFIX}${salt}$${derived}`;
}

function verifyPasswordHash(plainPassword, storedHash) {
  if (typeof plainPassword !== 'string' || !plainPassword || typeof storedHash !== 'string') return false;
  if (!storedHash.startsWith(SCRYPT_PREFIX)) return false;
  const parts = storedHash.split('$');
  if (parts.length !== 3 || !parts[1] || !parts[2]) return false;
  try {
    const derived = crypto.scryptSync(plainPassword, parts[1], 32);
    const expected = Buffer.from(parts[2], 'hex');
    return derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

function credentialDocId(kind, accountId) {
  return `${kind}_${accountId}`;
}

function extractBearerToken(req, body = {}) {
  const authHeader = req && typeof req.get === 'function'
    ? String(req.get('authorization') || '')
    : (req && req.headers && req.headers.authorization ? String(req.headers.authorization) : '');
  const match = /^Bearer\s+([A-Za-z0-9._~+/-]{20,256})$/i.exec(authHeader.trim());
  if (match) return match[1];
  if (body && typeof body.sessionToken === 'string' && /^[A-Za-z0-9._~+/-]{20,256}$/.test(body.sessionToken.trim())) {
    return body.sessionToken.trim();
  }
  return '';
}

function createAuthSessionService({
  db,
  clock = Date.now,
  allowLegacyActorPassword = process.env.AUTH_ALLOW_LEGACY_ACTOR_PASSWORD !== 'false',
  migrateOnLogin = false
}) {
  function requireDb() {
    if (!db) throw fail(503, 'DATABASE_UNAVAILABLE', '身分驗證服務尚未連線');
  }

  function credRef(kind, accountId) {
    return db.collection('accountCredentials').doc(credentialDocId(kind, accountId));
  }

  function sessionRef(tokenHash) {
    return db.collection('authSessions').doc(tokenHash);
  }

  async function readDoc(txOrDb, ref) {
    return txOrDb && typeof txOrDb.get === 'function' ? txOrDb.get(ref) : ref.get();
  }

  async function verifyAccountPassword(txOrDb, kind, accountId, plainPassword, accountData) {
    if (typeof plainPassword !== 'string' || !plainPassword || plainPassword.length > 128) {
      return { ok: false, source: 'invalid_input', hasCredential: false };
    }
    const cSnap = await readDoc(txOrDb, credRef(kind, accountId));
    if (cSnap.exists && cSnap.data() && cSnap.data().passwordHash) {
      const ok = verifyPasswordHash(plainPassword, cSnap.data().passwordHash);
      return { ok, source: 'private_credentials', hasCredential: true, credData: cSnap.data() };
    }
    const legacyPw = accountData && typeof accountData.pw === 'string' && accountData.pw.length > 0 ? accountData.pw : '';
    if (legacyPw) {
      const ok = safeEqual(plainPassword, legacyPw);
      return { ok, source: 'legacy_plaintext', hasCredential: true, credData: null };
    }
    return { ok: false, source: 'none', hasCredential: false };
  }

  async function hasStoredLoginCredential(txOrDb, kind, accountId, accountData) {
    if (accountData && (accountData.hasLoginAccount === true || (typeof accountData.pw === 'string' && accountData.pw.length > 0))) {
      return true;
    }
    const cSnap = await readDoc(txOrDb, credRef(kind, accountId));
    return !!(cSnap.exists && cSnap.data() && cSnap.data().passwordHash);
  }

  function writeAccountCredential(tx, { kind, accountId, password, passwordRevision = 0, nowIso = new Date(clock()).toISOString() }) {
    tx.set(credRef(kind, accountId), {
      kind,
      accountId,
      passwordHash: hashPassword(password),
      passwordRevision: Number(passwordRevision) || 0,
      updatedAt: nowIso
    });
  }

  async function migrateLegacyAccountPassword({ kind, accountId, plainPassword }) {
    requireDb();
    const safeId = cleanAccountId(accountId);
    const col = kind === 'employee' ? 'employees' : kind === 'customer' ? 'customers' : '';
    if (!col || !safeId || !plainPassword) return { migrated: false };
    const nowIso = new Date(clock()).toISOString();
    return db.runTransaction(async tx => {
      const accRef = db.collection(col).doc(safeId);
      const cRef = credRef(kind, safeId);
      const [accSnap, cSnap] = await Promise.all([tx.get(accRef), tx.get(cRef)]);
      if (!accSnap.exists) return { migrated: false };
      const data = accSnap.data() || {};
      if (cSnap.exists && cSnap.data() && cSnap.data().passwordHash && !data.pw) {
        return { migrated: false, alreadyMigrated: true };
      }
      const cleaned = { ...data, hasLoginAccount: true, authMigratedAt: data.authMigratedAt || nowIso };
      delete cleaned.pw;
      if (!cSnap.exists || !cSnap.data() || !cSnap.data().passwordHash) {
        writeAccountCredential(tx, {
          kind,
          accountId: safeId,
          password: plainPassword,
          passwordRevision: Number(data.passwordRevision) || 0,
          nowIso
        });
      }
      tx.set(accRef, cleaned);
      return { migrated: true };
    });
  }

  async function issueSession({ kind, accountId, role = 'customer', passwordRevision = 0 }) {
    requireDb();
    const safeId = cleanAccountId(accountId);
    if (!safeId || !['customer', 'employee'].includes(kind)) {
      throw fail(400, 'SESSION_INPUT_INVALID', '無法建立登入憑證');
    }
    const token = crypto.randomBytes(32).toString('base64url');
    const tokenHash = sha256Hex(`session|${token}`);
    const nowMs = clock();
    const ttlMs = kind === 'employee' ? EMPLOYEE_SESSION_TTL_MS : CUSTOMER_SESSION_TTL_MS;
    const expiresAtMs = nowMs + ttlMs;
    await db.runTransaction(async tx => {
      tx.set(sessionRef(tokenHash), {
        tokenHash,
        kind,
        accountId: safeId,
        role: kind === 'employee' ? String(role || 'staff') : 'customer',
        passwordRevision: Number(passwordRevision) || 0,
        createdAtMs: nowMs,
        expiresAtMs,
        revoked: false
      });
    });
    return {
      sessionToken: token,
      sessionExpiresAt: new Date(expiresAtMs).toISOString()
    };
  }

  async function revokeSession(token) {
    if (!db || !token) return { revoked: false };
    const tokenHash = sha256Hex(`session|${token}`);
    const ref = sessionRef(tokenHash);
    return db.runTransaction(async tx => {
      const snap = await tx.get(ref);
      if (!snap.exists) return { revoked: false };
      tx.set(ref, { ...snap.data(), revoked: true, revokedAtMs: clock() });
      return { revoked: true };
    });
  }

  async function revokeAccountSessions(kind, accountId) {
    if (!db || !accountId) return { revokedCount: 0 };
    const nowMs = clock();
    return db.runTransaction(async tx => {
      const snap = await tx.get(db.collection('authSessions').where('accountId', '==', accountId));
      let revokedCount = 0;
      for (const doc of (snap.docs || [])) {
        const data = doc.data();
        if (data && data.kind === kind && data.revoked !== true) {
          tx.set(db.collection('authSessions').doc(doc.id), { ...data, revoked: true, revokedAtMs: nowMs });
          revokedCount += 1;
        }
      }
      return { revokedCount };
    });
  }

  async function authenticateInTx(tx, {
    req = null,
    body = {},
    expectedKind,
    allowedRoles = null,
    actor = null,
    legacyId = '',
    legacyPassword = ''
  }) {
    requireDb();
    const token = extractBearerToken(req, body);
    const col = expectedKind === 'employee' ? 'employees' : expectedKind === 'customer' ? 'customers' : '';
    if (!col) throw fail(400, 'AUTH_KIND_INVALID', '身分驗證類型不正確');

    if (token) {
      const tokenHash = sha256Hex(`session|${token}`);
      const sSnap = await readDoc(tx, sessionRef(tokenHash));
      if (!sSnap.exists) {
        throw fail(401, 'SESSION_INVALID', '登入狀態已失效，請重新登入');
      }
      const session = sSnap.data() || {};
      if (session.revoked === true || Number(session.expiresAtMs) <= clock()) {
        throw fail(401, 'SESSION_EXPIRED', '登入已逾時或登出，請重新登入');
      }
      if (session.kind !== expectedKind) {
        throw fail(403, 'SESSION_KIND_MISMATCH', '此帳號身分不可執行這項操作');
      }
      const accountId = cleanAccountId(session.accountId);
      if (!accountId) throw fail(401, 'SESSION_INVALID', '登入狀態無效，請重新登入');
      const accRef = db.collection(col).doc(accountId);
      const accSnap = await readDoc(tx, accRef);
      if (!accSnap.exists) {
        throw fail(401, 'ACCOUNT_NOT_FOUND', '帳號已不存在，請重新登入');
      }
      const data = accSnap.data() || {};
      if (Number(data.passwordRevision || 0) !== Number(session.passwordRevision || 0)) {
        throw fail(401, 'SESSION_REVOKED', '密碼已變更，請使用新密碼重新登入');
      }
      if (expectedKind === 'employee' && Array.isArray(allowedRoles) && !allowedRoles.includes(data.role)) {
        throw fail(403, 'ROLE_DENIED', '此帳號沒有執行這項操作的權限');
      }
      return {
        id: accSnap.id,
        kind: expectedKind,
        role: expectedKind === 'employee' ? data.role : 'customer',
        data,
        ref: accRef,
        authMethod: 'session'
      };
    }

    if (!allowLegacyActorPassword) {
      throw fail(401, 'SESSION_REQUIRED', '請重新登入以使用安全驗證憑證');
    }

    const candidateActor = actor || (body && body.actor) || {};
    const id = cleanAccountId(legacyId || candidateActor.id || (expectedKind === 'customer' ? body.customerId : ''));
    const pw = typeof legacyPassword === 'string' && legacyPassword.length > 0
      ? legacyPassword
      : (typeof candidateActor.password === 'string' ? candidateActor.password : (expectedKind === 'customer' && typeof body.password === 'string' ? body.password : ''));

    if (!id || !pw || pw.length > 128) {
      throw fail(403, expectedKind === 'employee' ? 'EMPLOYEE_AUTH_REQUIRED' : 'CUSTOMER_AUTH_REQUIRED', expectedKind === 'employee' ? '請先登入員工帳號' : '請先登入會員帳號');
    }
    const accRef = db.collection(col).doc(id);
    const accSnap = await readDoc(tx, accRef);
    if (!accSnap.exists) {
      throw fail(expectedKind === 'employee' ? 403 : 404, expectedKind === 'employee' ? 'EMPLOYEE_AUTH_FAILED' : 'CUSTOMER_NOT_FOUND', expectedKind === 'employee' ? '員工登入已失效，請重新登入' : '找不到此會員帳號');
    }
    const data = accSnap.data() || {};
    const verified = await verifyAccountPassword(tx, expectedKind, id, pw, data);
    if (!verified.ok) {
      throw fail(403, expectedKind === 'employee' ? 'EMPLOYEE_AUTH_FAILED' : 'CUSTOMER_AUTH_FAILED', expectedKind === 'employee' ? '員工登入已失效，請重新登入' : '會員登入驗證失敗，請重新登入');
    }
    if (expectedKind === 'employee' && Array.isArray(allowedRoles) && !allowedRoles.includes(data.role)) {
      throw fail(403, 'ROLE_DENIED', '此帳號沒有執行這項操作的權限');
    }
    return {
      id: accSnap.id,
      kind: expectedKind,
      role: expectedKind === 'employee' ? data.role : 'customer',
      data,
      ref: accRef,
      authMethod: verified.source
    };
  }

  async function authenticateAnySession(req, body = {}) {
    requireDb();
    const token = extractBearerToken(req, body);
    if (!token) throw fail(401, 'SESSION_REQUIRED', '請先登入帳號');
    const tokenHash = sha256Hex(`session|${token}`);
    const sSnap = await sessionRef(tokenHash).get();
    if (!sSnap.exists) throw fail(401, 'SESSION_INVALID', '登入狀態已失效，請重新登入');
    const session = sSnap.data() || {};
    if (session.revoked === true || Number(session.expiresAtMs) <= clock()) {
      throw fail(401, 'SESSION_EXPIRED', '登入已逾時，請重新登入');
    }
    const col = session.kind === 'employee' ? 'employees' : session.kind === 'customer' ? 'customers' : '';
    const accountId = cleanAccountId(session.accountId);
    if (!col || !accountId) throw fail(401, 'SESSION_INVALID', '登入狀態無效');
    const accRef = db.collection(col).doc(accountId);
    const accSnap = await accRef.get();
    if (!accSnap.exists) throw fail(401, 'ACCOUNT_NOT_FOUND', '帳號已不存在');
    const data = accSnap.data() || {};
    if (Number(data.passwordRevision || 0) !== Number(session.passwordRevision || 0)) {
      throw fail(401, 'SESSION_REVOKED', '密碼已變更，請重新登入');
    }
    return {
      id: accSnap.id,
      kind: session.kind,
      role: session.kind === 'employee' ? data.role : 'customer',
      data,
      ref: accRef,
      authMethod: 'session'
    };
  }

  return {
    hashPassword,
    verifyPasswordHash,
    credentialDocId,
    extractBearerToken,
    verifyAccountPassword,
    hasStoredLoginCredential,
    writeAccountCredential,
    migrateLegacyAccountPassword,
    issueSession,
    revokeSession,
    revokeAccountSessions,
    authenticateInTx,
    authenticateAnySession,
    migrateOnLogin: !!migrateOnLogin,
    allowLegacyActorPassword: !!allowLegacyActorPassword
  };
}

module.exports = {
  createAuthSessionService,
  hashPassword,
  verifyPasswordHash,
  credentialDocId,
  extractBearerToken
};
