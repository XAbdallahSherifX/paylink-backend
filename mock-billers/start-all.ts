import { createAquaCoMockServer } from './aquaco.mock.js';
import { createElectroCoMockServer } from './electroco.mock.js';
import {
  DEFAULT_AQUACO_DOCKER_LATENCY_MS,
  DEFAULT_HARD_CASE_2_TIMEOUT_MS,
  DEFAULT_TOPUPNET_WEBHOOK_SECRET,
} from './fixtures.js';
import { createTopUpNetMockServer } from './topupnet.mock.js';

function parseEnvInt(
  raw: string | undefined,
  fallback: number,
): number {
  if (!raw) {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

async function main(): Promise<void> {
  const host = process.env.MOCK_BILLERS_HOST ?? '0.0.0.0';
  const electroPort = parseEnvInt(process.env.ELECTROCO_MOCK_PORT, 4001);
  const aquaPort = parseEnvInt(process.env.AQUACO_MOCK_PORT, 4002);
  const topUpPort = parseEnvInt(process.env.TOPUPNET_MOCK_PORT, 4003);
  const timeoutDelayMs = parseEnvInt(
    process.env.MOCK_TIMEOUT_DELAY_MS,
    DEFAULT_HARD_CASE_2_TIMEOUT_MS,
  );
  const aquaLatencyMs = parseEnvInt(
    process.env.AQUACO_LATENCY_MS,
    DEFAULT_AQUACO_DOCKER_LATENCY_MS,
  );
  const topUpCallbackDelayMs = parseEnvInt(
    process.env.TOPUPNET_CALLBACK_DELAY_MS,
    500,
  );

  const [electro, aqua, topUp] = await Promise.all([
    createElectroCoMockServer({
      host,
      port: electroPort,
      timeoutDelayMs,
    }),
    createAquaCoMockServer({
      host,
      port: aquaPort,
      defaultDelayMs: aquaLatencyMs,
      timeoutDelayMs,
    }),
    createTopUpNetMockServer({
      host,
      port: topUpPort,
      webhookSecret:
        process.env.TOPUPNET_WEBHOOK_SECRET ?? DEFAULT_TOPUPNET_WEBHOOK_SECRET,
      callbackUrl: process.env.TOPUPNET_CALLBACK_URL,
      callbackDelayMs: topUpCallbackDelayMs,
      timeoutDelayMs,
    }),
  ]);

  console.log(
    `[mock-billers] ElectroCo (REST/JSON)  listening on http://${host}:${electro.port}`,
  );
  console.log(
    `[mock-billers] AquaCo    (SOAP/XML)   listening on http://${host}:${aqua.port} (baseline latency: ${aquaLatencyMs}ms)`,
  );
  console.log(
    `[mock-billers] TopUpNet  (Async REST) listening on http://${host}:${topUp.port} (timeout trigger: ${timeoutDelayMs}ms)`,
  );

  const shutdown = async () => {
    await Promise.all([electro.close(), aqua.close(), topUp.close()]);
    process.exit(0);
  };

  process.once('SIGINT', () => {
    void shutdown();
  });
  process.once('SIGTERM', () => {
    void shutdown();
  });
}

await main();
