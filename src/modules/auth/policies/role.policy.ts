import { Policy } from '@nestjs/authorization';
import { Role } from '../../../common/enums/role.enum.js';
import type { AuthenticatedUser } from '../../../common/interfaces/authenticated-user.interface.js';

@Policy()
export class RolePolicy {
  authenticated(user: AuthenticatedUser | null): boolean {
    return user !== null;
  }

  customer(user: AuthenticatedUser | null): boolean {
    return user?.role === Role.Customer;
  }

  agent(user: AuthenticatedUser | null): boolean {
    return user?.role === Role.Agent;
  }

  support(user: AuthenticatedUser | null): boolean {
    return user?.role === Role.Support;
  }

  admin(user: AuthenticatedUser | null): boolean {
    return user?.role === Role.Admin;
  }

  customerOrAgent(user: AuthenticatedUser | null): boolean {
    return user?.role === Role.Customer || user?.role === Role.Agent;
  }

  supportOrAdmin(user: AuthenticatedUser | null): boolean {
    return user?.role === Role.Support || user?.role === Role.Admin;
  }

  hasAnyRole(user: AuthenticatedUser | null, roles: readonly Role[]): boolean {
    return user !== null && roles.includes(user.role);
  }
}
