/**
 * Production Safety Guards for Nexus FMS Backend
 * ----------------------------------------------
 * Prevents accidental production side effects (live cron schedulers, live Twilio SMS,
 * live N8N webhooks, or localhost links) when running in local development, while
 * preserving existing Railway production behavior.
 */

const LOCAL_HOST_RE = /^(localhost|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|0\.0\.0\.0|\[::1\]|::1|.*\.local)$/i;

/**
 * Extract normalized hostname from a URL string (supports scheme-less values like "localhost:5174").
 * Returns null if empty or malformed.
 */
const extractHostname = (url) => {
  if (!url || typeof url !== 'string') return null;
  const trimmed = url.trim();
  if (!trimmed) return null;

  // Reject whitespace inside URL
  if (/\s/.test(trimmed)) return null;

  try {
    const candidate = /^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(trimmed) ? trimmed : `http://${trimmed}`;
    const parsed = new URL(candidate);
    return parsed.hostname ? parsed.hostname.toLowerCase() : null;
  } catch {
    return null;
  }
};

/**
 * Returns true if the URL points to localhost, loopback, 0.0.0.0, or .local
 * (handles with or without http/https scheme: "localhost:5174", "127.0.0.1:5174", "0.0.0.0", etc.).
 */
const isLocalFrontendUrl = (url) => {
  const host = extractHostname(url);
  if (!host) return false;
  return LOCAL_HOST_RE.test(host);
};

/**
 * Returns true ONLY for valid, public HTTPS URLs (non-empty, well-formed, https:, non-local hostname with a TLD dot).
 * Empty, malformed, http-only, or localhost/loopback URLs return false.
 */
const isValidPublicHttpsUrl = (url) => {
  if (!url || typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed || /\s/.test(trimmed)) return false;

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return false;
    const host = (parsed.hostname || '').toLowerCase();
    if (!host || LOCAL_HOST_RE.test(host)) return false;
    if (!host.includes('.')) return false;
    return true;
  } catch {
    return false;
  }
};

const isProductionRuntime = (env = process.env) => {
  const nodeEnv = String(env.NODE_ENV || '').trim().toLowerCase();
  return (
    nodeEnv === 'production' ||
    Boolean(env.RAILWAY_ENVIRONMENT || env.RAILWAY_PROJECT_ID || env.RAILWAY_SERVICE_ID)
  );
};

const resolveFrontendUrl = (env = process.env) =>
  env.FRONTEND_URL || env.VITE_PUBLIC_APP_URL || env.PUBLIC_APP_URL || '';

/**
 * Determine whether background cron schedulers should initialize.
 *
 * Rules:
 * 1. Explicit ENABLE_SCHEDULERS=false -> always DISABLED.
 * 2. Localhost / loopback FRONTEND_URL -> BLOCKED unless ALLOW_LOCALHOST_SCHEDULERS=true.
 * 3. Explicit ENABLE_SCHEDULERS=true -> ENABLED (when FRONTEND_URL is a valid public HTTPS URL, or ALLOW_LOCALHOST_SCHEDULERS=true).
 * 4. Missing ENABLE_SCHEDULERS:
 *    - Production runtime (Railway / NODE_ENV=production) -> ENABLED (preserves existing live prod behavior).
 *    - Local development -> DISABLED by default.
 */
