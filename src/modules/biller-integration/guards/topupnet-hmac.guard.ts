import {
  Inject,
  Injectable,
  Logger,
  Optional,
  UnauthorizedException,
  type CanActivate,
  type ExecutionContext,
  type OnModuleDestroy,
} from '@nestjs/common';
import type { Request } from 'express';
import {
  AUDIT_ACTION_TYPES,
  AUDIT_ACTOR_ROLES,
  AUDIT_SERVICE,
  AUDIT_TARGET_ENTITIES,
} from '../../audit/constants/audit.constants.js';
import type { IAppendOnlyAuditService } from '../../audit/interfaces/audit-service.interface.js';
import { TopUpNetAdapter } from '../adapters/topupnet/topupnet.adapter.js';
import {
  DEFAULT_TOPUPNET_CONFIG,
  TOPUPNET_CONFIG,
  type TopUpNetConfig,
} from '../adapters/topupnet/topupnet.config.js';
import { BillerConfigurationError } from '../errors/biller-integration.errors.js';
import { BillerAdapterFactory } from '../factory/biller-adapter.factory.js';
import { BillerHttpClient } from '../http/biller-http.client.js';

export interface TopUpNetCallbackHttpRequest extends Request {
  rawBody?: Buffer | string;
  callbackRawBody?: Buffer | string;
}

function extractRawBody(req: TopUpNetCallbackHttpRequest): Buffer | string {
  if (Buffer.isBuffer(req.rawBody) || typeof req.rawBody === 'string') {
    return req.rawBody;
  }
  if (Buffer.isBuffer(req.body) || typeof req.body === 'string') {
    return req.body;
  }
  if (req.body !== undefined && req.body !== null) {
    return JSON.stringify(req.body);
  }
  return '';
}

function hasHeader(
  headers: Record<string, string | string[] | undefined>,
  headerName: string,
): boolean {
  const target = headerName.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== target) {
      continue;
    }
    if (typeof value === 'string') {
      return value.trim().length > 0;
    }
    if (Array.isArray(value)) {
      return value.some((item) => item.trim().length > 0);
    }
  }
  return false;
}

/**
 * Authenticates incoming `POST /callbacks/topupnet` requests BEFORE Zod body
 * validation runs, delegating HMAC-SHA256 verification to
 * `TopUpNetAdapter.verifyCallbackSignature(headers, rawBody)`.
 *
 * Missing or invalid signatures are rejected immediately with `401 Unauthorized`
 * and logged as an immutable security event (`CallbackRejected`).
 */
@Injectable()
export class TopUpNetHmacGuard implements CanActivate, OnModuleDestroy {
  private readonly logger = new Logger(TopUpNetHmacGuard.name);
  private readonly config: TopUpNetConfig;
  private fallbackClient: BillerHttpClient | null = null;
  private fallbackAdapter: TopUpNetAdapter | null = null;

  constructor(
    private readonly billerAdapterFactory: BillerAdapterFactory,
    @Optional()
    @Inject(TOPUPNET_CONFIG)
    config?: TopUpNetConfig,
    @Optional()
    @Inject(AUDIT_SERVICE)
    private readonly auditService?: IAppendOnlyAuditService,
  ) {
    this.config = config ?? DEFAULT_TOPUPNET_CONFIG;
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<TopUpNetCallbackHttpRequest>();
    const headers = req.headers as Record<string, string | string[] | undefined>;
    const rawBody = extractRawBody(req);
    req.callbackRawBody = rawBody;

    const adapter = await this.resolveTopUpNetAdapter();
    const isValid = adapter.verifyCallbackSignature(headers, rawBody);

    if (!isValid) {
      await this.recordRejectedCallbackSecurityEvent(headers, req);
      throw new UnauthorizedException(
        'Invalid or missing TopUpNet callback HMAC signature',
      );
    }

    return true;
  }

  onModuleDestroy(): void {
    this.fallbackClient?.destroy();
    this.fallbackClient = null;
    this.fallbackAdapter = null;
  }

  private async resolveTopUpNetAdapter(): Promise<TopUpNetAdapter> {
    try {
      const resolved = await this.billerAdapterFactory.resolveByBillerCode(
        'TopUpNet',
        undefined,
        { allowInactive: true },
      );
      if (resolved instanceof TopUpNetAdapter) {
        return resolved;
      }
    } catch (error) {
      if (!(error instanceof BillerConfigurationError)) {
        this.logger.warn(
          `Failed to resolve TopUpNetAdapter from repository during callback authentication; using configured fallback verifier`,
        );
      }
    }

    if (!this.fallbackAdapter) {
      this.fallbackClient = new BillerHttpClient(
        'topupnet-callback-verifier',
        'http://topupnet.invalid',
      );
      this.fallbackAdapter = new TopUpNetAdapter({
        billerId: 'topupnet-callback-verifier',
        httpClient: this.fallbackClient,
        config: this.config,
      });
    }

    return this.fallbackAdapter;
  }

  private async recordRejectedCallbackSecurityEvent(
    headers: Record<string, string | string[] | undefined>,
    req: TopUpNetCallbackHttpRequest,
  ): Promise<void> {
    const signatureHeaderPresent = hasHeader(
      headers,
      this.config.signatureHeaderName,
    );
    const reason = signatureHeaderPresent
      ? 'Rejected TopUpNet async callback: invalid HMAC signature'
      : 'Rejected TopUpNet async callback: missing HMAC signature header';

    this.logger.warn(
      `${reason} (method=${req.method}, path=${req.originalUrl ?? req.url})`,
    );

    if (!this.auditService) {
      return;
    }

    try {
      await this.auditService.logAction({
        actorRole: AUDIT_ACTOR_ROLES.System,
        actorId: null,
        actionType: AUDIT_ACTION_TYPES.CallbackRejected,
        targetEntity: AUDIT_TARGET_ENTITIES.BillerAdapter,
        targetId: null,
        reason,
        newValue: {
          biller: 'TopUpNet',
          exchangeType: 'AsyncCallback',
          endpoint: 'POST /callbacks/topupnet',
          signatureHeaderPresent,
        },
      });
    } catch (auditError) {
      this.logger.error(
        'Failed to persist CallbackRejected security audit record',
        auditError instanceof Error ? auditError.stack : String(auditError),
      );
    }
  }
}
