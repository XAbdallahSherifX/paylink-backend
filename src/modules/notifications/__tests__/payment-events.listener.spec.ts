import { Logger } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildCompletedPaymentEvent,
  buildFailedPaymentEvent,
} from '../../../../test/helpers/notification-test-fixtures.js';
import { PaymentEventsListener } from '../listeners/payment-events.listener.js';
import type { NotificationsService } from '../notifications.service.js';

describe('PaymentEventsListener (unit)', () => {
  let notificationsServiceMock: {
    handlePaymentCompleted: ReturnType<typeof vi.fn>;
    handlePaymentFailed: ReturnType<typeof vi.fn>;
    processRetries: ReturnType<typeof vi.fn>;
  };
  let listener: PaymentEventsListener;

  beforeEach(() => {
    notificationsServiceMock = {
      handlePaymentCompleted: vi.fn().mockResolvedValue(undefined),
      handlePaymentFailed: vi.fn().mockResolvedValue(undefined),
      processRetries: vi.fn().mockResolvedValue(undefined),
    };
    listener = new PaymentEventsListener(
      notificationsServiceMock as unknown as NotificationsService,
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('L-1a: onPaymentCompleted delegates payload to NotificationsService.handlePaymentCompleted', async () => {
    const event = buildCompletedPaymentEvent();

    await listener.onPaymentCompleted(event);

    expect(notificationsServiceMock.handlePaymentCompleted).toHaveBeenCalledTimes(
      1,
    );
    expect(notificationsServiceMock.handlePaymentCompleted).toHaveBeenCalledWith(
      event,
    );
  });

  it('L-1b: onPaymentCompleted swallows service errors and logs without throwing back to the emitter', async () => {
    const loggerErrorSpy = vi
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    notificationsServiceMock.handlePaymentCompleted.mockRejectedValueOnce(
      new Error('Unexpected notification store failure'),
    );
    const event = buildCompletedPaymentEvent();

    await expect(listener.onPaymentCompleted(event)).resolves.toBeUndefined();
    expect(loggerErrorSpy).toHaveBeenCalled();
  });

  it('L-2a: onPaymentFailed delegates payload to NotificationsService.handlePaymentFailed', async () => {
    const event = buildFailedPaymentEvent();

    await listener.onPaymentFailed(event);

    expect(notificationsServiceMock.handlePaymentFailed).toHaveBeenCalledTimes(
      1,
    );
    expect(notificationsServiceMock.handlePaymentFailed).toHaveBeenCalledWith(
      event,
    );
  });

  it('L-2b: onPaymentFailed swallows service errors and logs without throwing back to the emitter', async () => {
    const loggerErrorSpy = vi
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    notificationsServiceMock.handlePaymentFailed.mockRejectedValueOnce(
      new Error('Unexpected failure handler error'),
    );
    const event = buildFailedPaymentEvent();

    await expect(listener.onPaymentFailed(event)).resolves.toBeUndefined();
    expect(loggerErrorSpy).toHaveBeenCalled();
  });
});
