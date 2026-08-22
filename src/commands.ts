import { existsSync } from "node:fs";
import process from "node:process";
import type { CommandHandlers, OutputWriter } from "./cli.js";
import { PvsClient, PvsError } from "./client.js";
import { collectSnapshot, collectWithReauthentication } from "./collector.js";
import { ConfigError, ConfigStore, getAppPaths } from "./config.js";
import { createCredentialStore } from "./credentials.js";
import { renderHistory, renderSnapshot } from "./display.js";
import { passwordFromSerial, ValidationError } from "./domain.js";
import { CliError } from "./errors.js";
import { createTerminalMonitorRenderer, runMonitor } from "./monitor.js";
import { createSetupPrompts } from "./prompts.js";
import { ensureConnection, SetupRequiredError } from "./setup.js";
import {
  EXPECTED_POLLS_PER_DAY,
  SqliteMetricsStore,
  StorageError,
} from "./storage.js";
import type { SolarHistory } from "./types.js";

interface ResolvedClient {
  client: PvsClient;
  credentialPersisted: boolean;
  setupPerformed: boolean;
}

const CREDENTIAL_WARNING =
  "Warning: the OS credential store is unavailable. The serial will be requested again next run.\n";

function expectedError(error: unknown): never {
  if (
    error instanceof PvsError ||
    error instanceof ValidationError ||
    error instanceof ConfigError ||
    error instanceof SetupRequiredError ||
    error instanceof StorageError
  ) {
    throw new CliError(error.message);
  }
  throw error;
}

async function handleExpectedErrors(
  command: () => Promise<number>,
): Promise<number> {
  try {
    return await command();
  } catch (error) {
    return expectedError(error);
  }
}

function emptyHistory(): SolarHistory {
  return {
    hourlySolarKw: Array.from({ length: 24 }, () => null),
    peakSolarKw: null,
    generatedKwh: null,
    successfulObservations: 0,
    expectedObservations: EXPECTED_POLLS_PER_DAY,
    coveragePercent: 0,
  };
}

export function createDefaultCommandHandlers(
  stdout: OutputWriter,
  stderr: OutputWriter,
): CommandHandlers {
  const paths = getAppPaths();

  function warnAboutProcessOnlyCredential(resolved: ResolvedClient): void {
    if (resolved.setupPerformed && !resolved.credentialPersisted) {
      stderr.write(CREDENTIAL_WARNING);
    }
  }

  async function resolveClient(forceSetup: boolean): Promise<ResolvedClient> {
    const credentials = await createCredentialStore();
    let authenticatedClient: PvsClient | undefined;
    const settings = await ensureConnection({
      config: new ConfigStore(paths.configFile),
      credentials,
      prompts: createSetupPrompts(),
      interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
      forceSetup,
      authenticate: async (ip, ownerPassword) => {
        authenticatedClient = new PvsClient(ip, ownerPassword);
        await authenticatedClient.login();
      },
    });

    if (!authenticatedClient) {
      authenticatedClient = new PvsClient(
        settings.ip,
        passwordFromSerial(settings.serial),
      );
      await authenticatedClient.login();
    }
    return {
      client: authenticatedClient,
      credentialPersisted: settings.credentialPersisted,
      setupPerformed: settings.setupPerformed,
    };
  }

  return {
    setup: () =>
      handleExpectedErrors(async () => {
        const resolved = await resolveClient(true);
        stdout.write(`Setup complete. Configuration: ${paths.configFile}\n`);
        warnAboutProcessOnlyCredential(resolved);
        return 0;
      }),

    status: () =>
      handleExpectedErrors(async () => {
        const resolved = await resolveClient(false);
        warnAboutProcessOnlyCredential(resolved);
        const snapshot = await collectWithReauthentication(
          resolved.client,
          () => collectSnapshot(resolved.client),
        );
        stdout.write(`${renderSnapshot(snapshot)}\n`);
        return 0;
      }),

    monitor: () =>
      handleExpectedErrors(async () => {
        let store: SqliteMetricsStore | undefined;
        const controller = new AbortController();
        let interrupted = false;
        const interrupt = () => {
          interrupted = true;
          controller.abort();
        };
        try {
          const resolved = await resolveClient(false);
          warnAboutProcessOnlyCredential(resolved);
          store = new SqliteMetricsStore(paths.databaseFile);
          process.on("SIGINT", interrupt);
          await runMonitor({
            client: resolved.client,
            store,
            renderer: createTerminalMonitorRenderer(),
            signal: controller.signal,
          });
          return interrupted ? 130 : 0;
        } finally {
          process.removeListener("SIGINT", interrupt);
          store?.close();
        }
      }),

    history: () =>
      handleExpectedErrors(async () => {
        let store: SqliteMetricsStore | undefined;
        try {
          let history = emptyHistory();
          if (existsSync(paths.databaseFile)) {
            store = new SqliteMetricsStore(paths.databaseFile);
            history = store.getSolarHistory24h(new Date());
          }
          stdout.write(`${renderHistory(history)}\n`);
          return 0;
        } finally {
          store?.close();
        }
      }),
  };
}
