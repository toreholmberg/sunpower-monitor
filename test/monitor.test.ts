import { describe, expect, it, vi } from "vitest";

import { PvsError } from "../src/client.js";
import type { PvsApi } from "../src/collector.js";
import { type MonitorRenderer, runMonitor } from "../src/monitor.js";
import type { Snapshot } from "../src/types.js";

function apiClient(login = vi.fn(async () => undefined)): PvsApi {
  return {
    login,
    fetchLiveData: vi.fn(async () => ({})),
    fetchInverters: vi.fn(async () => ({})),
    fetchMeters: vi.fn(async () => ({})),
    fetchDeviceList: vi.fn(async () => ({ devices: [] })),
  };
}

function sample(eventId: string, collectedAt: Date): Snapshot {
  return {
    eventId,
    schemaVersion: 1,
    collectedAt: collectedAt.toISOString(),
    status: "success",
    site: {
      solarOutputKw: 1,
      lifetimeSolarKwh: 1000,
      siteLoadKw: 1,
      netGridKw: 0,
      batteryPowerKw: null,
      batterySocPct: null,
      sourceTimestamp: collectedAt.getTime() / 1000,
    },
    panels: [],
  };
}

function renderer(): MonitorRenderer & {
  states: Snapshot["status"][];
  storageErrors: Array<string | undefined>;
  closed: boolean;
} {
  return {
    states: [],
    storageErrors: [],
    closed: false,
    render(state) {
      if (state.lastAttempt) {
        this.states.push(state.lastAttempt.status);
      }
      this.storageErrors.push(state.storageError);
    },
    close() {
      this.closed = true;
    },
  };
}

