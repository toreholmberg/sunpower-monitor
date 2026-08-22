import { Buffer } from "node:buffer";
import { EventEmitter } from "node:events";
import type { ClientRequest, IncomingMessage } from "node:http";
import type { RequestOptions } from "node:https";
import { describe, expect, it, vi } from "vitest";

import {
  createNodeHttpsTransport,
  type HttpsRequestFactory,
  PvsClient,
  PvsError,
  type PvsHttpResponse,
  type PvsTransport,
} from "../src/client.js";

class FakeResponse extends EventEmitter {
  statusCode = 200;
  headers = {};
  readonly destroy = vi.fn();
}

class FakeRequest extends EventEmitter {
  timeoutMilliseconds?: number;
  timeoutCallback?: () => void;

  constructor(private readonly onEnd: () => void) {
    super();
  }

  setTimeout(milliseconds: number, callback: () => void): this {
    this.timeoutMilliseconds = milliseconds;
    this.timeoutCallback = callback;
    return this;
  }

  destroy(error?: Error): this {
    if (error) {
      this.emit("error", error);
    }
    return this;
  }

  end(): void {
    this.onEnd();
  }
}

function nodeTransportHarness(
  scenario: (
    respond: (response: IncomingMessage) => void,
    request: FakeRequest,
  ) => void,
  limits: { timeoutMs?: number; maxResponseBytes?: number } = {},
): { transport: PvsTransport; requests: FakeRequest[] } {
  const requests: FakeRequest[] = [];
  const request: HttpsRequestFactory = (_options, respond) => {
    let fakeRequest: FakeRequest;
    fakeRequest = new FakeRequest(() => scenario(respond, fakeRequest));
    requests.push(fakeRequest);
    return fakeRequest as unknown as ClientRequest;
  };
  return {
    transport: createNodeHttpsTransport({ request, ...limits }),
    requests,
  };
}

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

  it("merges later cookies without dropping the authentication session", async () => {
    const transport = new FakeTransport([
      response({ session: "created" }, 200, {
        "set-cookie": ["session=abc; Path=/"],
      }),
      response({ "/sys/livedata/pv_p": "1.25" }, 200, {
        "set-cookie": ["theme=dark; Path=/"],
      }),
      response({ values: [] }),
    ]);
    const client = new PvsClient("192.168.1.42", "A1234", transport.request);

    await client.login();
    await client.fetchLiveData();
    await client.fetchInverters();

    expect(
      (recordedRequest(transport, 2).headers as Record<string, string>).Cookie,
    ).toBe("session=abc; theme=dark");
  });

  it("forwards cancellation to the HTTPS transport", async () => {
    const transport = new FakeTransport([response({})]);
    const client = new PvsClient("192.168.1.42", "A1234", transport.request);
    const controller = new AbortController();

    await client.fetchLiveData(controller.signal);

    expect(recordedRequest(transport, 0).signal).toBe(controller.signal);
  });

  it("preserves cancellation instead of reporting a network failure", async () => {
    const controller = new AbortController();
    const client = new PvsClient("192.168.1.42", "A1234", async () => {
      controller.abort();
      throw new Error("socket closed");
    });

    await expect(client.fetchLiveData(controller.signal)).rejects.toMatchObject(
      { name: "AbortError" },
    );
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

  it("normalizes the flat production-meter values response", async () => {
    const transport = new FakeTransport([
      response({
        values: [
          { name: "/sys/devices/meter/0/sn", value: "PVS6M0001p" },
          { name: "/sys/devices/meter/0/p3phsumKw", value: -2.25 },
          {
            name: "/sys/devices/meter/0/negLtea3phsumKwh",
            value: 20_406.5,
          },
          { ignored: true },
        ],
      }),
    ]);
    const client = new PvsClient("192.168.1.42", "A1234", transport.request);

    const data = await client.fetchMeters();

    expect(data).toEqual({
      "/sys/devices/meter/0/sn": "PVS6M0001p",
      "/sys/devices/meter/0/p3phsumKw": -2.25,
      "/sys/devices/meter/0/negLtea3phsumKwh": 20_406.5,
    });
    expect(transport.requests[0]?.path).toBe("/vars?match=/sys/devices/meter/");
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

describe("nodeHttpsTransport", () => {
  it("classifies an oversized response as a response failure", async () => {
    const response = new FakeResponse();
    const { transport } = nodeTransportHarness(
      (respond) => {
        respond(response as unknown as IncomingMessage);
        response.emit("data", Buffer.from("123456"));
        response.emit("end");
      },
      { maxResponseBytes: 5 },
    );
    const client = new PvsClient("192.168.1.42", "A1234", transport);

    await expect(client.fetchLiveData()).rejects.toMatchObject({
      name: "PvsError",
      kind: "response",
    });
    expect(response.destroy).toHaveBeenCalledOnce();
  });

  it("times out a request and reports a network failure", async () => {
    const harness = nodeTransportHarness((_respond, request) => {
      request.timeoutCallback?.();
    });
    const client = new PvsClient("192.168.1.42", "A1234", harness.transport);

    await expect(client.fetchLiveData()).rejects.toMatchObject({
      name: "PvsError",
      kind: "network",
    });
    expect(harness.requests[0]?.timeoutMilliseconds).toBe(10_000);
  });

  it("rejects request and response stream errors", async () => {
    const requestFailure = nodeTransportHarness((_respond, request) => {
      request.emit("error", new Error("socket failed"));
    });
    const responseFailure = nodeTransportHarness((respond) => {
      const response = new FakeResponse();
      respond(response as unknown as IncomingMessage);
      response.emit("error", new Error("stream failed"));
    });

    await expect(requestFailure.transport({})).rejects.toThrow("socket failed");
    await expect(responseFailure.transport({})).rejects.toThrow(
      "stream failed",
    );
  });

  it("ignores stream errors after a response has settled", async () => {
    const response = new FakeResponse();
    const { transport } = nodeTransportHarness((respond) => {
      respond(response as unknown as IncomingMessage);
      response.emit("data", Buffer.from("{}"));
      response.emit("end");
      response.emit("error", new Error("late stream error"));
    });

    await expect(transport({})).resolves.toMatchObject({
      statusCode: 200,
      body: Buffer.from("{}"),
    });
  });
});
