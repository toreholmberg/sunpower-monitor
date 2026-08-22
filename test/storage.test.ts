import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";

import { SqliteMetricsStore } from "../src/storage.js";
import type { Snapshot } from "../src/types.js";

function databasePath(): string {
  return join(
    mkdtempSync(join(tmpdir(), "sunpower-metrics-test-")),
    "sunpower-metrics.sqlite3",
  );
}

function snapshot(
  eventId: string,
  collectedAt: string,
  solarOutputKw: number,
  lifetimeSolarKwh: number,
  status: Snapshot["status"] = "success",
  productionMeter: Snapshot["productionMeter"] = {
    serial: "PVS6M0001p",
    model: "PVS6M0400p",
    powerKw: -solarOutputKw,
    positiveLifetimeKwh: lifetimeSolarKwh,
    negativeLifetimeKwh: 0,
    netLifetimeKwh: lifetimeSolarKwh,
    measuredAt: collectedAt,
  },
): Snapshot {
  return {
    eventId,
    schemaVersion: 1,
    collectedAt,
    sourceMeasuredAt: collectedAt,
    status,
    site: {
      solarOutputKw,
      lifetimeSolarKwh,
      siteLoadKw: 1.5,
      netGridKw: -0.5,
      batteryPowerKw: null,
      batterySocPct: null,
      sourceTimestamp: Date.parse(collectedAt) / 1000,
    },
    productionMeter,
    panels: [
      {
        serial: "E0001",
        outputW: solarOutputKw * 1000,
        powerSource: "p3phsumKw",
        panelDcW: solarOutputKw * 1050,
        inverterAcW: solarOutputKw * 1000,
        dcVoltageV: 42,
        dcCurrentA: 5,
        acVoltageV: 240,
        temperatureC: 36,
        lifetimeKwh: 500,
        measuredAt: collectedAt,
        deviceState: "working",
        stateDescription: "Working",
      },
    ],
    gateway: {
      state: "working",
      description: "Working",
      diagnostics: { dlCommErr: 0, dlErrCount: 0 },
    },
    health: {
      productionChecksActive: true,
      medianOutputW: solarOutputKw * 1000,
      gatewayState: "working",
      workingStateCount: 1,
      stateCount: 1,
      freshCount: 1,
      timestampCount: 1,
      diagnostics: { dlCommErr: 0, dlErrCount: 0 },
      deviceError: "",
      issues: [],
    },
    durationMs: 125,
  };
}

