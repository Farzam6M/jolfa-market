const { z } = require('zod');

const createAdminSchema = z.object({
  name: z.string().min(2),
  mobile: z.string().regex(/^09\d{9}$/),
  password: z.string().min(8),
});

const sellerIdParamSchema = z.object({
  sellerId: z.string().uuid('شناسه فروشنده نامعتبر است'),
});

const day = z.string().regex(/^[1-9]\d{3}-\d{2}-\d{2}$/).refine(value => {
  const date = new Date(value + 'T00:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
});
const reportsQuerySchema = z.object({ from: day, to: day }).strict()
  .refine(({ from, to }) => from <= to && Date.parse(to) - Date.parse(from) <= 365 * 86400000,
    'بازه باید بین یک تا ۳۶۶ روز باشد');

module.exports = { createAdminSchema, sellerIdParamSchema, reportsQuerySchema };
