import { Module } from '@nestjs/common';
import { RolePolicy } from './policies/role.policy.js';
import { JwtAuthProvider } from './providers/jwt-auth.provider.js';

@Module({
  providers: [JwtAuthProvider, RolePolicy],
  exports: [JwtAuthProvider, RolePolicy],
})
export class AuthModule {}
