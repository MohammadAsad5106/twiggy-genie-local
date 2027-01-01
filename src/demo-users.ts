import type { Profile } from './catalog.js';
import type { CommerceService } from './commerce.js';
import type { Database } from './db.js';
import { HttpError } from './errors.js';

export type DemoUserSpec = {
  email: string;
  demoPassword: string;
  profile: Profile;
  usual: {
    dishId: string;
    qty: number;
    repeatCount: number;
  };
};

const TWO_HOURS_MS = 2 * 60 * 60 * 1_000;

/**
 * Public demo fixture shared by all seeded accounts. This is not a secret: it is
 * printed in the README and exists so anyone can try the demo deployment.
 */
export const DEMO_PASSWORD = 'TwiggyDemo123!';

export const DEMO_USERS: readonly DemoUserSpec[] = [
  {
    email: 'veg-demo@twiggy.test',
    demoPassword: DEMO_PASSWORD,
    profile: {
      city: 'Bengaluru',
      diet: 'veg',
      allergens: ['peanut'],
      budget: 400,
    },
    usual: {
      // Fruit Custard (Large) - INR 223 at Spice Kitchen 79 (R079, Bengaluru)
      dishId: 'D1960',
      qty: 1,
      repeatCount: 2,
    },
  },
  {
    email: 'jain-demo@twiggy.test',
    demoPassword: DEMO_PASSWORD,
    profile: {
      city: 'Mumbai',
      diet: 'jain',
      allergens: [],
      budget: 500,
    },
    usual: {
      // Idli Sambar - INR 272 at Dosa Express 2 (R002, Mumbai)
      dishId: 'D0030',
      qty: 1,
      repeatCount: 2,
    },
  },
  {
    email: 'nonveg-demo@twiggy.test',
    demoPassword: DEMO_PASSWORD,
    profile: {
      city: 'Bengaluru',
      diet: 'nonveg',
      allergens: [],
      budget: 500,
    },
    usual: {
      // Chettinad Chicken - INR 286 at Chaat Hub 1 (R001, Bengaluru)
      dishId: 'D0002',
      qty: 1,
      repeatCount: 2,
    },
  },
];

/**
 * Idempotently seed the three demo/test accounts with historical delivered orders
 * so G2 preference memory ("your usual") works immediately on fresh deployments.
 */
export async function seedDemoUsers(service: CommerceService, db: Database): Promise<void> {
  await service.init();
  const historicalTimestamp = Date.now() - TWO_HOURS_MS;

  for (const spec of DEMO_USERS) {
    let uid: string;
    try {
      const created = await service.register(spec.email, spec.demoPassword, spec.profile);
      uid = created.id;
    } catch (error) {
      if (error instanceof HttpError && error.status === 409) continue;
      throw error;
    }

    for (let i = 0; i < spec.usual.repeatCount; i++) {
      await service.setCartItem(uid, spec.usual.dishId, spec.usual.qty);
      const preview = await service.preview(uid);
      const placed = await service.place(uid, preview.preview_id, 'approve');
      if (placed.outcome !== 'placed') {
        throw new Error(`Unexpected approval stage while seeding ${spec.email}`);
      }
    }

    // Backdate seeded orders so they represent completed historical orders, not live deliveries.
    await db.query('UPDATE orders SET created = $1 WHERE user_id = $2', [historicalTimestamp, uid]);
  }
}
