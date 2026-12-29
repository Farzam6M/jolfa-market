const { z } = require('zod');
const { LEDGER_CURRENCY } = require('../ledger/ledger.constants');

const request = z.object({
  amount: z.string().regex(/^[1-9][0-9]{0,11}$/),
  currency: z.literal(LEDGER_CURRENCY),
  idempotencyKey: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/),
}).strict();
const detail = z.object({ id: z.string().uuid() }).strict();
const history = z.object({ cursor: z.string().uuid().optional() }).strict();

module.exports = { request, detail, history };
