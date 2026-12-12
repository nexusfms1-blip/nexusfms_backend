const express = require('express');
const router = express.Router();
const webhookController = require('../controllers/webhook.controller');
const { shouldAllowInboundEmailAutomation } = require('../config/runtimeSafety');

// Reversible feature-flag guard for inbound email-to-software automations
const requireInboundEmailEnabled = (req, res, next) => {
  const inboundCheck = shouldAllowInboundEmailAutomation(process.env);
  if (!inboundCheck.allowed) {
    console.log(`[Webhook Inbound Guard] 🛡️ Paused inbound email webhook ${req.method} ${req.originalUrl} (${inboundCheck.reason})`);
    return res.status(200).json({
      success: false,
      disabled: true,
      skipped: true,
      reason: inboundCheck.reason,
      message: 'Inbound email automation is currently paused (ENABLE_INBOUND_EMAIL_AUTOMATION=false).',
    });
  }
  next();
};

// Simple middleware to enforce API key security for webhooks
const requireWebhookApiKey = (req, res, next) => {
  const apiKey = req.headers['x-api-key'];
  const expectedKey = process.env.WEBHOOK_SECRET_KEY;

  if (!expectedKey) {
    console.error('[Webhook Auth Error] WEBHOOK_SECRET_KEY is not defined in backend environment.');
    return res.status(500).json({ success: false, message: 'Server configuration error.' });
  }

  if (!apiKey || apiKey !== expectedKey) {
    return res.status(401).json({
      success: false,
      message: 'Unauthorized. Invalid or missing x-api-key.',
    });
  }

  next();
};

// Route for external email-to-quote automation
router.post('/quotes', requireInboundEmailEnabled, requireWebhookApiKey, webhookController.handleIncomingEmailQuote);

// Route for property manager quote approval/rejection reply email automation
router.post('/manager-reply', requireInboundEmailEnabled, requireWebhookApiKey, webhookController.handleManagerApprovalReply);

module.exports = router;
