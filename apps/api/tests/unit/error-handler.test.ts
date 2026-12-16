import { describe, expect, it, vi } from 'vitest';
import type { NextFunction, Request, Response } from 'express';
import { errorHandler } from '../../src/middleware/error-handler.js';

function makeMockRes() {
  const res = {
    statusCode: 200,
    body: null as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
  };
  return res;
}

describe('errorHandler', () => {
  const req = { requestId: 'req-test' } as Request;
  const next = vi.fn() as unknown as NextFunction;

  it('maps malformed JSON SyntaxError to 400 INVALID_JSON', () => {
    const res = makeMockRes();
    const err = Object.assign(new SyntaxError('Unexpected token'), { status: 400, body: '{' });
    errorHandler(err, req, res as unknown as Response, next);
    expect(res.statusCode).toBe(400);
    expect(res.body).toMatchObject({
      success: false,
      error: { code: 'INVALID_JSON' },
    });
  });

  it('maps Prisma P2023 and raw PG 22P02 invalid UUID to 400 INVALID_ID', () => {
    const res1 = makeMockRes();
    errorHandler({ code: 'P2023', message: 'Invalid UUID' }, req, res1 as unknown as Response, next);
    expect(res1.statusCode).toBe(400);
    expect(res1.body).toMatchObject({
      success: false,
      error: { code: 'INVALID_ID' },
    });

    const res2 = makeMockRes();
    errorHandler(
      { code: 'P2010', meta: { code: '22P02', message: 'invalid input syntax for type uuid' } },
      req,
      res2 as unknown as Response,
      next,
    );
    expect(res2.statusCode).toBe(400);
    expect(res2.body).toMatchObject({
      success: false,
      error: { code: 'INVALID_ID' },
    });
  });

  it('maps Prisma P2002 unique violation to 409 CONFLICT', () => {
    const res = makeMockRes();
    errorHandler({ code: 'P2002', message: 'Unique failed' }, req, res as unknown as Response, next);
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({
      success: false,
      error: { code: 'CONFLICT' },
    });
  });

  it('maps PostgreSQL deadlock (40P01) to 409 CHECKOUT_CONFLICT', () => {
    const res = makeMockRes();
    errorHandler(
      { code: 'P2010', meta: { message: 'deadlock detected (40P01)' } },
      req,
      res as unknown as Response,
      next,
    );
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({
      success: false,
      error: { code: 'CHECKOUT_CONFLICT' },
    });
  });
});
