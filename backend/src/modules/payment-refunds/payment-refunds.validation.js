const { z } = require('zod');

const idParamSchema = z.object({
  id: z.string().uuid('شناسه استرداد نامعتبر است'),
});

const rejectBodySchema = z.object({
  // The admin attests that the provider's answer is final.
  providerConfirmedRejection: z.literal(true),
  reason: z.string().trim().max(500).optional(),
});

const retryBodySchema = z.object({
  idempotencyKey: z.string().uuid('کلید idempotency نامعتبر است'),
});

module.exports = { idParamSchema, rejectBodySchema, retryBodySchema };
