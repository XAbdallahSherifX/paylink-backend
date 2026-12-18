import { InjectDrizzle } from '@nestjs/drizzle';
import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  RECONCILIATION_EVENTS,
  type ReconciliationDiscrepancyDetectedEvent,
  type ReconciliationPaymentConfirmedEvent,
  type ReconciliationPaymentMissingEvent,
} from '../../../common/constants/events.js';
import type { AuthenticatedUser } from '../../../common/interfaces/authenticated-user.interface.js';
import {
  addMoney,
  compareMoney,
  subtractMoney,
  toMoney,
} from '../../../common/utils/money.util.js';
import type { DbExecutor, DrizzleDb } from '../../../database/db.types.js';
import type {
  DiscrepancyType,
  NewReconciliationItem,
  Payment,
  ReconciliationItem,
  SettlementFile,
} from '../../../database/schema/index.js';
import { AuditService } from '../../audit/audit.service.js';
import {
  AUDIT_ACTION_TYPES,
  AUDIT_ACTOR_ROLES,
  AUDIT_TARGET_ENTITIES,
} from '../../audit/constants/audit.constants.js';
import { BillerRepository } from '../../biller-catalog/repositories/biller.repository.js';
import { PaymentRepository } from '../../payment-processing/repositories/payment.repository.js';
import {
  settlementDateParamSchema,
  type DailyReconciliationReportDto,
  type ReconciliationDiscrepancyCategory,
  type ReconciliationFileReportDto,
  type ReconciliationItemReportDto,
  type RunReconciliationDto,
} from '../dto/reconciliation.dto.js';
import {
  SETTLEMENT_FILE_PROVIDER,
  type ISettlementFileProvider,
} from '../interfaces/settlement-file-provider.interface.js';
import {
  SettlementFileParseError,
  SettlementFileParser,
} from '../parsers/settlement-file.parser.js';
import { ReconciliationItemRepository } from '../repositories/reconciliation-item.repository.js';
import { SettlementFileRepository } from '../repositories/settlement-file.repository.js';

function computeAbsoluteVariance(a: string, b: string): string {
  return compareMoney(a, b) >= 0 ? subtractMoney(a, b) : subtractMoney(b, a);
}

function getYesterdayCairoDate(now = new Date()): string {
  const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(yesterday);
}

function deriveCategoryFromPersistedItem(
  item: ReconciliationItem,
): ReconciliationDiscrepancyCategory {
  if (item.category) {
    return item.category as ReconciliationDiscrepancyCategory;
  }
  switch (item.discrepancyType) {
    case 'Matched':
      return item.paylinkStatus === 'Unknown' ? 'ResolvedConfirmed' : 'Matched';
    case 'MissingInBiller':
      return item.isResolved
        ? 'ResolvedNotReceived'
        : 'CompletedMissingInSettlement';
    case 'MissingInPayLink':
      return 'UnknownToPayLink';
    case 'StatusMismatch':
      return 'SettledButFailedInPayLink';
    case 'AmountMismatch':
      return 'AmountMismatch';
    case 'DuplicateInFile':
      return 'DuplicateInSettlement';
  }
}

function isDiscrepancyItem(item: ReconciliationItemReportDto): boolean {
  return !item.isResolved && item.discrepancyType !== 'Matched';
}

function isResolvedUnknownItem(item: ReconciliationItemReportDto): boolean {
  return (
    item.category === 'ResolvedConfirmed' ||
    item.category === 'ResolvedNotReceived'
  );
}

function isMatchedForTotals(item: ReconciliationItemReportDto): boolean {
  return item.category === 'Matched' || item.category === 'ResolvedConfirmed';
}

@Injectable()
export class ReconciliationService {
  private readonly logger = new Logger(ReconciliationService.name);

  constructor(
    private readonly settlementFileRepository: SettlementFileRepository,
    private readonly reconciliationItemRepository: ReconciliationItemRepository,
    private readonly paymentRepository: PaymentRepository,
    private readonly billerRepository: BillerRepository,
    private readonly settlementFileParser: SettlementFileParser,
    @Optional() private readonly auditService?: AuditService,
    @Optional() private readonly eventEmitter?: EventEmitter2,
    @Optional()
    @Inject(SETTLEMENT_FILE_PROVIDER)
    private readonly settlementFileProvider?: ISettlementFileProvider,
    @Optional()
    @InjectDrizzle()
    private readonly db?: DrizzleDb,
  ) {}

