import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";

import { normalizeUtcTimestamp, safeText } from "./domain.js";
import type { MetricsStore, Snapshot, SolarHistory } from "./types.js";

const DATABASE_VERSION = 2;
export const EXPECTED_POLLS_PER_DAY = 1440 as const;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const COUNTER_JITTER_KWH = 0.001;

export class StorageError extends Error {
  override readonly name = "StorageError";
}

interface HistoryRow {
  collected_at: string;
  solar_output_kw: number | null;
  meter_serial: string | null;
  positive_lifetime_kwh: number | null;
  negative_lifetime_kwh: number | null;
  net_lifetime_kwh: number | null;
}

interface CounterAssessment {
  delta: number | null;
  span: number;
}

type CounterDirection = 1 | -1;

function monotonicCounterDelta(
  values: number[],
  direction: CounterDirection,
): number | null {
  const first = values[0];
  const last = values.at(-1);
  if (first === undefined || last === undefined || values.length < 2) {
    return null;
  }

  let furthest = first;
  for (const value of values.slice(1)) {
    const movement = (value - furthest) * direction;
    if (movement < -COUNTER_JITTER_KWH) {
      return null;
    }
    if (movement > 0) {
      furthest = value;
    }
  }
  return Math.max(0, (last - first) * direction);
}

function increasingCounter(values: number[]): CounterAssessment | undefined {
  if (values.length < 2) {
    return undefined;
  }
  const span = Math.max(...values) - Math.min(...values);
  return {
    delta: monotonicCounterDelta(values, 1),
    span,
  };
}

function netCounterDelta(values: number[]): number | null {
  if (values.length < 2) {
    return null;
  }
  const first = values[0] ?? 0;
  const last = values.at(-1) ?? first;
  const direction = last >= first ? 1 : -1;
  return monotonicCounterDelta(values, direction);
}

function generatedEnergy(rows: HistoryRow[]): number | null {
  const meterRows = rows.filter(
    (row): row is HistoryRow & { meter_serial: string } =>
      row.meter_serial !== null,
  );
  if (
    meterRows.length < 2 ||
    new Set(meterRows.map((row) => row.meter_serial)).size !== 1
  ) {
    return null;
  }

  const positive = increasingCounter(
    meterRows
      .map((row) => row.positive_lifetime_kwh)
      .filter((value): value is number => value !== null),
  );
  const negative = increasingCounter(
    meterRows
      .map((row) => row.negative_lifetime_kwh)
      .filter((value): value is number => value !== null),
  );
  const directional = [positive, negative]
    .filter((value): value is CounterAssessment => value !== undefined)
    .sort((left, right) => right.span - left.span)[0];
  if (directional && directional.span > COUNTER_JITTER_KWH) {
    return directional.delta;
  }
  if (directional?.delta === null) {
    return null;
  }

  const netValues = meterRows
    .map((row) => row.net_lifetime_kwh)
    .filter((value): value is number => value !== null);
  if (netValues.length >= 2) {
    return netCounterDelta(netValues);
  }
  return directional?.delta ?? null;
}

function utcTimestamp(value: string, field: string): string {
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds)) {
    throw new StorageError(`${field} must be a valid timestamp.`);
  }
  return new Date(milliseconds).toISOString();
}

export class SqliteMetricsStore implements MetricsStore {
  private readonly database: Database.Database;

  constructor(readonly path: string) {
    try {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      this.database = new Database(path);
      this.database.pragma("busy_timeout = 5000");
      this.database.pragma("journal_mode = WAL");
      this.database.pragma("foreign_keys = ON");
      this.migrate();
    } catch (error) {
      throw new StorageError(
        `Could not open the metrics database: ${error instanceof Error ? error.message : "unknown error"}`,
      );
    }
  }

