import test from 'node:test';
import assert from 'node:assert/strict';
import { loadDefaultCatalog } from '../../src/catalog-node.js';
import { CommerceService } from '../../src/commerce.js';
import { createMemoryDatabase } from '../support/memory-db.js';
import { HttpError } from '../../src/errors.js';
import { GroupOrderStore } from '../../src/group/group.js';
import { groupService, HostGroupOrderingService, ParticipantOrderingService } from '../../src/group/group-service.js';
import { SessionStore } from '../../src/agent/session.js';

test('ParticipantOrderingService delegates shared cart, enforces participant identity, and blocks checkout with 403', async () => {
  const db = createMemoryDatabase();
  const service = new CommerceService(db, loadDefaultCatalog());
  const groups = new GroupOrderStore(service, db);
  const sessions = new SessionStore();
  try {
    const profile = { city: 'Bengaluru', diet: 'veg' as const, allergens: [] };
    const host = (await service.register('h@example.test', 'password123', profile)).id;
    const guest = (await service.register('g@example.test', 'password123', profile)).id;

    // Solo user gets the underlying service directly.
    assert.equal(await groupService(service, groups, guest), service);

    const { token } = await groups.create(host);
    await groups.join(token, guest);
    const shared = await groupService(service, groups, guest, hostUid => {
      sessions.clearPendingPreview(hostUid);
    });
    assert.ok(shared instanceof ParticipantOrderingService);
    assert.equal(shared.groupMode, 'participant');

    sessions.recordExternalTurn(host, 'hello', 'hi');
    await service.setCartItem(host, 'D0001', 1);
    sessions.touchSession(host).pending = { preview: await service.preview(host) };

    await shared.setCartItem(guest, 'D0001', 2);
    assert.equal((await service.cart(host)).items[0].qty, 2);
    assert.equal(sessions.peekSession(host)?.pending, undefined);
    assert.equal(sessions.peekSession(host)?.messages.length, 2);

    // Passing a mismatched uid is rejected.
    await assert.rejects(
      () => shared.cart(host),
      (err: unknown) => err instanceof HttpError && err.status === 403,
    );

    await assert.rejects(
      () => shared.preview(guest),
      (err: unknown) => err instanceof HttpError && err.status === 403,
    );
    await assert.rejects(
      () => shared.place(guest, 'p', 'approve'),
      (err: unknown) => err instanceof HttpError && err.status === 403,
    );
    await assert.rejects(
      () => shared.reject(guest, 'p'),
      (err: unknown) => err instanceof HttpError && err.status === 403,
    );
    await assert.rejects(
      () => shared.repeatLast(guest),
      (err: unknown) => err instanceof HttpError && err.status === 403,
    );
  } finally {
    sessions.close();
    await db.close();
  }
});

const isForbidden = (err: unknown) => err instanceof HttpError && err.status === 403;

test('ParticipantOrderingService validates the actor on profile, preferences, history, tracking and cancellation', async () => {
  const db = createMemoryDatabase();
  const service = new CommerceService(db, loadDefaultCatalog());
  const groups = new GroupOrderStore(service, db);
  try {
    const profile = { city: 'Bengaluru', diet: 'veg' as const, allergens: [] };
    const host = (await service.register('h@example.test', 'password123', profile)).id;
    const guest = (await service.register('g@example.test', 'password123', profile)).id;
    const outsider = (await service.register('o@example.test', 'password123', profile)).id;
    const { token } = await groups.create(host);
    await groups.join(token, guest);
    const shared = await groupService(service, groups, guest);

    // The bound participant still reads its own profile, preferences and history.
    assert.equal((await shared.profile(guest)).city, 'Bengaluru');
    assert.equal((await shared.orderPreferences(guest)).total_orders, 0);
    assert.deepEqual(await shared.recentOrders(guest), []);
    await assert.rejects(() => shared.track(guest, 'missing-order'), /not found/);
    await assert.rejects(() => shared.cancel(guest, 'missing-order'), /not found/);

    // Any other uid is refused before the service is touched.
    for (const call of [
      () => shared.profile(outsider),
      () => shared.orderPreferences(outsider),
      () => shared.recentOrders(outsider),
      () => shared.track(outsider, 'missing-order'),
      () => shared.cancel(outsider, 'missing-order'),
    ]) {
      await assert.rejects(call, isForbidden);
    }
  } finally {
    await db.close();
  }
});

test('HostGroupOrderingService checks the actor on every forwarded method', async () => {
  const db = createMemoryDatabase();
  const service = new CommerceService(db, loadDefaultCatalog());
  const groups = new GroupOrderStore(service, db);
  try {
    const profile = { city: 'Bengaluru', diet: 'veg' as const, allergens: [] };
    const host = (await service.register('h@example.test', 'password123', profile)).id;
    const guest = (await service.register('g@example.test', 'password123', profile)).id;
    await groups.create(host);
    const hosting = await groupService(service, groups, host);
    assert.ok(hosting instanceof HostGroupOrderingService);

    assert.equal((await hosting.profile(host)).city, 'Bengaluru');
    for (const call of [
      () => hosting.profile(guest),
      () => hosting.search(guest, {}),
      () => hosting.menu(guest, 'R001'),
      () => hosting.cart(guest),
      () => hosting.setCartItem(guest, 'D0001', 1),
      () => hosting.preview(guest),
      () => hosting.place(guest, 'p', 'approve'),
      () => hosting.reject(guest, 'p'),
      () => hosting.invalidatePreviews(guest),
      () => hosting.recentOrders(guest),
      () => hosting.orderPreferences(guest),
      () => hosting.orderUsual(guest),
      () => hosting.repeatLast(guest),
      () => hosting.track(guest, 'missing-order'),
      () => hosting.cancel(guest, 'missing-order'),
    ]) {
      await assert.rejects(call, isForbidden);
    }
  } finally {
    await db.close();
  }
});