  async processSettlementFile(
    dto: RunReconciliationDto,
    actor?: AuthenticatedUser,
  ): Promise<ReconciliationFileReportDto> {
    const biller = await this.billerRepository.findById(dto.billerId);
    if (!biller) {
      throw new NotFoundException(`Biller "${dto.billerId}" was not found`);
    }

    const existingFileBefore =
      await this.settlementFileRepository.findByBillerAndDate(
        dto.billerId,
        dto.settlementDate,
      );

    // Scenario 9: Idempotent re-run of an already reconciled settlement file
    if (existingFileBefore && existingFileBefore.status === 'Reconciled') {
      const existingItems =
        await this.reconciliationItemRepository.findByFileId(
          existingFileBefore.fileId,
        );
      await this.recordAudit({
        actor,
        targetEntity: AUDIT_TARGET_ENTITIES.SettlementFile,
        targetId: existingFileBefore.fileId,
        reason: `Idempotent repeat reconciliation run — settlement file for ${biller.name} on ${dto.settlementDate} is already reconciled`,
        newValue: {
          billerId: dto.billerId,
          settlementDate: dto.settlementDate,
          fileName: dto.fileName,
          idempotentReplay: true,
        },
      });
      this.logger.log(
        `Idempotent replay for biller ${biller.name} on ${dto.settlementDate} (fileId=${existingFileBefore.fileId})`,
      );
      return this.buildFileReport(
        existingFileBefore,
        biller.name,
        existingItems,
        true,
      );
    }

    // Scenario 11: Validate file schema & settlementDate before any mutations
    let parsedFile;
    try {
      parsedFile = this.settlementFileParser.parse({
        content: dto.content,
        expectedSettlementDate: dto.settlementDate,
        format: dto.format,
      });
    } catch (error) {
      const errorMessage =
        error instanceof SettlementFileParseError
          ? error.message
          : error instanceof Error
            ? error.message
            : 'Malformed settlement file';

      await this.runInTx(async (tx) => {
        const rejectedFile = await this.saveSettlementFile(
          {
            fileId: existingFileBefore?.fileId,
            billerId: dto.billerId,
            settlementDate: dto.settlementDate,
            fileName: dto.fileName,
            status: 'Rejected',
            errorMessage,
            processedAt: new Date(),
          },
          tx,
        );

        await this.recordAudit({
          actor,
          targetEntity: AUDIT_TARGET_ENTITIES.SettlementFile,
          targetId: rejectedFile.fileId,
          reason: `Settlement file rejected due to schema/validation error: ${errorMessage}`,
          newValue: {
            billerId: dto.billerId,
            settlementDate: dto.settlementDate,
            fileName: dto.fileName,
            status: 'Rejected',
            errorMessage,
          },
          tx,
        });
      });

      this.logger.warn(
        `Rejected malformed settlement file "${dto.fileName}" for ${biller.name} (${dto.settlementDate}): ${errorMessage}`,
      );

      throw new BadRequestException(errorMessage);
    }

    const txOutcome = await this.runInTx(async (tx) => {
      const existingFile = tx
        ? await this.settlementFileRepository.findByBillerAndDate(
            dto.billerId,
            dto.settlementDate,
            tx,
          )
        : existingFileBefore;

      if (existingFile && existingFile.status === 'Reconciled') {
        const existingItems = tx
          ? await this.reconciliationItemRepository.findByFileId(
              existingFile.fileId,
              tx,
            )
          : await this.reconciliationItemRepository.findByFileId(
              existingFile.fileId,
            );
        await this.recordAudit({
          actor,
          targetEntity: AUDIT_TARGET_ENTITIES.SettlementFile,
          targetId: existingFile.fileId,
          reason: `Idempotent repeat reconciliation run — settlement file for ${biller.name} on ${dto.settlementDate} is already reconciled`,
          newValue: {
            billerId: dto.billerId,
            settlementDate: dto.settlementDate,
            fileName: dto.fileName,
            idempotentReplay: true,
          },
          tx,
        });
        return {
          report: this.buildFileReport(
            existingFile,
            biller.name,
            existingItems,
            true,
          ),
          reconciledFileId: existingFile.fileId,
          savedItems: [] as ReconciliationItem[],
          pendingConfirmedEvents: [] as ReconciliationPaymentConfirmedEvent[],
          pendingMissingEvents: [] as ReconciliationPaymentMissingEvent[],
          pendingDiscrepancyIndices: [] as Array<{
            readonly itemIndex: number;
            readonly paymentId: string | null;
            readonly billerReference: string;
            readonly discrepancyType: DiscrepancyType;
          }>,
        };
      }

      // Persist file as Uploaded prior to matching inside this transaction
      const uploadedFile = await this.saveSettlementFile(
        {
          fileId: existingFile?.fileId,
          billerId: dto.billerId,
          settlementDate: dto.settlementDate,
          fileName: dto.fileName,
          status: 'Uploaded',
          errorMessage: null,
          processedAt: null,
        },
        tx,
      );

      // Fetch all PayLink payments for this biller and Africa/Cairo business date
      const billerPayments = tx
        ? await this.paymentRepository.findByBillerAndCairoDate(
            dto.billerId,
            dto.settlementDate,
            tx,
          )
        : await this.paymentRepository.findByBillerAndCairoDate(
            dto.billerId,
            dto.settlementDate,
          );

      const paymentsByRef = new Map<string, Payment>();
      for (const payment of billerPayments) {
        paymentsByRef.set(
          payment.paymentReference.trim().toLowerCase(),
          payment,
        );
      }

      const newItems: NewReconciliationItem[] = [];
      const seenReferences = new Set<string>();
      const matchedPaymentIds = new Set<string>();

      const pendingConfirmedEvents: ReconciliationPaymentConfirmedEvent[] = [];
      const pendingMissingEvents: ReconciliationPaymentMissingEvent[] = [];
      const pendingDiscrepancyIndices: Array<{
        readonly itemIndex: number;
        readonly paymentId: string | null;
        readonly billerReference: string;
        readonly discrepancyType: DiscrepancyType;
      }> = [];

      // Line-by-line matching of settlement rows
      for (const line of parsedFile.lines) {
        const normalizedRef = line.paymentReference.trim().toLowerCase();

        // Scenario 8: Duplicate payment reference within the same settlement file
        if (seenReferences.has(normalizedRef)) {
          const itemIndex = newItems.length;
          newItems.push({
            fileId: uploadedFile.fileId,
            paymentId: null,
            paymentReference: line.paymentReference,
            billerReference: line.billerReference,
            billerAmount: line.billAmount,
            paylinkAmount: null,
            paylinkStatus: null,
            billerStatus: line.billerStatus,
            discrepancyType: 'DuplicateInFile',
            category: 'DuplicateInSettlement',
            description: `Duplicate line in settlement file at line ${line.lineNumber} for reference ${line.paymentReference}`,
            isResolved: false,
          });
          pendingDiscrepancyIndices.push({
            itemIndex,
            paymentId: null,
            billerReference: line.billerReference,
            discrepancyType: 'DuplicateInFile',
          });
          continue;
        }

        seenReferences.add(normalizedRef);

        const payment =
          paymentsByRef.get(normalizedRef) ??
          (tx
            ? await this.paymentRepository.findByReference(
                line.paymentReference,
                tx,
              )
            : await this.paymentRepository.findByReference(
                line.paymentReference,
              ));

        // Scenario 6: Reference in settlement file does not exist in PayLink
        if (!payment) {
          const itemIndex = newItems.length;
          newItems.push({
            fileId: uploadedFile.fileId,
            paymentId: null,
            paymentReference: line.paymentReference,
            billerReference: line.billerReference,
            billerAmount: line.billAmount,
            paylinkAmount: null,
            paylinkStatus: null,
            billerStatus: line.billerStatus,
            discrepancyType: 'MissingInPayLink',
            category: 'UnknownToPayLink',
            description: `In settlement but unknown to PayLink (reference ${line.paymentReference}, amount ${line.billAmount} EGP)`,
            isResolved: false,
          });
          pendingDiscrepancyIndices.push({
            itemIndex,
            paymentId: null,
            billerReference: line.billerReference,
            discrepancyType: 'MissingInPayLink',
          });
          continue;
        }

        matchedPaymentIds.add(payment.paymentId);
        const paylinkBillAmount = toMoney(payment.billAmount);
        const amountDiff = compareMoney(paylinkBillAmount, line.billAmount);

        // Scenario 2 (Hard Case 7): Settled by biller but Failed or Refunded in PayLink
        if (payment.status === 'Failed' || payment.status === 'Refunded') {
          const itemIndex = newItems.length;
          newItems.push({
            fileId: uploadedFile.fileId,
            paymentId: payment.paymentId,
            paymentReference: payment.paymentReference,
            billerReference: line.billerReference,
            billerAmount: line.billAmount,
            paylinkAmount: paylinkBillAmount,
            paylinkStatus: payment.status,
            billerStatus: line.billerStatus,
            discrepancyType: 'StatusMismatch',
            category: 'SettledButFailedInPayLink',
            description: `Settled by biller (${line.billerStatus}) but ${payment.status} in PayLink`,
            isResolved: false,
          });
          pendingDiscrepancyIndices.push({
            itemIndex,
            paymentId: payment.paymentId,
            billerReference: line.billerReference,
            discrepancyType: 'StatusMismatch',
          });
          continue;
        }

        // Scenario 7: Amount mismatch (never auto-confirm Unknown if amounts differ!)
        if (amountDiff !== 0) {
          const variance = computeAbsoluteVariance(
            paylinkBillAmount,
            line.billAmount,
          );
          const itemIndex = newItems.length;
          newItems.push({
            fileId: uploadedFile.fileId,
            paymentId: payment.paymentId,
            paymentReference: payment.paymentReference,
            billerReference: line.billerReference,
            billerAmount: line.billAmount,
            paylinkAmount: paylinkBillAmount,
            paylinkStatus: payment.status,
            billerStatus: line.billerStatus,
            discrepancyType: 'AmountMismatch',
            category: 'AmountMismatch',
            description: `Amount mismatch: PayLink ${paylinkBillAmount} EGP vs biller ${line.billAmount} EGP (variance ${variance} EGP)`,
            isResolved: false,
          });
          pendingDiscrepancyIndices.push({
            itemIndex,
            paymentId: payment.paymentId,
            billerReference: line.billerReference,
            discrepancyType: 'AmountMismatch',
          });
          continue;
        }

        // Scenario 1: Clean match (Completed + exact bill_amount match)
        if (payment.status === 'Completed') {
          newItems.push({
            fileId: uploadedFile.fileId,
            paymentId: payment.paymentId,
            paymentReference: payment.paymentReference,
            billerReference: line.billerReference,
            billerAmount: line.billAmount,
            paylinkAmount: paylinkBillAmount,
            paylinkStatus: payment.status,
            billerStatus: line.billerStatus,
            discrepancyType: 'Matched',
            category: 'Matched',
            description: 'Matched',
            isResolved: true,
          });
          continue;
        }

        // Scenario 3: Unknown payment confirmed by settlement file with matching bill_amount
        if (payment.status === 'Unknown') {
          newItems.push({
            fileId: uploadedFile.fileId,
            paymentId: payment.paymentId,
            paymentReference: payment.paymentReference,
            billerReference: line.billerReference,
            billerAmount: line.billAmount,
            paylinkAmount: paylinkBillAmount,
            paylinkStatus: payment.status,
            billerStatus: line.billerStatus,
            discrepancyType: 'Matched',
            category: 'ResolvedConfirmed',
            description: 'Resolved: confirmed by biller settlement file',
            isResolved: true,
          });
          pendingConfirmedEvents.push({
            fileId: uploadedFile.fileId,
            paymentId: payment.paymentId,
            paymentReference: payment.paymentReference,
            billerReference: line.billerReference,
            billerAmount: line.billAmount,
          });
          continue;
        }

        // Other unexpected non-terminal PayLink status in settlement file
        const itemIndex = newItems.length;
        newItems.push({
          fileId: uploadedFile.fileId,
          paymentId: payment.paymentId,
          paymentReference: payment.paymentReference,
          billerReference: line.billerReference,
          billerAmount: line.billAmount,
          paylinkAmount: paylinkBillAmount,
          paylinkStatus: payment.status,
          billerStatus: line.billerStatus,
          discrepancyType: 'StatusMismatch',
          category: 'SettledButFailedInPayLink',
          description: `Settled by biller (${line.billerStatus}) while payment status in PayLink is ${payment.status}`,
          isResolved: false,
        });
        pendingDiscrepancyIndices.push({
          itemIndex,
          paymentId: payment.paymentId,
          billerReference: line.billerReference,
          discrepancyType: 'StatusMismatch',
        });
      }

      // Check PayLink payments for this biller/date omitted from the complete settlement file
      for (const payment of billerPayments) {
        if (matchedPaymentIds.has(payment.paymentId)) {
          continue;
        }

        const paylinkBillAmount = toMoney(payment.billAmount);

        // Scenario 4: Unknown payment missing from complete, schema-valid settlement file
        if (payment.status === 'Unknown') {
          newItems.push({
            fileId: uploadedFile.fileId,
            paymentId: payment.paymentId,
            paymentReference: payment.paymentReference,
            billerReference: payment.paymentReference,
            billerAmount: null,
            paylinkAmount: paylinkBillAmount,
            paylinkStatus: payment.status,
            billerStatus: null,
            discrepancyType: 'MissingInBiller',
            category: 'ResolvedNotReceived',
            description:
              'Resolved: not received by biller in complete settlement file',
            isResolved: true,
          });
          pendingMissingEvents.push({
            fileId: uploadedFile.fileId,
            paymentId: payment.paymentId,
            paymentReference: payment.paymentReference,
          });
          continue;
        }

        // Scenario 5: Completed payment missing from settlement file
        if (payment.status === 'Completed') {
          const itemIndex = newItems.length;
          newItems.push({
            fileId: uploadedFile.fileId,
            paymentId: payment.paymentId,
            paymentReference: payment.paymentReference,
            billerReference: payment.paymentReference,
            billerAmount: null,
            paylinkAmount: paylinkBillAmount,
            paylinkStatus: payment.status,
            billerStatus: null,
            discrepancyType: 'MissingInBiller',
            category: 'CompletedMissingInSettlement',
            description: 'Completed in PayLink but missing from settlement',
            isResolved: false,
          });
          pendingDiscrepancyIndices.push({
            itemIndex,
            paymentId: payment.paymentId,
            billerReference: payment.paymentReference,
            discrepancyType: 'MissingInBiller',
          });
        }
      }

      // Persist items and mark file as Reconciled atomically inside tx
      const savedItems = tx
        ? await this.reconciliationItemRepository.saveMany(newItems, tx)
        : await this.reconciliationItemRepository.saveMany(newItems);

      const reconciledFile = await this.saveSettlementFile(
        {
          fileId: uploadedFile.fileId,
          billerId: dto.billerId,
          settlementDate: dto.settlementDate,
          fileName: dto.fileName,
          status: 'Reconciled',
          errorMessage: null,
          processedAt: new Date(),
        },
        tx,
      );

      const report = this.buildFileReport(
        reconciledFile,
        biller.name,
        savedItems,
        false,
      );

      await this.recordAudit({
        actor,
        targetEntity: AUDIT_TARGET_ENTITIES.SettlementFile,
        targetId: reconciledFile.fileId,
        reason: `Reconciled settlement file "${dto.fileName}" for ${biller.name} on ${dto.settlementDate}`,
        newValue: {
          billerId: dto.billerId,
          settlementDate: dto.settlementDate,
          matchedCount: report.summary.matchedCount,
          matchedTotalAmount: report.summary.matchedTotalAmount,
          resolvedConfirmedCount: report.summary.resolvedConfirmedCount,
          resolvedNotReceivedCount: report.summary.resolvedNotReceivedCount,
          discrepancyCount: report.summary.discrepancyCount,
        },
        tx,
      });

      return {
        report,
        reconciledFileId: reconciledFile.fileId,
        savedItems,
        pendingConfirmedEvents,
        pendingMissingEvents,
        pendingDiscrepancyIndices,
      };
    });

    // Emit domain events strictly post-commit
    if (this.eventEmitter) {
      for (const event of txOutcome.pendingConfirmedEvents) {
        await this.eventEmitter.emitAsync(
          RECONCILIATION_EVENTS.PAYMENT_CONFIRMED,
          event,
        );
      }

      for (const event of txOutcome.pendingMissingEvents) {
        await this.eventEmitter.emitAsync(
          RECONCILIATION_EVENTS.PAYMENT_MISSING,
          event,
        );
      }

      for (const entry of txOutcome.pendingDiscrepancyIndices) {
        const savedItem = txOutcome.savedItems[entry.itemIndex];
        const discrepancyEvent: ReconciliationDiscrepancyDetectedEvent = {
          fileId: txOutcome.reconciledFileId,
          reconItemId: savedItem.reconItemId,
          paymentId: entry.paymentId,
          billerReference: entry.billerReference,
          discrepancyType: entry.discrepancyType,
        };
        await this.eventEmitter.emitAsync(
          RECONCILIATION_EVENTS.DISCREPANCY_DETECTED,
          discrepancyEvent,
        );
      }
    }

    return txOutcome.report;
  }

