export type CollectionStatus = "success" | "partial" | "failed";

export interface SiteMetrics {
  solarOutputKw: number | null;
  lifetimeSolarKwh: number | null;
  siteLoadKw: number | null;
  netGridKw: number | null;
  batteryPowerKw: number | null;
  batterySocPct: number | null;
  sourceTimestamp: number | null;
}

export interface PanelMetrics {
  serial: string;
  outputW: number | null;
  powerSource: string | null;
  panelDcW: number | null;
  inverterAcW: number | null;
  dcVoltageV: number | null;
  dcCurrentA: number | null;
  acVoltageV: number | null;
  temperatureC: number | null;
  lifetimeKwh: number | null;
  measuredAt: string | null;
  deviceState?: string;
  stateDescription?: string;
}

export interface MeterMetrics {
  serial: string;
  model: string;
  powerKw: number | null;
  positiveLifetimeKwh: number | null;
  negativeLifetimeKwh: number | null;
  netLifetimeKwh: number | null;
  measuredAt: string | null;
}

export interface GatewayDiagnostics {
  dlCommErr?: number;
  dlErrCount?: number;
  dlScanTime?: number;
  dlSkippedScans?: number;
  dlUntransmitted?: number;
}

export interface GatewayMetrics {
  state: string;
  description: string;
  diagnostics: GatewayDiagnostics;
}

export interface InverterHealth {
  state: string;
  description: string;
}

export interface DeviceHealth {
  inverters: Record<string, InverterHealth>;
  gateway?: GatewayMetrics;
}

export interface HealthAssessment {
  productionChecksActive: boolean;
  medianOutputW: number;
  gatewayState: string;
  workingStateCount: number;
  stateCount: number;
  freshCount: number;
  timestampCount: number;
  diagnostics: GatewayDiagnostics;
  deviceError: string;
  issues: string[];
}

export interface Snapshot {
  eventId: string;
  schemaVersion: 1;
  collectedAt: string;
  sourceMeasuredAt?: string;
  status: CollectionStatus;
  site?: SiteMetrics;
  productionMeter?: MeterMetrics;
  panels: PanelMetrics[];
  gateway?: GatewayMetrics;
  health?: HealthAssessment;
  error?: string;
  durationMs?: number;
}

export interface SolarHistory {
  hourlySolarKw: Array<number | null>;
  peakSolarKw: number | null;
  generatedKwh: number | null;
  successfulObservations: number;
  expectedObservations: 1440;
  coveragePercent: number;
}

export interface CredentialStore {
  getSerial(): string | undefined;
  setSerial(serial: string): void;
  deleteSerial(): void;
}

export interface MetricsStore {
  append(snapshot: Snapshot): void;
  getSolarHistory24h(now: Date): SolarHistory;
}
