import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import envPaths from "env-paths";

import { normalizeHost } from "./domain.js";

const MAX_CONFIG_BYTES = 64 * 1024;

export interface AppConfig {
  version: 1;
  ip: string;
}

export class ConfigError extends Error {
  override readonly name = "ConfigError";
}

export interface AppPaths {
  configFile: string;
  dataDirectory: string;
  databaseFile: string;
}

export function getAppPaths(): AppPaths {
  const paths = envPaths("sunpower-monitor", { suffix: "" });
  return {
    configFile: join(paths.config, "config.json"),
    dataDirectory: paths.data,
    databaseFile: join(paths.data, "sunpower-metrics.sqlite3"),
  };
}

function parseConfig(value: unknown): AppConfig {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ConfigError(
      "The saved configuration is invalid. Run `sunpower-monitor setup`.",
    );
  }
  const record = value as Record<string, unknown>;
  if (record.version !== 1 || typeof record.ip !== "string") {
    throw new ConfigError(
      "The saved configuration is invalid. Run `sunpower-monitor setup`.",
    );
  }
  try {
    return { version: 1, ip: normalizeHost(record.ip) };
  } catch {
    throw new ConfigError(
      "The saved configuration is invalid. Run `sunpower-monitor setup`.",
    );
  }
}

export class ConfigStore {
  constructor(readonly path = getAppPaths().configFile) {}

  load(): AppConfig | undefined {
    if (!existsSync(this.path)) {
      return undefined;
    }
    try {
      if (statSync(this.path).size > MAX_CONFIG_BYTES) {
        throw new Error("Configuration file is too large");
      }
      return parseConfig(JSON.parse(readFileSync(this.path, "utf8")));
    } catch (error) {
      if (error instanceof ConfigError) {
        throw error;
      }
      throw new ConfigError(
        "The saved configuration is invalid. Run `sunpower-monitor setup`.",
      );
    }
  }

  save(config: AppConfig): void {
    const validated = parseConfig(config);
    const directory = dirname(this.path);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const temporaryPath = join(directory, `.config-${randomUUID()}.tmp`);
    try {
      writeFileSync(temporaryPath, `${JSON.stringify(validated, null, 2)}\n`, {
        encoding: "utf8",
        flag: "wx",
        mode: 0o600,
      });
      renameSync(temporaryPath, this.path);
    } catch (error) {
      if (existsSync(temporaryPath)) {
        unlinkSync(temporaryPath);
      }
      throw new ConfigError(
        `Could not save configuration: ${error instanceof Error ? error.message : "unknown error"}`,
      );
    }
  }
}
