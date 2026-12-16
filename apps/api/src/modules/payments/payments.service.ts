import {
  canTransitionOrder,
  OUTBOX_EVENT_TYPES,
  paymentWebhookPayloadSchema,
} from '@orderflow/shared';
import { prisma } from '../../lib/prisma.js';
import { getEnv } from '../../config/env.js';
import {
  AppError,
  NotFoundError,
  ValidationError,
} from '../../lib/errors.js';
import {
  isTimestampFresh,
  verifyPaymentWebhookSignature,
} from '../../lib/crypto.js';
import {
  convertReservationToSold,
  releaseReservation,
  returnSoldInventory,
} from '../inventory/inventory.service.js';
import { incMetric } from '../../lib/metrics.js';
import { logger } from '../../lib/logger.js';
import type { Prisma } from '@prisma/client';

export async function handlePaymentWebhook(params: {
  rawBody: string;
  signature: string | undefined;
  timestamp: string | undefined;
  eventId: string | undefined;
}) {
  const env = getEnv();
  const { rawBody, signature, timestamp, eventId } = params;

  if (!signature || !timestamp || !eventId) {
    throw new ValidationError(
      'Missing required headers: x-payment-signature, x-payment-timestamp, x-payment-event-id',
    );
  }

  const ts = Number(timestamp);
  if (!Number.isFinite(ts)) {
    throw new AppError('INVALID_TIMESTAMP', 'Invalid x-payment-timestamp', 400);
  }

  if (!isTimestampFresh(ts, env.WEBHOOK_TIMESTAMP_TOLERANCE_SEC)) {
    throw new AppError('STALE_WEBHOOK', 'Webhook timestamp is outside allowed tolerance', 401);
  }

  if (!verifyPaymentWebhookSignature(env.PAYMENT_WEBHOOK_SECRET, timestamp, rawBody, signature)) {
    throw new AppError('INVALID_SIGNATURE', 'Invalid payment webhook signature', 401);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    throw new ValidationError('Invalid JSON body');
  }

  const payloadResult = paymentWebhookPayloadSchema.safeParse(parsed);
  if (!payloadResult.success) {
    throw new ValidationError('Invalid webhook payload', payloadResult.error.flatten());
  }
  const payload = payloadResult.data;

  // Fast-path duplicate check (read-only; authoritative atomic dedupe happens inside tx)
  const existingEvent = await prisma.paymentWebhookEvent.findUnique({
    where: { providerEventId: eventId },
  });
  if (existingEvent) {
    incMetric('webhook.duplicate');
    logger.info({ eventId }, 'Duplicate payment webhook ignored');
    return {
      duplicate: true,
      message: 'Event already processed',
    };
  }

  return prisma.$transaction(async (tx) => {
    // Atomic dedupe inside the transaction: if processing fails, this rolls back
    // so provider retries are not falsely swallowed as duplicates.
    const insertedEvent = await tx.paymentWebhookEvent.createMany({
      data: [
        {
          providerEventId: eventId,
          eventType: payload.event,
          payload: payload as unknown as Prisma.InputJsonValue,
        },
      ],
      skipDuplicates: true,
    });
    if (insertedEvent.count === 0) {
      incMetric('webhook.duplicate');
      logger.info({ eventId }, 'Duplicate payment webhook ignored');
      return {
        duplicate: true,
        message: 'Event already processed',
      };
    }

    // Acquire row locks in consistent order (orders -> payments) to serialize
    // against concurrent cancelOrder / fulfillment / webhook deliveries.
    await tx.$queryRaw`
      SELECT id FROM orders
      WHERE id = ${payload.orderId}::uuid
      FOR UPDATE
    `;
    await tx.$queryRaw`
      SELECT id FROM payments
      WHERE id = ${payload.paymentId}::uuid
      FOR UPDATE
    `;

    const payment = await tx.payment.findUnique({
      where: { id: payload.paymentId },
      include: {
        order: {
          include: { items: true, user: true },
        },
      },
    });

    if (!payment) {
      throw new NotFoundError('Payment not found');
    }
    if (payment.orderId !== payload.orderId) {
      throw new AppError('PAYLOAD_MISMATCH', 'paymentId and orderId do not match', 400);
    }
    if (payload.amountCents !== undefined && payload.amountCents !== payment.amountCents) {
      throw new AppError(
        'AMOUNT_MISMATCH',
        'Webhook amountCents does not match payment amount',
        400,
      );
    }

    const sortedItems = [...payment.order.items].sort((a, b) =>
      a.productId.localeCompare(b.productId),
    );

    if (payload.event === 'payment.succeeded') {
      if (payment.status === 'SUCCEEDED') {
        return { duplicate: true, message: 'Payment already succeeded' };
      }
      if (
        payment.status !== 'PENDING' ||
        !canTransitionOrder(payment.order.status, 'PAID')
      ) {
        throw new AppError(
          'INVALID_PAYMENT_STATE',
          `Cannot mark payment as succeeded for payment=${payment.status}, order=${payment.order.status}`,
          409,
        );
      }

      await tx.payment.update({
        where: { id: payment.id },
        data: {
          status: 'SUCCEEDED',
          succeededAt: new Date(),
          failureReason: null,
        },
      });

      await tx.order.update({
        where: { id: payment.orderId },
        data: { status: 'PAID', paidAt: new Date() },
      });

      for (const item of sortedItems) {
        await convertReservationToSold(tx, item.productId, item.quantity);
        const inv = await tx.inventory.findUnique({ where: { productId: item.productId } });
        if (inv) {
          await tx.inventoryAdjustment.create({
            data: {
              productId: item.productId,
              inventoryId: inv.id,
              type: 'SELL',
              quantityDelta: -item.quantity,
              reason: 'payment succeeded',
              metadata: { orderId: payment.orderId, paymentId: payment.id },
            },
          });
        }
      }

      await tx.outboxEvent.createMany({
        data: [
          {
            eventType: OUTBOX_EVENT_TYPES.PAYMENT_SUCCEEDED,
            dedupeKey: `payment.succeeded:${payment.id}`,
            payload: {
              orderId: payment.orderId,
              paymentId: payment.id,
              userId: payment.order.userId,
              email: payment.order.user.email,
              firstName: payment.order.user.firstName,
              totalCents: payment.amountCents,
            },
            status: 'PENDING',
          },
        ],
        skipDuplicates: true,
      });

      incMetric('webhook.processed');
      logger.info(
        { paymentId: payment.id, orderId: payment.orderId, event: payload.event },
        'Payment webhook processed',
      );
      return { duplicate: false, status: 'SUCCEEDED' };
    }

    if (payload.event === 'payment.failed') {
      if (payment.status === 'FAILED') {
        return { duplicate: true, message: 'Payment already failed' };
      }
      if (
        payment.status !== 'PENDING' ||
        !canTransitionOrder(payment.order.status, 'PAYMENT_FAILED')
      ) {
        throw new AppError(
          'INVALID_PAYMENT_STATE',
          `Cannot mark payment as failed for payment=${payment.status}, order=${payment.order.status}`,
          409,
        );
      }

      await tx.payment.update({
        where: { id: payment.id },
        data: {
          status: 'FAILED',
          failedAt: new Date(),
          failureReason: payload.reason ?? 'payment failed',
        },
      });

      await tx.order.update({
        where: { id: payment.orderId },
        data: { status: 'PAYMENT_FAILED' },
      });

      for (const item of sortedItems) {
        await releaseReservation(tx, item.productId, item.quantity);
        const inv = await tx.inventory.findUnique({ where: { productId: item.productId } });
        if (inv) {
          await tx.inventoryAdjustment.create({
            data: {
              productId: item.productId,
              inventoryId: inv.id,
              type: 'RELEASE',
              quantityDelta: item.quantity,
              reason: 'payment failed',
              metadata: { orderId: payment.orderId, paymentId: payment.id },
            },
          });
        }
      }

      await tx.outboxEvent.createMany({
        data: [
          {
            eventType: OUTBOX_EVENT_TYPES.PAYMENT_FAILED,
            dedupeKey: `payment.failed:${payment.id}`,
            payload: {
              orderId: payment.orderId,
              paymentId: payment.id,
              userId: payment.order.userId,
              email: payment.order.user.email,
              firstName: payment.order.user.firstName,
              totalCents: payment.amountCents,
              reason: payload.reason ?? 'payment failed',
            },
            status: 'PENDING',
          },
        ],
        skipDuplicates: true,
      });

      incMetric('webhook.processed');
      logger.info(
        { paymentId: payment.id, orderId: payment.orderId, event: payload.event },
        'Payment webhook processed',
      );
      return { duplicate: false, status: 'FAILED' };
    }

    // payment.refunded
    if (payment.status === 'REFUNDED') {
      return { duplicate: true, message: 'Payment already refunded' };
    }
    if (
      payment.status !== 'SUCCEEDED' ||
      !canTransitionOrder(payment.order.status, 'REFUNDED')
    ) {
      throw new AppError(
        'INVALID_PAYMENT_STATE',
        `Cannot refund payment for payment=${payment.status}, order=${payment.order.status}`,
        409,
      );
    }

    await tx.payment.update({
      where: { id: payment.id },
      data: { status: 'REFUNDED', refundedAt: new Date() },
    });

    await tx.order.update({
      where: { id: payment.orderId },
      data: { status: 'REFUNDED' },
    });

    for (const item of sortedItems) {
      await returnSoldInventory(tx, item.productId, item.quantity);
      const inv = await tx.inventory.findUnique({ where: { productId: item.productId } });
      if (inv) {
        await tx.inventoryAdjustment.create({
          data: {
            productId: item.productId,
            inventoryId: inv.id,
            type: 'RETURN',
            quantityDelta: item.quantity,
            reason: 'payment refunded',
            metadata: { orderId: payment.orderId, paymentId: payment.id },
          },
        });
      }
    }

    incMetric('webhook.processed');
    logger.info(
      { paymentId: payment.id, orderId: payment.orderId, event: payload.event },
      'Payment webhook processed',
    );
    return { duplicate: false, status: 'REFUNDED' };
  });
}
