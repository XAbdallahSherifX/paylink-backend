import { forwardRef, Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { BillerCatalogModule } from '../biller-catalog/biller-catalog.module.js';
import { PaymentProcessingModule } from '../payment-processing/payment-processing.module.js';
import { PaymentsService } from '../payment-processing/services/payments.service.js';
import { AquaCoAdapter } from './adapters/aquaco/aquaco.adapter.js';
import { ElectroCoAdapter } from './adapters/electroco/electroco.adapter.js';
import {
  ELECTROCO_CONFIG,
  loadElectroCoConfig,
  type ElectroCoConfig,
} from './adapters/electroco/electroco.config.js';
import { NetCoBatchService } from './adapters/netco/netco-batch.service.js';
import { NetCoAdapter } from './adapters/netco/netco.adapter.js';
import {
  NETCO_CONFIG,
  loadNetCoConfig,
} from './adapters/netco/netco.config.js';
import {
  InMemoryNetCoBatchStore,
  NETCO_BATCH_STORE,
} from './adapters/netco/netco.store.js';
import { TopUpNetAdapter } from './adapters/topupnet/topupnet.adapter.js';
import {
  TOPUPNET_CONFIG,
  loadTopUpNetConfig,
  type TopUpNetConfig,
} from './adapters/topupnet/topupnet.config.js';
import {
  REQUERY_CLOCK,
  REQUERY_SCHEDULE_CONFIG,
  loadRequeryScheduleConfig,
} from './commands/requery-payment.config.js';
import { RequeryPaymentCommand } from './commands/requery-payment.command.js';
import {
  BILLER_ADAPTER_CREATORS,
  BILLER_CODE_ADAPTER_CREATORS,
  BILLER_TIMEOUT_MS,
} from './constants/biller-integration.constants.js';
import { BillerCallbacksController } from './controllers/biller-callbacks.controller.js';
import { BillerAdapterFactory } from './factory/biller-adapter.factory.js';
import { TopUpNetHmacGuard } from './guards/topupnet-hmac.guard.js';
import { BillerHttpClientRegistry } from './http/biller-http-client.registry.js';
import { loadBillerTimeoutMs } from './http/biller-http.config.js';
import type {
  BillerAdapterCreator,
  BillerAdapterCreatorMap,
  BillerCodeAdapterCreatorMap,
} from './interfaces/biller-adapter.interface.js';
import { PAYMENT_FINALIZATION_PORT } from './interfaces/payment-finalization.port.js';
import { BillerAdapterRepository } from './repositories/biller-adapter.repository.js';
import { BillerCallbacksService } from './services/biller-callbacks.service.js';

function createElectroCoAdapterCreator(
  config: ElectroCoConfig,
): BillerAdapterCreator {
  return ({ config: adapterMeta, getHttpClient }) =>
    new ElectroCoAdapter({
      billerId: adapterMeta.billerId,
      httpClient: getHttpClient(),
      config,
    });
}

const createAquaCoAdapter: BillerAdapterCreator = ({
  config: adapterMeta,
  getHttpClient,
}) =>
  new AquaCoAdapter({
    billerId: adapterMeta.billerId,
    httpClient: getHttpClient(),
  });

function createTopUpNetAdapterCreator(
  config: TopUpNetConfig,
): BillerAdapterCreator {
  return ({ config: adapterMeta, getHttpClient }) =>
    new TopUpNetAdapter({
      billerId: adapterMeta.billerId,
      httpClient: getHttpClient(),
      config,
    });
}

function createNetCoAdapterCreator(
  batchService: NetCoBatchService,
): BillerAdapterCreator {
  return ({ config: adapterMeta }) =>
    new NetCoAdapter({
      billerId: adapterMeta.billerId,
      batchService,
    });
}

@Module({
  imports: [
    AuditModule,
    BillerCatalogModule,
    forwardRef(() => PaymentProcessingModule),
  ],
  controllers: [BillerCallbacksController],
  providers: [
    BillerAdapterRepository,
    {
      provide: BILLER_TIMEOUT_MS,
      useFactory: () => loadBillerTimeoutMs(),
    },
    BillerHttpClientRegistry,
    {
      provide: ELECTROCO_CONFIG,
      useFactory: () => loadElectroCoConfig(),
    },
    {
      provide: TOPUPNET_CONFIG,
      useFactory: () => loadTopUpNetConfig(),
    },
    {
      provide: NETCO_CONFIG,
      useFactory: () => loadNetCoConfig(),
    },
    {
      provide: NETCO_BATCH_STORE,
      useClass: InMemoryNetCoBatchStore,
    },
    NetCoBatchService,
    {
      provide: BILLER_ADAPTER_CREATORS,
      inject: [ELECTROCO_CONFIG, TOPUPNET_CONFIG, NetCoBatchService],
      useFactory: (
        electroCoConfig: ElectroCoConfig,
        topUpNetConfig: TopUpNetConfig,
        netCoBatchService: NetCoBatchService,
      ): BillerAdapterCreatorMap => ({
        REST_JSON: createElectroCoAdapterCreator(electroCoConfig),
        SOAP_XML: createAquaCoAdapter,
        ASYNC_REST: createTopUpNetAdapterCreator(topUpNetConfig),
        BATCH_CSV: createNetCoAdapterCreator(netCoBatchService),
      }),
    },
    {
      provide: BILLER_CODE_ADAPTER_CREATORS,
      inject: [ELECTROCO_CONFIG, TOPUPNET_CONFIG, NetCoBatchService],
      useFactory: (
        electroCoConfig: ElectroCoConfig,
        topUpNetConfig: TopUpNetConfig,
        netCoBatchService: NetCoBatchService,
      ): BillerCodeAdapterCreatorMap => ({
        ElectroCo: createElectroCoAdapterCreator(electroCoConfig),
        AquaCo: createAquaCoAdapter,
        TopUpNet: createTopUpNetAdapterCreator(topUpNetConfig),
        NetCo: createNetCoAdapterCreator(netCoBatchService),
      }),
    },
    BillerAdapterFactory,
    {
      provide: PAYMENT_FINALIZATION_PORT,
      useExisting: PaymentsService,
    },
    {
      provide: REQUERY_SCHEDULE_CONFIG,
      useFactory: () => loadRequeryScheduleConfig(),
    },
    {
      provide: REQUERY_CLOCK,
      useValue: () => new Date(),
    },
    TopUpNetHmacGuard,
    BillerCallbacksService,
    RequeryPaymentCommand,
  ],
  exports: [
    BillerAdapterRepository,
    BILLER_TIMEOUT_MS,
    BillerHttpClientRegistry,
    BillerAdapterFactory,
    ELECTROCO_CONFIG,
    TOPUPNET_CONFIG,
    NETCO_CONFIG,
    NETCO_BATCH_STORE,
    NetCoBatchService,
    BillerCallbacksService,
    REQUERY_SCHEDULE_CONFIG,
    REQUERY_CLOCK,
    RequeryPaymentCommand,
  ],
})
export class BillerIntegrationModule {}
