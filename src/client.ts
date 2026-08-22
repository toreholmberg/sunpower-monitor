import { Buffer } from "node:buffer";
import type {
  ClientRequest,
  IncomingHttpHeaders,
  IncomingMessage,
} from "node:http";
import { request as httpsRequest, type RequestOptions } from "node:https";

import { normalizeHost, safeText } from "./domain.js";

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;

export type PvsErrorKind = "authentication" | "network" | "response";

export class PvsError extends Error {
  override readonly name = "PvsError";

  constructor(
    message: string,
    readonly kind: PvsErrorKind,
  ) {
    super(message);
  }
}

export interface PvsHttpResponse {
  statusCode: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

export type PvsTransport = (
  options: RequestOptions,
) => Promise<PvsHttpResponse>;

export type HttpsRequestFactory = (
  options: RequestOptions,
  callback: (response: IncomingMessage) => void,
) => ClientRequest;

interface NodeHttpsTransportOptions {
  request?: HttpsRequestFactory;
  timeoutMs?: number;
  maxResponseBytes?: number;
}

class ResponseLimitError extends Error {
  override readonly name = "ResponseLimitError";
}

export function createNodeHttpsTransport(
  dependencies: NodeHttpsTransportOptions = {},
): PvsTransport {
  const requestFactory = dependencies.request ?? httpsRequest;
  const timeoutMs = dependencies.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxResponseBytes = dependencies.maxResponseBytes ?? MAX_RESPONSE_BYTES;

  return (options) =>
    new Promise((resolve, reject) => {
      let settled = false;
      const fail = (error: Error): void => {
        if (!settled) {
          settled = true;
          reject(error);
        }
      };
      const request = requestFactory(options, (response) => {
        const chunks: Buffer[] = [];
        let size = 0;

        response.on("data", (chunk: Buffer | string) => {
          if (settled) {
            return;
          }
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          size += buffer.length;
          if (size > maxResponseBytes) {
            response.destroy();
            fail(new ResponseLimitError("Response exceeded size limit"));
            return;
          }
          chunks.push(buffer);
        });
        response.on("end", () => {
          if (!settled) {
            settled = true;
            resolve({
              statusCode: response.statusCode ?? 0,
              headers: response.headers,
              body: Buffer.concat(chunks),
            });
          }
        });
        response.on("error", fail);
      });

      request.setTimeout(timeoutMs, () => {
        request.destroy(new Error("Request timed out"));
      });
      request.on("error", fail);
      request.end();
    });
}

export const nodeHttpsTransport = createNodeHttpsTransport();

function responseDetail(body: Buffer): string | undefined {
  try {
    const parsed: unknown = JSON.parse(body.subarray(0, 4096).toString("utf8"));
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return undefined;
    }
    const record = parsed as Record<string, unknown>;
    for (const key of ["description", "message", "error"]) {
      if (typeof record[key] === "string" && record[key].trim()) {
        return safeText(record[key], 200);
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function parseJsonObject(
  body: Buffer,
  action: string,
): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString("utf8"));
  } catch {
    throw new PvsError(
      `${action} returned a response that was not valid JSON.`,
      "response",
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new PvsError(
      `${action} returned an unexpected response.`,
      "response",
    );
  }
  return parsed as Record<string, unknown>;
}

function cookiesFromHeaders(headers: IncomingHttpHeaders): string[] {
  const rawCookies = headers["set-cookie"];
  const values = Array.isArray(rawCookies)
    ? rawCookies
    : rawCookies
      ? [rawCookies]
      : [];
  const cookies = values
    .map((value) => value.split(";", 1)[0]?.trim())
    .filter(
      (value): value is string =>
        typeof value === "string" &&
        value.length > 0 &&
        /^[!#$%&'*+.^_`|~0-9A-Za-z-]+=[^;\r\n]*$/u.test(value),
    );
  return cookies;
}

export class PvsClient {
  readonly host: string;
  private readonly password: string;
  private readonly transport: PvsTransport;
  private readonly cookies = new Map<string, string>();

  constructor(
    host: string,
    password: string,
    transport: PvsTransport = nodeHttpsTransport,
  ) {
    this.host = normalizeHost(host);
    this.password = password;
    this.transport = transport;
  }

  private async readJson(
    path: string,
    action: string,
    headers: Record<string, string> = {},
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (this.cookies.size > 0) {
      headers.Cookie = [...this.cookies.entries()]
        .map(([name, value]) => `${name}=${value}`)
        .join("; ");
    }

    let response: PvsHttpResponse;
    try {
      response = await this.transport({
        protocol: "https:",
        hostname: this.host,
        port: 443,
        path,
        method: "GET",
        headers,
        rejectUnauthorized: false,
        timeout: DEFAULT_TIMEOUT_MS,
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof ResponseLimitError) {
        throw new PvsError(
          `${action} returned more data than allowed.`,
          "response",
        );
      }
      throw new PvsError(
        `${action} could not reach the PVS. Check its Wi-Fi IP and your network.`,
        "network",
      );
    }

    if (response.statusCode === 401 || response.statusCode === 403) {
      throw new PvsError(
        `${action} was rejected. Check the PVS serial number.`,
        "authentication",
      );
    }
    if (response.statusCode < 200 || response.statusCode >= 300) {
      const detail = responseDetail(response.body);
      throw new PvsError(
        `${action} failed with HTTP ${response.statusCode}${detail ? `: ${detail}` : "."}`,
        "response",
      );
    }

    for (const cookie of cookiesFromHeaders(response.headers)) {
      const separator = cookie.indexOf("=");
      this.cookies.set(cookie.slice(0, separator), cookie.slice(separator + 1));
    }
    return parseJsonObject(response.body, action);
  }

  async login(signal?: AbortSignal): Promise<void> {
    const credentials = Buffer.from(
      `ssm_owner:${this.password}`,
      "utf8",
    ).toString("base64");
    const payload = await this.readJson(
      "/auth?login",
      "Authentication",
      {
        Authorization: `Basic ${credentials}`,
      },
      signal,
    );
    if (!payload.session) {
      throw new PvsError(
        "Authentication did not return a session.",
        "authentication",
      );
    }
  }

  fetchLiveData(signal?: AbortSignal): Promise<Record<string, unknown>> {
    return this.readJson(
      "/vars?match=livedata&fmt=obj&cache=probe_livedata",
      "Live-data request",
      {},
      signal,
    );
  }

  async fetchInverters(signal?: AbortSignal): Promise<Record<string, unknown>> {
    const payload = await this.readJson(
      "/vars?match=/sys/devices/inverter/",
      "Inverter-data request",
      {},
      signal,
    );
    if (!Array.isArray(payload.values)) {
      throw new PvsError(
        "Inverter-data request returned an unexpected response.",
        "response",
      );
    }

    const values: Record<string, unknown> = {};
    for (const item of payload.values) {
      if (typeof item !== "object" || item === null || Array.isArray(item)) {
        continue;
      }
      const record = item as Record<string, unknown>;
      if (typeof record.name === "string") {
        values[record.name] = record.value;
      }
    }
    return values;
  }

  async fetchMeters(signal?: AbortSignal): Promise<Record<string, unknown>> {
    const payload = await this.readJson(
      "/vars?match=/sys/devices/meter/",
      "Meter-data request",
      {},
      signal,
    );
    if (!Array.isArray(payload.values)) {
      throw new PvsError(
        "Meter-data request returned an unexpected response.",
        "response",
      );
    }

    const values: Record<string, unknown> = {};
    for (const item of payload.values) {
      if (typeof item !== "object" || item === null || Array.isArray(item)) {
        continue;
      }
      const record = item as Record<string, unknown>;
      if (typeof record.name === "string") {
        values[record.name] = record.value;
      }
    }
    return values;
  }

  async fetchDeviceList(
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const payload = await this.readJson(
      "/cgi-bin/dl_cgi/devices/list",
      "Device-list request",
      {},
      signal,
    );
    if (!Array.isArray(payload.devices)) {
      throw new PvsError(
        "Device-list request returned an unexpected response.",
        "response",
      );
    }
    return payload;
  }
}
