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

const listQuerySchema = z.object({
  status: z.enum(['REQUESTED', 'PROCESSED', 'FAILED']).default('REQUESTED'),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});

module.exports = {
  idParamSchema, rejectBodySchema, retryBodySchema, listQuerySchema,
};
