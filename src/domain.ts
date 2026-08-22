import type {
  DeviceHealth,
  GatewayDiagnostics,
  HealthAssessment,
  MeterMetrics,
  PanelMetrics,
  SiteMetrics,
} from "./types.js";

export const MIN_PRODUCTION_MEDIAN_W = 25;
export const LOW_OUTPUT_RATIO = 0.85;
export const STALE_AFTER_SECONDS = 10 * 60;

export class ValidationError extends Error {
  override readonly name = "ValidationError";
}

function numberOrNull(value: unknown): number | null {
  if (typeof value !== "number" && typeof value !== "string") {
    return null;
  }
  if (typeof value === "string" && value.trim() === "") {
    return null;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function integerOrNull(value: unknown): number | null {
  const parsed = numberOrNull(value);
  if (parsed === null) {
    return null;
  }
  if (typeof value === "string" && !/^[+-]?\d+$/u.test(value.trim())) {
    return null;
  }
  return Math.trunc(parsed);
}

export function normalizeHost(value: string): string {
  const candidate = value.trim();
  const octets = candidate.split(".");
  if (
    octets.length !== 4 ||
    octets.some(
      (octet) =>
        !/^\d{1,3}$/.test(octet) ||
        Number(octet) > 255 ||
        (octet.length > 1 && octet.startsWith("0")),
    )
  ) {
    throw new ValidationError(
      "Enter the PVS Wi-Fi IP as a plain address, such as 192.168.1.42.",
    );
  }

  const numbers = octets.map(Number);
  const isPrivate =
    numbers[0] === 10 ||
    (numbers[0] === 172 &&
      numbers[1] !== undefined &&
      numbers[1] >= 16 &&
      numbers[1] <= 31) ||
    (numbers[0] === 192 && numbers[1] === 168);
  if (!isPrivate) {
    throw new ValidationError(
      "The PVS address must be a private IPv4 address.",
    );
  }

  return numbers.join(".");
}

export function passwordFromSerial(serial: string): string {
  const normalized = serial.trim();
  if (normalized.length < 5 || !/^[a-zA-Z0-9]+$/.test(normalized)) {
    throw new ValidationError(
      "The PVS serial number must contain at least 5 letters or digits.",
    );
  }
  return normalized.slice(-5);
}

export function normalizeLiveData(data: Record<string, unknown>): SiteMetrics {
  let batterySocPct = numberOrNull(data["/sys/livedata/soc"]);
  if (batterySocPct !== null && batterySocPct >= 0 && batterySocPct <= 1) {
    batterySocPct *= 100;
  }

  return {
    solarOutputKw: numberOrNull(data["/sys/livedata/pv_p"]),
    lifetimeSolarKwh: numberOrNull(data["/sys/livedata/pv_en"]),
    siteLoadKw: numberOrNull(data["/sys/livedata/site_load_p"]),
    netGridKw: numberOrNull(data["/sys/livedata/net_p"]),
    batteryPowerKw: numberOrNull(data["/sys/livedata/ess_p"]),
    batterySocPct,
    sourceTimestamp: integerOrNull(data["/sys/livedata/time"]),
  };
}

function inverterRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value !== "string") {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(value);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed)
    ) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function safeText(value: unknown, maxLength = 100): string {
  if (value === null || value === undefined) {
    return "";
  }
  return String(value)
    .replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}]/gu, "")
    .trim()
    .replace(/\s+/gu, " ")
    .slice(0, maxLength);
}

const ISO_TIMESTAMP =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:(Z)|([+-])(\d{2}):(\d{2}))?$/u;

function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function daysInMonth(year: number, month: number): number {
  const days = [
    31,
    isLeapYear(year) ? 29 : 28,
    31,
    30,
    31,
    30,
    31,
    31,
    30,
    31,
    30,
    31,
  ];
  return days[month - 1] ?? 0;
}

export function normalizeUtcTimestamp(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const timestamp = value.trim();
  const match = ISO_TIMESTAMP.exec(timestamp);
  if (!match) {
    return null;
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const offsetHour = Number(match[9] ?? 0);
  const offsetMinute = Number(match[10] ?? 0);
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInMonth(year, month) ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    offsetHour > 14 ||
    offsetMinute > 59 ||
    (offsetHour === 14 && offsetMinute !== 0)
  ) {
    return null;
  }

  const hasTimezone = Boolean(match[7] || match[8]);
  const milliseconds = Date.parse(hasTimezone ? timestamp : `${timestamp}Z`);
  return Number.isFinite(milliseconds)
    ? new Date(milliseconds).toISOString()
    : null;
}

