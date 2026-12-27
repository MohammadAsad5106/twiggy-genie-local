import { z } from 'zod';
import type { PlaceResult, Preview } from './order-model.js';

// Tool results arrive as untrusted `unknown` data on the HTTP and Worker tool
// paths, so every field those paths read is verified before the value is
// narrowed to Preview / PlaceResult.
const cartItemSchema = z.object({
  dish_id: z.string(),
  name: z.string(),
  restaurant_id: z.string(),
  qty: z.number(),
  price: z.number(),
});

const cartSchema = z.object({
  items: z.array(cartItemSchema),
  total: z.number(),
  restaurant_id: z.string().nullable(),
});

const NEXT_APPROVAL_VALUES = ['approve_budget', 'confirm_order', 'confirm_again', 'place'] as const;

const previewSchema = cartSchema.extend({
  preview_id: z.string(),
  eta_minutes: z.number(),
  expires: z.number(),
  budget: z.number().nullable(),
  over_budget: z.boolean(),
  second_confirmation_required: z.boolean(),
  next_approval: z.enum(NEXT_APPROVAL_VALUES),
  allergen_notice: z.string(),
}) satisfies z.ZodType<Preview>;

const placeResultSchema = z.discriminatedUnion('outcome', [
  z.object({
    outcome: z.literal('budget_approved'),
    budget_approved: z.literal(true),
    next_approval: z.enum(NEXT_APPROVAL_VALUES),
    message: z.string(),
  }),
  z.object({
    outcome: z.literal('second_confirmation_required'),
    second_confirmation_required: z.literal(true),
    next_approval: z.enum(NEXT_APPROVAL_VALUES),
    message: z.string(),
  }),
  cartSchema.extend({
    outcome: z.literal('placed'),
    order_id: z.string(),
    status: z.literal('PLACED'),
    restaurant_name: z.string(),
    eta_minutes: z.number(),
  }),
]) satisfies z.ZodType<PlaceResult>;

export function isPreview(value: unknown): value is Preview {
  return previewSchema.safeParse(value).success;
}

export function isPlaceResult(value: unknown): value is PlaceResult {
  return placeResultSchema.safeParse(value).success;
}

