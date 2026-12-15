import {
  BadRequestException,
  StandardSchemaValidationPipe,
} from '@nestjs/common';
import {
  EGYPTIAN_MOBILE_E164_REGEX,
  MAX_LOGIN_EMAIL_LENGTH,
  MAX_LOGIN_PASSWORD_LENGTH,
  egyptianMobileSchema,
  emailIdentifierSchema,
  isEgyptianMobileIdentifier,
  loginDtoSchema,
  loginIdentifierSchema,
  loginPasswordSchema,
  type LoginDto,
  type LoginDtoInput,
} from '../dto/login.dto.js';

describe('LoginDto Zod Schema', () => {
  describe('Email identifier validation (case-insensitive)', () => {
    it.each([
      ['user@example.com', 'user@example.com'],
      ['USER@EXAMPLE.COM', 'user@example.com'],
      ['User.Name+Tag@Sub.Example.COM', 'user.name+tag@sub.example.com'],
      ['  Mixed.Case-User_1@PayLink.eg  ', 'mixed.case-user_1@paylink.eg'],
      ['\tcustomer@domain.co.uk\n', 'customer@domain.co.uk'],
    ])(
      'accepts valid email %j and normalizes it to %j',
      (rawIdentifier, expectedIdentifier) => {
        const result = loginDtoSchema.safeParse({
          identifier: rawIdentifier,
          password: 'ValidPassword123!',
        });

        expect(result.success).toBe(true);
        if (result.success) {
          expect(result.data).toEqual({
            identifier: expectedIdentifier,
            password: 'ValidPassword123!',
          });
        }
      },
    );

    it('accepts email at exact MAX_LOGIN_EMAIL_LENGTH boundary and rejects longer emails', () => {
      const domain = '@example.com';
      const maxLocalPart = 'A'.repeat(MAX_LOGIN_EMAIL_LENGTH - domain.length);
      const exactBoundaryEmail = `${maxLocalPart}${domain}`;
      expect(exactBoundaryEmail).toHaveLength(MAX_LOGIN_EMAIL_LENGTH);

      const atLimit = loginDtoSchema.safeParse({
        identifier: exactBoundaryEmail,
        password: 'ValidPassword123!',
      });
      expect(atLimit.success).toBe(true);
      if (atLimit.success) {
        expect(atLimit.data.identifier).toBe(exactBoundaryEmail.toLowerCase());
      }

      const overLimitEmail = `${'a'.repeat(MAX_LOGIN_EMAIL_LENGTH - domain.length + 1)}${domain}`;
      expect(overLimitEmail).toHaveLength(MAX_LOGIN_EMAIL_LENGTH + 1);

      const overLimit = loginDtoSchema.safeParse({
        identifier: overLimitEmail,
        password: 'ValidPassword123!',
      });
      expect(overLimit.success).toBe(false);
    });

    it.each([
      'not-an-email',
      '@example.com',
      'user@',
      'user@@example.com',
      'user@localhost',
      'user name@example.com',
      '',
      '   ',
    ])('rejects invalid email identifier %j', (badEmail) => {
      const result = loginDtoSchema.safeParse({
        identifier: badEmail,
        password: 'ValidPassword123!',
      });

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues[0]?.path).toEqual(['identifier']);
      }
    });
  });

  describe('Egyptian mobile identifier validation (E.164 +201[0125]XXXXXXXX)', () => {
    it.each([
      ['+201001234567', '+201001234567'],
      ['+201112345678', '+201112345678'],
      ['+201223456789', '+201223456789'],
      ['+201554321098', '+201554321098'],
      ['  +201098765432  ', '+201098765432'],
      ['\t+201500000000\n', '+201500000000'],
    ])(
      'accepts valid Egyptian E.164 mobile %j and trims to %j',
      (rawPhone, expectedPhone) => {
        const result = loginDtoSchema.safeParse({
          identifier: rawPhone,
          password: 'ValidPassword123!',
        });

        expect(result.success).toBe(true);
        if (result.success) {
          expect(result.data).toEqual({
            identifier: expectedPhone,
            password: 'ValidPassword123!',
          });
        }
      },
    );

    it.each([
      '01001234567', // local Egyptian format without +20
      '201001234567', // missing leading +
      '00201001234567', // IDD prefix instead of +
      '+2001001234567', // extra leading zero after +20
      '+201301234567', // invalid operator prefix 13
      '+201401234567', // invalid operator prefix 14
      '+201601234567', // invalid operator prefix 16
      '+201701234567', // invalid operator prefix 17
      '+201801234567', // invalid operator prefix 18
      '+201901234567', // invalid operator prefix 19
      '+20223456789', // Egyptian landline
      '+14155552671', // US E.164
      '+966501234567', // Saudi E.164
      '+20100123456', // too short (7 trailing digits)
      '+2010012345678', // too long (9 trailing digits)
      '+20 100 123 4567', // internal spaces
      '+20-100-123-4567', // internal hyphens
      '+20100123456a', // non-digit character
      '+2010٠١٢٣٤٥٦٧', // Arabic-Indic digits
    ])('rejects invalid mobile identifier %j', (badPhone) => {
      const result = loginDtoSchema.safeParse({
        identifier: badPhone,
        password: 'ValidPassword123!',
      });

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues[0]?.path).toEqual(['identifier']);
      }
    });
  });

  describe('Password validation', () => {
    it('accepts non-empty passwords and preserves leading/trailing whitespace verbatim', () => {
      for (const pwd of [
        'a',
        'P@ssw0rd!2026',
        'كلمة_المرور_123',
        'pass with spaces',
        '  Secret 123!  ',
      ]) {
        const result = loginDtoSchema.safeParse({
          identifier: 'user@example.com',
          password: pwd,
        });

        expect(result.success).toBe(true);
        if (result.success) {
          expect(result.data.password).toBe(pwd);
        }
      }
    });

    it('accepts password at exact MAX_LOGIN_PASSWORD_LENGTH and rejects longer passwords', () => {
      const exactPassword = 'x'.repeat(MAX_LOGIN_PASSWORD_LENGTH);
      expect(
        loginDtoSchema.safeParse({
          identifier: '+201001234567',
          password: exactPassword,
        }).success,
      ).toBe(true);

      const tooLongPassword = 'x'.repeat(MAX_LOGIN_PASSWORD_LENGTH + 1);
      const tooLong = loginDtoSchema.safeParse({
        identifier: '+201001234567',
        password: tooLongPassword,
      });
      expect(tooLong.success).toBe(false);
      if (!tooLong.success) {
        expect(tooLong.error.issues[0]?.path).toEqual(['password']);
      }
    });

    it.each(['', '   ', '\t\n', null, undefined, 123456, { raw: 'pw' }])(
      'rejects empty, whitespace-only, or non-string password %j',
      (badPassword) => {
        const result = loginDtoSchema.safeParse({
          identifier: 'user@example.com',
          password: badPassword,
        });

        expect(result.success).toBe(false);
        if (!result.success) {
          expect(result.error.issues[0]?.path).toEqual(['password']);
        }
      },
    );
  });

  describe('Strict object shape and missing/non-string field checks', () => {
    it('rejects missing fields and non-string identifiers', () => {
      expect(
        loginDtoSchema.safeParse({ password: 'Secret123!' }).success,
      ).toBe(false);

      expect(
        loginDtoSchema.safeParse({ identifier: 'user@example.com' }).success,
      ).toBe(false);

      for (const badId of [123, null, undefined, {}, []]) {
        expect(
          loginDtoSchema.safeParse({
            identifier: badId,
            password: 'Secret123!',
          }).success,
        ).toBe(false);
      }
    });

    it('rejects non-object payloads and unknown/extra keys', () => {
      for (const badPayload of [null, undefined, 'str', 42, ['a', 'b']]) {
        expect(loginDtoSchema.safeParse(badPayload).success).toBe(false);
      }

      const withExtraRole = loginDtoSchema.safeParse({
        identifier: 'user@example.com',
        password: 'Secret123!',
        role: 'Admin',
      });
      expect(withExtraRole.success).toBe(false);

      const withExtraEmail = loginDtoSchema.safeParse({
        identifier: '+201001234567',
        password: 'Secret123!',
        email: 'user@example.com',
      });
      expect(withExtraEmail.success).toBe(false);
    });
  });

  describe('Sub-schemas, helper functions, and TypeScript contract', () => {
    it('validates helper and sub-schemas directly', () => {
      expect(EGYPTIAN_MOBILE_E164_REGEX.test('+201001234567')).toBe(true);
      expect(EGYPTIAN_MOBILE_E164_REGEX.test('01001234567')).toBe(false);

      expect(isEgyptianMobileIdentifier('+201201234567')).toBe(true);
      expect(isEgyptianMobileIdentifier('user@example.com')).toBe(false);

      expect(egyptianMobileSchema.parse('  +201112345678  ')).toBe(
        '+201112345678',
      );
      expect(egyptianMobileSchema.safeParse('01112345678').success).toBe(false);

      expect(emailIdentifierSchema.parse('  TEST@Example.COM  ')).toBe(
        'test@example.com',
      );
      expect(emailIdentifierSchema.safeParse('invalid').success).toBe(false);

      expect(loginIdentifierSchema.parse('  ADMIN@PayLink.EG ')).toBe(
        'admin@paylink.eg',
      );
      expect(loginIdentifierSchema.parse(' +201512345678 ')).toBe(
        '+201512345678',
      );
      expect(loginPasswordSchema.parse('  keep-spaces  ')).toBe(
        '  keep-spaces  ',
      );
    });

    it('infers aligned LoginDtoInput and LoginDto types', () => {
      const rawInput: LoginDtoInput = {
        identifier: '  Alice@Example.COM ',
        password: 'SecretPassword123!',
      };
      const parsed: LoginDto = loginDtoSchema.parse(rawInput);

      expect(parsed).toEqual({
        identifier: 'alice@example.com',
        password: 'SecretPassword123!',
      });
    });
  });

  describe('NestJS StandardSchemaValidationPipe integration', () => {
    const pipe = new StandardSchemaValidationPipe();

    it('transforms valid email and mobile bodies via StandardSchemaValidationPipe', async () => {
      const emailBody = await pipe.transform(
        {
          identifier: '  Customer@PayLink.EG  ',
          password: '  MyPass123!  ',
        },
        { type: 'body', metatype: Object, schema: loginDtoSchema },
      );
      expect(emailBody).toEqual({
        identifier: 'customer@paylink.eg',
        password: '  MyPass123!  ',
      });

      const mobileBody = await pipe.transform(
        {
          identifier: ' +201001234567 ',
          password: 'MyPass123!',
        },
        { type: 'body', metatype: Object, schema: loginDtoSchema },
      );
      expect(mobileBody).toEqual({
        identifier: '+201001234567',
        password: 'MyPass123!',
      });
    });

    it('throws BadRequestException (400) with single concise error per invalid field', async () => {
      let caughtError: unknown;
      try {
        await pipe.transform(
          {
            identifier: '01001234567',
            password: '',
          },
          { type: 'body', metatype: Object, schema: loginDtoSchema },
        );
      } catch (error) {
        caughtError = error;
      }

      expect(caughtError).toBeInstanceOf(BadRequestException);
      const badReq = caughtError as BadRequestException;
      expect(badReq.getStatus()).toBe(400);

      const response = badReq.getResponse() as {
        statusCode: number;
        message: string[];
      };
      expect(response.statusCode).toBe(400);
      expect(response.message).toHaveLength(2);
      expect(response.message[0]).toMatch(/^identifier: /);
      expect(response.message[1]).toBe('password: Password must not be empty');
    });
  });
});
