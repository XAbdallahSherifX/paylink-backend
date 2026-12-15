import { AUDIT_REDACTED_PLACEHOLDER } from '../constants/audit.constants.js';
import {
  isSensitiveAuditKey,
  isValidLuhn,
  redactAuditSnapshot,
  redactAuditString,
  redactAuditValue,
} from '../utils/audit-redactor.util.js';

function makeFakeJwt(headerObj: Record<string, unknown>, payloadObj: Record<string, unknown>): string {
  const encode = (obj: Record<string, unknown>) =>
    Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
  return `${encode(headerObj)}.${encode(payloadObj)}.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c`;
}

describe('Audit Sensitive Data Redactor Utility', () => {
  describe('isValidLuhn', () => {
    it('accepts Luhn-valid Visa, Mastercard, Amex, Discover, and Meeza PANs', () => {
      expect(isValidLuhn('4111111111111111')).toBe(true); // Visa
      expect(isValidLuhn('4532015112830366')).toBe(true); // Visa
      expect(isValidLuhn('5500005555555559')).toBe(true); // Mastercard
      expect(isValidLuhn('2221000000000009')).toBe(true); // Mastercard 2-series
      expect(isValidLuhn('378282246310005')).toBe(true); // Amex 15-digit
      expect(isValidLuhn('6011111111111117')).toBe(true); // Discover
      expect(isValidLuhn('5078031234567890')).toBe(true); // Meeza
    });

    it('rejects invalid check digits, short/empty strings, and non-digits', () => {
      expect(isValidLuhn('4111111111111112')).toBe(false);
      expect(isValidLuhn('5078031234567891')).toBe(false);
      expect(isValidLuhn('')).toBe(false);
      expect(isValidLuhn('4111-1111-1111-1111')).toBe(false);
      expect(isValidLuhn('411111111111111a')).toBe(false);
    });
  });

  describe('isSensitiveAuditKey', () => {
    it('flags passwords, password hashes, raw card/CVV keys, JWT/auth tokens, and API/HMAC secrets', () => {
      const sensitiveKeys = [
        // Passwords & hashes
        'password',
        'userPassword',
        'new_password',
        'passwd',
        'passphrase',
        'pwd',
        'passwordHash',
        'password_hash',
        'hashedPassword',
        'passwordDigest',
        'passwordSalt',
        // Card PANs & verification secrets
        'cardNumber',
        'card_number',
        'rawCardNumber',
        'simulatedCardNumber',
        'cardNo',
        'cardNum',
        'pan',
        'cardPan',
        'primaryAccountNumber',
        'cvv',
        'cvv2',
        'cvc',
        'cvc2',
        'csc',
        'securityCode',
        'cardSecurityCode',
        'cardPin',
        'track1',
        'track2',
        'trackData',
        // JWTs & auth tokens
        'jwt',
        'jwtToken',
        'accessToken',
        'refreshToken',
        'idToken',
        'authToken',
        'bearerToken',
        'sessionToken',
        'csrfToken',
        'xsrfToken',
        'resetToken',
        'verificationToken',
        'oauthToken',
        'apiToken',
        'secretToken',
        'token',
        'authorization',
        'Authorization',
        'x-auth-token',
        'bearer',
        'cookie',
        'set-cookie',
        'setCookie',
        // API keys & HMAC / signing secrets
        'apiKey',
        'api_key',
        'x-api-key',
        'billerApiKey',
        'hmacSecret',
        'hmac_secret',
        'hmacKey',
        'hmac',
        'hmacSignature',
        'x-topupnet-signature',
        'x-electroco-signature',
        'x-webhook-signature',
        'x-signature',
        'callbackSignature',
        'webhookSignature',
        'secret',
        'JWT_SECRET',
        'ELECTROCO_SIGNING_SECRET',
        'TOPUPNET_CALLBACK_SECRET',
        'signingSecret',
        'sharedSecret',
        'clientSecret',
        'apiSecret',
        'callbackSecret',
        'webhookSecret',
        'privateKey',
        'secretKey',
        'signingKey',
        'encryptionKey',
        'masterKey',
        'accessKey',
        'clientKey',
        'webhookKey',
        'callbackKey',
        'billerKey',
        'credential',
        'credentials',
        // High-liability government / identity PII
        'nationalId',
        'national_id',
        'egyptianNationalId',
        'ssn',
        'socialSecurityNumber',
        'social_security_number',
        'passportNumber',
        'passport_no',
        'taxId',
        'tax_id',
        'passcode',
        'pin',
      ];

      for (const key of sensitiveKeys) {
        expect({ key, sensitive: isSensitiveAuditKey(key) }).toEqual({
          key,
          sensitive: true,
        });
      }
    });

    it('flags card-context keys when parentIsCardContext is true', () => {
      for (const key of ['number', 'no', 'num', 'pin', 'code', 'cvv', 'cvc', 'pan']) {
        expect(isSensitiveAuditKey(key, { parentIsCardContext: true })).toBe(true);
      }
      expect(isSensitiveAuditKey('last4', { parentIsCardContext: true })).toBe(false);
      expect(isSensitiveAuditKey('brand', { parentIsCardContext: true })).toBe(false);
      expect(isSensitiveAuditKey('number', { parentIsCardContext: false })).toBe(false);
    });

    it('does not false-positive on legitimate PayLink domain keys', () => {
      const safeKeys = [
        'idempotencyKey',
        'configKey',
        'settingKey',
        'requestPayloadHash',
        'cardLast4',
        'last4',
        'cardBrand',
        'cardType',
        'cardNetwork',
        'maskedCardNumber',
        'phoneNumber',
        'customerIdentifier',
        'paymentReference',
        'billerTransactionId',
        'x-electroco-timestamp',
        'billAmount',
        'availableBalance',
        'tokenType',
        'tokenCount',
        'isPinned',
      ];

      for (const key of safeKeys) {
        expect(isSensitiveAuditKey(key)).toBe(false);
      }
    });
  });

  describe('redactAuditString', () => {
    it('redacts Argon2, bcrypt, scrypt, PBKDF2, and crypt password hashes', () => {
      const argon2id =
        '$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHR2YWx1ZQ$RdescudvJCsgt3ub+b+dWRWJTmaaJObG';
      const bcrypt =
        '$2b$12$R9h/cIPz0gi.URNNX3kh2OPST9/PgBkqquzi.Ss7KIUgO2t0jWMUW';
      const scrypt = '$scrypt$ln=14,r=8,p=1$c2FsdA$aGFzaA';
      const pbkdf2 = '$pbkdf2-sha256$29000$c2FsdA$aGFzaA';

      expect(redactAuditString(argon2id)).toBe(AUDIT_REDACTED_PLACEHOLDER);
      expect(redactAuditString(bcrypt)).toBe(AUDIT_REDACTED_PLACEHOLDER);
      expect(redactAuditString(scrypt)).toBe(AUDIT_REDACTED_PLACEHOLDER);
      expect(redactAuditString(pbkdf2)).toBe(AUDIT_REDACTED_PLACEHOLDER);
      expect(redactAuditString(`Stored hash=${argon2id} for user`)).toBe(
        `Stored hash=${AUDIT_REDACTED_PLACEHOLDER} for user`,
      );
    });

    it('redacts compact JWS/JWE JWTs and Bearer/Basic authorization headers', () => {
      const hs256Jwt = makeFakeJwt(
        { alg: 'HS256', typ: 'JWT' },
        { sub: 'user-1', role: 'Admin' },
      );
      const algNoneJwt = `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from('{"sub":"1"}').toString('base64url')}.`;
      const jweToken = `${Buffer.from('{"alg":"RSA-OAEP","enc":"A256GCM"}').toString('base64url')}.ek.iv.ct.tag`;

      expect(redactAuditString(hs256Jwt)).toBe(AUDIT_REDACTED_PLACEHOLDER);
      expect(redactAuditString(algNoneJwt)).toBe(AUDIT_REDACTED_PLACEHOLDER);
      expect(redactAuditString(jweToken)).toBe(AUDIT_REDACTED_PLACEHOLDER);
      expect(redactAuditString(`Bearer ${hs256Jwt}`)).toBe(
        `Bearer ${AUDIT_REDACTED_PLACEHOLDER}`,
      );
      expect(redactAuditString('Bearer opaque_session_token_123456')).toBe(
        `Bearer ${AUDIT_REDACTED_PLACEHOLDER}`,
      );
      expect(redactAuditString('Basic dXNlcjpzZWNyZXRwYXNz')).toBe(
        `Basic ${AUDIT_REDACTED_PLACEHOLDER}`,
      );
    });

    it('redacts Luhn-valid raw PANs in contiguous, hyphenated, and spaced formats', () => {
      expect(redactAuditString('4111111111111111')).toBe(
        AUDIT_REDACTED_PLACEHOLDER,
      );
      expect(redactAuditString('Card 4532-0151-1283-0366 declined')).toBe(
        `Card ${AUDIT_REDACTED_PLACEHOLDER} declined`,
      );
      expect(redactAuditString('Amex 3782 822463 10005 used')).toBe(
        `Amex ${AUDIT_REDACTED_PLACEHOLDER} used`,
      );
      expect(redactAuditString('Meeza 5078 0312 3456 7890 approved')).toBe(
        `Meeza ${AUDIT_REDACTED_PLACEHOLDER} approved`,
      );
    });

    it('redacts PEM private keys, API key prefixes, URL passwords, and inline secret assignments', () => {
      const pem =
        '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA12345\n-----END RSA PRIVATE KEY-----';
      expect(redactAuditString(pem)).toBe(AUDIT_REDACTED_PLACEHOLDER);

      expect(redactAuditString('Key sk_live_51N9x8abc1234567890xyz')).toBe(
        `Key ${AUDIT_REDACTED_PLACEHOLDER}`,
      );
      expect(redactAuditString('Webhook whsec_abc1234567890xyz')).toBe(
        `Webhook ${AUDIT_REDACTED_PLACEHOLDER}`,
      );
      expect(redactAuditString('AWS AKIAIOSFODNN7EXAMPLE')).toBe(
        `AWS ${AUDIT_REDACTED_PLACEHOLDER}`,
      );
      expect(
        redactAuditString('postgresql://paylink:s3cr3tPass@localhost:5432/paylink'),
      ).toBe(`postgresql://paylink:${AUDIT_REDACTED_PLACEHOLDER}@localhost:5432/paylink`);

      expect(
        redactAuditString('password="MySecretPassword1" hmac_secret=super_hmac_99'),
      ).toBe(
        `password="${AUDIT_REDACTED_PLACEHOLDER}" hmac_secret=${AUDIT_REDACTED_PLACEHOLDER}`,
      );

      expect(redactAuditString('token=opaque_secret_987654')).toBe(
        `token=${AUDIT_REDACTED_PLACEHOLDER}`,
      );
      expect(
        redactAuditString('passphrase="correct horse battery staple"'),
      ).toBe(`passphrase="${AUDIT_REDACTED_PLACEHOLDER}"`);
      expect(redactAuditString('card_number=4000000000000001 cvv=789')).toBe(
        `card_number=${AUDIT_REDACTED_PLACEHOLDER} cvv=${AUDIT_REDACTED_PLACEHOLDER}`,
      );
      expect(
        redactAuditString(
          redactAuditString(
            'token=opaque_secret_987654 passphrase="correct horse battery staple" card_number=4000000000000001 cvv=789',
          ),
        ),
      ).toBe(
        `token=${AUDIT_REDACTED_PLACEHOLDER} passphrase="${AUDIT_REDACTED_PLACEHOLDER}" card_number=${AUDIT_REDACTED_PLACEHOLDER} cvv=${AUDIT_REDACTED_PLACEHOLDER}`,
      );
    });

    it('preserves legitimate PayLink identifiers, amounts, phone numbers, UUIDs, masked PANs, and timestamps', () => {
      const safeValues = [
        '+201001234567',
        '01001234567',
        '350.00',
        '4111111111111111.00',
        '99999999999999999.99',
        '00000000-0000-4000-8000-000000000001',
        '5000-4000-000000000004',
        'PAY-20261216-0001',
        'a'.repeat(64),
        '411111******1111',
        '****-****-****-1111',
        '1765840000000',
      ];

      for (const value of safeValues) {
        expect(redactAuditString(value)).toBe(value);
      }
    });

    it('is strictly idempotent on repeated calls', () => {
      const jwt = makeFakeJwt({ alg: 'HS256', typ: 'JWT' }, { sub: 'u-1' });
      const raw = `Auth Bearer ${jwt}; card 4111-1111-1111-1111; password=secret123; ref PAY-20261216-0001`;
      const once = redactAuditString(raw);
      const twice = redactAuditString(once);
      expect(twice).toBe(once);
    });
  });

  describe('redactAuditSnapshot & redactAuditValue', () => {
    it('strips sensitive keys recursively across nested objects and arrays while keeping safe PayLink fields', () => {
      const jwt = makeFakeJwt({ alg: 'HS256', typ: 'JWT' }, { sub: 'u-1' });
      const input = {
        userId: '00000000-0000-4000-8000-000000000001',
        fullName: 'Sara Ahmed',
        phoneNumber: '+201001234567',
        passwordHash: '$argon2id$v=19$m=65536,t=3,p=4$salt$hash',
        cardLast4: '1111',
        card: {
          number: '4111111111111111',
          cvv: '123',
          last4: '1111',
          brand: 'Visa',
        },
        headers: {
          authorization: `Bearer ${jwt}`,
          'x-topupnet-signature': 'sha256=deadbeef',
          'x-electroco-signature': 'abcdef0123456789',
          'x-electroco-timestamp': '1765840000',
        },
        attempts: [
          {
            attemptNumber: 1,
            requestPayloadHash: 'f'.repeat(64),
            apiKey: 'sk_live_secret_1234567890',
            note: 'PAN 4532015112830366 failed',
          },
        ],
        idempotencyKey: 'idem-abc-123',
        configKey: 'fee.electricity.fixed',
        availableBalance: '647.50',
      };

      const snapshotCopy = structuredClone(input);
      const redacted = redactAuditSnapshot(input);

      // Original input is never mutated
      expect(input).toEqual(snapshotCopy);

      expect(redacted).toEqual({
        userId: '00000000-0000-4000-8000-000000000001',
        fullName: 'Sara Ahmed',
        phoneNumber: '+201001234567',
        cardLast4: '1111',
        card: {
          last4: '1111',
          brand: 'Visa',
        },
        headers: {
          'x-electroco-timestamp': '1765840000',
        },
        attempts: [
          {
            attemptNumber: 1,
            requestPayloadHash: 'f'.repeat(64),
            note: `PAN ${AUDIT_REDACTED_PLACEHOLDER} failed`,
          },
        ],
        idempotencyKey: 'idem-abc-123',
        configKey: 'fee.electricity.fixed',
        availableBalance: '647.50',
      });
    });

    it('strips primitive creditCard/debitCard values while keeping cardLast4 and cardBrand', () => {
      const redacted = redactAuditSnapshot({
        creditCard: '4111111111111111',
        debitCard: 5500005555555559,
        cardLast4: '5559',
        cardBrand: 'Mastercard',
      });

      expect(redacted).toEqual({
        cardLast4: '5559',
        cardBrand: 'Mastercard',
      });
    });

    it('redacts numeric Luhn-valid PANs under innocent keys and inside arrays while preserving safe numbers', () => {
      const redacted = redactAuditValue({
        rawDigits: 4111111111111111,
        arrayDigits: [100, 5500005555555559, 1765840000000],
        safeCount: 42,
      });

      expect(redacted).toEqual({
        rawDigits: AUDIT_REDACTED_PLACEHOLDER,
        arrayDigits: [100, AUDIT_REDACTED_PLACEHOLDER, 1765840000000],
        safeCount: 42,
      });
    });

    it('strips high-liability PII keys while preserving safe PayLink user and payment identifiers', () => {
      const redacted = redactAuditSnapshot({
        userId: '00000000-0000-4000-8000-000000000001',
        fullName: 'Sara Ahmed',
        phoneNumber: '+201001234567',
        email: 'sara@example.com',
        customerIdentifier: 'MTR-1001',
        nationalId: '29901011234567',
        egyptianNationalId: '29901011234567',
        ssn: '123-45-6789',
        socialSecurityNumber: '123-45-6789',
        passportNumber: 'A12345678',
        taxId: '987-654-321',
        nested: {
          national_id: '29901011234567',
          passport_no: 'P99887766',
          tax_id: '111-222-333',
          verificationLevel: 'Verified',
        },
        idempotencyKey: 'idem-kyc-01',
        requestPayloadHash: 'c'.repeat(64),
        cardLast4: '1111',
      });

      expect(redacted).toEqual({
        userId: '00000000-0000-4000-8000-000000000001',
        fullName: 'Sara Ahmed',
        phoneNumber: '+201001234567',
        email: 'sara@example.com',
        customerIdentifier: 'MTR-1001',
        nested: {
          verificationLevel: 'Verified',
        },
        idempotencyKey: 'idem-kyc-01',
        requestPayloadHash: 'c'.repeat(64),
        cardLast4: '1111',
      });
    });

    it('preserves own __proto__ key as a plain data property and is idempotent', () => {
      const obj: Record<string, string> = {};
      Object.defineProperty(obj, '__proto__', {
        value: '4111111111111111',
        enumerable: true,
        configurable: true,
        writable: true,
      });

      const once = redactAuditSnapshot(obj);
      const twice = redactAuditSnapshot(once);

      expect(Object.getPrototypeOf(once)).toBe(Object.prototype);
      expect(Object.getOwnPropertyDescriptor(once, '__proto__')?.value).toBe(
        AUDIT_REDACTED_PLACEHOLDER,
      );
      expect(twice).toEqual(once);
    });
  });
});