describe("monitor scheduling", () => {
  it("polls immediately and then at fixed 60-second intervals", async () => {
    let nowMilliseconds = Date.parse("2026-08-20T20:00:00Z");
    const controller = new AbortController();
    const pollTimes: number[] = [];
    const append = vi.fn();

    await runMonitor({
      client: apiClient(),
      store: { append, getSolarHistory24h: vi.fn() },
      renderer: renderer(),
      signal: controller.signal,
      now: () => new Date(nowMilliseconds),
      sleep: async (milliseconds) => {
        nowMilliseconds += milliseconds;
        if (nowMilliseconds >= Date.parse("2026-08-20T20:02:00Z")) {
          controller.abort();
        }
      },
      collect: async () => {
        pollTimes.push(nowMilliseconds);
        return sample(`event-${pollTimes.length}`, new Date(nowMilliseconds));
      },
    });

    expect(pollTimes).toEqual([
      Date.parse("2026-08-20T20:00:00Z"),
      Date.parse("2026-08-20T20:01:00Z"),
    ]);
    expect(append).toHaveBeenCalledTimes(2);
  });

  it("does not start another poll before the previous one completes", async () => {
    const controller = new AbortController();
    let concurrent = 0;
    let maximumConcurrent = 0;
    let calls = 0;

    await runMonitor({
      client: apiClient(),
      store: { append: vi.fn(), getSolarHistory24h: vi.fn() },
      renderer: renderer(),
      signal: controller.signal,
      now: () => new Date("2026-08-20T20:00:00Z"),
      sleep: async () => controller.abort(),
      collect: async () => {
        calls += 1;
        concurrent += 1;
        maximumConcurrent = Math.max(maximumConcurrent, concurrent);
        await Promise.resolve();
        concurrent -= 1;
        return sample(`event-${calls}`, new Date("2026-08-20T20:00:00Z"));
      },
    });

    expect(calls).toBe(1);
    expect(maximumConcurrent).toBe(1);
  });

  it("reauthenticates once after an authentication failure", async () => {
    const controller = new AbortController();
    const login = vi.fn(async () => undefined);
    let calls = 0;
    const append = vi.fn();

    await runMonitor({
      client: apiClient(login),
      store: { append, getSolarHistory24h: vi.fn() },
      renderer: renderer(),
      signal: controller.signal,
      now: () => new Date("2026-08-20T20:00:00Z"),
      sleep: async () => controller.abort(),
      collect: async () => {
        calls += 1;
        if (calls === 1) {
          throw new PvsError("Session expired.", "authentication");
        }
        return sample("event-success", new Date("2026-08-20T20:00:00Z"));
      },
    });

    expect(login).toHaveBeenCalledTimes(1);
    expect(calls).toBe(2);
    expect(append).toHaveBeenCalledWith(
      expect.objectContaining({ status: "success" }),
    );
  });

  it("stores failures, keeps running, and updates the last successful sample", async () => {
    let nowMilliseconds = Date.parse("2026-08-20T20:00:00Z");
    const controller = new AbortController();
    const rendered = renderer();
    const stored: Snapshot[] = [];
    let calls = 0;

    await runMonitor({
      client: apiClient(),
      store: {
        append: (value) => stored.push(value),
        getSolarHistory24h: vi.fn(),
      },
      renderer: rendered,
      signal: controller.signal,
      now: () => new Date(nowMilliseconds),
      sleep: async (milliseconds) => {
        nowMilliseconds += milliseconds;
        if (nowMilliseconds >= Date.parse("2026-08-20T20:01:01Z")) {
          controller.abort();
        }
      },
      collect: async () => {
        calls += 1;
        if (calls === 1) {
          throw new PvsError("PVS offline.", "network");
        }
        return sample("event-success", new Date(nowMilliseconds));
      },
      eventId: () => "event-failed",
    });

    expect(stored.map((value) => value.status)).toEqual(["failed", "success"]);
    expect(rendered.states).toContain("failed");
    expect(rendered.states).toContain("success");
  });

  it("always restores the renderer when cancelled", async () => {
    const controller = new AbortController();
    const rendered = renderer();

    await runMonitor({
      client: apiClient(),
      store: { append: vi.fn(), getSolarHistory24h: vi.fn() },
      renderer: rendered,
      signal: controller.signal,
      now: () => new Date("2026-08-20T20:00:00Z"),
      sleep: async () => controller.abort(),
      collect: async () => sample("event", new Date("2026-08-20T20:00:00Z")),
    });

    expect(rendered.closed).toBe(true);
  });

  it("cancels an active collection without storing an aborted attempt", async () => {
    const controller = new AbortController();
    const rendered = renderer();
    const append = vi.fn();

    const monitoring = runMonitor({
      client: apiClient(),
      store: { append, getSolarHistory24h: vi.fn() },
      renderer: rendered,
      signal: controller.signal,
      now: () => new Date("2026-08-20T20:00:00Z"),
      collect: async (signal) => {
        await new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
        throw new Error("collection aborted");
      },
    });

    controller.abort();
    await monitoring;

    expect(append).not.toHaveBeenCalled();
    expect(rendered.closed).toBe(true);
  });

  it("keeps polling after a storage write fails and clears the warning after recovery", async () => {
    let nowMilliseconds = Date.parse("2026-08-20T20:00:00Z");
    const controller = new AbortController();
    const rendered = renderer();
    const append = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error("database is locked\u001b[31m");
      })
      .mockImplementationOnce(() => undefined);
    let calls = 0;

    await runMonitor({
      client: apiClient(),
      store: { append, getSolarHistory24h: vi.fn() },
      renderer: rendered,
      signal: controller.signal,
      now: () => new Date(nowMilliseconds),
      sleep: async (milliseconds) => {
        nowMilliseconds += milliseconds;
        if (nowMilliseconds >= Date.parse("2026-08-20T20:01:01Z")) {
          controller.abort();
        }
      },
      collect: async () => {
        calls += 1;
        return sample(`event-${calls}`, new Date(nowMilliseconds));
      },
    });

    expect(calls).toBe(2);
    expect(append).toHaveBeenCalledTimes(2);
    expect(rendered.storageErrors).toContain("database is locked[31m");
    expect(rendered.storageErrors.at(-1)).toBeUndefined();
    expect(rendered.closed).toBe(true);
  });
});
