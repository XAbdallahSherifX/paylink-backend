import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { BillerRepository } from '../../biller-catalog/repositories/biller.repository.js';
import { CatalogMetaRepository } from '../../biller-catalog/repositories/catalog-meta.repository.js';
import type {
  ISettlementFileProvider,
  SettlementFilePayload,
} from '../interfaces/settlement-file-provider.interface.js';

export const SETTLEMENT_FILES_DIR_ENV_KEY = 'SETTLEMENT_FILES_DIR' as const;

const SETTLEMENT_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

function sanitizeSlug(raw: string, separator = ''): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, separator)
    .replace(/^[-_]+|[-_]+$/g, '');
}

/**
 * Production filesystem-backed settlement file provider.
 * Reads real biller settlement files from `SETTLEMENT_FILES_DIR` when
 * configured and returns `null` if unconfigured or when no file exists for
 * the target biller/date (never fabricating settlement files).
 */
@Injectable()
export class FileSystemSettlementFileProvider
  implements ISettlementFileProvider
{
  private readonly logger = new Logger(FileSystemSettlementFileProvider.name);

  constructor(
    @Optional() private readonly configService?: ConfigService,
    @Optional() private readonly billerRepository?: BillerRepository,
    @Optional() private readonly catalogMetaRepository?: CatalogMetaRepository,
  ) {}

  async getSettlementFile(
    billerId: string,
    settlementDate: string,
  ): Promise<SettlementFilePayload | null> {
    if (!SETTLEMENT_DATE_REGEX.test(settlementDate)) {
      return null;
    }

    const baseDirRaw =
      this.configService?.get<string>(SETTLEMENT_FILES_DIR_ENV_KEY) ??
      process.env[SETTLEMENT_FILES_DIR_ENV_KEY];
    const trimmedDir = baseDirRaw?.trim();
    if (!trimmedDir) {
      return null;
    }

    const resolvedBaseDir = path.resolve(trimmedDir);
    const candidateKeys = await this.buildCandidateKeys(billerId);
    const extensions: ReadonlyArray<{ ext: 'csv' | 'json'; suffix: string }> = [
      { ext: 'csv', suffix: '.csv' },
      { ext: 'json', suffix: '.json' },
    ];

    const relativeCandidates: Array<{
      readonly relPath: string;
      readonly format: 'csv' | 'json';
    }> = [];

    for (const key of candidateKeys) {
      if (!key || !/^[a-zA-Z0-9_-]+$/.test(key)) {
        continue;
      }
      for (const { ext, suffix } of extensions) {
        relativeCandidates.push(
          { relPath: `${key}-${settlementDate}${suffix}`, format: ext },
          { relPath: path.join(settlementDate, `${key}${suffix}`), format: ext },
        );
      }
    }

    for (const candidate of relativeCandidates) {
      const resolvedFilePath = path.resolve(resolvedBaseDir, candidate.relPath);
      if (
        resolvedFilePath !== resolvedBaseDir &&
        !resolvedFilePath.startsWith(`${resolvedBaseDir}${path.sep}`)
      ) {
        this.logger.warn(
          `Blocked path traversal settlement candidate: ${resolvedFilePath}`,
        );
        continue;
      }

      try {
        await access(resolvedFilePath);
        const content = await readFile(resolvedFilePath, 'utf8');
        return {
          billerId,
          settlementDate,
          fileName: path.basename(resolvedFilePath),
          content,
          format: candidate.format,
        };
      } catch {
        continue;
      }
    }

    return null;
  }

  private async buildCandidateKeys(billerId: string): Promise<string[]> {
    const keys = new Set<string>();

    if (this.catalogMetaRepository) {
      try {
        const codes = await this.catalogMetaRepository.findCodes([billerId]);
        const code = codes.get(billerId);
        if (code) {
          keys.add(sanitizeSlug(code));
          keys.add(sanitizeSlug(code, '-'));
        }
      } catch {
        // Ignore lookup error and continue with biller name / id keys
      }
    }

    if (this.billerRepository) {
      try {
        const biller = await this.billerRepository.findById(billerId);
        if (biller?.name) {
          keys.add(sanitizeSlug(biller.name));
          keys.add(sanitizeSlug(biller.name, '-'));
        }
      } catch {
        // Ignore lookup error and fall back to billerId
      }
    }

    keys.add(billerId);
    return [...keys].filter((key) => key.length > 0);
  }
}
