import { describe, expect, it } from "vitest";

import {
  assessHealth,
  normalizeDeviceHealth,
  normalizeHost,
  normalizeInverters,
  normalizeLiveData,
  normalizeMeters,
  passwordFromSerial,
  selectProductionMeter,
} from "../src/domain.js";

describe("configuration validation", () => {
  it("accepts a plain RFC1918 IPv4 address", () => {
    expect(normalizeHost(" 192.168.1.42 ")).toBe("192.168.1.42");
    expect(normalizeHost("10.0.0.2")).toBe("10.0.0.2");
    expect(normalizeHost("172.31.255.254")).toBe("172.31.255.254");
  });

  it.each([
    "https://192.168.1.42",
    "pvs.local",
    "192.168.1.42/path",
    "192.168.001.42",
    "8.8.8.8",
  ])("rejects an unsafe PVS host: %s", (host) => {
    expect(() => normalizeHost(host)).toThrow();
  });

  it("derives the owner password from the final five serial characters", () => {
    expect(passwordFromSerial("ZT1234567890A1234")).toBe("A1234");
  });

  it("rejects short and non-alphanumeric serials", () => {
    expect(() => passwordFromSerial("1234")).toThrow();
    expect(() => passwordFromSerial("ZT123-45678")).toThrow();
  });
});

describe("live data normalization", () => {
  it("normalizes available metrics", () => {
    expect(
      normalizeLiveData({
        "/sys/livedata/time": "1755721800",
        "/sys/livedata/pv_p": "4.125",
        "/sys/livedata/pv_en": "40747.875",
        "/sys/livedata/site_load_p": "2.250",
        "/sys/livedata/net_p": "-1.875",
        "/sys/livedata/ess_p": "0.5",
        "/sys/livedata/soc": "0.86",
      }),
    ).toEqual({
      solarOutputKw: 4.125,
      lifetimeSolarKwh: 40747.875,
      siteLoadKw: 2.25,
      netGridKw: -1.875,
      batteryPowerKw: 0.5,
      batterySocPct: 86,
      sourceTimestamp: 1755721800,
    });
  });

  it("uses null for missing and invalid values", () => {
    const metrics = normalizeLiveData({ "/sys/livedata/pv_p": "not-a-number" });
    expect(metrics.solarOutputKw).toBeNull();
    expect(metrics.siteLoadKw).toBeNull();
    expect(metrics.sourceTimestamp).toBeNull();
  });
});

describe("inverter normalization", () => {
  it("normalizes and sorts flat per-panel metrics", () => {
    const panels = normalizeInverters({
      "/sys/devices/inverter/1/sn": "E0002",
      "/sys/devices/inverter/1/p3phsumKw": 0.25,
      "/sys/devices/inverter/1/pMppt1Kw": 0.28,
      "/sys/devices/inverter/1/vMppt1V": 42.5,
      "/sys/devices/inverter/1/iMppt1A": 6.6,
      "/sys/devices/inverter/1/vln3phavgV": 247.8,
      "/sys/devices/inverter/1/tHtsnkDegc": 39,
      "/sys/devices/inverter/1/ltea3phsumKwh": 701.2,
      "/sys/devices/inverter/1/msmtEps": "2026-08-20T20:30:00Z",
      "/sys/devices/inverter/0/sn": "E0001",
      "/sys/devices/inverter/0/pMppt1Kw": 0.2,
      "/sys/devices/meter/0/p3phsumKw": 1.23,
    });

    expect(panels.map((panel) => panel.serial)).toEqual(["E0001", "E0002"]);
    expect(panels[0]).toMatchObject({ outputW: 200, powerSource: "pMppt1Kw" });
    expect(panels[1]).toMatchObject({
      outputW: 250,
      powerSource: "p3phsumKw",
      panelDcW: 280,
      inverterAcW: 250,
      dcVoltageV: 42.5,
      dcCurrentA: 6.6,
      acVoltageV: 247.8,
      temperatureC: 39,
      lifetimeKwh: 701.2,
      measuredAt: "2026-08-20T20:30:00.000Z",
    });
  });

  it("supports packed records from older firmware", () => {
    const panels = normalizeInverters({
      "/sys/devices/3": JSON.stringify({ sn: "LEGACY", pMppt1Kw: "0.123" }),
    });
    expect(panels[0]).toMatchObject({ serial: "LEGACY", outputW: 123 });
  });

  it.each([
    ["2026-08-20T13:30:00-07:00", "2026-08-20T20:30:00.000Z"],
    ["2026-08-20T20:30:00", "2026-08-20T20:30:00.000Z"],
    ["2026-02-30T20:30:00Z", null],
    ["not-a-timestamp", null],
  ])("normalizes panel timestamp %s to UTC", (timestamp, expected) => {
    const panels = normalizeInverters({
      "/sys/devices/inverter/0/sn": "E0001",
      "/sys/devices/inverter/0/msmtEps": timestamp,
    });

    expect(panels[0]?.measuredAt).toBe(expected);
  });
});

