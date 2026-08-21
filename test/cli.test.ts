import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";

import {
  CliError,
  type CommandHandlers,
  isEntryPoint,
  type OutputWriter,
  runCli,
} from "../src/cli.js";
import { createSetupPrompts } from "../src/prompts.js";

function output(): OutputWriter & { text: string } {
  return {
    text: "",
    write(value) {
      this.text += value;
    },
  };
}

function handlers(): CommandHandlers &
  Record<"setup" | "status" | "monitor" | "history", ReturnType<typeof vi.fn>> {
  return {
    setup: vi.fn(async () => 0),
    status: vi.fn(async () => 0),
    monitor: vi.fn(async () => 0),
    history: vi.fn(async () => 0),
  };
}

describe("CLI", () => {
  it("recognizes execution through a package-manager bin symlink", () => {
    const entryPath = resolve("virtual", "bin", "sunpower-monitor");
    const modulePath = resolve("virtual", "package", "dist", "cli.js");
    expect(
      isEntryPoint(entryPath, pathToFileURL(modulePath).href, (path) =>
        path === entryPath ? modulePath : path,
      ),
    ).toBe(true);
  });

  it.each(["setup", "status", "monitor", "history"] as const)(
    "routes the %s command",
    async (command) => {
      const commandHandlers = handlers();
      const exitCode = await runCli(
        [command],
        commandHandlers,
        output(),
        output(),
      );
      expect(exitCode).toBe(0);
      expect(commandHandlers[command]).toHaveBeenCalledOnce();
    },
  );

  it("shows all commands in help", async () => {
    const stdout = output();
    const exitCode = await runCli(["--help"], handlers(), stdout, output());
    expect(exitCode).toBe(0);
    expect(stdout.text).toContain("status");
    expect(stdout.text).toContain("monitor");
    expect(stdout.text).toContain("history");
    expect(stdout.text).toContain("setup");
  });

  it("uses exit code 2 for invalid CLI usage", async () => {
    const stderr = output();
    const exitCode = await runCli(["unknown"], handlers(), output(), stderr);
    expect(exitCode).toBe(2);
    expect(stderr.text).toContain("unknown command");
  });

  it("uses exit code 1 for expected runtime failures", async () => {
    const commandHandlers = handlers();
    commandHandlers.status.mockRejectedValue(new CliError("PVS is offline."));
    const stderr = output();
    const exitCode = await runCli(
      ["status"],
      commandHandlers,
      output(),
      stderr,
    );
    expect(exitCode).toBe(1);
    expect(stderr.text).toBe("Error: PVS is offline.\n");
  });

  it("does not expose unexpected internal error messages", async () => {
    const commandHandlers = handlers();
    commandHandlers.status.mockRejectedValue(new Error("secret ZT12345"));
    const stderr = output();
    await runCli(["status"], commandHandlers, output(), stderr);
    expect(stderr.text).toBe("Error: Unexpected failure.\n");
  });
});

describe("setup prompts", () => {
  it("masks the full serial", async () => {
    const input = vi.fn(async () => "192.168.1.42");
    const password = vi.fn(async () => "ZT12345");
    const prompts = createSetupPrompts({ input, password });

    await prompts.askIp();
    await prompts.askSerial();

    expect(password).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Full PVS serial", mask: "*" }),
    );
  });
});
