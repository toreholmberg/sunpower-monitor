import { safeText } from "./domain.js";
import type { Snapshot, SolarHistory } from "./types.js";

const SPARKLINE = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"];
const DIAGNOSTIC_LABELS = {
  dlCommErr: "Inverter communication errors",
  dlErrCount: "General errors",
  dlScanTime: "Last scan time",
  dlSkippedScans: "Skipped scans",
  dlUntransmitted: "Untransmitted records",
} as const;
const PANEL_COLUMN_WIDTHS = [2, 17, 9, 11, 6, 5, 6, 5, 9] as const;

function panelRow(values: string[], alignSerial = false): string {
  return `  ${values
    .map((value, index) => {
      const width = PANEL_COLUMN_WIDTHS[index] ?? value.length;
      return alignSerial && index === 1
        ? value.padEnd(width)
        : value.padStart(width);
    })
    .join(" ")}`;
}

export interface MonitorViewState {
  lastAttempt?: Snapshot;
  lastSuccessful?: Snapshot;
  connectionState: "connected" | "disconnected" | "connecting";
  nextPollAt?: Date;
  storageError?: string;
}

function metric(
  value: number | null | undefined,
  unit: string,
  digits = 2,
): string {
  return value === null || value === undefined
    ? "unavailable"
    : `${value.toFixed(digits)} ${unit}`;
}

function tableValue(value: number | null | undefined, digits = 1): string {
  return value === null || value === undefined ? "-" : value.toFixed(digits);
}

function panelDcPowerW(panel: Snapshot["panels"][number]): number | null {
  if (panel.panelDcW !== null) {
    return panel.panelDcW;
  }
  if (panel.dcVoltageV === null || panel.dcCurrentA === null) {
    return null;
  }
  return panel.dcVoltageV * panel.dcCurrentA;
}

function lifetimeSolarKwh(snapshot: Snapshot): number | null {
  const meter = snapshot.productionMeter;
  const meterLifetimes = [
    meter?.positiveLifetimeKwh,
    meter?.negativeLifetimeKwh,
  ].filter(
    (value): value is number =>
      value !== null && value !== undefined && value > 0,
  );
  if (meterLifetimes.length > 0) {
    return Math.max(...meterLifetimes);
  }
  if (
    snapshot.panels.length > 0 &&
    snapshot.panels.every((panel) => panel.lifetimeKwh !== null)
  ) {
    return snapshot.panels.reduce(
      (total, panel) => total + (panel.lifetimeKwh ?? 0),
      0,
    );
  }
  return null;
}

function renderSite(snapshot: Snapshot): string[] {
  if (!snapshot.site) {
    return ["Current metrics", "  unavailable"];
  }
  const site = snapshot.site;
  const lines = [
    "Current metrics",
    `  Solar output        ${metric(site.solarOutputKw, "kW")}`,
    `  Site load           ${metric(site.siteLoadKw, "kW")}`,
    `  Net grid power      ${metric(site.netGridKw, "kW")}`,
    `  Lifetime solar      ${metric(lifetimeSolarKwh(snapshot), "kWh", 1)}`,
  ];
  if (site.batteryPowerKw !== null) {
    lines.push(`  Battery power       ${metric(site.batteryPowerKw, "kW")}`);
  }
  if (site.batterySocPct !== null) {
    lines.push(`  Battery charge      ${metric(site.batterySocPct, "%", 1)}`);
  }
  lines.push(
    `  PVS measurement     ${snapshot.sourceMeasuredAt ? new Date(snapshot.sourceMeasuredAt).toLocaleString() : "unavailable"}`,
  );
  return lines;
}

function renderPanels(snapshot: Snapshot): string[] {
  const lines = ["", "Per-panel power"];
  if (snapshot.panels.length === 0) {
    lines.push("  No inverter telemetry was returned.");
    return lines;
  }
  lines.push(
    panelRow(
      [
        "#",
        "Inverter serial",
        "Panel DC",
        "Inverter AC",
        "DC V",
        "DC A",
        "AC V",
        "Temp",
        "Lifetime",
      ],
      true,
    ),
    panelRow(PANEL_COLUMN_WIDTHS.map((width) => "-".repeat(width))),
  );
  for (const [index, panel] of snapshot.panels.entries()) {
    lines.push(
      panelRow(
        [
          String(index + 1),
          safeText(panel.serial, 17),
          `${tableValue(panelDcPowerW(panel), 0)} W`,
          `${tableValue(panel.inverterAcW, 0)} W`,
          tableValue(panel.dcVoltageV),
          tableValue(panel.dcCurrentA, 2),
          tableValue(panel.acVoltageV),
          `${tableValue(panel.temperatureC, 0)}C`,
          tableValue(panel.lifetimeKwh),
        ],
        true,
      ),
    );
  }
  return lines;
}

