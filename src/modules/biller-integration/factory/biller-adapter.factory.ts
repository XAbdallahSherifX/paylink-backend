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
import { BillerAdapterRepository } from '../repositories/biller-adapter.repository.js';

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
   */
  async resolve(billerId: string, tx?: DbExecutor): Promise<IBillerAdapter> {
    const trimmedBillerId = billerId.trim();
    if (trimmedBillerId.length === 0) {
      throw new BillerConfigurationError('billerId must be a non-empty string');
    }

    const record = await this.billerAdapterRepository.findByBillerId(
      trimmedBillerId,
      tx,
    );
    if (!record) {
      throw new BillerAdapterNotFoundError(trimmedBillerId);
    }

    return this.resolveByConfig(record);
  }

  /**
   * Resolves the active `IBillerAdapter` by case-insensitive biller code
   * (`billers.name`) via `BillerAdapterRepository.findByBillerCode`.
   */
  async resolveByBillerCode(
    billerCode: string,
    tx?: DbExecutor,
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

    if (!record.billerIsActive) {
      this.invalidate(record.billerId);
      throw new BillerAdapterInactiveError(
        record.billerId,
        record.adapterId,
        `Biller "${record.billerCode}" is currently inactive; cannot resolve adapter "${record.adapterId}"`,
      );
    }

    return this.resolveByConfig(record, record.billerCode);
  }

  /**
   * Resolves the active `IBillerAdapter` directly from a `BillerAdapter`
   * configuration row (optionally supplying its `billerCode` for biller-specific
   * creator lookup).
   */
  resolveByConfig(
    record: BillerAdapter,
    billerCode?: string,
  ): IBillerAdapter {
    const trimmedBillerId = record.billerId.trim();
    if (trimmedBillerId.length === 0) {
      throw new BillerConfigurationError(
        'Adapter configuration billerId must be a non-empty string',
      );
    }

    if (!record.isActive) {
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
    const creator = this.findCreator(record.adapterType, trimmedBillerCode);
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
  ): BillerAdapterCreator | undefined {
    if (billerCode) {
      const byCode = this.codeCreators.get(normalizeBillerCodeKey(billerCode));
      if (byCode) {
        return byCode;
      }
    }
    return this.typeCreators.get(adapterType);
  }
}
