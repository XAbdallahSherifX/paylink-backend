import { getDrizzleToken } from '@nestjs/drizzle';
import { Test } from '@nestjs/testing';
import { vi } from 'vitest';
import type { DrizzleDb, DrizzleTx } from '../../../database/db.types.js';
import type {
  BillerAdapter,
  BillerAdapterType,
} from '../../../database/schema/index.js';
import { BillerIntegrationModule } from '../biller-integration.module.js';
import { BILLER_RESULT_STATUS } from '../dto/biller-result.dto.js';
import {
  BillerAdapterInactiveError,
  BillerAdapterNotFoundError,
  BillerConfigurationError,
  UnsupportedBillerAdapterTypeError,
} from '../errors/biller-integration.errors.js';
import { BillerAdapterFactory } from '../factory/biller-adapter.factory.js';
import type { BillerHttpClient } from '../http/biller-http.client.js';
import { BillerHttpClientRegistry } from '../http/biller-http-client.registry.js';
import type {
  BillerAdapterCreatorMap,
  BillerCodeAdapterCreatorMap,
  IBillerAdapter,
} from '../interfaces/biller-adapter.interface.js';
import {
  BillerAdapterRepository,
  type BillerAdapterRecordWithCode,
} from '../repositories/biller-adapter.repository.js';

function makeRecord(overrides: Partial<BillerAdapter> = {}): BillerAdapter {
  return {
    adapterId: 'adapter-1',
    billerId: 'biller-1',
    adapterType: 'REST_JSON',
    endpointUrl: 'http://electroco.local/v1',
    isActive: true,
    updatedAt: new Date('2026-12-13T18:00:00.000Z'),
    ...overrides,
  };
}

function makeRecordWithCode(
  overrides: Partial<BillerAdapterRecordWithCode> = {},
): BillerAdapterRecordWithCode {
  return {
    ...makeRecord(),
    billerCode: 'ElectroCo',
    billerIsActive: true,
    ...overrides,
  };
}

function makeFakeAdapter(
  billerId: string,
  adapterType: BillerAdapterType,
  httpClient?: BillerHttpClient,
): IBillerAdapter & { httpClient?: BillerHttpClient } {
  return {
    billerId,
    adapterType,
    httpClient,
    inquire: vi.fn().mockResolvedValue({
      status: BILLER_RESULT_STATUS.Confirmed,
      customerIdentifier: 'MTR-1',
      dueAmount: '100.00',
      currency: 'EGP',
    }),
    pay: vi.fn().mockResolvedValue({
      status: BILLER_RESULT_STATUS.Confirmed,
      paymentReference: 'PAY-1',
      billerTransactionId: 'TXN-1',
      amount: '100.00',
      currency: 'EGP',
      confirmedAt: new Date(),
    }),
    requery: vi.fn().mockResolvedValue({
      status: BILLER_RESULT_STATUS.Confirmed,
      paymentReference: 'PAY-1',
      billerTransactionId: 'TXN-1',
      amount: '100.00',
      currency: 'EGP',
      confirmedAt: new Date(),
    }),
  };
}