  private migrate(): void {
    const currentVersion = this.database.pragma("user_version", {
      simple: true,
    });
    if (
      typeof currentVersion !== "number" ||
      currentVersion > DATABASE_VERSION
    ) {
      throw new StorageError(
        "The metrics database was created by a newer version of this CLI.",
      );
    }
    if (currentVersion !== 0 && currentVersion !== DATABASE_VERSION) {
      throw new StorageError(
        "The metrics database uses an older schema. Reset the metrics database to start fresh.",
      );
    }
    if (currentVersion === 0) {
      this.database.transaction(() => {
        this.database.exec(`
          CREATE TABLE collection_attempts (
            event_id TEXT PRIMARY KEY,
            schema_version INTEGER NOT NULL CHECK (schema_version = 1),
            collected_at TEXT NOT NULL,
            source_measured_at TEXT,
            status TEXT NOT NULL CHECK (status IN ('success', 'partial', 'failed')),
            error TEXT,
            duration_ms INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0),
            health_json TEXT
          );

          CREATE TABLE site_samples (
            event_id TEXT PRIMARY KEY REFERENCES collection_attempts(event_id) ON DELETE CASCADE,
            solar_output_kw REAL,
            lifetime_solar_kwh REAL,
            site_load_kw REAL,
            net_grid_kw REAL,
            battery_power_kw REAL,
            battery_soc_pct REAL,
            source_timestamp INTEGER
          );

          CREATE TABLE panel_samples (
            event_id TEXT NOT NULL REFERENCES collection_attempts(event_id) ON DELETE CASCADE,
            serial TEXT NOT NULL,
            output_w REAL,
            power_source TEXT,
            dc_voltage_v REAL,
            dc_current_a REAL,
            ac_voltage_v REAL,
            temperature_c REAL,
            lifetime_kwh REAL,
            measured_at TEXT,
            device_state TEXT,
            state_description TEXT,
            PRIMARY KEY (event_id, serial)
          );

          CREATE TABLE production_meter_samples (
            event_id TEXT PRIMARY KEY REFERENCES collection_attempts(event_id) ON DELETE CASCADE,
            serial TEXT NOT NULL,
            model TEXT NOT NULL,
            power_kw REAL,
            positive_lifetime_kwh REAL,
            negative_lifetime_kwh REAL,
            net_lifetime_kwh REAL,
            measured_at TEXT
          );

          CREATE TABLE gateway_samples (
            event_id TEXT PRIMARY KEY REFERENCES collection_attempts(event_id) ON DELETE CASCADE,
            state TEXT NOT NULL,
            description TEXT NOT NULL,
            dl_comm_err INTEGER,
            dl_err_count INTEGER,
            dl_scan_time INTEGER,
            dl_skipped_scans INTEGER,
            dl_untransmitted INTEGER
          );

          CREATE INDEX idx_collection_attempts_collected_at
            ON collection_attempts(collected_at);
          CREATE INDEX idx_panel_samples_history
            ON panel_samples(serial, event_id);
        `);
        this.database.pragma(`user_version = ${DATABASE_VERSION}`);
      })();
    }
  }

  append(snapshot: Snapshot): void {
    const collectedAt = utcTimestamp(snapshot.collectedAt, "collectedAt");
    const sourceMeasuredAt = snapshot.sourceMeasuredAt
      ? utcTimestamp(snapshot.sourceMeasuredAt, "sourceMeasuredAt")
      : null;

    const writeSnapshot = this.database.transaction(() => {
      this.database
        .prepare(
          `INSERT INTO collection_attempts (
            event_id, schema_version, collected_at, source_measured_at,
            status, error, duration_ms, health_json
          ) VALUES (
            @eventId, @schemaVersion, @collectedAt, @sourceMeasuredAt,
            @status, @error, @durationMs, @healthJson
          )`,
        )
        .run({
          eventId: snapshot.eventId,
          schemaVersion: snapshot.schemaVersion,
          collectedAt,
          sourceMeasuredAt,
          status: snapshot.status,
          error: snapshot.error ? safeText(snapshot.error, 500) : null,
          durationMs: snapshot.durationMs ?? null,
          healthJson: snapshot.health ? JSON.stringify(snapshot.health) : null,
        });

      if (snapshot.site) {
        this.database
          .prepare(
            `INSERT INTO site_samples (
              event_id, solar_output_kw, lifetime_solar_kwh, site_load_kw,
              net_grid_kw, battery_power_kw, battery_soc_pct, source_timestamp
            ) VALUES (
              @eventId, @solarOutputKw, @lifetimeSolarKwh, @siteLoadKw,
              @netGridKw, @batteryPowerKw, @batterySocPct, @sourceTimestamp
            )`,
          )
          .run({
            eventId: snapshot.eventId,
            solarOutputKw: snapshot.site.solarOutputKw,
            lifetimeSolarKwh: snapshot.site.lifetimeSolarKwh,
            siteLoadKw: snapshot.site.siteLoadKw,
            netGridKw: snapshot.site.netGridKw,
            batteryPowerKw: snapshot.site.batteryPowerKw,
            batterySocPct: snapshot.site.batterySocPct,
            sourceTimestamp: snapshot.site.sourceTimestamp,
          });
      }

      if (snapshot.productionMeter) {
        this.database
          .prepare(
            `INSERT INTO production_meter_samples (
              event_id, serial, model, power_kw, positive_lifetime_kwh,
              negative_lifetime_kwh, net_lifetime_kwh, measured_at
            ) VALUES (
              @eventId, @serial, @model, @powerKw, @positiveLifetimeKwh,
              @negativeLifetimeKwh, @netLifetimeKwh, @measuredAt
            )`,
          )
          .run({
            eventId: snapshot.eventId,
            serial: snapshot.productionMeter.serial,
            model: snapshot.productionMeter.model,
            powerKw: snapshot.productionMeter.powerKw,
            positiveLifetimeKwh: snapshot.productionMeter.positiveLifetimeKwh,
            negativeLifetimeKwh: snapshot.productionMeter.negativeLifetimeKwh,
            netLifetimeKwh: snapshot.productionMeter.netLifetimeKwh,
            measuredAt: normalizeUtcTimestamp(
              snapshot.productionMeter.measuredAt,
            ),
          });
      }

      const insertPanel = this.database.prepare(
        `INSERT INTO panel_samples (
          event_id, serial, output_w, power_source, dc_voltage_v, dc_current_a,
          ac_voltage_v, temperature_c, lifetime_kwh, measured_at,
          device_state, state_description
        ) VALUES (
          @eventId, @serial, @outputW, @powerSource, @dcVoltageV, @dcCurrentA,
          @acVoltageV, @temperatureC, @lifetimeKwh, @measuredAt,
          @deviceState, @stateDescription
        )`,
      );
      for (const panel of snapshot.panels) {
        insertPanel.run({
          eventId: snapshot.eventId,
          serial: panel.serial,
          outputW: panel.outputW,
          powerSource: panel.powerSource,
          dcVoltageV: panel.dcVoltageV,
          dcCurrentA: panel.dcCurrentA,
          acVoltageV: panel.acVoltageV,
          temperatureC: panel.temperatureC,
          lifetimeKwh: panel.lifetimeKwh,
          measuredAt: normalizeUtcTimestamp(panel.measuredAt),
          deviceState: panel.deviceState ?? null,
          stateDescription: panel.stateDescription ?? null,
        });
      }

      if (snapshot.gateway) {
        const diagnostics = snapshot.gateway.diagnostics;
        this.database
          .prepare(
            `INSERT INTO gateway_samples (
              event_id, state, description, dl_comm_err, dl_err_count,
              dl_scan_time, dl_skipped_scans, dl_untransmitted
            ) VALUES (
              @eventId, @state, @description, @dlCommErr, @dlErrCount,
              @dlScanTime, @dlSkippedScans, @dlUntransmitted
            )`,
          )
          .run({
            eventId: snapshot.eventId,
            state: snapshot.gateway.state,
            description: snapshot.gateway.description,
            dlCommErr: diagnostics.dlCommErr ?? null,
            dlErrCount: diagnostics.dlErrCount ?? null,
            dlScanTime: diagnostics.dlScanTime ?? null,
            dlSkippedScans: diagnostics.dlSkippedScans ?? null,
            dlUntransmitted: diagnostics.dlUntransmitted ?? null,
          });
      }
    });

    try {
      writeSnapshot();
    } catch (error) {
      throw new StorageError(
        `Could not save the metrics sample: ${error instanceof Error ? error.message : "unknown error"}`,
      );
    }
  }

