import { Public } from '@nestjs/authentication';
import { InjectDrizzle } from '@nestjs/drizzle';
import {
  Controller,
  Get,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  ApiOkResponse,
  ApiOperation,
  ApiServiceUnavailableResponse,
  ApiTags,
} from '@nestjs/swagger';
import { sql } from 'drizzle-orm';
import type { DrizzleDb } from './database/db.types.js';
import { AppService } from './app.service.js';

export interface HealthCheckResponse {
  readonly status: 'ok';
  readonly database: 'up' | 'unconfigured';
  readonly timestamp: string;
}

@ApiTags('System')
@Controller()
export class AppController {
  constructor(
    private readonly appService: AppService,
    @Optional()
    @InjectDrizzle()
    private readonly db?: DrizzleDb,
  ) {}

  @Get()
  @Public()
  @ApiOperation({ summary: 'Service root greeting' })
  @ApiOkResponse({
    description: 'Service greeting returned.',
    schema: { type: 'string', example: 'Hello World!' },
  })
  getHello(): string {
    return this.appService.getHello();
  }

  @Get('health')
  @Public()
  @ApiOperation({
    summary: 'Liveness & PostgreSQL connectivity health check',
  })
  @ApiOkResponse({
    description: 'API and PostgreSQL connectivity check succeeded.',
    schema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['ok'] },
        database: { type: 'string', enum: ['up', 'unconfigured'] },
        timestamp: { type: 'string', format: 'date-time' },
      },
    },
  })
  @ApiServiceUnavailableResponse({
    description: 'PostgreSQL connectivity check failed.',
  })
  async getHealth(): Promise<HealthCheckResponse> {
    const timestamp = new Date().toISOString();
    if (!this.db || typeof this.db.execute !== 'function') {
      return {
        status: 'ok',
        database: 'unconfigured',
        timestamp,
      };
    }

    try {
      await this.db.execute(sql`SELECT 1`);
      return {
        status: 'ok',
        database: 'up',
        timestamp,
      };
    } catch {
      throw new ServiceUnavailableException({
        statusCode: 503,
        status: 'error',
        database: 'down',
        timestamp,
      });
    }
  }
}
