import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeClock } from '../support/fake-clock.js';
import { setup } from './support.js';

const MS_PER_SECOND = 1_000;
const SECONDS_PER_DAY = 24 * 60 * 60;
const GROUP_LINK_TTL_MS = SECONDS_PER_DAY * MS_PER_SECOND;

test('expired links and replacement links invalidate old membership cleanly', async () => {
  const clock = createFakeClock();
  const { db, groups, host, guest } = await setup({ now: () => clock.now });
  try {
    const oldLink = await groups.create(host);
    await groups.join(oldLink.token, guest);
    const freshLink = await groups.create(host);
    await assert.rejects(() => groups.requireGroupOwner(oldLink.token), /Invalid or expired/);
    assert.equal(await groups.membership(guest), null);
    clock.advance(GROUP_LINK_TTL_MS + 1);
    await assert.rejects(() => groups.requireGroupOwner(freshLink.token), /Invalid or expired/);
  } finally {
    await db.close();
  }
});

test('a fresh link also drops expired links left behind by other hosts', async () => {
  const clock = createFakeClock();
  const { db, service, groups, host, guest } = await setup({ now: () => clock.now });
  try {
    const otherHost = (await service.register('other@example.test', 'test-password', {
      city: 'Bengaluru',
      diet: 'veg',
      allergens: [],
    })).id;
    const abandoned = await groups.create(otherHost);
    clock.advance(GROUP_LINK_TTL_MS + 1);

    await groups.create(host);

    const { rows } = await db.query<{ count: number | string }>('SELECT COUNT(*) AS count FROM group_orders');
    assert.equal(Number(rows[0].count), 1);
    await assert.rejects(() => groups.requireGroupOwner(abandoned.token), /Invalid or expired/);
    assert.equal(await groups.activeOwner(guest), null);
  } finally {
    await db.close();
  }
});

test('an existing host is not silently joined and may explicitly switch groups', async () => {
  const { db, service, groups, host, guest } = await setup();
  try {
    await service.setCartItem(guest, 'D0001', 1);
    const first = await groups.create(host);
    const second = await groups.create(guest);
    const decision = await groups.join(first.token, guest);
    assert.equal(decision.shared_role, null);
    assert.equal(decision.switch_required, true);
    assert.equal(await groups.membership(guest), null);
    assert.equal(await groups.requireGroupOwner(second.token), guest);

    const joined = await groups.join(first.token, guest, true);
    assert.equal(joined.shared_role, 'participant');
    assert.equal(joined.switch_required, false);
    assert.equal(joined.group_code, await groups.groupCode(host));
    assert.equal((await groups.membership(guest))?.owner, host);
    await assert.rejects(() => groups.requireGroupOwner(second.token), /Invalid or expired/);
    assert.equal((await service.cart(guest)).items[0].qty, 1);
  } finally {
    await db.close();
  }
});

test('opening your own invite identifies you as host', async () => {
  const { db, groups, host } = await setup();
  try {
    const { token } = await groups.create(host);
    assert.equal((await groups.join(token, host)).shared_role, 'host');
    assert.equal(await groups.membership(host), null);
  } finally {
    await db.close();
  }
});