const shouldStartSchedulers = (env = process.env) => {
  const explicit = String(env.ENABLE_SCHEDULERS || '').trim().toLowerCase();
  const frontendUrl = resolveFrontendUrl(env);
  const localFrontend = isLocalFrontendUrl(frontendUrl);
  const allowLocalhost = String(env.ALLOW_LOCALHOST_SCHEDULERS || '').trim().toLowerCase() === 'true';

  if (explicit === 'false' || explicit === '0') {
    return { allowed: false, reason: 'Disabled explicitly via ENABLE_SCHEDULERS=false' };
  }

  if (localFrontend && !allowLocalhost) {
    return {
      allowed: false,
      reason: 'Blocked because FRONTEND_URL points to localhost (prevents sending unusable localhost links to tenants)',
    };
  }

  if (explicit === 'true' || explicit === '1') {
    if (!isProductionRuntime(env) && !isValidPublicHttpsUrl(frontendUrl) && !allowLocalhost) {
      return {
        allowed: false,
        reason: 'Blocked because FRONTEND_URL is missing or not a valid public HTTPS URL',
      };
    }
    return { allowed: true, reason: 'Explicitly enabled via ENABLE_SCHEDULERS=true' };
  }

  if (isProductionRuntime(env)) {
    return { allowed: true, reason: 'Production runtime detected (preserved existing production scheduler behavior)' };
  }

  return {
    allowed: false,
    reason: 'Local development default (set ENABLE_SCHEDULERS=true with a valid public HTTPS FRONTEND_URL to enable)',
  };
};

/**
 * Determine whether SMS provider should run in isolated local mock mode (FAIL-SAFE in development).
 *
 * Rules:
 * 1. Production runtime -> NEVER auto-mocked (existing live SMS delivery is 100% preserved).
 * 2. Non-production (local/dev): FAIL-SAFE MOCK BY DEFAULT.
 *    Live SMS in development requires ALL of:
 *      - SMS_MODE is not 'mock'/'simulator'
 *      - Explicit ALLOW_LIVE_SMS_IN_DEV=true
 *      - Valid public HTTPS FRONTEND_URL (missing, malformed, or localhost URLs still block real SMS)
 */
const shouldUseMockSms = (env = process.env) => {
  if (isProductionRuntime(env)) {
    return { mock: false, reason: 'Production runtime — live SMS provider active' };
  }

  const smsMode = String(env.SMS_MODE || '').trim().toLowerCase();
  const allowLiveInDev = String(env.ALLOW_LIVE_SMS_IN_DEV || '').trim().toLowerCase() === 'true';
  const frontendUrl = resolveFrontendUrl(env);

  if (smsMode === 'mock' || smsMode === 'simulator') {
    return { mock: true, reason: 'Local development SMS_MODE=mock enabled' };
  }

  if (!allowLiveInDev) {
    return {
      mock: true,
      reason: 'Local development fail-safe: live SMS blocked by default (set ALLOW_LIVE_SMS_IN_DEV=true with a valid public HTTPS FRONTEND_URL to opt in)',
    };
  }

  if (!isValidPublicHttpsUrl(frontendUrl)) {
    return {
      mock: true,
      reason: 'Local development fail-safe: FRONTEND_URL is missing, malformed, or localhost',
    };
  }

  return { mock: false, reason: 'Explicit local dev live SMS opt-in with valid public HTTPS FRONTEND_URL' };
};

/**
 * Determine whether outbound N8N webhooks (dispatchN8NWebhook) should send live HTTP requests.
 *
 * Rules:
 * 1. Explicit ENABLE_N8N_WEBHOOKS=false -> always BLOCKED.
 * 2. Production runtime (Railway / NODE_ENV=production) -> ALLOWED (preserves existing production behavior).
 * 3. Non-production (local/dev): FAIL-SAFE BLOCKED BY DEFAULT.
 *    Requires explicit ENABLE_N8N_WEBHOOKS=true AND a valid public HTTPS FRONTEND_URL
 *    (unless ALLOW_LOCALHOST_WEBHOOKS=true).
 */