  async runNightlyReconciliation(
    settlementDate?: string,
  ): Promise<DailyReconciliationReportDto> {
    const targetDate = settlementDate
      ? settlementDateParamSchema.parse(settlementDate)
      : getYesterdayCairoDate();

    const activeBillers = await this.billerRepository.findActiveWithServices();
    const billerReports: ReconciliationFileReportDto[] = [];

    for (const biller of activeBillers) {
      const payload = this.settlementFileProvider
        ? await this.settlementFileProvider.getSettlementFile(
            biller.billerId,
            targetDate,
          )
        : null;

      // Scenario 10: Settlement file not received for this biller — never auto-fail Unknowns
      if (!payload) {
        const existing =
          await this.settlementFileRepository.findByBillerAndDate(
            biller.billerId,
            targetDate,
          );
        if (existing && existing.status === 'Reconciled') {
          const items = await this.reconciliationItemRepository.findByFileId(
            existing.fileId,
          );
          billerReports.push(
            this.buildFileReport(existing, biller.name, items, true),
          );
          continue;
        }

        const missingMessage = `Settlement file not received for ${biller.name} on ${targetDate}`;
        const missingFile = await this.settlementFileRepository.save({
          fileId: existing?.fileId,
          billerId: biller.billerId,
          settlementDate: targetDate,
          fileName: 'MISSING',
          status: 'Missing',
          errorMessage: missingMessage,
          processedAt: new Date(),
        });

        await this.recordAudit({
          targetEntity: AUDIT_TARGET_ENTITIES.SettlementFile,
          targetId: missingFile.fileId,
          reason: missingMessage,
          newValue: {
            billerId: biller.billerId,
            settlementDate: targetDate,
            status: 'Missing',
          },
        });

        billerReports.push({
          fileId: missingFile.fileId,
          billerId: biller.billerId,
          billerName: biller.name,
          settlementDate: targetDate,
          fileName: null,
          status: 'Missing',
          processedAt: missingFile.processedAt?.toISOString() ?? null,
          idempotentReplay: false,
          errorMessage: missingMessage,
          summary: {
            matchedCount: 0,
            matchedTotalAmount: '0.00',
            resolvedConfirmedCount: 0,
            resolvedNotReceivedCount: 0,
            discrepancyCount: 0,
          },
          matchedItems: [],
          resolvedUnknowns: [],
          discrepancies: [],
        });
        continue;
      }

      try {
        const report = await this.processSettlementFile(payload);
        billerReports.push(report);
      } catch (error) {
        if (error instanceof BadRequestException) {
          const rejectedFile =
            await this.settlementFileRepository.findByBillerAndDate(
              biller.billerId,
              targetDate,
            );
          billerReports.push({
            fileId: rejectedFile?.fileId ?? null,
            billerId: biller.billerId,
            billerName: biller.name,
            settlementDate: targetDate,
            fileName: payload.fileName,
            status: 'Rejected',
            processedAt: rejectedFile?.processedAt?.toISOString() ?? null,
            idempotentReplay: false,
            errorMessage: error.message,
            summary: {
              matchedCount: 0,
              matchedTotalAmount: '0.00',
              resolvedConfirmedCount: 0,
              resolvedNotReceivedCount: 0,
              discrepancyCount: 0,
            },
            matchedItems: [],
            resolvedUnknowns: [],
            discrepancies: [],
          });
          continue;
        }
        throw error;
      }
    }

    return this.buildDailyReport(targetDate, billerReports);
  }

