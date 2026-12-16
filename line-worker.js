'use strict';

const { initializeApp, cert } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');
const { createLineNotificationService } = require('./line-notification-service');

async function main() {
  const serviceAccountJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (!serviceAccountJson) {
    console.error('[line-worker] 缺少 FIREBASE_SERVICE_ACCOUNT_JSON，無法執行排程');
    process.exit(1);
  }

  initializeApp({ credential: cert(JSON.parse(serviceAccountJson)) });
  const db = getFirestore();
  const batchLimit = Math.max(1, Math.min(200, Number(process.env.LINE_WORKER_BATCH_LIMIT || 50)));
  const service = createLineNotificationService({ db });

  const startedAt = Date.now();
  const run = await service.processDueJobs({ limit: batchLimit });
  const elapsedMs = Date.now() - startedAt;
  console.log(JSON.stringify({
    service: 'yuanqitang-line-worker',
    workerId: run.workerId,
    claimed: run.claimed,
    processed: run.processed,
    elapsedMs
  }));
  process.exit(0);
}

if (require.main === module) {
  main().catch(error => {
    console.error('[line-worker] 執行失敗:', error && error.message ? error.message : error);
    process.exit(1);
  });
}

module.exports = { main };
