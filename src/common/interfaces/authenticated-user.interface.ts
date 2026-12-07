import type { Role } from '../enums/role.enum.js';

export interface AuthenticatedUser {
  userId: string;
  role: Role;
  email?: string;
  phoneNumber?: string;
}

declare module '@nestjs/authentication' {
  interface AuthenticationTypes {
    user: AuthenticatedUser;
    refreshTokens: false;
  }
}