  async getReportByDate(
    settlementDate: string,
    actor?: AuthenticatedUser,
  ): Promise<DailyReconciliationReportDto> {
    const normalizedDate = settlementDateParamSchema.parse(settlementDate);
    const files =
      await this.settlementFileRepository.findByDate(normalizedDate);

    const billerReports: ReconciliationFileReportDto[] = [];
    for (const file of files) {
      const biller = await this.billerRepository.findById(file.billerId);
      const billerName = biller?.name ?? file.billerId;
      const items = await this.reconciliationItemRepository.findByFileId(
        file.fileId,
      );
      billerReports.push(
        this.buildFileReport(file, billerName, items, false),
      );
    }

    if (actor) {
      await this.recordAudit({
        actor,
        targetEntity: AUDIT_TARGET_ENTITIES.SettlementFile,
        targetId: null,
        reason: `Support viewed reconciliation report for ${normalizedDate}`,
        newValue: { settlementDate: normalizedDate, fileCount: files.length },
      });
    }

    return this.buildDailyReport(normalizedDate, billerReports);
  }

  async getDiscrepancies(
    fileId: string,
    actor?: AuthenticatedUser,
  ): Promise<readonly ReconciliationItemReportDto[]> {
    const file = await this.settlementFileRepository.findById(fileId);
    if (!file) {
      throw new NotFoundException(`Settlement file "${fileId}" was not found`);
    }

    const biller = await this.billerRepository.findById(file.billerId);
    const billerName = biller?.name ?? file.billerId;
    const items = await this.reconciliationItemRepository.findByFileId(fileId);
    const report = this.buildFileReport(file, billerName, items, false);

    if (actor) {
      await this.recordAudit({
        actor,
        targetEntity: AUDIT_TARGET_ENTITIES.SettlementFile,
        targetId: fileId,
        reason: `Support viewed discrepancies for settlement file ${fileId}`,
        newValue: {
          fileId,
          discrepancyCount: report.discrepancies.length,
        },
      });
    }

    return report.discrepancies;
  }

