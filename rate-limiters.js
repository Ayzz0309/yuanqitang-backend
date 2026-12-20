'use strict';

const rateLimit = require('express-rate-limit');

const RATE_LIMIT_CONFIGS = Object.freeze({
  // 登入暴力破解防護：僅套用於 /api/auth/login，不與已登入查詢或現場寫入共用額度
  login: {
    windowMs: 15 * 60 * 1000,
    max: 40,
    message: { error: '登入嘗試次數過多，請稍後再試' }
  },
  // 已登入資料查詢與同步：支援同店多台裝置共用 Wi-Fi 連續同步
  sessionRead: {
    windowMs: 15 * 60 * 1000,
    max: 600,
    message: { error: '資料查詢過於頻繁，請稍後再試' }
  },
  // 預約建立、接案、改期、取消、打單、加時與切單寫入：獨立額度，不受同步查詢影響
  bookingWrite: {
    windowMs: 15 * 60 * 1000,
    max: 180,
    message: { error: '預約與現場作業請求過於頻繁，請稍後再試' }
  },
  registration: {
    windowMs: 15 * 60 * 1000,
    max: 5,
    message: { error: '嘗試次數過多，請 15 分鐘後再試' }
  },
  recovery: {
    windowMs: 15 * 60 * 1000,
    max: 8,
    message: { error: '密碼救援嘗試次數過多，請 15 分鐘後再試' }
  },
  admin: {
    windowMs: 15 * 60 * 1000,
    max: 40,
    message: { error: '店長管理操作過於頻繁，請稍後再試' }
  },
  coupon: {
    windowMs: 15 * 60 * 1000,
    max: 20,
    message: { error: '優惠券操作過於頻繁，請 15 分鐘後再試' }
  },
  notification: {
    windowMs: 15 * 60 * 1000,
    max: 60,
    message: { error: '通知請求過於頻繁，請稍後再試' }
  },
  webhook: {
    windowMs: 1 * 60 * 1000,
    max: 120,
    message: { error: 'Webhook 請求過於頻繁' }
  }
});

function createRateLimiters({ storeFactory = null, overrides = {} } = {}) {
  const limiters = {};
  for (const [name, base] of Object.entries(RATE_LIMIT_CONFIGS)) {
    const cfg = { ...base, ...(overrides[name] || {}) };
    const options = {
      windowMs: cfg.windowMs,
      max: cfg.max,
      standardHeaders: true,
      legacyHeaders: false,
      message: cfg.message
    };
    if (typeof storeFactory === 'function') {
      options.store = storeFactory(name, cfg.windowMs);
    }
    limiters[`${name}Limiter`] = rateLimit(options);
  }
  return limiters;
}

module.exports = { RATE_LIMIT_CONFIGS, createRateLimiters };
