import test from 'node:test';
import assert from 'node:assert/strict';
import type { Cart, PlaceResult, Preview } from '../../src/commerce.js';
import { HttpError } from '../../src/errors.js';
import { getCart, postJson, registerAt, startTestServer, TEST_PROFILE } from '../support/http.js';
import { setup } from './support.js';

type BudgetCartView = Cart & {
  budget_approval: {
    required: boolean;
    approved: boolean;
    budget_source: string;
    budget_limit: number;
    over_amount: number;
  } | null;
  pending_budget_approvals: Array<{
    budget_source: string;
    budget_limit: number;
    over_amount: number;
  }>;
};

type BudgetGroup = { host: string; guest: string };

type PlaceAttempt = { preview: Preview; response: Response };

/** Register a host and a group member with the given budgets, then join them. */
async function joinBudgetGroup(
  base: string,
  hostBudget: number | null,
  guestBudget: number | null,
): Promise<BudgetGroup> {
  const host = await registerAt(base, 'budget-host', { ...TEST_PROFILE, budget: hostBudget });
  const guest = await registerAt(base, 'budget-guest', { ...TEST_PROFILE, budget: guestBudget });
  const created = (await (await postJson(base, '/api/group/create', host, {})).json()) as { token: string };
  await postJson(base, '/api/group/join', guest, { token: created.token });
  return { host, guest };
}

/** Review and try to place the host's cart with a single approval. */
async function previewAndPlace(base: string, host: string): Promise<PlaceAttempt> {
  const preview = (await (await postJson(base, '/api/tools/preview_order', host, {})).json()) as Preview;
  const response = await postJson(base, '/api/tools/place_order', host, {
    preview_id: preview.preview_id,
    approval: 'approve',
  });
  return { preview, response };
}

test('pending budget approvals fail closed when a participant profile cannot be read', async () => {
  const { db, service, groups, host, guest } = await setup();
  try {
    await service.setProfile(host, { ...TEST_PROFILE, budget: 500 });
    await service.setProfile(guest, { ...TEST_PROFILE, budget: 200 });
    const { token } = await groups.create(host);
    await groups.join(token, guest);
    // D0001 costs 343: within the host's budget but over the participant's.
    await groups.setCartItem(host, guest, 'D0001', 1);
    assert.equal((await groups.pendingBudgetApprovals(host)).length, 1);

    const readable = service.profile.bind(service);
    service.profile = (uid: string) => {
      if (uid === guest) throw new Error('profile store unavailable');
      return readable(uid);
    };

    // An unreadable participant must never look like "no pending approval".
    await assert.rejects(
      () => groups.pendingBudgetApprovals(host),
      (error: unknown) => error instanceof HttpError && error.status === 500,
    );
    await assert.rejects(
      () => groups.assertNoPendingBudgetApprovals(host),
      (error: unknown) => error instanceof HttpError && error.status === 500,
    );

    service.profile = readable;
    assert.equal((await groups.pendingBudgetApprovals(host)).length, 1);
  } finally {
    await db.close();
  }
});

test('participant over-budget items block the host until the participant approves', async () => {
  const { instance, base } = await startTestServer();
  try {
    // Host has budget 500; guest has budget 200. D0001 costs 343.
    const { host, guest } = await joinBudgetGroup(base, 500, 200);

    // Participant adds 1x D0001 (343) > guest's 200 budget (within host's 500 budget).
    assert.equal((await postJson(base, '/api/tools/set_cart_item', guest, { dish_id: 'D0001', quantity: 1 })).status, 200);
    let hostCart = await getCart<BudgetCartView>(base, host);
    let guestCart = await getCart<BudgetCartView>(base, guest);
    assert.equal(hostCart.pending_budget_approvals.length, 1);
    assert.equal(hostCart.pending_budget_approvals[0].budget_source, 'participant');
    assert.equal(guestCart.budget_approval?.required, true);
    assert.equal(guestCart.budget_approval?.approved, false);

    // Host is blocked from placing the order until participant approves.
    const blocked = await previewAndPlace(base, host);
    assert.equal(blocked.response.status, 409);
    assert.match(((await blocked.response.json()) as { error: string }).error, /participant approval/i);

    // Participant approves from their side.
    const approveRes = await postJson(base, '/api/group/approve-budget', guest, {});
    assert.equal(approveRes.status, 200);
    hostCart = await getCart<BudgetCartView>(base, host);
    guestCart = await getCart<BudgetCartView>(base, guest);
    assert.equal(hostCart.pending_budget_approvals.length, 0);
    assert.equal(guestCart.budget_approval?.approved, true);

    // Participant increases quantity (686 > both budgets) -> approval resets and host is locked again.
    assert.equal((await postJson(base, '/api/tools/set_cart_item', guest, { dish_id: 'D0001', quantity: 2 })).status, 200);
    hostCart = await getCart<BudgetCartView>(base, host);
    guestCart = await getCart<BudgetCartView>(base, guest);
    assert.equal(hostCart.pending_budget_approvals.length, 1);
    assert.equal(hostCart.pending_budget_approvals[0].budget_source, 'both');
    assert.equal(guestCart.budget_approval?.approved, false);

    const locked = await previewAndPlace(base, host);
    assert.equal(locked.response.status, 409);

    // Participant re-approves; host can now complete budget confirmation and place the order.
    assert.equal((await postJson(base, '/api/group/approve-budget', guest, {})).status, 200);
    const budgetStep = (await (
      await postJson(base, '/api/tools/place_order', host, {
        preview_id: locked.preview.preview_id,
        approval: 'approve',
      })
    ).json()) as PlaceResult;
    assert.equal(budgetStep.outcome, 'budget_approved');
    const placed = (await (
      await postJson(base, '/api/tools/place_order', host, {
        preview_id: locked.preview.preview_id,
        approval: 'approve',
      })
    ).json()) as PlaceResult;
    assert.equal(placed.outcome, 'placed');
  } finally {
    await instance.close();
    await instance.db.close();
  }
});

test('a participant without a budget leaves the host budget as the approval source', async () => {
  const { instance, base } = await startTestServer();
  try {
    const { host, guest } = await joinBudgetGroup(base, 500, null);

    // Host budget exceeded by participant when participant has no budget set.
    await postJson(base, '/api/tools/set_cart_item', guest, { dish_id: 'D0001', quantity: 2 });
    const hostCart = await getCart<BudgetCartView>(base, host);
    assert.equal(hostCart.pending_budget_approvals.length, 1);
    assert.equal(hostCart.pending_budget_approvals[0].budget_source, 'host');

    const blocked = await previewAndPlace(base, host);
    assert.equal(blocked.response.status, 409);

    // Participant leaving clears the pending approval so host is not deadlocked.
    assert.equal((await postJson(base, '/api/group/leave', guest, {})).status, 200);
    assert.equal((await getCart<BudgetCartView>(base, host)).pending_budget_approvals.length, 0);
  } finally {
    await instance.close();
    await instance.db.close();
  }
});