  private buildFileReport(
    file: SettlementFile,
    billerName: string,
    items: readonly ReconciliationItem[],
    idempotentReplay: boolean,
  ): ReconciliationFileReportDto {
    const mappedItems: ReconciliationItemReportDto[] = items.map((item) => {
      const category = deriveCategoryFromPersistedItem(item);
      const paylinkAmount =
        item.paylinkAmount !== null ? toMoney(item.paylinkAmount) : null;
      const billerAmount =
        item.billerAmount !== null ? toMoney(item.billerAmount) : null;
      const varianceAmount =
        category === 'AmountMismatch' &&
        paylinkAmount !== null &&
        billerAmount !== null
          ? computeAbsoluteVariance(paylinkAmount, billerAmount)
          : null;

      return {
        reconItemId: item.reconItemId,
        fileId: item.fileId,
        paymentId: item.paymentId,
        paymentReference: item.paymentReference ?? item.billerReference,
        billerReference: item.billerReference,
        billerId: file.billerId,
        billerName,
        paylinkAmount,
        billerAmount,
        varianceAmount,
        paylinkStatus: item.paylinkStatus,
        billerStatus: item.billerStatus,
        discrepancyType: item.discrepancyType,
        category,
        description: item.description ?? category,
        isResolved: item.isResolved,
      };
    });

    const matchedItems = mappedItems.filter(isMatchedForTotals);
    const resolvedUnknowns = mappedItems.filter(isResolvedUnknownItem);
    const discrepancies = mappedItems.filter(isDiscrepancyItem);

    let matchedTotalAmount = '0.00';
    for (const item of matchedItems) {
      const amount = item.billerAmount ?? item.paylinkAmount ?? '0.00';
      matchedTotalAmount = addMoney(matchedTotalAmount, amount);
    }

    const resolvedConfirmedCount = resolvedUnknowns.filter(
      (item) => item.category === 'ResolvedConfirmed',
    ).length;
    const resolvedNotReceivedCount = resolvedUnknowns.filter(
      (item) => item.category === 'ResolvedNotReceived',
    ).length;

    return {
      fileId: file.fileId,
      billerId: file.billerId,
      billerName,
      settlementDate: file.settlementDate,
      fileName: file.status === 'Missing' ? null : file.fileName,
      status: file.status,
      processedAt: file.processedAt?.toISOString() ?? null,
      idempotentReplay,
      errorMessage: file.errorMessage ?? null,
      summary: {
        matchedCount: matchedItems.length,
        matchedTotalAmount,
        resolvedConfirmedCount,
        resolvedNotReceivedCount,
        discrepancyCount: discrepancies.length,
      },
      matchedItems,
      resolvedUnknowns,
      discrepancies,
    };
  }