describe('BillerAdapterFactory', () => {
  let findByBillerId: ReturnType<typeof vi.fn>;
  let findByBillerCode: ReturnType<typeof vi.fn>;
  let repository: BillerAdapterRepository;
  let httpClientRegistry: BillerHttpClientRegistry;

  beforeEach(() => {
    findByBillerId = vi.fn();
    findByBillerCode = vi.fn();
    repository = {
      findByBillerId,
      findByBillerCode,
    } as unknown as BillerAdapterRepository;
    httpClientRegistry = new BillerHttpClientRegistry();
  });

  afterEach(() => {
    httpClientRegistry.onModuleDestroy();
  });

  it('resolves active adapters for all four BillerAdapterType enum values via BillerAdapterRepository', async () => {
    const creators: BillerAdapterCreatorMap = {
      REST_JSON: ({ config, getHttpClient }) =>
        makeFakeAdapter(config.billerId, 'REST_JSON', getHttpClient()),
      SOAP_XML: ({ config, getHttpClient }) =>
        makeFakeAdapter(config.billerId, 'SOAP_XML', getHttpClient()),
      ASYNC_REST: ({ config, getHttpClient }) =>
        makeFakeAdapter(config.billerId, 'ASYNC_REST', getHttpClient()),
      BATCH_CSV: ({ config }) =>
        // Batch CSV does not call getHttpClient()
        makeFakeAdapter(config.billerId, 'BATCH_CSV'),
    };

    const factory = new BillerAdapterFactory(
      repository,
      httpClientRegistry,
      creators,
    );

    const records: BillerAdapter[] = [
      makeRecord({
        adapterId: 'a-1',
        billerId: 'electroco',
        adapterType: 'REST_JSON',
        endpointUrl: 'http://electroco.local/api',
      }),
      makeRecord({
        adapterId: 'a-2',
        billerId: 'aquaco',
        adapterType: 'SOAP_XML',
        endpointUrl: 'http://aquaco.local/soap',
      }),
      makeRecord({
        adapterId: 'a-3',
        billerId: 'topupnet',
        adapterType: 'ASYNC_REST',
        endpointUrl: 'http://topupnet.local/api',
      }),
      makeRecord({
        adapterId: 'a-4',
        billerId: 'netco',
        adapterType: 'BATCH_CSV',
        endpointUrl: '/var/paylink/batches/netco',
      }),
    ];

    for (const record of records) {
      findByBillerId.mockResolvedValueOnce(record);
      const adapter = await factory.resolve(record.billerId);
      expect(adapter.billerId).toBe(record.billerId);
      expect(adapter.adapterType).toBe(record.adapterType);
    }

    // BATCH_CSV never allocated an HTTP client, so only the 3 live billers exist in the registry
    expect(httpClientRegistry.hasClient('electroco')).toBe(true);
    expect(httpClientRegistry.hasClient('aquaco')).toBe(true);
    expect(httpClientRegistry.hasClient('topupnet')).toBe(true);
    expect(httpClientRegistry.hasClient('netco')).toBe(false);
  });

  it('forwards optional DbExecutor tx to BillerAdapterRepository.findByBillerId', async () => {
    const fakeTx = {} as unknown as DrizzleTx;
    findByBillerId.mockResolvedValueOnce(
      makeRecord({ billerId: 'biller-tx', adapterType: 'REST_JSON' }),
    );

    const factory = new BillerAdapterFactory(repository, httpClientRegistry, {
      REST_JSON: ({ config, getHttpClient }) =>
        makeFakeAdapter(config.billerId, 'REST_JSON', getHttpClient()),
    });

    await factory.resolve('biller-tx', fakeTx);
    expect(findByBillerId).toHaveBeenCalledWith('biller-tx', fakeTx);
  });

  it('throws BillerAdapterNotFoundError (extending BillerConfigurationError) when no adapter record exists for billerId', async () => {
    findByBillerId.mockResolvedValueOnce(null);
    const factory = new BillerAdapterFactory(repository, httpClientRegistry);

    let caught: unknown;
    try {
      await factory.resolve('missing-biller');
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(BillerAdapterNotFoundError);
    expect(caught).toBeInstanceOf(BillerConfigurationError);
    expect((caught as BillerConfigurationError).code).toBe(
      'BILLER_ADAPTER_NOT_FOUND',
    );
  });

  it('throws BillerAdapterInactiveError (extending BillerConfigurationError) when the biller adapter is disabled (isActive = false)', async () => {
    findByBillerId.mockResolvedValueOnce(
      makeRecord({ billerId: 'inactive-biller', isActive: false }),
    );
    const factory = new BillerAdapterFactory(repository, httpClientRegistry, {
      REST_JSON: ({ config }) => makeFakeAdapter(config.billerId, 'REST_JSON'),
    });

    let caught: unknown;
    try {
      await factory.resolve('inactive-biller');
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(BillerAdapterInactiveError);
    expect(caught).toBeInstanceOf(BillerConfigurationError);
    expect((caught as BillerConfigurationError).code).toBe(
      'BILLER_ADAPTER_INACTIVE',
    );
  });

  it('throws UnsupportedBillerAdapterTypeError (extending BillerConfigurationError) when no adapter implementation is registered for adapterType', async () => {
    findByBillerId.mockResolvedValueOnce(
      makeRecord({ billerId: 'biller-soap', adapterType: 'SOAP_XML' }),
    );
    const factory = new BillerAdapterFactory(repository, httpClientRegistry, {});

    let caught: unknown;
    try {
      await factory.resolve('biller-soap');
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(UnsupportedBillerAdapterTypeError);
    expect(caught).toBeInstanceOf(BillerConfigurationError);
    expect((caught as BillerConfigurationError).code).toBe(
      'UNSUPPORTED_BILLER_ADAPTER_TYPE',
    );
  });

  it('resolves an active adapter by biller code via BillerAdapterRepository.findByBillerCode and prefers biller-code-specific creators', async () => {
    const fakeTx = {} as unknown as DrizzleTx;
    findByBillerCode.mockResolvedValueOnce(
      makeRecordWithCode({
        billerId: 'biller-electro-uuid',
        billerCode: 'ElectroCo',
        adapterType: 'REST_JSON',
        endpointUrl: 'http://electroco.local/v1',
      }),
    );

    const genericRestAdapter = makeFakeAdapter(
      'biller-electro-uuid',
      'REST_JSON',
    );
    const electroSpecificAdapter = makeFakeAdapter(
      'biller-electro-uuid',
      'REST_JSON',
    );

    const typeCreators: BillerAdapterCreatorMap = {
      REST_JSON: () => genericRestAdapter,
    };
    const codeCreators: BillerCodeAdapterCreatorMap = {
      ElectroCo: ({ config, getHttpClient }) => {
        expect(config.billerCode).toBe('ElectroCo');
        expect(getHttpClient().baseUrl).toBe('http://electroco.local/v1');
        return electroSpecificAdapter;
      },
    };

    const factory = new BillerAdapterFactory(
      repository,
      httpClientRegistry,
      typeCreators,
      codeCreators,
    );

    const resolved = await factory.resolveByBillerCode('  electroco  ', fakeTx);
    expect(findByBillerCode).toHaveBeenCalledWith('electroco', fakeTx);
    expect(resolved).toBe(electroSpecificAdapter);
    expect(resolved).not.toBe(genericRestAdapter);
  });

  it('falls back to adapterType creator when resolving by biller code without a biller-code override', async () => {
    findByBillerCode.mockResolvedValueOnce(
      makeRecordWithCode({
        billerId: 'biller-aqua-uuid',
        billerCode: 'AquaCo',
        adapterType: 'SOAP_XML',
        endpointUrl: 'http://aquaco.local/soap',
      }),
    );

    const factory = new BillerAdapterFactory(repository, httpClientRegistry, {
      SOAP_XML: ({ config, getHttpClient }) =>
        makeFakeAdapter(config.billerId, 'SOAP_XML', getHttpClient()),
    });

    const adapter = await factory.resolveByBillerCode('AquaCo');
    expect(adapter.billerId).toBe('biller-aqua-uuid');
    expect(adapter.adapterType).toBe('SOAP_XML');
  });

  it('throws BillerConfigurationError when resolving by biller code if missing, adapter inactive, biller inactive, or blank code', async () => {
    const factory = new BillerAdapterFactory(repository, httpClientRegistry, {
      REST_JSON: ({ config }) => makeFakeAdapter(config.billerId, 'REST_JSON'),
    });

    await expect(factory.resolveByBillerCode('   ')).rejects.toThrow(
      BillerConfigurationError,
    );
    expect(findByBillerCode).not.toHaveBeenCalled();

    // Missing adapter configuration
    findByBillerCode.mockResolvedValueOnce(null);
    await expect(factory.resolveByBillerCode('UnknownCo')).rejects.toThrow(
      BillerAdapterNotFoundError,
    );

    // Adapter inactive
    findByBillerCode.mockResolvedValueOnce(
      makeRecordWithCode({
        billerId: 'b-inactive-adapter',
        billerCode: 'ElectroCo',
        isActive: false,
        billerIsActive: true,
      }),
    );
    await expect(factory.resolveByBillerCode('ElectroCo')).rejects.toThrow(
      BillerAdapterInactiveError,
    );

    // Parent biller inactive even though adapter row is active
    findByBillerCode.mockResolvedValueOnce(
      makeRecordWithCode({
        billerId: 'b-inactive-biller',
        billerCode: 'AquaCo',
        isActive: true,
        billerIsActive: false,
      }),
    );
    await expect(factory.resolveByBillerCode('AquaCo')).rejects.toThrow(
      BillerAdapterInactiveError,
    );
  });

  it('resolves directly from a pre-fetched adapter configuration via resolveByConfig and rejects inactive or blank endpoint configs', () => {
    const factory = new BillerAdapterFactory(repository, httpClientRegistry, {
      ASYNC_REST: ({ config, getHttpClient }) =>
        makeFakeAdapter(config.billerId, 'ASYNC_REST', getHttpClient()),
    });

    const activeConfig = makeRecord({
      billerId: 'biller-topup',
      adapterType: 'ASYNC_REST',
      endpointUrl: 'http://topupnet.local/api',
      isActive: true,
    });
    const resolved = factory.resolveByConfig(activeConfig, 'TopUpNet');
    expect(resolved.billerId).toBe('biller-topup');
    expect(resolved.adapterType).toBe('ASYNC_REST');

    expect(() =>
      factory.resolveByConfig({ ...activeConfig, isActive: false }),
    ).toThrow(BillerAdapterInactiveError);

    expect(() =>
      factory.resolveByConfig({ ...activeConfig, endpointUrl: '   ' }),
    ).toThrow(BillerConfigurationError);
  });

  it('rejects blank billerId and blank endpointUrl in resolve() before hitting downstream logic', async () => {
    const factory = new BillerAdapterFactory(repository, httpClientRegistry, {
      REST_JSON: ({ config }) => makeFakeAdapter(config.billerId, 'REST_JSON'),
    });

    await expect(factory.resolve('   ')).rejects.toThrow(
      BillerConfigurationError,
    );
    expect(findByBillerId).not.toHaveBeenCalled();

    findByBillerId.mockResolvedValueOnce(
      makeRecord({ billerId: 'b-empty-url', endpointUrl: '   ' }),
    );
    await expect(factory.resolve('b-empty-url')).rejects.toThrow(
      BillerConfigurationError,
    );
  });

  it('BillerAdapterRepository.findByBillerCode and findByBillerIdWithCode query joined biller_adapters + billers + biller_codes', async () => {
    const row = makeRecordWithCode({
      billerId: 'b-electro',
      billerCode: 'ELC',
      billerName: 'ElectroCo',
    });
    const limitFn = vi.fn().mockResolvedValue([row]);
    const whereFn = vi.fn().mockReturnValue({ limit: limitFn });
    const leftJoinFn = vi.fn().mockReturnValue({ where: whereFn });
    const innerJoinFn = vi.fn().mockReturnValue({ leftJoin: leftJoinFn });
    const fromFn = vi.fn().mockReturnValue({ innerJoin: innerJoinFn });
    const selectFn = vi.fn().mockReturnValue({ from: fromFn });
    const mockDb = { select: selectFn } as unknown as DrizzleDb;

    const repo = new BillerAdapterRepository(mockDb);

    // Blank biller code / billerId short-circuits without hitting DB
    expect(await repo.findByBillerCode('   ')).toBeNull();
    expect(await repo.findByBillerIdWithCode('   ')).toBeNull();
    expect(selectFn).not.toHaveBeenCalled();

    // Valid biller code queries joined tables
    const foundByCode = await repo.findByBillerCode('  ELC  ');
    expect(foundByCode).toEqual(row);
    expect(selectFn).toHaveBeenCalledTimes(1);
    expect(innerJoinFn).toHaveBeenCalledTimes(1);
    expect(leftJoinFn).toHaveBeenCalledTimes(1);
    expect(limitFn).toHaveBeenCalledWith(1);

    // Valid billerId queries joined tables via findByBillerIdWithCode
    const foundById = await repo.findByBillerIdWithCode('b-electro');
    expect(foundById).toEqual(row);
    expect(selectFn).toHaveBeenCalledTimes(2);
    expect(leftJoinFn).toHaveBeenCalledTimes(2);
  });

  it('resolve(billerId) uses findByBillerIdWithCode to prefer billerCode creator and respects allowInactive', async () => {
    const findByBillerIdWithCode = vi.fn();
    const repoWithCode = {
      findByBillerId,
      findByBillerIdWithCode,
      findByBillerCode,
    } as unknown as BillerAdapterRepository;

    const electroAdapter = makeFakeAdapter('biller-electro-uuid', 'REST_JSON');
    const genericRestAdapter = makeFakeAdapter('biller-other-rest', 'REST_JSON');

    const factory = new BillerAdapterFactory(
      repoWithCode,
      httpClientRegistry,
      {
        REST_JSON: () => genericRestAdapter,
      },
      {
        ElectroCo: () => electroAdapter,
      },
    );

    // Biller resolved by billerId has machine code ELC_V2 and billers.name ElectroCo
    findByBillerIdWithCode.mockResolvedValueOnce({
      ...makeRecord({
        billerId: 'biller-electro-uuid',
        adapterType: 'REST_JSON',
        isActive: true,
      }),
      billerCode: 'ELC_V2',
      billerName: 'ElectroCo',
      billerIsActive: true,
    });
    const resolved = await factory.resolve('biller-electro-uuid');
    expect(resolved).toBe(electroAdapter);

    // Inactive parent biller rejects by default, but succeeds with allowInactive: true
    const inactiveRecord = {
      ...makeRecord({
        billerId: 'biller-disabled',
        adapterType: 'REST_JSON',
        isActive: false,
      }),
      billerCode: 'OTHER',
      billerName: 'OtherRestCo',
      billerIsActive: false,
    };
    findByBillerIdWithCode.mockResolvedValueOnce(inactiveRecord);
    await expect(factory.resolve('biller-disabled')).rejects.toThrow(
      BillerAdapterInactiveError,
    );

    findByBillerIdWithCode.mockResolvedValueOnce(inactiveRecord);
    const allowed = await factory.resolve('biller-disabled', undefined, {
      allowInactive: true,
    });
    expect(allowed).toBe(genericRestAdapter);
  });

  it('assigns strictly isolated HTTP clients to distinct billers even with the same adapterType', async () => {
    findByBillerId
      .mockResolvedValueOnce(
        makeRecord({
          billerId: 'rest-biller-1',
          adapterType: 'REST_JSON',
          endpointUrl: 'http://biller1.local/v1',
        }),
      )
      .mockResolvedValueOnce(
        makeRecord({
          billerId: 'rest-biller-2',
          adapterType: 'REST_JSON',
          endpointUrl: 'http://biller2.local/v1',
        }),
      );

    const factory = new BillerAdapterFactory(repository, httpClientRegistry, {
      REST_JSON: ({ config, getHttpClient }) =>
        makeFakeAdapter(config.billerId, 'REST_JSON', getHttpClient()),
    });

    const adapter1 = (await factory.resolve('rest-biller-1')) as IBillerAdapter & {
      httpClient: BillerHttpClient;
    };
    const adapter2 = (await factory.resolve('rest-biller-2')) as IBillerAdapter & {
      httpClient: BillerHttpClient;
    };

    expect(adapter1).not.toBe(adapter2);
    expect(adapter1.httpClient).not.toBe(adapter2.httpClient);
    expect(adapter1.httpClient.getAgents().httpAgent).not.toBe(
      adapter2.httpClient.getAgents().httpAgent,
    );
  });

  it('reuses cached adapter for unchanged config and invalidates/destroys old HTTP client when endpointUrl changes', async () => {
    const v1Record = makeRecord({
      billerId: 'electroco',
      adapterType: 'REST_JSON',
      endpointUrl: 'http://electroco.local/v1',
    });
    const v2Record = makeRecord({
      billerId: 'electroco',
      adapterType: 'REST_JSON',
      endpointUrl: 'http://electroco.local/v2',
    });

    findByBillerId
      .mockResolvedValueOnce(v1Record)
      .mockResolvedValueOnce(v1Record)
      .mockResolvedValueOnce(v2Record);

    const factory = new BillerAdapterFactory(repository, httpClientRegistry, {
      REST_JSON: ({ config, getHttpClient }) =>
        makeFakeAdapter(config.billerId, 'REST_JSON', getHttpClient()),
    });

    const first = (await factory.resolve('electroco')) as IBillerAdapter & {
      httpClient: BillerHttpClient;
    };
    const second = (await factory.resolve('electroco')) as IBillerAdapter & {
      httpClient: BillerHttpClient;
    };
    expect(second).toBe(first);

    const destroySpy = vi.spyOn(first.httpClient, 'destroy');

    const upgraded = (await factory.resolve('electroco')) as IBillerAdapter & {
      httpClient: BillerHttpClient;
    };
    expect(upgraded).not.toBe(first);
    expect(upgraded.httpClient).not.toBe(first.httpClient);
    expect(upgraded.httpClient.baseUrl).toBe('http://electroco.local/v2');
    expect(destroySpy).toHaveBeenCalledTimes(1);
  });

  it('compiles cleanly via NestJS DI in standalone BillerIntegrationModule', async () => {
    const mockDb = {} as unknown as DrizzleDb;

    const moduleRef = await Test.createTestingModule({
      imports: [BillerIntegrationModule],
    })
      .useMocker((token) => {
        if (token === getDrizzleToken()) {
          return mockDb;
        }
        return undefined;
      })
      .compile();

    expect(moduleRef.get(BillerAdapterRepository)).toBeDefined();
    expect(moduleRef.get(BillerHttpClientRegistry)).toBeDefined();
    expect(moduleRef.get(BillerAdapterFactory)).toBeDefined();

    await moduleRef.close();
  });
});