export function normalizeInverters(
  data: Record<string, unknown>,
): PanelMetrics[] {
  const records = new Map<string, Record<string, unknown>>();
  const prefix = "/sys/devices/inverter/";

  for (const [path, value] of Object.entries(data)) {
    if (path.startsWith(prefix)) {
      const parts = path.split("/");
      const deviceIndex = parts[4];
      const field = parts[5];
      if (parts.length === 6 && deviceIndex && field) {
        const record = records.get(deviceIndex) ?? {};
        record[field] = value;
        records.set(deviceIndex, record);
      }
      continue;
    }

    const record = inverterRecord(value);
    if (record && path.startsWith("/sys/devices/")) {
      const deviceIndex = path.split("/")[3];
      if (deviceIndex) {
        records.set(deviceIndex, {
          ...(records.get(deviceIndex) ?? {}),
          ...record,
        });
      }
    }
  }

  return [...records.entries()]
    .map(([deviceIndex, record]) => {
      const inverterAcKw = numberOrNull(record.p3phsumKw);
      const panelDcKw = numberOrNull(record.pMppt1Kw);
      const powerKw = inverterAcKw ?? panelDcKw;
      let powerSource: PanelMetrics["powerSource"] = null;
      if (inverterAcKw !== null) {
        powerSource = "p3phsumKw";
      } else if (panelDcKw !== null) {
        powerSource = "pMppt1Kw";
      }
      return {
        serial: safeText(record.sn, 40) || `device-${deviceIndex}`,
        outputW: powerKw === null ? null : powerKw * 1000,
        powerSource,
        panelDcW: panelDcKw === null ? null : panelDcKw * 1000,
        inverterAcW: inverterAcKw === null ? null : inverterAcKw * 1000,
        dcVoltageV: numberOrNull(record.vMppt1V),
        dcCurrentA: numberOrNull(record.iMppt1A),
        acVoltageV: numberOrNull(record.vln3phavgV),
        temperatureC: numberOrNull(record.tHtsnkDegc),
        lifetimeKwh: numberOrNull(record.ltea3phsumKwh),
        measuredAt: normalizeUtcTimestamp(record.msmtEps),
      } satisfies PanelMetrics;
    })
    .sort((left, right) => left.serial.localeCompare(right.serial));
}

export function normalizeMeters(data: Record<string, unknown>): MeterMetrics[] {
  const records = new Map<string, Record<string, unknown>>();
  const prefix = "/sys/devices/meter/";

  for (const [path, value] of Object.entries(data)) {
    if (!path.startsWith(prefix)) {
      continue;
    }
    const parts = path.split("/");
    const deviceIndex = parts[4];
    const field = parts[5];
    if (parts.length !== 6 || !deviceIndex || !field) {
      continue;
    }
    const record = records.get(deviceIndex) ?? {};
    record[field] = value;
    records.set(deviceIndex, record);
  }

  return [...records.entries()]
    .map(([deviceIndex, record]) => ({
      serial: safeText(record.sn, 40) || `meter-${deviceIndex}`,
      model: safeText(record.prodMdlNm, 60),
      powerKw: numberOrNull(record.p3phsumKw),
      positiveLifetimeKwh: numberOrNull(record.posLtea3phsumKwh),
      negativeLifetimeKwh: numberOrNull(record.negLtea3phsumKwh),
      netLifetimeKwh: numberOrNull(record.netLtea3phsumKwh),
      measuredAt: normalizeUtcTimestamp(record.msmtEps),
    }))
    .sort((left, right) => left.serial.localeCompare(right.serial));
}

function isProductionMeter(meter: MeterMetrics): boolean {
  return /p$/iu.test(meter.model) || /p$/iu.test(meter.serial);
}

export function selectProductionMeter(
  meters: ReadonlyArray<MeterMetrics>,
  solarOutputKw: number | null,
): MeterMetrics | undefined {
  const labeled = meters.filter(isProductionMeter);
  const candidates = labeled.length > 0 ? labeled : meters;
  if (candidates.length === 1) {
    return candidates[0];
  }

  if (solarOutputKw !== null) {
    const withPower = candidates.filter(
      (meter): meter is MeterMetrics & { powerKw: number } =>
        meter.powerKw !== null,
    );
    if (withPower.length > 0) {
      return withPower.reduce((closest, meter) =>
        Math.abs(Math.abs(meter.powerKw) - Math.abs(solarOutputKw)) <
        Math.abs(Math.abs(closest.powerKw) - Math.abs(solarOutputKw))
          ? meter
          : closest,
      );
    }
  }

  return undefined;
}

const DIAGNOSTIC_FIELDS = {
  dl_comm_err: "dlCommErr",
  dl_err_count: "dlErrCount",
  dl_scan_time: "dlScanTime",
  dl_skipped_scans: "dlSkippedScans",
  dl_untransmitted: "dlUntransmitted",
} as const;

