import { describe, expect, it } from "vitest";

import {
  renderHistory,
  renderMonitorView,
  renderSnapshot,
} from "../src/display.js";
import type { Snapshot, SolarHistory } from "../src/types.js";

function currentSnapshot(): Snapshot {
  return {
    eventId: "current",
    schemaVersion: 1,
    collectedAt: "2026-08-20T20:00:00.000Z",
    sourceMeasuredAt: "2026-08-20T19:59:58.000Z",
    status: "success",
    site: {
      solarOutputKw: 4.125,
      lifetimeSolarKwh: 40747.8,
      siteLoadKw: 2.25,
      netGridKw: -1.875,
      batteryPowerKw: 0.5,
      batterySocPct: 86,
      sourceTimestamp: 1787255998,
    },
    productionMeter: {
      serial: "PVS6M0001p",
      model: "PVS6M0400p",
      powerKw: -4.125,
      positiveLifetimeKwh: 12,
      negativeLifetimeKwh: 20_406.2,
      netLifetimeKwh: -20_394.2,
      measuredAt: "2026-08-20T19:59:58Z",
    },
    panels: [
      {
        serial: "E0001",
        outputW: 250,
        powerSource: "p3phsumKw",
        panelDcW: null,
        inverterAcW: 250,
        dcVoltageV: 42.5,
        dcCurrentA: 6.6,
        acVoltageV: 247.8,
        temperatureC: 39,
        lifetimeKwh: 701.2,
        measuredAt: "2026-08-20T19:59:58Z",
      },
    ],
    gateway: {
      state: "working",
      description: "Working",
      diagnostics: { dlCommErr: 0 },
    },
    health: {
      productionChecksActive: true,
      medianOutputW: 250,
      gatewayState: "working",
      workingStateCount: 1,
      stateCount: 1,
      freshCount: 1,
      timestampCount: 1,
      diagnostics: { dlCommErr: 0 },
      deviceError: "",
      issues: [],
    },
  };
}

describe("terminal rendering", () => {
  it("prints the current site, panel, and health view", () => {
    const text = renderSnapshot(currentSnapshot());
    expect(text).toContain("Solar output        4.13 kW");
    expect(text).toContain("Site load           2.25 kW");
    expect(text).toContain("Lifetime solar      20406.2 kWh");
    expect(text).toContain("E0001");
    expect(text).toContain("Panel DC");
    expect(text).toContain("Inverter AC");
    expect(text).toContain("281 W");
    expect(text).toContain("250 W");
    const lines = text.split("\n");
    const header = lines.find((line) => line.includes("Inverter serial"));
    const row = lines.find((line) => line.includes("E0001"));
    if (!header || !row) {
      throw new Error("Expected panel header and row");
    }
    expect(lines).toContain(
      "  -- ----------------- --------- ----------- ------ ----- ------ ----- ---------",
    );
    expect(header.indexOf("Panel DC") + "Panel DC".length).toBe(
      row.indexOf("281 W") + "281 W".length,
    );
    expect(header.indexOf("Inverter AC") + "Inverter AC".length).toBe(
      row.indexOf("250 W") + "250 W".length,
    );
    expect(header.indexOf("DC V") + "DC V".length).toBe(
      row.indexOf("42.5") + "42.5".length,
    );
    expect(header.indexOf("Lifetime") + "Lifetime".length).toBe(
      row.indexOf("701.2") + "701.2".length,
    );
    expect(text).toMatch(/Inverter communication errors\s+0/u);
    expect(text).toContain("no active issues detected");
  });

  it("uses complete inverter lifetimes when meter direction is unavailable", () => {
    const snapshot = currentSnapshot();
    delete snapshot.productionMeter;
    const firstPanel = snapshot.panels[0];
    if (!firstPanel) {
      throw new Error("Expected panel fixture");
    }
    snapshot.panels.push({
      ...firstPanel,
      serial: "E0002",
      lifetimeKwh: 698.8,
    });

    expect(renderSnapshot(snapshot)).toContain(
      "Lifetime solar      1400.0 kWh",
    );
  });

  it("ignores zero placeholder meter counters", () => {
    const snapshot = currentSnapshot();
    if (!snapshot.productionMeter) {
      throw new Error("Expected production meter fixture");
    }
    snapshot.productionMeter.powerKw = 4.125;
    snapshot.productionMeter.positiveLifetimeKwh = 0;
    snapshot.productionMeter.negativeLifetimeKwh = 0;
    snapshot.productionMeter.netLifetimeKwh = 20_405.55;

    expect(renderSnapshot(snapshot)).toContain("Lifetime solar      701.2 kWh");
  });

  it("renders a fixed 24-cell solar history", () => {
    const history: SolarHistory = {
      hourlySolarKw: Array.from({ length: 24 }, (_, index) =>
        index < 8 ? null : index === 8 ? -1 : index - 7,
      ),
      peakSolarKw: 16,
      generatedKwh: 24.5,
      successfulObservations: 1380,
      expectedObservations: 1440,
      coveragePercent: (1380 / 1440) * 100,
    };
    const text = renderHistory(history);
    const chart = text
      .split("\n")
      .find((line) => line.trimStart().startsWith("Solar output"));
    expect([...(chart?.trim().split(/\s+/u).at(-1) ?? "")]).toHaveLength(24);
    expect(text).toContain("Peak output         16.00 kW");
    expect(text).toContain("Generated energy    24.50 kWh");
    expect(text).toContain("1,380 / 1,440 (95.8%)");
  });

  it("explains how to collect data when history is empty", () => {
    const text = renderHistory({
      hourlySolarKw: Array.from({ length: 24 }, () => null),
      peakSolarKw: null,
      generatedKwh: null,
      successfulObservations: 0,
      expectedObservations: 1440,
      coveragePercent: 0,
    });
    expect(text).toContain("No history yet. Start `sunpower-monitor monitor`");
  });

  it("keeps the last successful values visible after a failed poll", () => {
    const text = renderMonitorView(
      {
        lastAttempt: {
          eventId: "failed",
          schemaVersion: 1,
          collectedAt: "2026-08-20T20:01:00.000Z",
          status: "failed",
          panels: [],
          error: "Live-data request could not reach the PVS.",
        },
        lastSuccessful: currentSnapshot(),
        connectionState: "disconnected",
        nextPollAt: new Date("2026-08-20T20:02:00.000Z"),
      },
      new Date("2026-08-20T20:01:30.000Z"),
    );
    expect(text).toContain("Connection          disconnected");
    expect(text).toContain("Current data        stale");
    expect(text).toContain("Next poll           30s");
    expect(text).toContain("Solar output        4.13 kW");
  });

  it("shows a terminal-safe storage warning", () => {
    const text = renderMonitorView({
      lastAttempt: currentSnapshot(),
      lastSuccessful: currentSnapshot(),
      connectionState: "connected",
      storageError: "database is locked\u001b[31m",
    });

    expect(text).toContain("Storage             database is locked[31m");
  });
});
