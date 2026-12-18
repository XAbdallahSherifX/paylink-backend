import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ConfigService } from '@nestjs/config';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BillerRepository } from '../../biller-catalog/repositories/biller.repository.js';
import type { CatalogMetaRepository } from '../../biller-catalog/repositories/catalog-meta.repository.js';
import {
  FileSystemSettlementFileProvider,
  SETTLEMENT_FILES_DIR_ENV_KEY,
} from '../providers/filesystem-settlement-file.provider.js';

describe('FileSystemSettlementFileProvider (unit)', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    delete process.env[SETTLEMENT_FILES_DIR_ENV_KEY];
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function makeTempDir(): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'paylink-settlements-'));
    tempDirs.push(dir);
    return dir;
  }

  it('returns null when SETTLEMENT_FILES_DIR is unset or directory has no matching file', async () => {
    delete process.env[SETTLEMENT_FILES_DIR_ENV_KEY];
    const providerUnset = new FileSystemSettlementFileProvider();
    await expect(
      providerUnset.getSettlementFile(
        '00000000-0000-4000-8000-000000001101',
        '2026-12-18',
      ),
    ).resolves.toBeNull();

    const dir = await makeTempDir();
    const configService = {
      get: vi.fn().mockReturnValue(dir),
    } as unknown as ConfigService;
    const providerEmpty = new FileSystemSettlementFileProvider(configService);
    await expect(
      providerEmpty.getSettlementFile(
        '00000000-0000-4000-8000-000000001101',
        '2026-12-18',
      ),
    ).resolves.toBeNull();
  });

  it('reads flat CSV file by biller code or name when present', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'electroco-2026-12-18.csv');
    await writeFile(
      filePath,
      'payment_reference,biller_reference,bill_amount,settlement_date,biller_status\n',
      'utf8',
    );

    const provider = new FileSystemSettlementFileProvider(
      { get: vi.fn().mockReturnValue(dir) } as unknown as ConfigService,
      {
        findById: vi.fn().mockResolvedValue({
          billerId: '00000000-0000-4000-8000-000000001101',
          name: 'ElectroCo',
        }),
      } as unknown as BillerRepository,
      {
        findCodes: vi.fn().mockResolvedValue(
          new Map([['00000000-0000-4000-8000-000000001101', 'ELECTROCO']]),
        ),
      } as unknown as CatalogMetaRepository,
    );

    const payload = await provider.getSettlementFile(
      '00000000-0000-4000-8000-000000001101',
      '2026-12-18',
    );
    expect(payload).toEqual({
      billerId: '00000000-0000-4000-8000-000000001101',
      settlementDate: '2026-12-18',
      fileName: 'electroco-2026-12-18.csv',
      content:
        'payment_reference,biller_reference,bill_amount,settlement_date,biller_status\n',
      format: 'csv',
    });
  });

  it('reads nested date JSON file by billerId and rejects invalid dates safely', async () => {
    const dir = await makeTempDir();
    const billerId = '00000000-0000-4000-8000-000000001102';
    await mkdir(path.join(dir, '2026-12-18'), { recursive: true });
    await writeFile(
      path.join(dir, '2026-12-18', `${billerId}.json`),
      '{"transactions":[]}',
      'utf8',
    );

    const provider = new FileSystemSettlementFileProvider({
      get: vi.fn().mockReturnValue(dir),
    } as unknown as ConfigService);

    await expect(
      provider.getSettlementFile(billerId, '../2026-12-18'),
    ).resolves.toBeNull();

    const payload = await provider.getSettlementFile(billerId, '2026-12-18');
    expect(payload).toEqual({
      billerId,
      settlementDate: '2026-12-18',
      fileName: `${billerId}.json`,
      content: '{"transactions":[]}',
      format: 'json',
    });
  });
});
