import { Logger } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NotificationsRetryCron } from '../cron/notifications-retry.cron.js';
import type { NotificationsService } from '../notifications.service.js';

describe('NotificationsRetryCron (unit)', () => {
  let notificationsServiceMock: {
    handlePaymentCompleted: ReturnType<typeof vi.fn>;
    handlePaymentFailed: ReturnType<typeof vi.fn>;
    processRetries: ReturnType<typeof vi.fn>;
  };
  let cron: NotificationsRetryCron;

  beforeEach(() => {
    notificationsServiceMock = {
      handlePaymentCompleted: vi.fn().mockResolvedValue(undefined),
      handlePaymentFailed: vi.fn().mockResolvedValue(undefined),
      processRetries: vi.fn().mockResolvedValue(undefined),
    };
    cron = new NotificationsRetryCron(
      notificationsServiceMock as unknown as NotificationsService,
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('C-1a: handleRetries delegates to NotificationsService.processRetries', async () => {
    await cron.handleRetries();

    expect(notificationsServiceMock.processRetries).toHaveBeenCalledTimes(1);
  });

  it('C-1b: handleRetries swallows errors from processRetries and logs them cleanly', async () => {
    const loggerErrorSpy = vi
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    notificationsServiceMock.processRetries.mockRejectedValueOnce(
      new Error('Database connection dropped during cron sweep'),
    );

    await expect(cron.handleRetries()).resolves.toBeUndefined();
    expect(loggerErrorSpy).toHaveBeenCalled();
  });
});
