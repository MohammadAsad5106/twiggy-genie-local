import test from 'node:test';
import assert from 'node:assert/strict';
import { loadDefaultCatalog } from '../../src/catalog-node.js';
import { CommerceService, isPlaceResult, isPreview } from '../../src/commerce.js';
import { createMemoryDatabase } from '../support/memory-db.js';

/**
 * The HTTP and Worker tool paths narrow untrusted `unknown` tool results with
 * these predicates before acting on them (notePreview, syncPendingAfterPlace),
 * so a result missing any field those paths read must not pass.
 */

function withoutField(value: object, field: string): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...value };
  delete copy[field];
  return copy;
}

const PREVIEW_FIELDS = [
  'preview_id',
  'items',
  'total',
  'restaurant_id',
  'eta_minutes',
  'expires',
  'budget',
  'over_budget',
  'second_confirmation_required',
  'next_approval',
  'allergen_notice',
] as const;

test('isPreview accepts a real preview and rejects anything missing a field consumers read', async () => {
  const db = createMemoryDatabase();
  const service = new CommerceService(db, loadDefaultCatalog());
  try {
    const uid = (
      await service.register('preview-guard@example.test', 'password123', {
        city: 'Bengaluru',
        diet: 'veg',
        allergens: [],
      })
    ).id;
    await service.setCartItem(uid, 'D0001', 1);
    const preview = await service.preview(uid);

    assert.equal(isPreview(preview), true);
    for (const field of PREVIEW_FIELDS) {
      assert.equal(isPreview(withoutField(preview, field)), false, `preview without ${field} must be rejected`);
    }

    assert.equal(isPreview({ ...preview, over_budget: 'no' }), false);
    assert.equal(isPreview({ ...preview, budget: 'none' }), false);
    assert.equal(isPreview({ ...preview, items: [{ ...preview.items[0], qty: '1' }] }), false);
    assert.equal(isPreview({ ...preview, items: [{ ...preview.items[0], dish_id: 1 }] }), false);
    assert.equal(isPreview({ preview_id: preview.preview_id, items: [], total: 0 }), false);
    assert.equal(isPreview(null), false);
    assert.equal(isPreview('preview'), false);
  } finally {
    await db.close();
  }
});

test('isPlaceResult accepts every real outcome and rejects malformed ones', async () => {
  const db = createMemoryDatabase();
  const service = new CommerceService(db, loadDefaultCatalog());
  try {
    const placedUid = (
      await service.register('placed-guard@example.test', 'password123', {
        city: 'Bengaluru',
        diet: 'veg',
        allergens: [],
        budget: 500,
      })
    ).id;
    await service.setCartItem(placedUid, 'D0001', 1);
    const preview = await service.preview(placedUid);
    const placed = await service.place(placedUid, preview.preview_id, 'approve');
    assert.equal(placed.outcome, 'placed');
    assert.equal(isPlaceResult(placed), true);
    for (const field of ['outcome', 'order_id', 'status', 'restaurant_name', 'eta_minutes', 'items', 'total', 'restaurant_id']) {
      assert.equal(isPlaceResult(withoutField(placed, field)), false, `placed result without ${field} must be rejected`);
    }
    assert.equal(isPlaceResult({ ...placed, status: 'DELIVERED' }), false);
    assert.equal(isPlaceResult({ ...placed, outcome: 'approved' }), false);

    const budgetUid = (
      await service.register('budget-guard@example.test', 'password123', {
        city: 'Bengaluru',
        diet: 'veg',
        allergens: [],
        budget: 1,
      })
    ).id;
    await service.setCartItem(budgetUid, 'D0001', 1);
    const budgetPreview = await service.preview(budgetUid);
    const budgetApproved = await service.place(budgetUid, budgetPreview.preview_id, 'approve');
    assert.equal(budgetApproved.outcome, 'budget_approved');
    assert.equal(isPlaceResult(budgetApproved), true);
    assert.equal(isPlaceResult(withoutField(budgetApproved, 'budget_approved')), false);
    assert.equal(isPlaceResult(withoutField(budgetApproved, 'next_approval')), false);
    assert.equal(isPlaceResult(withoutField(budgetApproved, 'message')), false);

    const highValueUid = (
      await service.register('high-value-guard@example.test', 'password123', {
        city: 'Bengaluru',
        diet: 'veg',
        allergens: [],
      })
    ).id;
    await service.setCartItem(highValueUid, 'D0001', 6);
    const highValuePreview = await service.preview(highValueUid);
    const secondConfirmation = await service.place(highValueUid, highValuePreview.preview_id, 'approve');
    assert.equal(secondConfirmation.outcome, 'second_confirmation_required');
    assert.equal(isPlaceResult(secondConfirmation), true);
    assert.equal(isPlaceResult(withoutField(secondConfirmation, 'second_confirmation_required')), false);
    assert.equal(isPlaceResult(withoutField(secondConfirmation, 'next_approval')), false);

    assert.equal(isPlaceResult({ outcome: 'placed' }), false);
    assert.equal(isPlaceResult(undefined), false);
  } finally {
    await db.close();
  }
});
