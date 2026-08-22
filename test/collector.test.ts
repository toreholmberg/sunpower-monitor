import { describe, expect, it, vi } from "vitest";

import {
  collectSnapshot,
  failedSnapshot,
  type PvsApi,
} from "../src/collector.js";

function api(overrides: Partial<PvsApi> = {}): PvsApi {
  return {
    login: async () => undefined,
    fetchLiveData: async () => ({
      "/sys/livedata/time": 1787256000,
      "/sys/livedata/pv_p": 1.5,
      "/sys/livedata/pv_en": 40000,
    }),
    fetchInverters: async () => ({
      "/sys/devices/inverter/0/sn": "E0001",
      "/sys/devices/inverter/0/p3phsumKw": 0.25,
      "/sys/devices/inverter/0/msmtEps": "2026-08-20T20:00:00Z",
    }),
    fetchMeters: async () => ({
      "/sys/devices/meter/0/sn": "PVS6M0001p",
      "/sys/devices/meter/0/prodMdlNm": "PVS6M0400p",
      "/sys/devices/meter/0/p3phsumKw": -1.5,
      "/sys/devices/meter/0/negLtea3phsumKwh": 20_000,
      "/sys/devices/meter/0/netLtea3phsumKwh": -20_000,
      "/sys/devices/meter/0/msmtEps": "2026-08-20T20:00:00Z",
    }),
    fetchDeviceList: async () => ({
      devices: [
        { DEVICE_TYPE: "PVS", STATE: "working", dl_comm_err: 0 },
        { TYPE: "SOLARBRIDGE", SERIAL: "E0001", STATE: "working" },
      ],
    }),
    ...overrides,
  };
}

describe("snapshot collection", () => {
  it("creates a complete, versioned remote-event shape", async () => {
    const times = [
      new Date("2026-08-20T20:00:01.000Z"),
      new Date("2026-08-20T20:00:01.125Z"),
    ];
    const result = await collectSnapshot(api(), {
      eventId: () => "event-1",
      now: () => {
        const time = times.shift();
        if (!time) {
          throw new Error("Test clock exhausted");
        }
        return time;
      },
    });

    expect(result).toMatchObject({
      eventId: "event-1",
      schemaVersion: 1,
      collectedAt: "2026-08-20T20:00:01.000Z",
      status: "success",
      durationMs: 125,
      site: { solarOutputKw: 1.5, lifetimeSolarKwh: 40000 },
      productionMeter: {
        serial: "PVS6M0001p",
        negativeLifetimeKwh: 20_000,
        netLifetimeKwh: -20_000,
      },
      panels: [{ serial: "E0001", outputW: 250, deviceState: "working" }],
      gateway: { state: "working" },
    });
    expect(result.sourceMeasuredAt).toBe("2026-08-20T20:00:00.000Z");
  });

  it("returns a partial snapshot when the optional device endpoint fails", async () => {
    const result = await collectSnapshot(
      api({
        fetchDeviceList: async () => {
          throw new Error("device list offline\n");
        },
      }),
      {
        eventId: () => "event-2",
        now: () => new Date("2026-08-20T20:00:01.000Z"),
      },
    );

    expect(result.status).toBe("partial");
    expect(result.site?.solarOutputKw).toBe(1.5);
    expect(result.health?.deviceError).toBe("device list offline");
  });

  it("keeps site and inverter data when the meter endpoint fails", async () => {
    const result = await collectSnapshot(
      api({
        fetchMeters: async () => {
          throw new Error("meter endpoint offline\n");
        },
      }),
      {
        eventId: () => "event-meter-partial",
        now: () => new Date("2026-08-20T20:00:01.000Z"),
      },
    );

    expect(result.status).toBe("partial");
    expect(result.site?.solarOutputKw).toBe(1.5);
    expect(result.panels).toHaveLength(1);
    expect(result.productionMeter).toBeUndefined();
    expect(result.health?.issues).toContain(
      "Production meter endpoint unavailable (meter endpoint offline)",
    );
  });

  it("forwards cancellation to every PVS request", async () => {
    const controller = new AbortController();
    const fetchLiveData = vi.fn(api().fetchLiveData);
    const fetchInverters = vi.fn(api().fetchInverters);
    const fetchMeters = vi.fn(api().fetchMeters);
    const fetchDeviceList = vi.fn(api().fetchDeviceList);

    await collectSnapshot(
      api({ fetchLiveData, fetchInverters, fetchMeters, fetchDeviceList }),
      {
        eventId: () => "event-signal",
        now: () => new Date("2026-08-20T20:00:01.000Z"),
      },
      controller.signal,
    );

    expect(fetchLiveData).toHaveBeenCalledWith(controller.signal);
    expect(fetchInverters).toHaveBeenCalledWith(controller.signal);
    expect(fetchMeters).toHaveBeenCalledWith(controller.signal);
    expect(fetchDeviceList).toHaveBeenCalledWith(controller.signal);
  });

  it("creates a credential-free failed attempt", () => {
    const result = failedSnapshot(
      new Error("socket failed for serial ZT12345"),
      new Date("2026-08-20T20:00:01.000Z"),
      "event-failed",
      50,
    );
    expect(result).toEqual({
      eventId: "event-failed",
      schemaVersion: 1,
      collectedAt: "2026-08-20T20:00:01.000Z",
      status: "failed",
      panels: [],
      error: "Collection failed.",
      durationMs: 50,
    });
  });
});
