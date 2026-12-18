import { BadRequestException } from '@nestjs/common';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function extractPrimaryFieldDescriptor(
  schema: Record<string, unknown>,
): unknown {
  if (isPlainRecord(schema.properties)) {
    const propertyEntries = Object.entries(schema.properties);
    if (propertyEntries.length === 1) {
      return propertyEntries[0][1];
    }
    return undefined;
  }

  const entries = Object.entries(schema);
  if (entries.length === 1) {
    return entries[0][1];
  }
  return undefined;
}

/**
 * Validates `customerIdentifier` against a biller service's JSON `requiredFieldsSchema`
 * before executing live inquiries or placing wallet holds.
 */
export function validateCustomerIdentifierAgainstSchema(
  requiredFieldsSchema: Record<string, unknown>,
  customerIdentifier: string,
): void {
  if (
    !isPlainRecord(requiredFieldsSchema) ||
    Object.keys(requiredFieldsSchema).length === 0
  ) {
    throw new BadRequestException(
      'Service required input fields are not configured',
    );
  }

  const descriptor = extractPrimaryFieldDescriptor(requiredFieldsSchema);
  if (descriptor === undefined) {
    return;
  }

  const expectedType =
    typeof descriptor === 'string'
      ? descriptor.trim().toLowerCase()
      : isPlainRecord(descriptor) && typeof descriptor.type === 'string'
        ? descriptor.type.trim().toLowerCase()
        : undefined;

  if (expectedType === 'integer' && !/^\d+$/.test(customerIdentifier)) {
    throw new BadRequestException(
      'Customer identifier must be a numeric integer for this service',
    );
  }

  if (expectedType === 'number' && !/^\d+(\.\d+)?$/.test(customerIdentifier)) {
    throw new BadRequestException(
      'Customer identifier must be numeric for this service',
    );
  }

  if (!isPlainRecord(descriptor)) {
    return;
  }

  if (
    typeof descriptor.minLength === 'number' &&
    Number.isInteger(descriptor.minLength) &&
    descriptor.minLength > 0 &&
    customerIdentifier.length < descriptor.minLength
  ) {
    throw new BadRequestException(
      `Customer identifier must be at least ${descriptor.minLength} characters for this service`,
    );
  }

  if (
    typeof descriptor.maxLength === 'number' &&
    Number.isInteger(descriptor.maxLength) &&
    descriptor.maxLength > 0 &&
    customerIdentifier.length > descriptor.maxLength
  ) {
    throw new BadRequestException(
      `Customer identifier must not exceed ${descriptor.maxLength} characters for this service`,
    );
  }

  if (
    typeof descriptor.pattern === 'string' &&
    descriptor.pattern.trim().length > 0
  ) {
    let regex: RegExp;
    try {
      regex = new RegExp(descriptor.pattern);
    } catch {
      throw new BadRequestException(
        'Service required input format configuration is invalid',
      );
    }

    if (!regex.test(customerIdentifier)) {
      throw new BadRequestException(
        'Customer identifier does not match the required format for this service',
      );
    }
  }
}
