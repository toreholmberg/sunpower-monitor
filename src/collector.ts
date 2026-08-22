import { randomUUID } from "node:crypto";

import { PvsError } from "./client.js";
import {
  assessHealth,
  normalizeDeviceHealth,
  normalizeInverters,
  normalizeLiveData,
  normalizeMeters,
  safeText,
  selectProductionMeter,
} from "./domain.js";
import type { Snapshot } from "./types.js";

export interface PvsApi {
  login(signal?: AbortSignal): Promise<void>;
  fetchLiveData(signal?: AbortSignal): Promise<Record<string, unknown>>;
  fetchInverters(signal?: AbortSignal): Promise<Record<string, unknown>>;
  fetchMeters(signal?: AbortSignal): Promise<Record<string, unknown>>;
  fetchDeviceList(signal?: AbortSignal): Promise<Record<string, unknown>>;
}

export async function collectWithReauthentication<T>(
  client: Pick<PvsApi, "login">,
  collect: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  try {
    return await collect();
  } catch (error) {
    signal?.throwIfAborted();
    if (!(error instanceof PvsError) || error.kind !== "authentication") {
      throw error;
    }
    await client.login(signal);
    signal?.throwIfAborted();
    return collect();
  }
}

interface CollectionDependencies {
  eventId(): string;
  now(): Date;
}

const defaultDependencies: CollectionDependencies = {
  eventId: randomUUID,
  now: () => new Date(),
};

export async function collectSnapshot(
  client: PvsApi,
  dependencies: CollectionDependencies = defaultDependencies,
  signal?: AbortSignal,
): Promise<Snapshot> {
  const collectedAt = dependencies.now();
  const rawLiveData = await client.fetchLiveData(signal);
  const rawInverters = await client.fetchInverters(signal);
  let rawMeters: Record<string, unknown> = {};
  let rawDevices: Record<string, unknown> = {};
  let meterError = "";
  let deviceError = "";

  try {
    rawMeters = await client.fetchMeters(signal);
  } catch (error) {
    signal?.throwIfAborted();
    meterError = safeText(
      error instanceof Error ? error.message : "Meter-data request failed.",
      200,
    );
  }

  try {
    rawDevices = await client.fetchDeviceList(signal);
  } catch (error) {
    signal?.throwIfAborted();
    deviceError = safeText(
      error instanceof Error ? error.message : "Device-list request failed.",
      200,
    );
  }

  const site = normalizeLiveData(rawLiveData);
  const productionMeter = selectProductionMeter(
    normalizeMeters(rawMeters),
    site.solarOutputKw,
  );
  const deviceHealth = normalizeDeviceHealth(rawDevices);
  const panels = normalizeInverters(rawInverters).map((panel) => {
    const device = deviceHealth.inverters[panel.serial];
    return device
      ? {
          ...panel,
          deviceState: device.state,
          stateDescription: device.description,
        }
      : panel;
  });
  const health = assessHealth(
    panels,
    deviceHealth,
    Math.floor(collectedAt.getTime() / 1000),
    deviceError,
  );
  if (meterError) {
    health.issues.unshift(
      `Production meter endpoint unavailable (${meterError})`,
    );
  }
  const sourceMeasuredAt =
    site.sourceTimestamp !== null && Number.isFinite(site.sourceTimestamp)
      ? new Date(site.sourceTimestamp * 1000).toISOString()
      : undefined;
  const durationMs = Math.max(
    0,
    dependencies.now().getTime() - collectedAt.getTime(),
  );

  return {
    eventId: dependencies.eventId(),
    schemaVersion: 1,
    collectedAt: collectedAt.toISOString(),
    ...(sourceMeasuredAt ? { sourceMeasuredAt } : {}),
    status: deviceError || meterError ? "partial" : "success",
    site,
    ...(productionMeter ? { productionMeter } : {}),
    panels,
    ...(deviceHealth.gateway ? { gateway: deviceHealth.gateway } : {}),
    health,
    durationMs,
  };
}

export function failedSnapshot(
  error: unknown,
  collectedAt = new Date(),
  eventId: string = randomUUID(),
  durationMs?: number,
): Snapshot {
  const safeError =
    error instanceof PvsError
      ? safeText(error.message, 500)
      : "Collection failed.";
  return {
    eventId,
    schemaVersion: 1,
    collectedAt: collectedAt.toISOString(),
    status: "failed",
    panels: [],
    error: safeError,
    ...(durationMs === undefined ? {} : { durationMs }),
  };
}