describe("production meter normalization", () => {
  it("normalizes meter counters and selects the production meter", () => {
    const meters = normalizeMeters({
      "/sys/devices/meter/1/sn": "PVS6M0001c",
      "/sys/devices/meter/1/prodMdlNm": "PVS6M0400c",
      "/sys/devices/meter/1/p3phsumKw": 1.4,
      "/sys/devices/meter/1/netLtea3phsumKwh": 6000,
      "/sys/devices/meter/0/sn": "PVS6M0001p",
      "/sys/devices/meter/0/prodMdlNm": "PVS6M0400p",
      "/sys/devices/meter/0/p3phsumKw": -2.25,
      "/sys/devices/meter/0/posLtea3phsumKwh": 12,
      "/sys/devices/meter/0/negLtea3phsumKwh": 20_406.5,
      "/sys/devices/meter/0/netLtea3phsumKwh": -20_394.5,
      "/sys/devices/meter/0/msmtEps": "2026-08-22T22:00:00Z",
    });

    expect(selectProductionMeter(meters, 2.25)).toEqual({
      serial: "PVS6M0001p",
      model: "PVS6M0400p",
      powerKw: -2.25,
      positiveLifetimeKwh: 12,
      negativeLifetimeKwh: 20_406.5,
      netLifetimeKwh: -20_394.5,
      measuredAt: "2026-08-22T22:00:00.000Z",
    });
  });

  it("falls back to the meter whose power matches live production", () => {
    const meters = normalizeMeters({
      "/sys/devices/meter/0/sn": "meter-a",
      "/sys/devices/meter/0/p3phsumKw": -3.1,
      "/sys/devices/meter/1/sn": "meter-b",
      "/sys/devices/meter/1/p3phsumKw": 0.8,
    });

    expect(selectProductionMeter(meters, 3)?.serial).toBe("meter-a");
  });

  it("prefers labeled production meters when several meters match power", () => {
    const meters = normalizeMeters({
      "/sys/devices/meter/0/sn": "production-a",
      "/sys/devices/meter/0/prodMdlNm": "PVS6M0400p",
      "/sys/devices/meter/0/p3phsumKw": -2,
      "/sys/devices/meter/1/sn": "production-b",
      "/sys/devices/meter/1/prodMdlNm": "PVS6M0400p",
      "/sys/devices/meter/1/p3phsumKw": -2.8,
      "/sys/devices/meter/2/sn": "consumption",
      "/sys/devices/meter/2/prodMdlNm": "PVS6M0400c",
      "/sys/devices/meter/2/p3phsumKw": -3,
    });

    expect(selectProductionMeter(meters, 3)?.serial).toBe("production-b");
  });
});