const shouldAllowExternalWebhooks = (env = process.env) => {
  const explicit = String(env.ENABLE_N8N_WEBHOOKS || '').trim().toLowerCase();

  if (explicit === 'false' || explicit === '0') {
    return { allowed: false, reason: 'Disabled explicitly via ENABLE_N8N_WEBHOOKS=false' };
  }

  if (isProductionRuntime(env)) {
    return { allowed: true, reason: 'Production runtime — live N8N webhooks active' };
  }

  if (explicit !== 'true' && explicit !== '1') {
    return {
      allowed: false,
      reason: 'Local development fail-safe: external N8N webhooks blocked by default (set ENABLE_N8N_WEBHOOKS=true with a valid public HTTPS FRONTEND_URL to opt in)',
    };
  }

  const frontendUrl = resolveFrontendUrl(env);
  const allowLocalhost = String(env.ALLOW_LOCALHOST_WEBHOOKS || '').trim().toLowerCase() === 'true';
  if (!isValidPublicHttpsUrl(frontendUrl) && !allowLocalhost) {
    return {
      allowed: false,
      reason: 'Local development fail-safe: FRONTEND_URL is missing, malformed, or localhost',
    };
  }

  return { allowed: true, reason: 'Explicit local dev opt-in via ENABLE_N8N_WEBHOOKS=true' };
};

/**
 * Determine whether inbound email-to-software webhook automations
 * (POST /api/v1/webhooks/quotes and POST /api/v1/webhooks/manager-reply) are enabled.
 *
 * Rules:
 * 1. Explicit ENABLE_INBOUND_EMAIL_AUTOMATION=false (or 0) -> DISABLED (reversible).
 * 2. Unset or ENABLE_INBOUND_EMAIL_AUTOMATION=true (or 1) -> ENABLED (backward-compatible default).
 */
const shouldAllowInboundEmailAutomation = (env = process.env) => {
  const explicit = String(env.ENABLE_INBOUND_EMAIL_AUTOMATION ?? '').trim().toLowerCase();
  if (explicit === 'false' || explicit === '0') {
    return {
      allowed: false,
      reason: 'Disabled explicitly via ENABLE_INBOUND_EMAIL_AUTOMATION=false',
    };
  }
  return {
    allowed: true,
    reason: explicit === 'true' || explicit === '1'
      ? 'Explicitly enabled via ENABLE_INBOUND_EMAIL_AUTOMATION=true'
      : 'Default backward-compatible behavior (ENABLE_INBOUND_EMAIL_AUTOMATION unset)',
  };
};

/**
 * Determine whether outbound email automations (email.provider, EMAIL notification channel,
 * email-only N8N events, email-only escalation scheduler) are enabled.
 * Never affects Twilio SMS, N8N_SMS_WEBHOOK_URL, IN_APP, or mobile push notifications.
 *
 * Rules:
 * 1. Explicit ENABLE_OUTBOUND_EMAIL_AUTOMATION=false (or 0) -> DISABLED (reversible).
 * 2. Unset or ENABLE_OUTBOUND_EMAIL_AUTOMATION=true (or 1) -> ENABLED (backward-compatible default).
 */
const shouldAllowOutboundEmailAutomation = (env = process.env) => {
  const explicit = String(env.ENABLE_OUTBOUND_EMAIL_AUTOMATION ?? '').trim().toLowerCase();
  if (explicit === 'false' || explicit === '0') {
    return {
      allowed: false,
      reason: 'Disabled explicitly via ENABLE_OUTBOUND_EMAIL_AUTOMATION=false',
    };
  }
  return {
    allowed: true,
    reason: explicit === 'true' || explicit === '1'
      ? 'Explicitly enabled via ENABLE_OUTBOUND_EMAIL_AUTOMATION=true'
      : 'Default backward-compatible behavior (ENABLE_OUTBOUND_EMAIL_AUTOMATION unset)',
  };
};

module.exports = {
  extractHostname,
  isLocalFrontendUrl,
  isValidPublicHttpsUrl,
  isProductionRuntime,
  shouldStartSchedulers,
  shouldUseMockSms,
  shouldAllowExternalWebhooks,
  shouldAllowInboundEmailAutomation,
  shouldAllowOutboundEmailAutomation,
};
