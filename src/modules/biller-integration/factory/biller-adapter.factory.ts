import { Inject, Injectable, Optional } from '@nestjs/common';
import type { DbExecutor } from '../../../database/db.types.js';
import type {
  BillerAdapter,
  BillerAdapterType,
} from '../../../database/schema/index.js';
import {
  BILLER_ADAPTER_CREATORS,
  BILLER_CODE_ADAPTER_CREATORS,
} from '../constants/biller-integration.constants.js';
import {
  BillerAdapterInactiveError,
  BillerAdapterNotFoundError,
  BillerConfigurationError,
  UnsupportedBillerAdapterTypeError,
} from '../errors/biller-integration.errors.js';
import { BillerHttpClientRegistry } from '../http/biller-http-client.registry.js';
import type {
  BillerAdapterCreator,
  BillerAdapterCreatorMap,
  BillerAdapterMetadata,
  BillerCodeAdapterCreatorMap,
  IBillerAdapter,
} from '../interfaces/biller-adapter.interface.js';
import {
  BillerAdapterRepository,
  type BillerAdapterRecordWithCode,
} from '../repositories/biller-adapter.repository.js';

export interface ResolveBillerAdapterOptions {
  readonly allowInactive?: boolean;
  readonly billerName?: string;
}

interface CachedAdapterEntry {
  readonly adapterId: string;
  readonly adapterType: BillerAdapterType;
  readonly endpointUrl: string;
  readonly billerCode?: string;
  readonly adapter: IBillerAdapter;
}

function normalizeBillerCodeKey(billerCode: string): string {
  return billerCode.trim().toUpperCase();
}

function isRecordWithCode(
  record: BillerAdapter | BillerAdapterRecordWithCode,
): record is BillerAdapterRecordWithCode {
  return 'billerIsActive' in record && 'billerCode' in record;
}

/**
 * Resolves the active `IBillerAdapter` implementation by `billerId`, biller code
 * (`billers.name`), or pre-fetched `BillerAdapter` configuration via
 * `BillerAdapterRepository`, assigning strictly isolated per-biller HTTP clients
 * through `BillerHttpClientRegistry`.
 *
 * Throws `BillerConfigurationError` (or a specific subclass thereof) whenever no
 * active adapter is registered so `PaymentsService` rejects requests before
 * placing wallet holds.
 */
@Injectable()
export class BillerAdapterFactory {
  private readonly typeCreators = new Map<
    BillerAdapterType,
    BillerAdapterCreator
  >();
  private readonly codeCreators = new Map<string, BillerAdapterCreator>();
  private readonly adapterCache = new Map<string, CachedAdapterEntry>();

  constructor(
    private readonly billerAdapterRepository: BillerAdapterRepository,
    private readonly httpClientRegistry: BillerHttpClientRegistry,
    @Optional()
    @Inject(BILLER_ADAPTER_CREATORS)
    initialTypeCreators?: BillerAdapterCreatorMap,
    @Optional()
    @Inject(BILLER_CODE_ADAPTER_CREATORS)
    initialCodeCreators?: BillerCodeAdapterCreatorMap,
  ) {
    if (initialTypeCreators) {
      for (const [adapterType, creator] of Object.entries(
        initialTypeCreators,
      )) {
        if (creator) {
          this.typeCreators.set(adapterType as BillerAdapterType, creator);
        }
      }
    }

    if (initialCodeCreators) {
      for (const [billerCode, creator] of Object.entries(initialCodeCreators)) {
        const normalizedKey = normalizeBillerCodeKey(billerCode);
        if (normalizedKey.length > 0 && creator) {
          this.codeCreators.set(normalizedKey, creator);
        }
      }
    }
  }

  registerCreator(
    adapterType: BillerAdapterType,
    creator: BillerAdapterCreator,
  ): void {
    this.typeCreators.set(adapterType, creator);
    for (const [billerId, cached] of this.adapterCache.entries()) {
      if (cached.adapterType === adapterType) {
        this.adapterCache.delete(billerId);
      }
    }
  }

  registerBillerCodeCreator(
    billerCode: string,
    creator: BillerAdapterCreator,
  ): void {
    const normalizedKey = normalizeBillerCodeKey(billerCode);
    if (normalizedKey.length === 0) {
      throw new BillerConfigurationError('billerCode must be a non-empty string');
    }
    this.codeCreators.set(normalizedKey, creator);
    for (const [billerId, cached] of this.adapterCache.entries()) {
      if (
        cached.billerCode &&
        normalizeBillerCodeKey(cached.billerCode) === normalizedKey
      ) {
        this.adapterCache.delete(billerId);
      }
    }
  }

