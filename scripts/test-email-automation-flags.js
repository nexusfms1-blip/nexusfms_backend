/**
 * Isolated Offline Tests for Phase 2: Reversible Email Automation Disable
 * -----------------------------------------------------------------------
 * Strictly offline:
 * - Zero database connections or queries
 * - Zero real SMS, email, or N8N network requests (global.fetch is mocked)
 * - Zero modifications to .env or production state
 */

const assert = require('assert');
const {
  shouldAllowInboundEmailAutomation,
  shouldAllowOutboundEmailAutomation,
} = require('../config/runtimeSafety');
const { sendEmail } = require('../services/notification/providers/email.provider');
const { sendSms } = require('../services/notification/providers/sms.provider');
const { dispatchN8NWebhook } = require('../services/webhook.service');
const webhookRoutes = require('../routes/webhook.routes');
const { runTenantNoReplyEscalationJob } = require('../scheduler/tenantNoReplyEscalationJob');
const notificationService = require('../services/notification.service');

const savedEnv = { ...process.env };
const originalFetch = global.fetch;

const restoreEnv = () => {
  for (const k of Object.keys(process.env)) {
    if (!(k in savedEnv)) delete process.env[k];
  }
  Object.assign(process.env, savedEnv);
};

const runRouteFirstMiddleware = (router, path) => {
  const layer = router.stack.find((l) => l.route && l.route.path === path && l.route.methods.post);
  assert.ok(layer, `Expected POST route "${path}" to be mounted on webhook.routes.js`);
  const guardMiddleware = layer.route.stack[0].handle;

  let statusCode = null;
  let jsonBody = null;
  let nextCalled = false;

  const req = { method: 'POST', originalUrl: `/api/v1/webhooks${path}`, headers: {} };
  const res = {
    status(code) {
      statusCode = code;
      return this;
    },
    json(body) {
      jsonBody = body;
      return this;
    },
  };
  const next = () => {
    nextCalled = true;
  };

  guardMiddleware(req, res, next);
  return { statusCode, jsonBody, nextCalled };
};

