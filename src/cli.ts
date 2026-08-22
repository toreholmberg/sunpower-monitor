#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { Command, CommanderError } from "commander";

import { createDefaultCommandHandlers } from "./commands.js";
import { CliError } from "./errors.js";

export { CliError } from "./errors.js";

export interface OutputWriter {
  write(value: string): void;
}

export interface CommandHandlers {
  setup(): Promise<number>;
  status(): Promise<number>;
  monitor(): Promise<number>;
  history(): Promise<number>;
}

export async function runCli(
  argv: string[],
  handlers: CommandHandlers,
  stdout: OutputWriter,
  stderr: OutputWriter,
): Promise<number> {
  let commandExitCode = 0;
  const program = new Command()
    .name("sunpower-monitor")
    .description("Monitor a local SunPower PVS from the terminal")
    .version("0.1.0")
    .configureOutput({
      writeOut: (value) => stdout.write(value),
      writeErr: (value) => stderr.write(value),
      outputError: (value, write) => write(value),
    })
    .exitOverride();

  program
    .command("status")
    .description("Show current PVS metrics")
    .action(async () => {
      commandExitCode = await handlers.status();
    });
  program
    .command("monitor")
    .description("Continuously collect and show PVS metrics")
    .action(async () => {
      commandExitCode = await handlers.monitor();
    });
  program
    .command("history")
    .description("Show solar production from the previous 24 hours")
    .action(async () => {
      commandExitCode = await handlers.history();
    });
  program
    .command("setup")
    .description("Configure and authenticate with the local PVS")
    .action(async () => {
      commandExitCode = await handlers.setup();
    });
  if (argv.length === 0) {
    program.outputHelp();
    return 0;
  }

  try {
    await program.parseAsync(["node", "sunpower-monitor", ...argv]);
    return commandExitCode;
  } catch (error) {
    if (error instanceof CommanderError) {
      if (
        error.code === "commander.helpDisplayed" ||
        error.code === "commander.version"
      ) {
        return 0;
      }
      return 2;
    }
    if (error instanceof CliError) {
      stderr.write(`Error: ${error.message}\n`);
      return 1;
    }
    if (error instanceof Error && error.name === "ExitPromptError") {
      stderr.write("Cancelled.\n");
      return 130;
    }
    stderr.write("Error: Unexpected failure.\n");
    return 1;
  }
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  const commandArguments = argv[0] === "--" ? argv.slice(1) : argv;
  const stdout: OutputWriter = {
    write: (value) => process.stdout.write(value),
  };
  const stderr: OutputWriter = {
    write: (value) => process.stderr.write(value),
  };
  return runCli(
    commandArguments,
    createDefaultCommandHandlers(stdout, stderr),
    stdout,
    stderr,
  );
}

export function isEntryPoint(
  entryPath: string | undefined,
  moduleUrl: string,
  resolveRealPath: (path: string) => string = realpathSync,
): boolean {
  if (!entryPath) {
    return false;
  }
  try {
    return (
      resolveRealPath(resolve(entryPath)) ===
      resolveRealPath(fileURLToPath(moduleUrl))
    );
  } catch {
    return false;
  }
}

if (isEntryPoint(process.argv[1], import.meta.url)) {
  process.exitCode = await main();
}
