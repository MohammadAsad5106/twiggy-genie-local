import test from 'node:test';
import assert from 'node:assert/strict';
import { CommerceService } from '../../src/commerce.js';
import { createMemoryDatabase } from '../../src/db.js';
import { HttpError } from '../../src/http/errors.js';
import { GroupOrders } from '../../src/group/group.js';
import { groupService, ParticipantOrderingService } from '../../src/group/group-service.js';
import { SessionStore } from '../../src/agent/session.js';

test('ParticipantOrderingService delegates shared cart, enforces participant identity, and blocks checkout with 403', async () => {
  const db = createMemoryDatabase();
  const service = new CommerceService(db);
  const groups = new GroupOrders(service, db);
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
    sessions.touchSession(host).pending = { preview: await service.preview(host), awaitingSecondConfirmation: false };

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
