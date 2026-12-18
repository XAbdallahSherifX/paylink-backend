const PG_UNIQUE_VIOLATION_CODE = '23505';
const PG_EXCLUSION_VIOLATION_CODE = '23P01';
const MAX_ERROR_CAUSE_DEPTH = 6;

function hasPgErrorCode(error: unknown, targetCode: string): boolean {
  const visited = new Set<unknown>();
  let current: unknown = error;
  let depth = 0;

  while (
    current !== null &&
    typeof current === 'object' &&
    !visited.has(current) &&
    depth < MAX_ERROR_CAUSE_DEPTH
  ) {
    visited.add(current);
    const candidate = current as { code?: unknown; cause?: unknown };
    if (candidate.code === targetCode) {
      return true;
    }
    current = candidate.cause;
    depth += 1;
  }

  return false;
}

export function isPgUniqueViolationError(error: unknown): boolean {
  return hasPgErrorCode(error, PG_UNIQUE_VIOLATION_CODE);
}

export function isPgExclusionViolationError(error: unknown): boolean {
  return hasPgErrorCode(error, PG_EXCLUSION_VIOLATION_CODE);
}
