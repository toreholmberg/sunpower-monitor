import { mkdirSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { ConfigStore, getAppPaths } from "../src/config.js";
import {
  MemoryCredentialStore,
  NativeCredentialStore,
  ResilientCredentialStore,
} from "../src/credentials.js";
import { ensureConnection, type SetupPrompts } from "../src/setup.js";

function temporaryDirectory(): string {
  return mkdtempSync(join(tmpdir(), "sunpower-monitor-test-"));
}

function prompts(ip: string, serial: string): SetupPrompts {
  return {
    askIp: vi.fn(async () => ip),
    askSerial: vi.fn(async () => serial),
  };
}

describe("ConfigStore", () => {
  it("stores only the version and PVS IP", () => {
    const directory = temporaryDirectory();
    const path = join(directory, "nested", "config.json");
    const store = new ConfigStore(path);

    store.save({ version: 1, ip: "192.168.1.42" });

    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
      version: 1,
      ip: "192.168.1.42",
    });
    expect(store.load()).toEqual({ version: 1, ip: "192.168.1.42" });
    if (process.platform !== "win32") {
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(statSync(join(directory, "nested")).mode & 0o777).toBe(0o700);
    }
  });

  it("returns undefined when configuration has not been created", () => {
    expect(
      new ConfigStore(join(temporaryDirectory(), "config.json")).load(),
    ).toBeUndefined();
  });

  it("rejects invalid stored configuration", () => {
    const directory = temporaryDirectory();
    const path = join(directory, "config.json");
    mkdirSync(directory, { recursive: true });
    const store = new ConfigStore(path);
    expect(() => store.save({ version: 1, ip: "8.8.8.8" })).toThrow();
  });

  it("uses platform paths and the requested database filename", () => {
    const paths = getAppPaths();
    expect(paths.configFile).toContain("sunpower-monitor");
    expect(paths.databaseFile).toBe(
      join(paths.dataDirectory, "sunpower-metrics.sqlite3"),
    );
  });
});

describe("credential stores", () => {
  it("provides an in-memory implementation for tests", () => {
    const store = new MemoryCredentialStore();
    store.setSerial("ZT12345");
    expect(store.getSerial()).toBe("ZT12345");
    store.deleteSerial();
    expect(store.getSerial()).toBeUndefined();
  });

  it("uses the stable keyring service and account", () => {
    const calls: string[][] = [];
    const entry = {
      getPassword: () => "ZT12345",
      setPassword: (value: string) => calls.push(["set", value]),
      deleteCredential: () => {
        calls.push(["delete"]);
        return true;
      },
    };
    const store = new NativeCredentialStore((service, account) => {
      calls.push([service, account]);
      return entry;
    });

    expect(store.getSerial()).toBe("ZT12345");
    store.setSerial("ZT98765");
    store.deleteSerial();
    expect(calls).toEqual([
      ["sunpower-monitor", "pvs-serial"],
      ["set", "ZT98765"],
      ["delete"],
    ]);
  });

  it("keeps the serial in process memory when the keyring fails", () => {
    const native = {
      getSerial: () => {
        throw new Error("no secret service");
      },
      setSerial: () => {
        throw new Error("no secret service");
      },
      deleteSerial: () => {
        throw new Error("no secret service");
      },
    };
    const store = new ResilientCredentialStore(native);

    expect(store.getSerial()).toBeUndefined();
    store.setSerial("ZT12345");

    expect(store.getSerial()).toBe("ZT12345");
    expect(store.isPersistent).toBe(false);
  });
});

describe("setup", () => {
  it("authenticates before saving configuration and credentials", async () => {
    const config = new ConfigStore(join(temporaryDirectory(), "config.json"));
    const credentials = new MemoryCredentialStore();
    const authenticate = vi.fn(async () => undefined);

    const result = await ensureConnection({
      config,
      credentials,
      prompts: prompts("192.168.1.42", "ZT12345"),
      interactive: true,
      forceSetup: true,
      authenticate,
    });

    expect(authenticate).toHaveBeenCalledWith("192.168.1.42", "12345");
    expect(config.load()).toEqual({ version: 1, ip: "192.168.1.42" });
    expect(credentials.getSerial()).toBe("ZT12345");
    expect(result).toMatchObject({ ip: "192.168.1.42", serial: "ZT12345" });
  });

  it("does not replace saved values when authentication fails", async () => {
    const config = new ConfigStore(join(temporaryDirectory(), "config.json"));
    config.save({ version: 1, ip: "192.168.1.10" });
    const credentials = new MemoryCredentialStore("ZTOLD123");

    await expect(
      ensureConnection({
        config,
        credentials,
        prompts: prompts("192.168.1.42", "ZTNEW123"),
        interactive: true,
        forceSetup: true,
        authenticate: async () => {
          throw new Error("rejected");
        },
      }),
    ).rejects.toThrow("rejected");

    expect(config.load()?.ip).toBe("192.168.1.10");
    expect(credentials.getSerial()).toBe("ZTOLD123");
  });

  it("replaces saved values after setup authenticates successfully", async () => {
    const config = new ConfigStore(join(temporaryDirectory(), "config.json"));
    config.save({ version: 1, ip: "192.168.1.10" });
    const credentials = new MemoryCredentialStore("ZTOLD123");

    await ensureConnection({
      config,
      credentials,
      prompts: prompts("192.168.1.42", "ZTNEW123"),
      interactive: true,
      forceSetup: true,
      authenticate: async () => undefined,
    });

    expect(config.load()?.ip).toBe("192.168.1.42");
    expect(credentials.getSerial()).toBe("ZTNEW123");
  });

  it("uses existing values without prompting during normal use", async () => {
    const config = new ConfigStore(join(temporaryDirectory(), "config.json"));
    config.save({ version: 1, ip: "192.168.1.10" });
    const setupPrompts = prompts("192.168.1.42", "ZTNEW123");

    const result = await ensureConnection({
      config,
      credentials: new MemoryCredentialStore("ZTOLD123"),
      prompts: setupPrompts,
      interactive: true,
      forceSetup: false,
      authenticate: async () => undefined,
    });

    expect(result).toMatchObject({ ip: "192.168.1.10", serial: "ZTOLD123" });
    expect(setupPrompts.askIp).not.toHaveBeenCalled();
    expect(setupPrompts.askSerial).not.toHaveBeenCalled();
  });

  it("fails clearly when missing credentials in a non-interactive process", async () => {
    const config = new ConfigStore(join(temporaryDirectory(), "config.json"));
    await expect(
      ensureConnection({
        config,
        credentials: new MemoryCredentialStore(),
        prompts: prompts("192.168.1.42", "ZT12345"),
        interactive: false,
        forceSetup: false,
        authenticate: async () => undefined,
      }),
    ).rejects.toThrow(
      "Run `sunpower-monitor setup` in an interactive terminal",
    );
  });

  it("reports when a keyring failure makes the serial process-only", async () => {
    const config = new ConfigStore(join(temporaryDirectory(), "config.json"));
    const credentials = new ResilientCredentialStore({
      getSerial: () => undefined,
      setSerial: () => {
        throw new Error("unavailable");
      },
      deleteSerial: () => undefined,
    });

    const result = await ensureConnection({
      config,
      credentials,
      prompts: prompts("192.168.1.42", "ZT12345"),
      interactive: true,
      forceSetup: true,
      authenticate: async () => undefined,
    });

    expect(result.credentialPersisted).toBe(false);
    expect(credentials.getSerial()).toBe("ZT12345");
  });
});
