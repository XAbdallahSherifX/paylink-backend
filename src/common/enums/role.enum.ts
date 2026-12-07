export enum Role {
  Customer = 'Customer',
  Agent = 'Agent',
  Support = 'Support',
  Admin = 'Admin',
}

const VALID_ROLES = new Set<string>(Object.values(Role));


export function isRole(value: unknown): value is Role {
  return typeof value === 'string' && VALID_ROLES.has(value);
}