  private buildDailyReport(
    settlementDate: string,
    billerReports: readonly ReconciliationFileReportDto[],
  ): DailyReconciliationReportDto {
    let matchedCount = 0;
    let matchedTotalAmount = '0.00';
    let resolvedConfirmedCount = 0;
    let resolvedNotReceivedCount = 0;
    let reconciledBillers = 0;
    let missingBillers = 0;
    let rejectedFiles = 0;
    const allDiscrepancies: ReconciliationItemReportDto[] = [];

    for (const report of billerReports) {
      if (report.status === 'Reconciled') {
        reconciledBillers += 1;
      } else if (report.status === 'Missing') {
        missingBillers += 1;
      } else if (report.status === 'Rejected') {
        rejectedFiles += 1;
      }

      matchedCount += report.summary.matchedCount;
      matchedTotalAmount = addMoney(
        matchedTotalAmount,
        report.summary.matchedTotalAmount,
      );
      resolvedConfirmedCount += report.summary.resolvedConfirmedCount;
      resolvedNotReceivedCount += report.summary.resolvedNotReceivedCount;
      allDiscrepancies.push(...report.discrepancies);
    }

    return {
      settlementDate,
      summary: {
        totalBillers: billerReports.length,
        reconciledBillers,
        missingBillers,
        rejectedFiles,
        matchedCount,
        matchedTotalAmount,
        resolvedConfirmedCount,
        resolvedNotReceivedCount,
        discrepancyCount: allDiscrepancies.length,
      },
      billerReports,
      discrepancies: allDiscrepancies,
    };
  }

