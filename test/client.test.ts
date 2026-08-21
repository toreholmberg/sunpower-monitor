import { Buffer } from "node:buffer";
import type { RequestOptions } from "node:https";
import { describe, expect, it } from "vitest";

import {
  PvsClient,
  PvsError,
  type PvsHttpResponse,
  type PvsTransport,
} from "../src/client.js";

class FakeTransport {
  readonly requests: RequestOptions[] = [];
  readonly responses: Array<PvsHttpResponse | Error>;

  constructor(responses: Array<PvsHttpResponse | Error>) {
    this.responses = [...responses];
  }

  request: PvsTransport = async (options) => {
    this.requests.push(options);
    const response = this.responses.shift();
    if (!response) {
      throw new Error("No fake response configured");
    }
    if (response instanceof Error) {
      throw response;
    }
    return response;
  };
}

function response(
  payload: unknown,
  statusCode = 200,
  headers = {},
): PvsHttpResponse {
  return { statusCode, headers, body: Buffer.from(JSON.stringify(payload)) };
}

function recordedRequest(
  transport: FakeTransport,
  index: number,
): RequestOptions {
  const request = transport.requests[index];
  if (!request) {
    throw new Error(`Expected request ${index}`);
  }
  return request;
}

describe("PvsClient", () => {
  it("uses Basic auth without putting the password in the URL", async () => {
    const transport = new FakeTransport([
      response({ session: "not-logged" }, 200, {
        "set-cookie": ["session=abc; HttpOnly"],
      }),
    ]);
    const client = new PvsClient("192.168.1.42", "A1234", transport.request);

    await client.login();

    const request = recordedRequest(transport, 0);
    expect(request.hostname).toBe("192.168.1.42");
    expect(request.path).toBe("/auth?login");
    expect(request.rejectUnauthorized).toBe(false);
    expect(String(request.path)).not.toContain("A1234");
    expect((request.headers as Record<string, string>).Authorization).toMatch(
      /^Basic /,
    );
  });

  it("uses the documented cached live-data query and session cookie", async () => {
    const transport = new FakeTransport([
      response({ session: "created" }, 200, {
        "set-cookie": ["session=abc; Path=/"],
      }),
      response({ "/sys/livedata/pv_p": "1.25" }),
    ]);
    const client = new PvsClient("192.168.1.42", "A1234", transport.request);
    await client.login();

    const data = await client.fetchLiveData();

    expect(data["/sys/livedata/pv_p"]).toBe("1.25");
    const liveDataRequest = recordedRequest(transport, 1);
    expect(liveDataRequest.path).toBe(
      "/vars?match=livedata&fmt=obj&cache=probe_livedata",
    );
    expect((liveDataRequest.headers as Record<string, string>).Cookie).toBe(
      "session=abc",
    );
  });

  it("forwards cancellation to the HTTPS transport", async () => {
    const transport = new FakeTransport([response({})]);
    const client = new PvsClient("192.168.1.42", "A1234", transport.request);
    const controller = new AbortController();

    await client.fetchLiveData(controller.signal);

    expect(recordedRequest(transport, 0).signal).toBe(controller.signal);
  });

  it("normalizes the flat inverter values response", async () => {
    const transport = new FakeTransport([
      response({
        values: [
          { name: "/sys/devices/inverter/0/sn", value: "E0001" },
          { name: "/sys/devices/inverter/0/p3phsumKw", value: 0.25 },
          { ignored: true },
        ],
      }),
    ]);
    const client = new PvsClient("192.168.1.42", "A1234", transport.request);

    const data = await client.fetchInverters();

    expect(data).toEqual({
      "/sys/devices/inverter/0/sn": "E0001",
      "/sys/devices/inverter/0/p3phsumKw": 0.25,
    });
    expect(transport.requests[0]?.path).toBe(
      "/vars?match=/sys/devices/inverter/",
    );
  });

  it("fetches the authenticated read-only device list", async () => {
    const transport = new FakeTransport([
      response({ devices: [{ TYPE: "SOLARBRIDGE", SERIAL: "E0001" }] }),
    ]);
    const client = new PvsClient("192.168.1.42", "A1234", transport.request);

    const data = await client.fetchDeviceList();

    expect(data.devices).toHaveLength(1);
    expect(transport.requests[0]?.path).toBe("/cgi-bin/dl_cgi/devices/list");
    expect(transport.requests[0]?.method).toBe("GET");
  });

  it("rejects malformed endpoint responses", async () => {
    const client = new PvsClient(
      "192.168.1.42",
      "A1234",
      new FakeTransport([response({ status: "ok" })]).request,
    );
    await expect(client.fetchDeviceList()).rejects.toThrow(
      "Device-list request returned an unexpected response.",
    );
  });

  it("includes a short, terminal-safe HTTP error description", async () => {
    const client = new PvsClient(
      "192.168.1.42",
      "A1234",
      new FakeTransport([
        response({ description: "invalid\u001b[31m match\nexpression" }, 400),
      ]).request,
    );
    await expect(client.fetchInverters()).rejects.toThrow(
      "Inverter-data request failed with HTTP 400: invalid[31m matchexpression",
    );
  });

  it("marks 401 and 403 responses as authentication failures", async () => {
    const client = new PvsClient(
      "192.168.1.42",
      "A1234",
      new FakeTransport([response({}, 401)]).request,
    );
    await expect(client.fetchLiveData()).rejects.toMatchObject({
      name: "PvsError",
      kind: "authentication",
    });
  });

  it("does not expose a transport error or password", async () => {
    const client = new PvsClient(
      "192.168.1.42",
      "A1234",
      new FakeTransport([new Error("socket failed with A1234")]).request,
    );
    const error = await client
      .fetchLiveData()
      .catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(PvsError);
    expect(String(error)).not.toContain("A1234");
    expect(String(error)).toContain("could not reach the PVS");
  });

  it("refuses to create a TLS client for a non-private address", () => {
    expect(() => new PvsClient("8.8.8.8", "A1234")).toThrow(
      "The PVS address must be a private IPv4 address.",
    );
  });
});