  /**
   * Resolves the active `IBillerAdapter` by `billerId` via `BillerAdapterRepository`.
   * Joins `biller_codes.code` + `billers.name` when `findByBillerIdWithCode` is
   * available so code-specific creators are preferred cleanly.
   */
  async resolve(
    billerId: string,
    tx?: DbExecutor,
    options?: ResolveBillerAdapterOptions,
  ): Promise<IBillerAdapter> {
    const trimmedBillerId = billerId.trim();
    if (trimmedBillerId.length === 0) {
      throw new BillerConfigurationError('billerId must be a non-empty string');
    }

    const record =
      typeof this.billerAdapterRepository.findByBillerIdWithCode === 'function'
        ? await this.billerAdapterRepository.findByBillerIdWithCode(
            trimmedBillerId,
            tx,
          )
        : await this.billerAdapterRepository.findByBillerId(
            trimmedBillerId,
            tx,
          );
    if (!record) {
      throw new BillerAdapterNotFoundError(trimmedBillerId);
    }

    const withCode = isRecordWithCode(record) ? record : null;

    if (withCode && !withCode.billerIsActive && !options?.allowInactive) {
      this.invalidate(record.billerId);
      throw new BillerAdapterInactiveError(
        record.billerId,
        record.adapterId,
        `Biller "${withCode.billerCode}" is currently inactive; cannot resolve adapter "${record.adapterId}"`,
      );
    }

    const billerCode = withCode?.billerCode;
    const billerName = withCode?.billerName ?? options?.billerName;

    return this.resolveByConfig(record, billerCode, {
      ...options,
      ...(billerName ? { billerName } : {}),
    });
  }

  /**
   * Resolves the active `IBillerAdapter` by case-insensitive biller code
   * (`biller_codes.code` or `billers.name`) via `BillerAdapterRepository.findByBillerCode`.
   */
  async resolveByBillerCode(
    billerCode: string,
    tx?: DbExecutor,
    options?: ResolveBillerAdapterOptions,
  ): Promise<IBillerAdapter> {
    const trimmedCode = billerCode.trim();
    if (trimmedCode.length === 0) {
      throw new BillerConfigurationError(
        'billerCode must be a non-empty string',
      );
    }

    const record = await this.billerAdapterRepository.findByBillerCode(
      trimmedCode,
      tx,
    );
    if (!record) {
      throw new BillerAdapterNotFoundError(trimmedCode);
    }

    if (!record.billerIsActive && !options?.allowInactive) {
      this.invalidate(record.billerId);
      throw new BillerAdapterInactiveError(
        record.billerId,
        record.adapterId,
        `Biller "${record.billerCode}" is currently inactive; cannot resolve adapter "${record.adapterId}"`,
      );
    }

    return this.resolveByConfig(record, record.billerCode, {
      ...options,
      ...(record.billerName ? { billerName: record.billerName } : {}),
    });
  }

  /**
   * Resolves the active `IBillerAdapter` directly from a `BillerAdapter`
   * configuration row (optionally supplying its `billerCode` for biller-specific
   * creator lookup).
   */
  resolveByConfig(
    record: BillerAdapter,
    billerCode?: string,
    options?: ResolveBillerAdapterOptions,
  ): IBillerAdapter {
    const trimmedBillerId = record.billerId.trim();
    if (trimmedBillerId.length === 0) {
      throw new BillerConfigurationError(
        'Adapter configuration billerId must be a non-empty string',
      );
    }

    if (!record.isActive && !options?.allowInactive) {
      this.invalidate(trimmedBillerId);
      throw new BillerAdapterInactiveError(trimmedBillerId, record.adapterId);
    }

    const trimmedEndpointUrl = record.endpointUrl.trim();
    if (trimmedEndpointUrl.length === 0) {
      throw new BillerConfigurationError(
        `Adapter "${record.adapterId}" for biller "${trimmedBillerId}" has a blank endpointUrl`,
      );
    }

    const trimmedBillerCode = billerCode?.trim() || undefined;
    const trimmedBillerName = options?.billerName?.trim() || undefined;
    const creator = this.findCreator(
      record.adapterType,
      trimmedBillerCode,
      trimmedBillerName,
    );
    if (!creator) {
      throw new UnsupportedBillerAdapterTypeError(
        trimmedBillerId,
        record.adapterType,
      );
    }

    const cached = this.adapterCache.get(trimmedBillerId);
    if (
      cached &&
      cached.adapterId === record.adapterId &&
      cached.adapterType === record.adapterType &&
      cached.endpointUrl === trimmedEndpointUrl &&
      cached.billerCode === trimmedBillerCode
    ) {
      return cached.adapter;
    }

    if (cached) {
      this.invalidate(trimmedBillerId);
    }

    const config: BillerAdapterMetadata = {
      adapterId: record.adapterId,
      billerId: trimmedBillerId,
      adapterType: record.adapterType,
      endpointUrl: trimmedEndpointUrl,
      ...(trimmedBillerCode ? { billerCode: trimmedBillerCode } : {}),
    };

    const adapter = creator({
      config,
      getHttpClient: (options) =>
        this.httpClientRegistry.getOrCreateClient(
          trimmedBillerId,
          trimmedEndpointUrl,
          options,
        ),
    });

    this.adapterCache.set(trimmedBillerId, {
      adapterId: record.adapterId,
      adapterType: record.adapterType,
      endpointUrl: trimmedEndpointUrl,
      billerCode: trimmedBillerCode,
      adapter,
    });

    return adapter;
  }

  invalidate(billerId: string): void {
    this.adapterCache.delete(billerId);
    this.httpClientRegistry.destroyClient(billerId);
  }

  private findCreator(
    adapterType: BillerAdapterType,
    billerCode?: string,
    billerName?: string,
  ): BillerAdapterCreator | undefined {
    if (billerCode) {
      const byCode = this.codeCreators.get(normalizeBillerCodeKey(billerCode));
      if (byCode) {
        return byCode;
      }
    }
    if (billerName) {
      const byName = this.codeCreators.get(normalizeBillerCodeKey(billerName));
      if (byName) {
        return byName;
      }
    }
    return this.typeCreators.get(adapterType);
  }
}