describe("SqliteMetricsStore", () => {
  it("creates versioned tables with WAL and a busy timeout", () => {
    const path = databasePath();
    const store = new SqliteMetricsStore(path);
    store.close();

    const database = new Database(path);
    expect(database.pragma("user_version", { simple: true })).toBe(2);
    expect(database.pragma("journal_mode", { simple: true })).toBe("wal");
    expect(database.pragma("busy_timeout", { simple: true })).toBe(5000);
    const tables = database
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
      )
      .pluck()
      .all();
    expect(tables).toEqual([
      "collection_attempts",
      "gateway_samples",
      "panel_samples",
      "production_meter_samples",
      "site_samples",
    ]);
    database.close();
  });

  it("stores successful, partial, and failed attempts without raw API data", () => {
    const path = databasePath();
    const store = new SqliteMetricsStore(path);
    store.append(snapshot("success-1", "2026-08-20T20:00:00.000Z", 4, 1000));
    store.append(
      snapshot("partial-1", "2026-08-20T20:01:00.000Z", 4.1, 1000.1, "partial"),
    );
    store.append({
      eventId: "failed-1",
      schemaVersion: 1,
      collectedAt: "2026-08-20T20:02:00.000Z",
      status: "failed",
      panels: [],
      error: "Live-data request could not reach the PVS.",
    });
    store.close();

    const database = new Database(path);
    expect(
      database
        .prepare("SELECT status FROM collection_attempts ORDER BY collected_at")
        .pluck()
        .all(),
    ).toEqual(["success", "partial", "failed"]);
    expect(
      database.prepare("SELECT count(*) FROM site_samples").pluck().get(),
    ).toBe(2);
    expect(
      database.prepare("SELECT count(*) FROM panel_samples").pluck().get(),
    ).toBe(2);
    expect(
      database.prepare("SELECT count(*) FROM gateway_samples").pluck().get(),
    ).toBe(2);
    expect(
      database
        .prepare("SELECT name FROM pragma_table_info('collection_attempts')")
        .pluck()
        .all(),
    ).not.toContain("raw_response");
    database.close();
  });

  it("writes each snapshot atomically and enforces event uniqueness", () => {
    const path = databasePath();
    const store = new SqliteMetricsStore(path);
    const duplicatePanels = snapshot(
      "atomic-1",
      "2026-08-20T20:00:00.000Z",
      4,
      1000,
    );
    const firstPanel = duplicatePanels.panels[0];
    if (!firstPanel) {
      throw new Error("Expected fixture panel");
    }
    duplicatePanels.panels.push({ ...firstPanel });

    expect(() => store.append(duplicatePanels)).toThrow();
    expect(() =>
      store.append(snapshot("unique-1", "2026-08-20T20:01:00.000Z", 4, 1000)),
    ).not.toThrow();
    expect(() =>
      store.append(snapshot("unique-1", "2026-08-20T20:02:00.000Z", 4, 1000)),
    ).toThrow();
    store.close();

    const database = new Database(path);
    expect(
      database
        .prepare("SELECT event_id FROM collection_attempts")
        .pluck()
        .all(),
    ).toEqual(["unique-1"]);
    database.close();
  });

  it("canonicalizes valid panel timestamps and stores invalid ones as null", () => {
    const path = databasePath();
    const store = new SqliteMetricsStore(path);
    const offsetTimestamp = snapshot(
      "offset",
      "2026-08-20T20:00:00.000Z",
      4,
      1000,
    );
    const invalidTimestamp = snapshot(
      "invalid",
      "2026-08-20T20:01:00.000Z",
      4,
      1000,
    );
    const offsetPanel = offsetTimestamp.panels[0];
    const invalidPanel = invalidTimestamp.panels[0];
    if (!offsetPanel || !invalidPanel) {
      throw new Error("Expected fixture panels");
    }
    offsetPanel.measuredAt = "2026-08-20T13:00:00-07:00";
    invalidPanel.measuredAt = "not-a-timestamp";

    store.append(offsetTimestamp);
    store.append(invalidTimestamp);
    store.close();

    const database = new Database(path);
    expect(
      database
        .prepare("SELECT measured_at FROM panel_samples ORDER BY event_id")
        .pluck()
        .all(),
    ).toEqual([null, "2026-08-20T20:00:00.000Z"]);
    database.close();
  });

  it("builds a fixed 24-hour solar history from raw samples", () => {
    const path = databasePath();
    const store = new SqliteMetricsStore(path);
    store.append(snapshot("old", "2026-08-19T23:59:59.000Z", 99, 900));
    store.append(snapshot("h0-a", "2026-08-20T00:10:00.000Z", 1, 1000));
    store.append(snapshot("h0-b", "2026-08-20T00:50:00.000Z", 3, 1000.2));
    store.append(
      snapshot("h1", "2026-08-20T01:30:00.000Z", 6, 1000.8, "partial"),
    );
    store.append(snapshot("h23", "2026-08-20T23:59:00.000Z", 2, 1001.5));
    store.append(snapshot("at-now", "2026-08-21T00:00:00.000Z", 99, 9999));

    const history = store.getSolarHistory24h(
      new Date("2026-08-21T00:00:00.000Z"),
    );
    store.close();

    expect(history.hourlySolarKw).toHaveLength(24);
    expect(history.hourlySolarKw[0]).toBe(2);
    expect(history.hourlySolarKw[1]).toBe(6);
    expect(history.hourlySolarKw[2]).toBeNull();
    expect(history.hourlySolarKw[23]).toBe(2);
    expect(history.peakSolarKw).toBe(6);
    expect(history.generatedKwh).toBeCloseTo(1.5);
    expect(history.successfulObservations).toBe(4);
    expect(history.expectedObservations).toBe(1440);
    expect(history.coveragePercent).toBeCloseTo((4 / 1440) * 100);
  });

  it("uses the increasing negative production-meter counter", () => {
    const store = new SqliteMetricsStore(databasePath());
    store.append(
      snapshot("before", "2026-08-20T20:00:00.000Z", 2, 20_425.15, "success", {
        serial: "PVS6M0001p",
        model: "PVS6M0400p",
        powerKw: -2,
        positiveLifetimeKwh: 12,
        negativeLifetimeKwh: 20_000,
        netLifetimeKwh: -19_988,
        measuredAt: "2026-08-20T20:00:00.000Z",
      }),
    );
    store.append(
      snapshot("after", "2026-08-20T21:00:00.000Z", 2, 20_423.65, "success", {
        serial: "PVS6M0001p",
        model: "PVS6M0400p",
        powerKw: -2,
        positiveLifetimeKwh: 12,
        negativeLifetimeKwh: 20_001.5,
        netLifetimeKwh: -19_989.5,
        measuredAt: "2026-08-20T21:00:00.000Z",
      }),
    );

    const history = store.getSolarHistory24h(
      new Date("2026-08-21T00:00:00.000Z"),
    );
    store.close();

    expect(history.generatedKwh).toBeCloseTo(1.5);
  });

  it("uses a decreasing net counter when directional counters are zero placeholders", () => {
    const store = new SqliteMetricsStore(databasePath());
    store.append(
      snapshot("before", "2026-08-20T20:00:00.000Z", 2, 20_425.15, "success", {
        serial: "PVS6M0001p",
        model: "PVS6M0400p",
        powerKw: -2,
        positiveLifetimeKwh: 0,
        negativeLifetimeKwh: 0,
        netLifetimeKwh: 20_425.15,
        measuredAt: "2026-08-20T20:00:00.000Z",
      }),
    );
    store.append(
      snapshot("after", "2026-08-20T21:00:00.000Z", 2, 20_423.65, "success", {
        serial: "PVS6M0001p",
        model: "PVS6M0400p",
        powerKw: -2,
        positiveLifetimeKwh: 0,
        negativeLifetimeKwh: 0,
        netLifetimeKwh: 20_423.65,
        measuredAt: "2026-08-20T21:00:00.000Z",
      }),
    );

    const history = store.getSolarHistory24h(
      new Date("2026-08-21T00:00:00.000Z"),
    );
    store.close();

    expect(history.generatedKwh).toBeCloseTo(1.5);
  });

  it("detects a decreasing net counter when each change is below the jitter tolerance", () => {
    const store = new SqliteMetricsStore(databasePath());
    const meter = {
      serial: "PVS6M0001p",
      model: "PVS6M0400p",
      powerKw: -0.03,
      positiveLifetimeKwh: null,
      negativeLifetimeKwh: null,
      measuredAt: null,
    };
    const readings = [100, 99.9995, 99.999, 99.9985];

    for (const [index, netLifetimeKwh] of readings.entries()) {
      const collectedAt = new Date(
        Date.parse("2026-08-20T20:00:00.000Z") + index * 60_000,
      ).toISOString();
      store.append(
        snapshot(`reading-${index}`, collectedAt, 0.03, 100, "success", {
          ...meter,
          netLifetimeKwh,
        }),
      );
    }

    const history = store.getSolarHistory24h(
      new Date("2026-08-21T00:00:00.000Z"),
    );
    store.close();

    expect(history.generatedKwh).toBeCloseTo(0.0015, 6);
  });

  it("does not report generated energy after a meter counter rollback", () => {
    const store = new SqliteMetricsStore(databasePath());
    store.append(snapshot("before", "2026-08-20T20:00:00.000Z", 2, 1000));
    store.append(snapshot("forward", "2026-08-20T21:00:00.000Z", 2, 1001));
    store.append(snapshot("rollback", "2026-08-20T22:00:00.000Z", 2, 999));

    const history = store.getSolarHistory24h(
      new Date("2026-08-21T00:00:00.000Z"),
    );
    store.close();

    expect(history.generatedKwh).toBeNull();
  });

  it("does not combine counters from different production meters", () => {
    const store = new SqliteMetricsStore(databasePath());
    store.append(snapshot("before", "2026-08-20T20:00:00.000Z", 2, 1000));
    store.append(
      snapshot("after", "2026-08-20T21:00:00.000Z", 2, 1001, "success", {
        serial: "PVS6M0002p",
        model: "PVS6M0400p",
        powerKw: -2,
        positiveLifetimeKwh: 1001,
        negativeLifetimeKwh: 0,
        netLifetimeKwh: 1001,
        measuredAt: "2026-08-20T21:00:00.000Z",
      }),
    );

    const history = store.getSolarHistory24h(
      new Date("2026-08-21T00:00:00.000Z"),
    );
    store.close();

    expect(history.generatedKwh).toBeNull();
  });

  it("rejects an old database instead of migrating it", () => {
    const path = databasePath();
    const database = new Database(path);
    database.pragma("user_version = 1");
    database.close();

    expect(() => new SqliteMetricsStore(path)).toThrow(
      "Reset the metrics database",
    );
  });

  it("returns an empty history shape when there are no samples", () => {
    const store = new SqliteMetricsStore(databasePath());
    const history = store.getSolarHistory24h(
      new Date("2026-08-21T00:00:00.000Z"),
    );
    store.close();

    expect(history.hourlySolarKw).toEqual(
      Array.from({ length: 24 }, () => null),
    );
    expect(history.peakSolarKw).toBeNull();
    expect(history.generatedKwh).toBeNull();
    expect(history.successfulObservations).toBe(0);
    expect(history.coveragePercent).toBe(0);
  });
});
