import { Module } from '@nestjs/common';
import { AccountsWalletModule } from '../accounts-wallet/accounts-wallet.module.js';
import { AuthController } from './auth.controller.js';
import { AuthService } from './auth.service.js';
import { RolePolicy } from './policies/role.policy.js';
import { JwtAuthProvider } from './providers/jwt-auth.provider.js';

@Module({
  imports: [AccountsWalletModule],
  controllers: [AuthController],
  providers: [AuthService, JwtAuthProvider, RolePolicy],
  exports: [AuthService, JwtAuthProvider, RolePolicy],
})
export class AuthModule {}
