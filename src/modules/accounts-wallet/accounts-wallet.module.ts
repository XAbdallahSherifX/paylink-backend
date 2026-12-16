import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { UsersController } from './controllers/users.controller.js';
import { WalletsController } from './controllers/wallets.controller.js';
import { LedgerEntryRepository } from './repositories/ledger-entry.repository.js';
import { PlatformLedgerRepository } from './repositories/platform-ledger.repository.js';
import { UserRepository } from './repositories/user.repository.js';
import { WalletTopUpRepository } from './repositories/wallet-topup.repository.js';
import { WalletRepository } from './repositories/wallet.repository.js';
import { SimulatedCardProcessor } from './services/simulated-card-processor.service.js';
import { UsersService } from './services/users.service.js';
import { WalletsService } from './services/wallets.service.js';
import { AccountLimitsService } from './utils/account-limits.util.js';

@Module({
  imports: [AuditModule],
  controllers: [UsersController, WalletsController],
  providers: [
    UserRepository,
    WalletRepository,
    LedgerEntryRepository,
    WalletTopUpRepository,
    PlatformLedgerRepository,
    AccountLimitsService,
    SimulatedCardProcessor,
    UsersService,
    WalletsService,
  ],
  exports: [
    UserRepository,
    WalletRepository,
    LedgerEntryRepository,
    WalletTopUpRepository,
    PlatformLedgerRepository,
    AccountLimitsService,
    SimulatedCardProcessor,
    UsersService,
    WalletsService,
  ],
})
export class AccountsWalletModule {}
