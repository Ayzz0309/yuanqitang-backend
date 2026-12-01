'use strict';

const { initializeApp, cert } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');
const { createAuthSessionService } = require('./auth-session-service');

async function migrateCollection({ db, authService, collectionName, kind, apply }) {
  const snap = await db.collection(collectionName).get();
  let scanned = 0;
  let migrated = 0;
  let alreadyMigrated = 0;
  let noPassword = 0;

  for (const doc of (snap.docs || [])) {
    scanned += 1;
    const data = doc.data() || {};
    const hasPlain = typeof data.pw === 'string' && data.pw.length > 0;
    const credSnap = await db.collection('accountCredentials').doc(authService.credentialDocId(kind, doc.id)).get();
    if (!hasPlain) {
      if (credSnap.exists) alreadyMigrated += 1;
      else noPassword += 1;
      continue;
    }
    if (!apply) {
      migrated += 1;
      continue;
    }
    const res = await authService.migrateLegacyAccountPassword({
      kind,
      accountId: doc.id,
      plainPassword: data.pw
    });
    if (res.migrated) migrated += 1;
    else alreadyMigrated += 1;
  }

  return { collectionName, scanned, migrated, alreadyMigrated, noPassword };
}

async function main() {
  const apply = process.argv.includes('--apply');
  const serviceAccountJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (!serviceAccountJson) {
    console.error('[migrate-account-credentials] 缺少 FIREBASE_SERVICE_ACCOUNT_JSON');
    process.exit(1);
  }
  initializeApp({ credential: cert(JSON.parse(serviceAccountJson)) });
  const db = getFirestore();
  const authService = createAuthSessionService({ db });

  const emp = await migrateCollection({ db, authService, collectionName: 'employees', kind: 'employee', apply });
  const cust = await migrateCollection({ db, authService, collectionName: 'customers', kind: 'customer', apply });
  console.log(JSON.stringify({
    mode: apply ? 'apply' : 'dry_run',
    employees: emp,
    customers: cust
  }, null, 2));
  process.exit(0);
}

if (require.main === module) {
  main().catch(err => {
    console.error('[migrate-account-credentials] 失敗:', err && err.message ? err.message : err);
    process.exit(1);
  });
}

module.exports = { migrateCollection, main };