  private async runInTx<T>(fn: (tx?: DbExecutor) => Promise<T>): Promise<T> {
    if (this.db && typeof this.db.transaction === 'function') {
      return this.db.transaction(async (tx) => fn(tx));
    }
    return fn(undefined);
  }

  private saveSettlementFile(
    file: Parameters<SettlementFileRepository['save']>[0],
    tx?: DbExecutor,
  ): Promise<SettlementFile> {
    return tx
      ? this.settlementFileRepository.save(file, tx)
      : this.settlementFileRepository.save(file);
  }

  private async recordAudit(params: {
    readonly actor?: AuthenticatedUser;
    readonly targetEntity: (typeof AUDIT_TARGET_ENTITIES)[keyof typeof AUDIT_TARGET_ENTITIES];
    readonly targetId: string | null;
    readonly reason: string;
    readonly newValue?: Record<string, string | number | boolean | null>;
    readonly tx?: DbExecutor;
  }): Promise<void> {
    if (!this.auditService) {
      return;
    }
    const actorFields = params.actor
      ? { actorId: params.actor.userId, actorRole: params.actor.role }
      : { actorId: null, actorRole: AUDIT_ACTOR_ROLES.System };

    const input = {
      ...actorFields,
      actionType: AUDIT_ACTION_TYPES.ReconciliationResolution,
      targetEntity: params.targetEntity,
      targetId: params.targetId,
      oldValue: null,
      newValue: params.newValue ?? null,
      reason: params.reason,
    };

    if (params.tx) {
      await this.auditService.logAction(input, params.tx);
    } else {
      await this.auditService.logAction(input);
    }
  }
}
