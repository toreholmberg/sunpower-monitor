import { randomUUID } from "node:crypto";
import process from "node:process";
import { createLogUpdate } from "log-update";
import {
  collectSnapshot,
  collectWithReauthentication,
  failedSnapshot,
  type PvsApi,
} from "./collector.js";
import { type MonitorViewState, renderMonitorView } from "./display.js";
import { safeText } from "./domain.js";
import type { MetricsStore, Snapshot } from "./types.js";

const POLL_INTERVAL_MS = 60_000;
const REFRESH_INTERVAL_MS = 1_000;

export interface MonitorRenderer {
  render(state: MonitorViewState, now: Date): void;
  close(): void;
}

interface RunMonitorOptions {
  client: PvsApi;
  store: MetricsStore;
  renderer: MonitorRenderer;
  signal: AbortSignal;
  now?: () => Date;
  sleep?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  collect?: (signal: AbortSignal) => Promise<Snapshot>;
  eventId?: () => string;
  pollIntervalMs?: number;
  refreshIntervalMs?: number;
}

function abortableSleep(
  milliseconds: number,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timeout = setTimeout(done, milliseconds);
    function done(): void {
      clearTimeout(timeout);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

export async function runMonitor(options: RunMonitorOptions): Promise<void> {
  const now = options.now ?? (() => new Date());
  const sleep = options.sleep ?? abortableSleep;
  const eventId = options.eventId ?? randomUUID;
  const pollIntervalMs = options.pollIntervalMs ?? POLL_INTERVAL_MS;
  const refreshIntervalMs = options.refreshIntervalMs ?? REFRESH_INTERVAL_MS;
  const collect =
    options.collect ??
    ((signal: AbortSignal) =>
      collectSnapshot(options.client, { eventId, now }, signal));
  let scheduledAt = now().getTime();
  let lastAttempt: Snapshot | undefined;
  let lastSuccessful: Snapshot | undefined;
  let storageError: string | undefined;

  options.renderer.render({ connectionState: "connecting" }, now());

  try {
    while (!options.signal.aborted) {
      const attemptStartedAt = now();
      let snapshot: Snapshot;
      try {
        snapshot = await collectWithReauthentication(
          options.client,
          () => collect(options.signal),
          options.signal,
        );
      } catch (error) {
        if (options.signal.aborted) {
          break;
        }
        snapshot = failedSnapshot(
          error,
          attemptStartedAt,
          eventId(),
          Math.max(0, now().getTime() - attemptStartedAt.getTime()),
        );
      }

      if (options.signal.aborted) {
        break;
      }

      lastAttempt = snapshot;
      if (snapshot.status !== "failed" && snapshot.site) {
        lastSuccessful = snapshot;
      }
      try {
        options.store.append(snapshot);
        storageError = undefined;
      } catch (error) {
        storageError = safeText(
          error instanceof Error
            ? error.message
            : "Could not save the metrics sample.",
          300,
        );
      }

      scheduledAt += pollIntervalMs;
      while (scheduledAt <= now().getTime()) {
        scheduledAt += pollIntervalMs;
      }
      const nextPollAt = new Date(scheduledAt);
      const state = (): MonitorViewState => ({
        ...(lastAttempt ? { lastAttempt } : {}),
        ...(lastSuccessful ? { lastSuccessful } : {}),
        ...(storageError ? { storageError } : {}),
        connectionState:
          lastAttempt?.status === "failed" ? "disconnected" : "connected",
        nextPollAt,
      });
      options.renderer.render(state(), now());

      while (!options.signal.aborted && now().getTime() < scheduledAt) {
        const remaining = scheduledAt - now().getTime();
        await sleep(Math.min(refreshIntervalMs, remaining), options.signal);
        if (!options.signal.aborted) {
          options.renderer.render(state(), now());
        }
      }
    }
  } finally {
    options.renderer.close();
  }
}

export function createTerminalMonitorRenderer(): MonitorRenderer {
  const interactive = Boolean(process.stdout.isTTY);
  const update = createLogUpdate(process.stdout);
  let lastPrintedEventId: string | undefined;
  return {
    render(state, now) {
      const text = renderMonitorView(state, now);
      if (interactive) {
        update(text);
      } else if (
        state.lastAttempt &&
        state.lastAttempt.eventId !== lastPrintedEventId
      ) {
        lastPrintedEventId = state.lastAttempt.eventId;
        process.stdout.write(`${text}\n`);
      }
    },
    close() {
      if (interactive) {
        update.done();
      }
    },
  };
}
