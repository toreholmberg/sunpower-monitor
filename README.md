# SunPower Monitor

`sunpower-monitor` is a small terminal application for a SunPower PVS on your local network. It can show the current system state, collect a sample every minute, and summarize the previous 24 hours of solar production.

The PVS uses a self-signed certificate. This CLI disables certificate verification only for a validated RFC1918 IPv4 address entered during setup. It does not accept hostnames, URLs, public IPs, or IPv6 addresses.

## Requirements

- Node.js 24 or newer
- pnpm 10.30.3 through Corepack
- Access to the PVS Wi-Fi network
- The PVS Wi-Fi IP and full serial number

## Install from this repository

```bash
corepack enable
pnpm install --frozen-lockfile
pnpm build
npm install --global .
```

For development, run a command without installing the package globally:

```bash
pnpm dev -- status
```

## Commands

### `sunpower-monitor setup`

Prompts for the PVS Wi-Fi IP and the full PVS serial. The serial prompt is masked. Setup validates both values and authenticates with the PVS before replacing any saved configuration.

The IP is stored in the platform config directory. The full serial is stored through the operating system's credential service under service `sunpower-monitor` and account `pvs-serial`.

If the credential service is unavailable, the serial stays in memory for the current process only. The CLI never writes it to a plaintext file, and it will prompt for the serial again on the next run.

### `sunpower-monitor status`

Fetches and prints the current site metrics, per-panel telemetry, gateway diagnostics, and health assessment. It does not write a historical sample.

Lifetime solar energy comes from the active directional production-meter counter. If that counter is unavailable, the CLI sums complete per-inverter lifetime counters. It does not treat the signed `pv_en` net register as an absolute lifetime value.

If configuration is missing and the terminal is interactive, `status` runs setup inline. In a non-interactive process, it exits with a message telling you to run setup from a terminal.

### `sunpower-monitor monitor`

Polls immediately and then once every 60 seconds. Each attempt is written to SQLite, including failed and partial attempts. The terminal view updates its countdown once per second without making extra PVS requests.

When a poll fails, the last successful values remain visible and are marked stale. An authentication failure gets one login retry. Other errors wait for the next scheduled poll. Press Ctrl-C to restore the terminal and exit with code 130.

Only `monitor` writes historical observations.

### `sunpower-monitor history`

Reads the local database without contacting the PVS or opening the credential store. It shows:

- A fixed 24-cell hourly solar-output chart for the previous 24 hours
- Peak solar output from the raw samples
- Generated energy from the production meter's active directional counter
- Collected solar observations and coverage against the expected 1,440 samples

If the directional counters are unavailable, history accepts a consistently increasing or decreasing production-meter net counter. Counter reversals and meter changes make generated energy unavailable instead of producing a misleading total.

If there is no history yet, the command prints an instruction to start `monitor` and exits successfully.

## Persistent files

The CLI uses the standard directories for each operating system through `env-paths`.

| Platform | Configuration | Metrics database |
| --- | --- | --- |
| macOS | `~/Library/Preferences/sunpower-monitor/config.json` | `~/Library/Application Support/sunpower-monitor/sunpower-metrics.sqlite3` |
| Windows | `%APPDATA%\sunpower-monitor\Config\config.json` | `%LOCALAPPDATA%\sunpower-monitor\Data\sunpower-metrics.sqlite3` |
| Linux | `$XDG_CONFIG_HOME/sunpower-monitor/config.json` or `~/.config/sunpower-monitor/config.json` | `$XDG_DATA_HOME/sunpower-monitor/sunpower-metrics.sqlite3` or `~/.local/share/sunpower-monitor/sunpower-metrics.sqlite3` |

Configuration files use owner-only permissions where the platform supports them. The SQLite database uses WAL mode and stores normalized metrics, not raw API responses. Each collection attempt has a UUID and schema version so a later exporter can send idempotent events to remote storage without changing collection.

The production-meter schema starts with a fresh database and does not migrate the earlier prototype schema. Move or remove an older metrics database before starting this version of `monitor`.

## Development

```bash
pnpm test
pnpm typecheck
pnpm build
pnpm check
pnpm format
```

`pnpm check` runs Biome, TypeScript, and Vitest without changing files. `pnpm format` applies Biome's safe fixes and formatting.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Successful command, including empty history |
| 1 | Expected configuration, credential, network, authentication, or database failure |
| 2 | Invalid CLI usage |
| 130 | Interrupted with Ctrl-C |

## Sources

- [SunStrong local API documentation](https://github.com/SunStrong-Management/pypvs/blob/main/doc/LocalAPI.md)
- [Public PVS6 Varserver variables](https://github.com/SunStrong-Management/pypvs/blob/main/doc/varserver-variables-public-pvs6.csv)
- [Current PyPVS inverter query](https://github.com/SunStrong-Management/pypvs/blob/main/src/pypvs/updaters/production_inverters.py)
- [Authenticated `devices/list` example](https://github.com/thomastech/SunPower-Web-Monitor/blob/main/html/proxy.py)
- [PyPVS diagnostic metrics discussion](https://github.com/SunStrong-Management/pypvs/issues/38)
