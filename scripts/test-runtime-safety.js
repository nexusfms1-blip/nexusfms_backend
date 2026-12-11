/**
 * Isolated Offline Unit Tests for Phase 1 & Phase 1.1 Runtime Safety Guards
 * -------------------------------------------------------------------------
 * Zero database connections, zero live Twilio/N8N HTTP calls (global.fetch is mocked).
 * Run: node scripts/test-runtime-safety.js
 */

const assert = require('node:assert/strict');
const {
  isLocalFrontendUrl,
  isValidPublicHttpsUrl,
  shouldStartSchedulers,
  shouldUseMockSms,
  shouldAllowExternalWebhooks,
} = require('../config/runtimeSafety');
const { sendSms } = require('../services/notification/providers/sms.provider');
const { dispatchN8NWebhook } = require('../services/webhook.service');

(async () => {
  let passed = 0;
  const check = (name, fn) => {
    fn();
    passed++;
  };

  // ── 1. URL Validation ──────────────────────────────────────────────────────
  check('URL: http://localhost:5174 is local & not public HTTPS', () => {
    assert.equal(isLocalFrontendUrl('http://localhost:5174'), true);
    assert.equal(isValidPublicHttpsUrl('http://localhost:5174'), false);
  });

  check('URL: https://localhost:5174 is local & not public HTTPS', () => {
    assert.equal(isLocalFrontendUrl('https://localhost:5174'), true);
    assert.equal(isValidPublicHttpsUrl('https://localhost:5174'), false);
  });

  check('URL: scheme-less localhost:5174 is local & not public HTTPS', () => {
    assert.equal(isLocalFrontendUrl('localhost:5174'), true);
    assert.equal(isValidPublicHttpsUrl('localhost:5174'), false);
  });

  check('URL: 127.0.0.1:5174 and 0.0.0.0 are local & not public HTTPS', () => {
    assert.equal(isLocalFrontendUrl('127.0.0.1:5174'), true);
    assert.equal(isLocalFrontendUrl('0.0.0.0'), true);
    assert.equal(isValidPublicHttpsUrl('127.0.0.1:5174'), false);
    assert.equal(isValidPublicHttpsUrl('0.0.0.0'), false);
  });

  check('URL: empty and malformed URLs return false for public HTTPS', () => {
    for (const bad of ['', null, undefined, '   ', 'not a url', 'http://example.com', 'ftp://nexusfms.com', 'https://intranet']) {
      assert.equal(isValidPublicHttpsUrl(bad), false, `Expected false for ${JSON.stringify(bad)}`);
    }
  });

  check('URL: valid public HTTPS URLs pass', () => {
    assert.equal(isValidPublicHttpsUrl('https://nexusfms.com'), true);
    assert.equal(isValidPublicHttpsUrl('https://nexus-fms.netlify.app'), true);
    assert.equal(isLocalFrontendUrl('https://nexusfms.com'), false);
  });

  // ── 2. SMS Fail-Safe Behavior ──────────────────────────────────────────────
  check('SMS: Missing FRONTEND_URL & missing SMS_MODE blocks real SMS in dev', () => {
    assert.equal(shouldUseMockSms({ NODE_ENV: 'development' }).mock, true);
    assert.equal(shouldUseMockSms({}).mock, true);
  });

  check('SMS: Missing FRONTEND_URL still blocks real SMS even with ALLOW_LIVE_SMS_IN_DEV=true', () => {
    assert.equal(shouldUseMockSms({ NODE_ENV: 'development', ALLOW_LIVE_SMS_IN_DEV: 'true' }).mock, true);
  });

  check('SMS: Malformed localhost URL blocks real SMS even with ALLOW_LIVE_SMS_IN_DEV=true', () => {
    assert.equal(shouldUseMockSms({ NODE_ENV: 'development', ALLOW_LIVE_SMS_IN_DEV: 'true', FRONTEND_URL: 'localhost:5174' }).mock, true);
    assert.equal(shouldUseMockSms({ NODE_ENV: 'development', ALLOW_LIVE_SMS_IN_DEV: 'true', FRONTEND_URL: '127.0.0.1:5174' }).mock, true);
    assert.equal(shouldUseMockSms({ NODE_ENV: 'development', ALLOW_LIVE_SMS_IN_DEV: 'true', FRONTEND_URL: '0.0.0.0' }).mock, true);
  });

  check('SMS: Explicit opt-in + valid public HTTPS URL allows live SMS in dev', () => {
    assert.equal(
      shouldUseMockSms({ NODE_ENV: 'development', ALLOW_LIVE_SMS_IN_DEV: 'true', FRONTEND_URL: 'https://staging.nexusfms.com' }).mock,
      false
    );
  });

  check('SMS: Production SMS behavior remains unchanged (never auto-mocked)', () => {
    assert.equal(shouldUseMockSms({ NODE_ENV: 'production' }).mock, false);
    assert.equal(shouldUseMockSms({ NODE_ENV: 'production', SMS_MODE: 'mock' }).mock, false);
    assert.equal(shouldUseMockSms({ RAILWAY_ENVIRONMENT: 'production', FRONTEND_URL: 'https://nexusfms.com' }).mock, false);
  });

  // ── 3. N8N Webhook Protection ──────────────────────────────────────────────
  check('N8N: Local N8N webhook blocked by default in dev', () => {
    assert.equal(shouldAllowExternalWebhooks({ NODE_ENV: 'development', FRONTEND_URL: 'https://staging.nexusfms.com' }).allowed, false);
    assert.equal(shouldAllowExternalWebhooks({}).allowed, false);
  });

  check('N8N: Local N8N webhook blocked on malformed/localhost URL even if ENABLE_N8N_WEBHOOKS=true', () => {
    assert.equal(shouldAllowExternalWebhooks({ NODE_ENV: 'development', ENABLE_N8N_WEBHOOKS: 'true', FRONTEND_URL: 'localhost:5174' }).allowed, false);
    assert.equal(shouldAllowExternalWebhooks({ NODE_ENV: 'development', ENABLE_N8N_WEBHOOKS: 'true' }).allowed, false);
  });

  check('N8N: Local N8N webhook allowed only through explicit opt-in + valid public HTTPS URL', () => {
    assert.equal(
      shouldAllowExternalWebhooks({ NODE_ENV: 'development', ENABLE_N8N_WEBHOOKS: 'true', FRONTEND_URL: 'https://staging.nexusfms.com' }).allowed,
      true
    );
  });

  check('N8N: Production N8N behavior preserved (and explicit false still disables)', () => {
    assert.equal(shouldAllowExternalWebhooks({ NODE_ENV: 'production' }).allowed, true);
    assert.equal(shouldAllowExternalWebhooks({ RAILWAY_ENVIRONMENT: 'production' }).allowed, true);
    assert.equal(shouldAllowExternalWebhooks({ NODE_ENV: 'production', ENABLE_N8N_WEBHOOKS: 'false' }).allowed, false);
  });

  // ── 4. Schedulers with Malformed URLs ──────────────────────────────────────
  check('Schedulers: scheme-less localhost:5174 blocks schedulers even if ENABLE_SCHEDULERS=true', () => {
    assert.equal(shouldStartSchedulers({ NODE_ENV: 'development', ENABLE_SCHEDULERS: 'true', FRONTEND_URL: 'localhost:5174' }).allowed, false);
    assert.equal(shouldStartSchedulers({ RAILWAY_ENVIRONMENT: 'production', FRONTEND_URL: 'https://nexusfms.com' }).allowed, true);
  });

  // ── 5. Runtime Execution with Mocked fetch (Zero Network Requests) ─────────
  const origFetch = global.fetch;
  const origEnv = { ...process.env };
  let fetchCalls = 0;
  let lastFetchUrl = null;

  global.fetch = async (url) => {
    fetchCalls++;
    lastFetchUrl = url;
    return { ok: true, status: 200, json: async () => ({ sid: 'SM_MOCKED_TEST', ok: true }) };
  };

  try {
    // 5a. Local dev default -> sendSms makes ZERO fetch calls & preserves mock response contract
    process.env.NODE_ENV = 'development';
    delete process.env.RAILWAY_ENVIRONMENT;
    delete process.env.RAILWAY_PROJECT_ID;
    delete process.env.RAILWAY_SERVICE_ID;
    delete process.env.SMS_MODE;
    delete process.env.ALLOW_LIVE_SMS_IN_DEV;
    delete process.env.FRONTEND_URL;
    process.env.TWILIO_ACCOUNT_SID = 'AC_DUMMY';
    process.env.TWILIO_AUTH_TOKEN = 'DUMMY_TOKEN';
    process.env.TWILIO_PHONE_NUMBER = '+447700900000';

    const smsRes = await sendSms({ to: '+447700900123', message: 'Test' });
    assert.equal(fetchCalls, 0, 'Mock SMS must perform zero network requests');
    assert.equal(smsRes.success, true);
    assert.equal(smsRes.mocked, true);
    assert.equal(smsRes.provider, 'DEVELOPMENT_SMS_SIMULATOR');
    passed++;

    // 5b. Local dev default -> dispatchN8NWebhook makes ZERO fetch calls & preserves response contract
    delete process.env.ENABLE_N8N_WEBHOOKS;
    process.env.N8N_WEBHOOK_URL = 'https://example.invalid/webhook/test';
    const whBlocked = await dispatchN8NWebhook('ADMIN_OFFICE_ALERT', { title: 'Test' });
    assert.equal(fetchCalls, 0, 'Blocked N8N webhook must perform zero network requests');
    assert.equal(whBlocked.success, true);
    assert.equal(whBlocked.mode, 'mock');
    assert.equal(whBlocked.blocked, true);
    assert.equal(whBlocked.mocked, true);
    assert.equal(whBlocked.event, 'ADMIN_OFFICE_ALERT');
    passed++;

    // 5c. Local dev explicit opt-in -> dispatchN8NWebhook invokes mocked fetch
    process.env.ENABLE_N8N_WEBHOOKS = 'true';
    process.env.FRONTEND_URL = 'https://staging.nexusfms.com';
    const whAllowed = await dispatchN8NWebhook('ADMIN_OFFICE_ALERT', { title: 'Test', recipientEmail: 'test@example.com' });
    assert.equal(fetchCalls, 1, 'Explicitly enabled N8N webhook calls fetch');
    assert.equal(lastFetchUrl, 'https://example.invalid/webhook/test');
    assert.equal(whAllowed.success, true);
    passed++;

    // 5d. Production runtime -> dispatchN8NWebhook & sendSms invoke mocked fetch
    fetchCalls = 0;
    process.env.NODE_ENV = 'production';
    delete process.env.ENABLE_N8N_WEBHOOKS;
    delete process.env.ALLOW_LIVE_SMS_IN_DEV;
    process.env.SMS_MODE = 'mock'; // must be ignored in production
    const prodSms = await sendSms({ to: '+447700900123', message: 'Prod test' });
    const prodWh = await dispatchN8NWebhook('ADMIN_OFFICE_ALERT', { title: 'Prod test', recipientEmail: 'test@example.com' });
    assert.equal(fetchCalls, 2, 'Production SMS and N8N webhook both invoke live fetch');
    assert.equal(prodSms.provider, 'TWILIO');
    assert.equal(prodWh.success, true);
    passed++;
  } finally {
    global.fetch = origFetch;
    Object.keys(process.env).forEach(k => { if (!(k in origEnv)) delete process.env[k]; });
    Object.assign(process.env, origEnv);
  }

  console.log(`ALL PHASE 1.1 SAFETY TESTS PASSED (${passed} test groups, 0 live external requests)`);
})();
