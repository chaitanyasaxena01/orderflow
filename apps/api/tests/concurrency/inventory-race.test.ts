import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createApp } from '../../src/app.js';
import {
  cleanDatabase,
  createProductWithStock,
  createUser,
  login,
} from '../helpers.js';
import { disconnectPrisma, prisma } from '../../src/lib/prisma.js';

describe('inventory concurrency', () => {
  let app: Express;

  beforeAll(() => {
    app = createApp();
  });

  beforeEach(async () => {
    await cleanDatabase();
  });

  afterAll(async () => {
    await disconnectPrisma();
  });

  it('allows only one checkout when two users race for the last unit', async () => {
    const product = await createProductWithStock(1, 999);
    const userA = await createUser({ email: 'race-a@test.local' });
    const userB = await createUser({ email: 'race-b@test.local' });
    const tokA = await login(app, userA.user.email, userA.password);
    const tokB = await login(app, userB.user.email, userB.password);

    await request(app)
      .post('/api/v1/cart/items')
      .set('Authorization', `Bearer ${tokA.accessToken}`)
      .send({ productId: product.id, quantity: 1 });
    await request(app)
      .post('/api/v1/cart/items')
      .set('Authorization', `Bearer ${tokB.accessToken}`)
      .send({ productId: product.id, quantity: 1 });

    const [resA, resB] = await Promise.all([
      request(app)
        .post('/api/v1/checkout')
        .set('Authorization', `Bearer ${tokA.accessToken}`)
        .set('Idempotency-Key', 'race-a')
        .send({}),
      request(app)
        .post('/api/v1/checkout')
        .set('Authorization', `Bearer ${tokB.accessToken}`)
        .set('Idempotency-Key', 'race-b')
        .send({}),
    ]);

    const statuses = [resA.status, resB.status].sort();
    expect(statuses).toEqual([201, 409]);

    const success = resA.status === 201 ? resA : resB;
    const fail = resA.status === 201 ? resB : resA;
    expect(success.body.data.status).toBe('PENDING_PAYMENT');
    expect(fail.body.error.code).toBe('INSUFFICIENT_INVENTORY');

    const orders = await prisma.order.findMany();
    expect(orders).toHaveLength(1);

    const inv = await prisma.inventory.findUniqueOrThrow({
      where: { productId: product.id },
    });
    expect(inv.availableQuantity).toBe(0);
    expect(inv.reservedQuantity).toBe(1);
    expect(inv.availableQuantity + inv.reservedQuantity).toBeGreaterThanOrEqual(0);
    expect(inv.availableQuantity).toBeGreaterThanOrEqual(0);
    expect(inv.reservedQuantity).toBeGreaterThanOrEqual(0);
  });

  it('handles concurrent identical Idempotency-Key checkouts without 25P02 500 errors', async () => {
    const product = await createProductWithStock(5, 1000);
    const { user, password } = await createUser({ email: 'idem-race@test.local' });
    const { accessToken } = await login(app, user.email, password);

    await request(app)
      .post('/api/v1/cart/items')
      .set('Authorization', `Bearer ${accessToken}`)
      .send({ productId: product.id, quantity: 1 });

    const [r1, r2] = await Promise.all([
      request(app)
        .post('/api/v1/checkout')
        .set('Authorization', `Bearer ${accessToken}`)
        .set('Idempotency-Key', 'concurrent-same-key')
        .send({}),
      request(app)
        .post('/api/v1/checkout')
        .set('Authorization', `Bearer ${accessToken}`)
        .set('Idempotency-Key', 'concurrent-same-key')
        .send({}),
    ]);

    expect([r1.status, r2.status].every((s) => s === 201 || s === 409)).toBe(true);
    expect([r1.status, r2.status]).toContain(201);

    const orders = await prisma.order.findMany({ where: { userId: user.id } });
    expect(orders).toHaveLength(1);
    const inv = await prisma.inventory.findUniqueOrThrow({ where: { productId: product.id } });
    expect(inv.availableQuantity).toBe(4);
    expect(inv.reservedQuantity).toBe(1);
  });

  it('prevents concurrent refresh token rotation double-spend', async () => {
    const { user, password } = await createUser({ email: 'refresh-race@test.local' });
    const tokens = await login(app, user.email, password);

    const [r1, r2] = await Promise.all([
      request(app).post('/api/v1/auth/refresh').send({ refreshToken: tokens.refreshToken }),
      request(app).post('/api/v1/auth/refresh').send({ refreshToken: tokens.refreshToken }),
    ]);

    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([200, 401]);
  });
});