  getSolarHistory24h(now: Date): SolarHistory {
    if (!Number.isFinite(now.getTime())) {
      throw new StorageError("History requires a valid current time.");
    }
    const endMilliseconds = now.getTime();
    const startMilliseconds = endMilliseconds - DAY_MS;
    const rows = this.database
      .prepare(
        `SELECT a.collected_at, s.solar_output_kw,
                m.serial AS meter_serial,
                m.positive_lifetime_kwh,
                m.negative_lifetime_kwh,
                m.net_lifetime_kwh
         FROM collection_attempts a
         JOIN site_samples s ON s.event_id = a.event_id
         LEFT JOIN production_meter_samples m ON m.event_id = a.event_id
         WHERE a.status IN ('success', 'partial')
           AND a.collected_at >= ? AND a.collected_at < ?
         ORDER BY a.collected_at`,
      )
      .all(
        new Date(startMilliseconds).toISOString(),
        now.toISOString(),
      ) as HistoryRow[];

    const hourlyValues = Array.from({ length: 24 }, () => [] as number[]);
    let peakSolarKw: number | null = null;

    for (const row of rows) {
      const collectedMilliseconds = Date.parse(row.collected_at);
      const hour = Math.floor(
        (collectedMilliseconds - startMilliseconds) / HOUR_MS,
      );
      if (
        hour >= 0 &&
        hour < 24 &&
        row.solar_output_kw !== null &&
        Number.isFinite(row.solar_output_kw)
      ) {
        hourlyValues[hour]?.push(row.solar_output_kw);
        peakSolarKw =
          peakSolarKw === null
            ? row.solar_output_kw
            : Math.max(peakSolarKw, row.solar_output_kw);
      }
    }

    const hourlySolarKw = hourlyValues.map((values) =>
      values.length === 0
        ? null
        : values.reduce((sum, value) => sum + value, 0) / values.length,
    );
    const generatedKwh = generatedEnergy(rows);
    const successfulObservations = rows.length;

    return {
      hourlySolarKw,
      peakSolarKw,
      generatedKwh,
      successfulObservations,
      expectedObservations: EXPECTED_POLLS_PER_DAY,
      coveragePercent: (successfulObservations / EXPECTED_POLLS_PER_DAY) * 100,
    };
  }

  close(): void {
    this.database.close();
  }
}
