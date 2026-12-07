import { Module } from '@nestjs/common';
import { LedgerEntryRepository } from './repositories/ledger-entry.repository.js';
import { UserRepository } from './repositories/user.repository.js';
import { WalletTopUpRepository } from './repositories/wallet-topup.repository.js';
import { WalletRepository } from './repositories/wallet.repository.js';

@Module({
  providers: [
    UserRepository,
    WalletRepository,
    LedgerEntryRepository,
    WalletTopUpRepository,
  ],
  exports: [
    UserRepository,
    WalletRepository,
    LedgerEntryRepository,
    WalletTopUpRepository,
  ],
})
export class AccountsWalletModule {}
