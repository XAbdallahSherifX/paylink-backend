import { z } from 'zod';

export const EGYPTIAN_MOBILE_E164_REGEX = /^\+201[0125]\d{8}$/;
export const MAX_LOGIN_EMAIL_LENGTH = 255;
export const MAX_LOGIN_PASSWORD_LENGTH = 1024;

export function isEgyptianMobileIdentifier(value: string): boolean {
  return EGYPTIAN_MOBILE_E164_REGEX.test(value);
}

export const egyptianMobileSchema = z
  .string({ error: 'Phone number must be a string' })
  .trim()
  .regex(
    EGYPTIAN_MOBILE_E164_REGEX,
    'Phone number must be a valid E.164 Egyptian mobile number (+201[0125]XXXXXXXX)',
  );

export const emailIdentifierSchema = z
  .string({ error: 'Email must be a string' })
  .trim()
  .max(
    MAX_LOGIN_EMAIL_LENGTH,
    `Email must not exceed ${MAX_LOGIN_EMAIL_LENGTH} characters`,
  )
  .toLowerCase()
  .pipe(z.email('Email must be a valid email address'));

export const loginIdentifierSchema = z
  .string({ error: 'Identifier must be a string' })
  .trim()
  .superRefine((value, ctx) => {
    if (value.length === 0) {
      ctx.addIssue({
        code: 'custom',
        message: 'Identifier must not be empty',
      });
      return;
    }

    if (
      !isEgyptianMobileIdentifier(value) &&
      !emailIdentifierSchema.safeParse(value).success
    ) {
      ctx.addIssue({
        code: 'custom',
        message:
          'Identifier must be a valid email address or E.164 Egyptian mobile number (+201[0125]XXXXXXXX)',
      });
    }
  })
  .transform((value) =>
    isEgyptianMobileIdentifier(value) ? value : value.toLowerCase(),
  );

export const loginPasswordSchema = z
  .string({ error: 'Password must be a string' })
  .max(
    MAX_LOGIN_PASSWORD_LENGTH,
    `Password must not exceed ${MAX_LOGIN_PASSWORD_LENGTH} characters`,
  )
  .refine((value) => value.trim().length > 0, 'Password must not be empty');

export const loginDtoSchema = z.strictObject({
  identifier: loginIdentifierSchema,
  password: loginPasswordSchema,
});

export type LoginDtoInput = z.input<typeof loginDtoSchema>;
export type LoginDto = z.output<typeof loginDtoSchema>;