describe("health assessment", () => {
  it("detects device state, stale data, output outliers, and missing telemetry", () => {
    const panels = [
      { serial: "E0001", outputW: 100, measuredAt: "2026-08-20T20:34:30Z" },
      { serial: "E0002", outputW: 100, measuredAt: "2026-08-20T20:34:20Z" },
      { serial: "E0003", outputW: 30, measuredAt: "2026-08-20T20:20:00Z" },
    ];
    const devices = normalizeDeviceHealth({
      devices: [
        {
          DEVICE_TYPE: "PVS",
          STATE: "error",
          STATEDESCR: "Storage full",
          dl_comm_err: "12",
          dl_err_count: "0",
          dl_skipped_scans: "1",
        },
        { TYPE: "SOLARBRIDGE", SERIAL: "E0001", STATE: "working" },
        { TYPE: "SOLARBRIDGE", SERIAL: "E0002", STATE: "working" },
        {
          TYPE: "SOLARBRIDGE",
          SERIAL: "E0003",
          STATE: "error",
          STATEDESCR: "No AC\u001b[31m\n",
        },
        { TYPE: "SOLARBRIDGE", SERIAL: "E0004", STATE: "working" },
      ],
    });

    const health = assessHealth(
      panels,
      devices,
      new Date("2026-08-20T20:35:00Z").getTime() / 1000,
    );

    expect(health.productionChecksActive).toBe(true);
    expect(health.workingStateCount).toBe(3);
    expect(health.stateCount).toBe(4);
    expect(health.freshCount).toBe(2);
    expect(health.timestampCount).toBe(3);
    expect(health.diagnostics).toMatchObject({
      dlCommErr: 12,
      dlSkippedScans: 1,
    });
    expect(health.issues.join("\n")).toContain(
      "E0003: device state error (No AC[31m)",
    );
    expect(health.issues.join("\n")).toContain(
      "E0003: telemetry is 15 minutes old",
    );
    expect(health.issues.join("\n")).toContain(
      "E0003: output 30 W is below 85% of the 100 W median",
    );
    expect(health.issues.join("\n")).toContain(
      "E0004: no Varserver inverter telemetry",
    );
    expect(health.issues.join("\n")).toContain(
      "Gateway: state error (Storage full)",
    );
  });

  it("suppresses panel alerts while production is below the 25 W median", () => {
    const panels = [
      { serial: "E0001", outputW: 2, measuredAt: "2026-08-20T08:00:00Z" },
      { serial: "E0002", outputW: 0, measuredAt: "2026-08-20T08:00:00Z" },
    ];
    const devices = normalizeDeviceHealth({
      devices: [
        { DEVICE_TYPE: "PVS", STATE: "working" },
        {
          TYPE: "SOLARBRIDGE",
          SERIAL: "E0001",
          STATE: "error",
          STATEDESCR: "Low light",
        },
        {
          TYPE: "SOLARBRIDGE",
          SERIAL: "E0002",
          STATE: "error",
          STATEDESCR: "Low light",
        },
      ],
    });

    const health = assessHealth(
      panels,
      devices,
      new Date("2026-08-20T20:35:00Z").getTime() / 1000,
    );
    expect(health.productionChecksActive).toBe(false);
    expect(health.issues).toEqual([]);
  });

  it("removes terminal controls and direction characters from device text", () => {
    const health = normalizeDeviceHealth({
      devices: [
        {
          TYPE: "SOLARBRIDGE",
          SERIAL: "E0001",
          STATE: "error",
          STATEDESCR: "spoof\u202Etext\u001b[31m",
        },
      ],
    });
    expect(health.inverters.E0001?.description).toBe("spooftext[31m");
  });

  it("truncates numeric diagnostic counters like the Python client", () => {
    const health = normalizeDeviceHealth({
      devices: [
        {
          DEVICE_TYPE: "PVS",
          STATE: "working",
          dl_comm_err: 3.9,
          dl_err_count: "4.9",
        },
      ],
    });

    expect(health.gateway?.diagnostics.dlCommErr).toBe(3);
    expect(health.gateway?.diagnostics.dlErrCount).toBeUndefined();
  });
});
