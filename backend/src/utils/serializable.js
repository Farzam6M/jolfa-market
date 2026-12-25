const { prisma } = require('../config/database');
const ApiError = require('./ApiError');

const SERIALIZABLE_MAX_ATTEMPTS = 5;

/**
 * Runs `work(tx)` in a Serializable transaction. On a serialization / write
 * conflict (Prisma P2034) the WHOLE transaction is run again, so every attempt
 * re-reads its state and a failed attempt leaves nothing behind. Any other
 * error is thrown at once. `work` must have no side effects outside `tx`.
 */
async function runSerializable(work) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      // eslint-disable-next-line no-await-in-loop
      return await prisma.$transaction(work, { isolationLevel: 'Serializable' });
    } catch (err) {
      if (err.code !== 'P2034') throw err;
      if (attempt >= SERIALIZABLE_MAX_ATTEMPTS) {
        throw ApiError.conflict('عملیات مالی دیگری هم‌زمان در حال انجام است؛ لطفاً دوباره تلاش کنید');
      }
      // Short jittered pause, so competing transactions do not collide again.
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => { setTimeout(resolve, attempt * 20 + Math.random() * 30); });
    }
  }
}

module.exports = { runSerializable, SERIALIZABLE_MAX_ATTEMPTS };
