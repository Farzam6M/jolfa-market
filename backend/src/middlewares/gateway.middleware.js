const crypto = require('crypto');
const env = require('../config/env');
const ApiError = require('../utils/ApiError');
const logger = require('../utils/logger');

// The value published in earlier versions of .env.example. Anyone who has read
// the repository knows it, so it cannot authenticate anything.
const PUBLISHED_PLACEHOLDER_SECRET = 'change_this_gateway_callback_secret_in_production';

// Hex form of a SHA-256 HMAC. Buffer.from(x, 'hex') silently stops at the first
// invalid character, so the header is checked before decoding.
const SIGNATURE_PATTERN = /^[0-9a-f]{64}$/i;

/** A rejection for missing configuration must still count toward the rate limit. */
function rejectUnconfigured(res, next, reason) {
  logger.error(`Gateway callback rejected: ${reason}`);
  res.locals.gatewayNotConfigured = true;
  return next(ApiError.internal('درگاه پرداخت پیکربندی نشده است'));
}

/**
 * Verifies the payment-gateway callback is actually from the gateway, not
 * forged by an attacker who simply knows (or guesses) a transactionRef.
 *
 * This is a generic HMAC-SHA256-over-the-raw-body scheme, signed with a
 * secret shared out-of-band with the gateway (GATEWAY_CALLBACK_SECRET) and
 * sent back by the gateway in an `x-gateway-signature` header. Every real
 * provider (ZarinPal, IDPay, Stripe, ...) has its own concrete signing
 * mechanism — swap the comparison below for the provider's actual scheme
 * once one is chosen; the important, non-negotiable part is that SOME
 * verification runs here before a callback is ever trusted.
 *
 * Fails CLOSED: if no secret is configured (e.g. local dev with no gateway
 * wired up yet) or it is the published placeholder, every callback is rejected
 * rather than silently accepted. The signature covers the received bytes only,
 * so a request whose raw body was not captured is rejected too.
 */
function verifyGatewaySignature(req, res, next) {
  if (!env.gateway.callbackSecret) {
    return rejectUnconfigured(res, next, 'GATEWAY_CALLBACK_SECRET is not configured');
  }

  if (env.gateway.callbackSecret === PUBLISHED_PLACEHOLDER_SECRET) {
    return rejectUnconfigured(res, next, 'GATEWAY_CALLBACK_SECRET is still the published placeholder');
  }

  const signature = req.headers['x-gateway-signature'];
  if (!signature || typeof signature !== 'string') {
    return next(ApiError.unauthorized('امضای درخواست ارسال نشده است'));
  }

  if (!SIGNATURE_PATTERN.test(signature) || !req.rawBody) {
    logger.warn('Gateway callback rejected: malformed signature or missing raw body');
    return next(ApiError.unauthorized('امضای درخواست نامعتبر است'));
  }

  const expected = crypto
    .createHmac('sha256', env.gateway.callbackSecret)
    .update(req.rawBody)
    .digest('hex');

  const provided = Buffer.from(signature, 'hex');
  const expectedBuf = Buffer.from(expected, 'hex');
  const valid = provided.length === expectedBuf.length && crypto.timingSafeEqual(provided, expectedBuf);

  if (!valid) {
    logger.warn('Gateway callback rejected: invalid signature');
    return next(ApiError.unauthorized('امضای درخواست نامعتبر است'));
  }

  next();
}

module.exports = { verifyGatewaySignature };
