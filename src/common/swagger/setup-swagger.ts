import type { INestApplication } from '@nestjs/common';
import {
  DocumentBuilder,
  SwaggerModule,
  type OpenAPIObject,
  type StandardSchemaConversionResult,
} from '@nestjs/swagger';
import { z } from 'zod';

export const SWAGGER_DOCS_PATH = 'api/docs' as const;
export const SWAGGER_JSON_PATH = 'api/docs-json' as const;
export const SWAGGER_YAML_PATH = 'api/docs-yaml' as const;
export const SWAGGER_BEARER_AUTH_NAME = 'bearer' as const;
export const SWAGGER_TOPUPNET_HMAC_AUTH_NAME = 'topUpNetHmac' as const;

function convertZodStandardSchema(
  schema: unknown,
  options: { readonly schemaType: 'input' | 'output' },
): StandardSchemaConversionResult | undefined {
  if (!(schema instanceof z.ZodType)) {
    return undefined;
  }

  try {
    const jsonSchema = z.toJSONSchema(schema, {
      target: 'openapi-3.0',
      unrepresentable: 'any',
      io: options.schemaType,
    }) as Record<string, unknown>;

    const rawDefs =
      (jsonSchema.$defs as Record<string, unknown> | undefined) ??
      (jsonSchema.definitions as Record<string, unknown> | undefined);

    return {
      schema: jsonSchema,
      ...(rawDefs ? { components: rawDefs } : {}),
    };
  } catch {
    return undefined;
  }
}

export function createPayLinkOpenApiDocument(
  app: INestApplication,
): OpenAPIObject {
  const config = new DocumentBuilder()
    .setTitle('PayLink Backend API')
    .setDescription(
      [
        'Egyptian EGP digital wallet and utility bill-payment platform.',
        '',
        '- **Currency & Precision:** EGP (`DECIMAL(19,2)`, `ROUND_HALF_UP`).',
        '- **Ledger Integrity:** Wallet balances derived strictly from append-only immutable ledger entries.',
        '- **Resiliency:** Mandatory per-payment idempotency keys, 10s per-biller timeout isolation, Unknown payment 1/5/15m ReQuery recovery, Kafka notification fan-out, FR-27 refund workflows, and nightly CSV/JSON settlement reconciliation.',
      ].join('\n'),
    )
    .setVersion('1.0.0')
    .addBearerAuth(
      {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
        description: 'JWT Access Token obtained from POST /auth/login',
      },
      SWAGGER_BEARER_AUTH_NAME,
    )
    .addApiKey(
      {
        type: 'apiKey',
        in: 'header',
        name: 'X-PayLink-Signature',
        description:
          'HMAC-SHA256 signature computed over the exact raw TopUpNet callback HTTP request body',
      },
      SWAGGER_TOPUPNET_HMAC_AUTH_NAME,
    )
    .addTag('System', 'Root and PostgreSQL health check endpoints')
    .addTag('Auth', 'JWT authentication and actor profile endpoints')
    .addTag('Users', 'Account registration, verification tier upgrades, and Support account blocking')
    .addTag('Wallets', 'EGP wallet balances, unified ledger transaction history, and top-ups')
    .addTag('Biller Catalog', 'Active Customer/Agent catalog and Admin biller/service management')
    .addTag('Fees & Promotions', 'Admin fee rules (FIXED/PERCENTAGE/TIERED) and zero-fee promotions')
    .addTag('Payments', 'Live bill inquiry, idempotent payment execution, and FR-27 refund requests')
    .addTag('Support', 'Support payment investigation and FR-27 refund request approvals')
    .addTag('Admin Reports', 'Administrative daily EGP totals reporting')
    .addTag('Biller Callbacks', 'Authenticated asynchronous biller webhook callbacks')
    .addTag('Reconciliation', 'Support settlement file upload, daily reports, and discrepancy views')
    .build();

  return SwaggerModule.createDocument(app, config, {
    standardSchemaConverter: convertZodStandardSchema,
  });
}

export function setupSwagger(app: INestApplication): void {
  const documentFactory = () => createPayLinkOpenApiDocument(app);

  SwaggerModule.setup(SWAGGER_DOCS_PATH, app, documentFactory, {
    jsonDocumentUrl: SWAGGER_JSON_PATH,
    yamlDocumentUrl: SWAGGER_YAML_PATH,
    customSiteTitle: 'PayLink API — OpenAPI Documentation',
    swaggerOptions: {
      persistAuthorization: true,
      displayRequestDuration: true,
      docExpansion: 'list',
      filter: true,
      tagsSorter: 'alpha',
      operationsSorter: 'method',
    },
  });
}