(async () => {
  try {
    // ── 1. Helper Flag Semantics ─────────────────────────────────────────────
    assert.strictEqual(shouldAllowInboundEmailAutomation({}).allowed, true);
    assert.strictEqual(shouldAllowInboundEmailAutomation({ ENABLE_INBOUND_EMAIL_AUTOMATION: 'true' }).allowed, true);
    assert.strictEqual(shouldAllowInboundEmailAutomation({ ENABLE_INBOUND_EMAIL_AUTOMATION: 'false' }).allowed, false);
    assert.strictEqual(shouldAllowInboundEmailAutomation({ ENABLE_INBOUND_EMAIL_AUTOMATION: '0' }).allowed, false);

    assert.strictEqual(shouldAllowOutboundEmailAutomation({}).allowed, true);
    assert.strictEqual(shouldAllowOutboundEmailAutomation({ ENABLE_OUTBOUND_EMAIL_AUTOMATION: 'true' }).allowed, true);
    assert.strictEqual(shouldAllowOutboundEmailAutomation({ ENABLE_OUTBOUND_EMAIL_AUTOMATION: 'false' }).allowed, false);
    assert.strictEqual(shouldAllowOutboundEmailAutomation({ ENABLE_OUTBOUND_EMAIL_AUTOMATION: '0' }).allowed, false);

    // ── 2. Inbound Email Routes Blocked When Flag=false ──────────────────────
    process.env.ENABLE_INBOUND_EMAIL_AUTOMATION = 'false';

    const quotesBlocked = runRouteFirstMiddleware(webhookRoutes, '/quotes');
    assert.strictEqual(quotesBlocked.nextCalled, false);
    assert.strictEqual(quotesBlocked.statusCode, 200);
    assert.strictEqual(quotesBlocked.jsonBody.disabled, true);
    assert.strictEqual(quotesBlocked.jsonBody.skipped, true);

    const replyBlocked = runRouteFirstMiddleware(webhookRoutes, '/manager-reply');
    assert.strictEqual(replyBlocked.nextCalled, false);
    assert.strictEqual(replyBlocked.statusCode, 200);
    assert.strictEqual(replyBlocked.jsonBody.disabled, true);
    assert.strictEqual(replyBlocked.jsonBody.skipped, true);

    // ── 3. Outbound Email Suppressed When Flag=false ─────────────────────────
    process.env.NODE_ENV = 'production';
    process.env.FRONTEND_URL = 'https://nexus-fms.netlify.app';
    process.env.ENABLE_N8N_WEBHOOKS = 'true';
    process.env.N8N_WEBHOOK_URL = 'https://example.invalid/webhook/nexus-events';
    process.env.ENABLE_OUTBOUND_EMAIL_AUTOMATION = 'false';

    let capturedRequests = [];
    global.fetch = async (url, opts) => {
      capturedRequests.push({ url, opts, body: opts?.body });
      return {
        ok: true,
        status: 200,
        json: async () => ({ sid: 'SM_MOCK_OK', ok: true }),
      };
    };

    // 3a. email.provider.js suppressed
    const emailRes = await sendEmail({ to: 'manager@example.com', subject: 'Test', body: 'Hello' });
    assert.strictEqual(emailRes.skipped, true);
    assert.strictEqual(emailRes.disabled, true);
    assert.strictEqual(emailRes.provider, 'EMAIL_DISABLED');

    // 3b. Email-only N8N events suppressed with ZERO network requests
    const emailOnlyEvents = [
      'ADMIN_OFFICE_ALERT',
      'QUOTE_SENT_TO_MANAGER',
      'WORK_ORDER_ACKNOWLEDGED_MANAGER',
      'SENDER_BOOKING_CONFIRMATION',
      'MANAGER_BOOKING_CONFIRMATION',
      'TENANT_NO_REPLY_ESCALATION',
      'STAFF_REGISTRATION',
      'TECHNICIAN_REGISTRATION',
    ];
    for (const evt of emailOnlyEvents) {
      const res = await dispatchN8NWebhook(evt, {
        contactEmail: 'manager@example.com',
        message: 'Test email-only event',
      });
      assert.strictEqual(res.disabled, true, `Expected ${evt} to be disabled`);
      assert.strictEqual(res.skipped, true, `Expected ${evt} to be skipped`);
    }
    assert.strictEqual(capturedRequests.length, 0, 'Email-only N8N events must make zero network calls');

    // 3c. Email-only scheduler (tenantNoReplyEscalationJob) skips immediately with zero DB calls
    const escRes = await runTenantNoReplyEscalationJob();
    assert.strictEqual(escRes.skipped, true);
    assert.strictEqual(escRes.disabled, true);

    // 3d. Shared/dual-channel N8N event preserves SMS/phone fields while stripping email fields
    const dualRes = await dispatchN8NWebhook('INVOICE_REMINDER', {
      workOrderId: 123,
      jobNumber: 'JOB-123',
      residentPhone: '+447700900123',
      residentEmail: 'tenant@example.com',
      managerEmail: 'manager@example.com',
      contactEmail: 'manager@example.com',
      message: 'Invoice follow-up',
    });
    assert.strictEqual(dualRes.success, true);
    assert.strictEqual(capturedRequests.length, 1);
    const parsedDual = JSON.parse(capturedRequests[0].body);
    assert.strictEqual(parsedDual.residentPhone, '+447700900123');
    assert.strictEqual(parsedDual.skipEmail, true);
    assert.strictEqual(parsedDual.sendEmail, false);
    assert.strictEqual(parsedDual.residentEmail, null);
    assert.strictEqual(parsedDual.managerEmail, null);
    assert.strictEqual(parsedDual.contactEmail, null);

    // 3e. NotificationService dual-channel dispatch removes EMAIL, preserves SMS & IN_APP
    capturedRequests = [];
    process.env.TWILIO_ACCOUNT_SID = 'AC_TEST_MOCK';
    process.env.TWILIO_AUTH_TOKEN = 'AUTH_TEST_MOCK';
    process.env.TWILIO_PHONE_NUMBER = '+447700900000';
    let inAppInserted = false;
    let deliveryChannels = [];
    const fakeDb = {
      async query(sql, params) {
        if (sql.includes('SELECT id FROM users')) return [[{ id: 7 }]];
        if (sql.includes('INSERT INTO notifications')) {
          inAppInserted = true;
          return [{ insertId: 99 }];
        }
        if (sql.includes('INSERT INTO notification_delivery')) {
          deliveryChannels.push(params[1]);
          return [{ insertId: 100 }];
        }
        return [[]];
      },
    };
    await notificationService.dispatch({
      recipientUserId: 7,
      recipientRole: 'MAINTENANCE_STAFF',
      type: 'CONTRACTOR_PHOTO_REMINDER',
      title: 'Upload Photos',
      messageTemplate: 'Please upload photos for Job #123',
      channels: ['IN_APP', 'SMS', 'EMAIL'],
      contactPhone: '+447700900456',
      contactEmail: 'tech@example.com',
      skipWebhook: true,
      connection: fakeDb,
    });
    assert.strictEqual(inAppInserted, true, 'IN_APP notification must still be persisted');
    assert.deepStrictEqual(deliveryChannels, ['SMS'], 'Only SMS should be delivered; EMAIL must be stripped');
    assert.strictEqual(capturedRequests.length, 1, 'Twilio SMS request must still fire');
    assert.ok(capturedRequests[0].url.includes('api.twilio.com'));

    // ── 4. SMS Paths Remain 100% Enabled When Both Email Flags Are False ─────
    // 4a. Twilio SMS
    capturedRequests = [];
    const twilioRes = await sendSms({ to: '+447700900111', message: 'Booking link test' });
    assert.strictEqual(twilioRes.success, true);
    assert.strictEqual(twilioRes.provider, 'TWILIO');
    assert.strictEqual(capturedRequests.length, 1);
    assert.ok(capturedRequests[0].url.includes('api.twilio.com'));

    // 4b. N8N_SMS_WEBHOOK_URL fallback
    capturedRequests = [];
    delete process.env.TWILIO_ACCOUNT_SID;
    delete process.env.TWILIO_AUTH_TOKEN;
    delete process.env.TWILIO_PHONE_NUMBER;
    process.env.N8N_SMS_WEBHOOK_URL = 'https://example.invalid/webhook/send-sms';
    const n8nSmsRes = await sendSms({ to: '+447700900222', message: 'N8N SMS fallback test' });
    assert.strictEqual(n8nSmsRes.success, true);
    assert.strictEqual(n8nSmsRes.provider, 'N8N_SMS_GATEWAY');
    assert.strictEqual(capturedRequests.length, 1);
    assert.strictEqual(capturedRequests[0].url, 'https://example.invalid/webhook/send-sms');

    // 4c. Verify NotificationService.dispatch exists (used by booking, photo, contractor, invoice schedulers)
    assert.strictEqual(typeof notificationService.dispatch, 'function');
    assert.strictEqual(typeof notificationService.dispatchNotification, 'undefined');

    // ── 5. Reversibility: Flipping Both Flags to true Restores Behavior ──────
    process.env.ENABLE_INBOUND_EMAIL_AUTOMATION = 'true';
    process.env.ENABLE_OUTBOUND_EMAIL_AUTOMATION = 'true';
    delete process.env.DISABLE_ADMIN_EMAIL_NOTIFICATIONS;

    const quotesAllowed = runRouteFirstMiddleware(webhookRoutes, '/quotes');
    assert.strictEqual(quotesAllowed.nextCalled, true);

    const replyAllowed = runRouteFirstMiddleware(webhookRoutes, '/manager-reply');
    assert.strictEqual(replyAllowed.nextCalled, true);

    const emailRestored = await sendEmail({ to: 'manager@example.com', subject: 'Restored', body: 'Works' });
    assert.strictEqual(emailRestored.success, true);
    assert.strictEqual(emailRestored.disabled, undefined);

    capturedRequests = [];
    const adminAlertRestored = await dispatchN8NWebhook('ADMIN_OFFICE_ALERT', {
      alertType: 'TEST',
      contactEmail: 'admin@example.com',
      message: 'Restored alert',
    });
    assert.strictEqual(adminAlertRestored.success, true);
    assert.strictEqual(adminAlertRestored.disabled, undefined);
    assert.strictEqual(capturedRequests.length, 1);

    console.log('ALL PHASE 2 EMAIL AUTOMATION FLAG TESTS PASSED (0 DB calls, 0 live external requests)');
  } finally {
    global.fetch = originalFetch;
    restoreEnv();
  }
})();
