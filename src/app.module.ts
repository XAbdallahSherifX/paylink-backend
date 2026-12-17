import { AuthenticationModule } from '@nestjs/authentication';
import { AuthorizationModule } from '@nestjs/authorization';
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { ScheduleModule } from '@nestjs/schedule';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import { DatabaseModule } from './database/database.module.js';
import { AccountsWalletModule } from './modules/accounts-wallet/accounts-wallet.module.js';
import { AuditModule } from './modules/audit/audit.module.js';
import { AuthModule } from './modules/auth/auth.module.js';
import {
  buildAuthenticationOptions,
  getHttpUser,
} from './modules/auth/config/auth.config.js';
import { BillerCatalogModule } from './modules/biller-catalog/biller-catalog.module.js';
import { BillerIntegrationModule } from './modules/biller-integration/biller-integration.module.js';
import { FeesCommissionsModule } from './modules/fees-commissions/fees-commissions.module.js';
import { FraudChecksModule } from './modules/fraud-checks/fraud-checks.module.js';
import { NotificationsModule } from './modules/notifications/notifications.module.js';
import { PaymentProcessingModule } from './modules/payment-processing/payment-processing.module.js';
import { ReconciliationModule } from './modules/reconciliation/reconciliation.module.js';

@Module({
  imports: [
    ConfigModule.forRoot({ envFilePath: ['.env', '.env.example'], isGlobal: true }),
    DatabaseModule,
    EventEmitterModule.forRoot(),
    ScheduleModule.forRoot(),
    AuthenticationModule.forRootAsync({
      useFactory: buildAuthenticationOptions,
    }),
    AuthorizationModule.forRoot({
      getUser: getHttpUser,
    }),
    AuthModule,
    AccountsWalletModule,
    BillerCatalogModule,
    FeesCommissionsModule,
    FraudChecksModule,
    BillerIntegrationModule,
    PaymentProcessingModule,
    NotificationsModule,
    ReconciliationModule,
    AuditModule,
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