function renderHealth(snapshot: Snapshot): string[] {
  const lines = ["", "Health"];
  const health = snapshot.health;
  if (!health) {
    lines.push("  unavailable");
    return lines;
  }
  lines.push(
    health.productionChecksActive
      ? `  Production checks   active (median ${health.medianOutputW.toFixed(0)} W)`
      : "  Production checks   paused below 25 W median",
    `  Gateway state       ${health.gatewayState || "unavailable"}`,
    `  Device states       ${health.stateCount ? `${health.workingStateCount}/${health.stateCount} working` : "unavailable"}`,
    `  Telemetry freshness ${health.timestampCount ? `${health.freshCount}/${health.timestampCount} current` : "unavailable"}`,
  );
  if (health.deviceError) {
    lines.push(
      `  Device endpoint     unavailable (${safeText(health.deviceError, 200)})`,
    );
  }
  const diagnostics = Object.entries(DIAGNOSTIC_LABELS).filter(
    ([field]) =>
      health.diagnostics[field as keyof typeof DIAGNOSTIC_LABELS] !== undefined,
  );
  if (diagnostics.length > 0) {
    lines.push("  Gateway diagnostics:");
    for (const [field, label] of diagnostics) {
      lines.push(
        `    ${label.padEnd(31)} ${health.diagnostics[field as keyof typeof DIAGNOSTIC_LABELS]}`,
      );
    }
  }
  if (health.issues.length > 0) {
    lines.push(
      "  Issues:",
      ...health.issues.map((issue) => `    - ${safeText(issue, 300)}`),
    );
  } else if (health.deviceError) {
    lines.push("  Result              health check incomplete");
  } else {
    lines.push("  Result              no active issues detected");
  }
  return lines;
}

export function renderSnapshot(snapshot: Snapshot): string {
  return [
    ...renderSite(snapshot),
    ...renderPanels(snapshot),
    ...renderHealth(snapshot),
  ].join("\n");
}

function sparkline(values: Array<number | null>): string {
  const maximum = Math.max(
    0,
    ...values.filter((value): value is number => value !== null),
  );
  return values
    .map((value) => {
      if (value === null) {
        return "·";
      }
      if (maximum === 0) {
        return SPARKLINE[0];
      }
      const index = Math.min(
        SPARKLINE.length - 1,
        Math.floor((Math.max(0, value) / maximum) * (SPARKLINE.length - 1)),
      );
      return SPARKLINE[index];
    })
    .join("");
}

export function renderHistory(history: SolarHistory): string {
  if (history.successfulObservations === 0) {
    return "No history yet. Start `sunpower-monitor monitor` to collect solar metrics.";
  }
  const observations = new Intl.NumberFormat().format(
    history.successfulObservations,
  );
  const expected = new Intl.NumberFormat().format(history.expectedObservations);
  return [
    "Solar history, previous 24 hours",
    `  Solar output        ${sparkline(history.hourlySolarKw)}`,
    `  Peak output         ${metric(history.peakSolarKw, "kW")}`,
    `  Generated energy    ${metric(history.generatedKwh, "kWh")}`,
    `  Observations        ${observations} / ${expected} (${history.coveragePercent.toFixed(1)}%)`,
  ].join("\n");
}

export function renderMonitorView(
  state: MonitorViewState,
  now = new Date(),
): string {
  const secondsUntilPoll = state.nextPollAt
    ? Math.max(
        0,
        Math.ceil((state.nextPollAt.getTime() - now.getTime()) / 1000),
      )
    : 0;
  const stale = state.lastAttempt?.status === "failed";
  const lines = [
    "SunPower monitor",
    `  Connection          ${state.connectionState}`,
    `  Current data        ${stale ? "stale" : state.lastSuccessful ? "current" : "unavailable"}`,
    `  Last successful     ${state.lastSuccessful ? new Date(state.lastSuccessful.collectedAt).toLocaleString() : "none"}`,
    `  Next poll           ${secondsUntilPoll}s`,
  ];
  if (state.lastAttempt?.status === "failed" && state.lastAttempt.error) {
    lines.push(
      `  Last error          ${safeText(state.lastAttempt.error, 300)}`,
    );
  }
  if (state.storageError) {
    lines.push(`  Storage             ${safeText(state.storageError, 300)}`);
  }
  if (state.lastSuccessful) {
    lines.push("", renderSnapshot(state.lastSuccessful));
  }
  return lines.join("\n");
}
