const ApiError = require('../../utils/ApiError');
const logger = require('../../utils/logger');

/**
 * Boundary for the real payment gateway. NONE IS INTEGRATED.
 *
 * Both functions fail closed on purpose and are not configurable by environment
 * variable: only real provider code may replace them.
 */

/** Whether new GATEWAY payments may be started. */
function isGatewayAvailable() {
  return false;
}

/**
 * Must confirm a reported outcome with the provider itself (reference, amount
 * and currency) and throw unless it is proven. The callback HMAC authenticates
 * the sender only; it does not prove that money was captured.
 */
async function verifyCallbackOutcome(payment, success) {
  logger.warn(`Gateway callback not applied: payment=${payment.id} reported=${success ? 'success' : 'failure'}; no provider verification exists`);
  throw new ApiError(503, 'تأیید پرداخت توسط درگاه در دسترس نیست');
}

module.exports = { isGatewayAvailable, verifyCallbackOutcome };
