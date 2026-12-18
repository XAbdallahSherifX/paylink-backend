import { InjectDrizzle } from '@nestjs/drizzle';
import { BadRequestException, Injectable } from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import { addMoney, toMoney } from '../../../common/utils/money.util.js';
import type { DrizzleDb } from '../../../database/db.types.js';
import {
  billers,
  billerServices,
  payments,
} from '../../../database/schema/index.js';
import { BillerRepository } from '../../biller-catalog/repositories/biller.repository.js';
import { toCairoCalendarDate } from '../../fraud-checks/rules/daily-limit.rule.js';
import { dailyTotalsQuerySchema } from '../dto/daily-totals-query.dto.js';

export const REPORT_TIMEZONE = 'Africa/Cairo' as const;

export interface AdminDailyTotalsResponseDto {
  readonly date: string;
  readonly timezone: typeof REPORT_TIMEZONE;
  readonly completedCount: number;
  readonly totalBillVolume: string;
  readonly grossFeesEarned: string;
  readonly agentCommissionsPaid: string;
  readonly failuresByBiller: Readonly<Record<string, number>>;
}

@Injectable()
export class AdminReportsService {
  constructor(
    @InjectDrizzle() private readonly db: DrizzleDb,
    private readonly billerRepository: BillerRepository,
  ) {}

  /**
   * Computes exact DECIMAL(19, 2) daily operational totals for a selected
   * `Africa/Cairo` calendar date (FR-28 / US-28):
   * - Completed bill payment count, principal bill volume, gross service fees,
   *   and agent commissions paid (excluding top-ups, `Unknown`, and all other
   *   non-`Completed` states).
   * - Per-biller failure counts (`Failed` and `Refunded` bill payments),
   *   seeding every active biller to `0`.
   */
  async getDailyTotals(
    rawDate: string,
    now: Date = new Date(),
  ): Promise<AdminDailyTotalsResponseDto> {
    const parsed = dailyTotalsQuerySchema.safeParse({ date: rawDate });
    if (!parsed.success) {
      const message =
        parsed.error.issues[0]?.message ??
        'date must be a valid YYYY-MM-DD calendar date on or before the current Africa/Cairo date';
      throw new BadRequestException(message);
    }

    const cairoDate = parsed.data.date;
    const todayCairo = toCairoCalendarDate(now);
    if (cairoDate > todayCairo) {
      throw new BadRequestException(
        `date cannot be in the future relative to the current Africa/Cairo date (${todayCairo})`,
      );
    }

    const [activeBillers, paymentRows] = await Promise.all([
      this.billerRepository.findActiveWithServices(),
      this.db
        .select({
          billerName: billers.name,
          status: payments.status,
          billAmount: payments.billAmount,
          serviceFee: payments.serviceFee,
          agentCommission: payments.agentCommission,
        })
        .from(payments)
        .innerJoin(
          billerServices,
          eq(payments.serviceId, billerServices.serviceId),
        )
        .innerJoin(billers, eq(billerServices.billerId, billers.billerId))
        .where(
          sql`(${payments.createdAt} AT TIME ZONE 'Africa/Cairo')::date = ${cairoDate}::date`,
        ),
    ]);

    const failuresByBiller: Record<string, number> = {};
    for (const biller of activeBillers) {
      failuresByBiller[biller.name] = 0;
    }

    let completedCount = 0;
    let totalBillVolume = '0.00';
    let grossFeesEarned = '0.00';
    let agentCommissionsPaid = '0.00';

    for (const row of paymentRows) {
      if (row.status === 'Completed') {
        completedCount += 1;
        totalBillVolume = addMoney(totalBillVolume, row.billAmount);
        grossFeesEarned = addMoney(grossFeesEarned, row.serviceFee);
        agentCommissionsPaid = addMoney(
          agentCommissionsPaid,
          row.agentCommission,
        );
      } else if (row.status === 'Failed' || row.status === 'Refunded') {
        failuresByBiller[row.billerName] =
          (failuresByBiller[row.billerName] ?? 0) + 1;
      }
    }

    return {
      date: cairoDate,
      timezone: REPORT_TIMEZONE,
      completedCount,
      totalBillVolume: toMoney(totalBillVolume),
      grossFeesEarned: toMoney(grossFeesEarned),
      agentCommissionsPaid: toMoney(agentCommissionsPaid),
      failuresByBiller,
    };
  }
}
