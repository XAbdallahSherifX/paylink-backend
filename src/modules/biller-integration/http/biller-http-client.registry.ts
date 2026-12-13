import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import { BillerHttpClient } from './biller-http.client.js';
import type { BillerHttpClientOptions } from './biller-http-client.types.js';

/**
 * Manages strictly isolated `BillerHttpClient` instances keyed by `billerId`.
 * Guarantees that each biller gets its own private HTTP/HTTPS Agent pool so
 * latency spikes or outages on one biller never impact another (QA3).
 */
@Injectable()
export class BillerHttpClientRegistry implements OnModuleDestroy {
  private readonly clients = new Map<string, BillerHttpClient>();

  getOrCreateClient(
    billerId: string,
    baseUrl: string,
    options?: BillerHttpClientOptions,
  ): BillerHttpClient {
    const existing = this.clients.get(billerId);
    if (existing && existing.baseUrl === baseUrl && options === undefined) {
      return existing;
    }

    if (existing) {
      existing.destroy();
    }

    const client = new BillerHttpClient(billerId, baseUrl, options);
    this.clients.set(billerId, client);
    return client;
  }

  hasClient(billerId: string): boolean {
    return this.clients.has(billerId);
  }

  destroyClient(billerId: string): void {
    const existing = this.clients.get(billerId);
    if (existing) {
      existing.destroy();
      this.clients.delete(billerId);
    }
  }

  onModuleDestroy(): void {
    for (const client of this.clients.values()) {
      client.destroy();
    }
    this.clients.clear();
  }
}