export function normalizeDeviceHealth(
  data: Record<string, unknown>,
): DeviceHealth {
  const inverters: DeviceHealth["inverters"] = {};
  let gateway: DeviceHealth["gateway"];
  const devices = Array.isArray(data.devices) ? data.devices : [];

  for (const entry of devices) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      continue;
    }
    const device = entry as Record<string, unknown>;
    if (device.TYPE === "SOLARBRIDGE") {
      const serial = safeText(device.SERIAL, 40);
      if (serial) {
        inverters[serial] = {
          state: safeText(device.STATE, 30),
          description: safeText(device.STATEDESCR),
        };
      }
    } else if (device.DEVICE_TYPE === "PVS") {
      const diagnostics: GatewayDiagnostics = {};
      for (const [rawField, normalizedField] of Object.entries(
        DIAGNOSTIC_FIELDS,
      )) {
        const value = integerOrNull(device[rawField]);
        if (value !== null) {
          diagnostics[normalizedField] = value;
        }
      }
      gateway = {
        state: safeText(device.STATE, 30),
        description: safeText(device.STATEDESCR),
        diagnostics,
      };
    }
  }

  return gateway ? { inverters, gateway } : { inverters };
}

function median(values: number[]): number {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const upper = sorted[middle] ?? 0;
  return sorted.length % 2 === 0
    ? ((sorted[middle - 1] ?? 0) + upper) / 2
    : upper;
}

function measurementTimestamp(value: unknown): number | undefined {
  const timestamp = normalizeUtcTimestamp(value);
  return timestamp === null
    ? undefined
    : Math.floor(Date.parse(timestamp) / 1000);
}

interface HealthPanelInput {
  serial?: unknown;
  outputW?: unknown;
  measuredAt?: unknown;
}

export function assessHealth(
  panels: ReadonlyArray<HealthPanelInput>,
  deviceHealth: DeviceHealth,
  nowTimestamp = Math.floor(Date.now() / 1000),
  deviceError?: string,
): HealthAssessment {
  const outputs = panels
    .map((panel) => numberOrNull(panel.outputW))
    .filter((output): output is number => output !== null && output >= 0);
  const medianOutputW = median(outputs);
  const productionChecksActive = medianOutputW >= MIN_PRODUCTION_MEDIAN_W;
  const knownStates = Object.values(deviceHealth.inverters)
    .map((details) => details.state)
    .filter(Boolean);
  const issues: string[] = [];
  const telemetrySerials = new Set<string>();
  let freshCount = 0;
  let timestampCount = 0;

  for (const panel of panels) {
    const serial = safeText(panel.serial, 40) || "unknown inverter";
    telemetrySerials.add(serial);
    const details = deviceHealth.inverters[serial];
    if (
      productionChecksActive &&
      details?.state &&
      details.state.toLowerCase() !== "working"
    ) {
      const suffix = details.description ? ` (${details.description})` : "";
      issues.push(`${serial}: device state ${details.state}${suffix}`);
    }

    const measuredAt = measurementTimestamp(panel.measuredAt);
    if (measuredAt !== undefined) {
      timestampCount += 1;
      const ageSeconds = Math.max(0, nowTimestamp - measuredAt);
      if (ageSeconds <= STALE_AFTER_SECONDS) {
        freshCount += 1;
      } else if (productionChecksActive) {
        issues.push(
          `${serial}: telemetry is ${Math.floor(ageSeconds / 60)} minutes old`,
        );
      }
    } else if (productionChecksActive) {
      issues.push(`${serial}: measurement timestamp is unavailable`);
    }

    const outputW = numberOrNull(panel.outputW);
    if (
      productionChecksActive &&
      outputW !== null &&
      outputW < LOW_OUTPUT_RATIO * medianOutputW
    ) {
      issues.push(
        `${serial}: output ${outputW.toFixed(0)} W is below 85% of the ${medianOutputW.toFixed(0)} W median`,
      );
    }
  }

  if (productionChecksActive) {
    for (const serial of Object.keys(deviceHealth.inverters).sort()) {
      if (!telemetrySerials.has(serial)) {
        issues.push(`${serial}: no Varserver inverter telemetry`);
      }
    }
  }

  const gateway = deviceHealth.gateway;
  if (gateway?.state && gateway.state.toLowerCase() !== "working") {
    const suffix = gateway.description ? ` (${gateway.description})` : "";
    issues.push(`Gateway: state ${gateway.state}${suffix}`);
  }

  return {
    productionChecksActive,
    medianOutputW,
    gatewayState: gateway?.state ?? "",
    workingStateCount: knownStates.filter(
      (state) => state.toLowerCase() === "working",
    ).length,
    stateCount: knownStates.length,
    freshCount,
    timestampCount,
    diagnostics: gateway?.diagnostics ?? {},
    deviceError: safeText(deviceError, 200),
    issues,
  };
}
