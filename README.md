# SunPower local monitor

A dependency-free Python proof of concept for reading a SunPower/SunStrong PVS on your local network. It prints site production, per-panel inverter metrics, device states, telemetry freshness, output outliers, and gateway diagnostics.

## Run

Requires Python 3, the PVS local IP, and the full PVS serial number.

```bash
python3 pvs_probe.py --ip 192.168.1.42
```

The serial is entered at a hidden prompt and is never saved. Add `--raw` to inspect the API responses.

Panel health checks run only while median output is at least 25 W. Below that threshold, they pause to avoid false alarms at night or in very low light. When active, they flag non-working device states, telemetry older than 10 minutes, missing inverters, and panels below 85% of median output. Error and skipped-scan counts may include old events, so compare them over time. Scan time and untransmitted records are current values.

## Example output

The serial numbers below are fictional.

```text
Authentication successful.

Current PVS metrics
  Solar output:       1.10 kW
  Site load:          unavailable
  Net grid power:     unavailable
  Lifetime solar:     20440.2 kWh
  PVS measurement:    2026-08-20T17:23:13-07:00

Per-panel output
  #  Inverter serial      Output    DC V   DC A    AC V   Temp  Lifetime
  -- ------------------ -------- ------- ------ ------- ------ ---------
   1 E00000000000001       143 W    35.9   4.15   235.6    50C   3268.6
   2 E00000000000002       143 W    35.8   4.07   236.1    52C   3255.5
   3 E00000000000003       141 W    35.8   4.11   235.3    53C   3160.9

Health checks
  Production checks:   active (median 143 W)
  Gateway state:       working
  Device states:       3/3 working
  Telemetry freshness: 3/3 current
  Gateway diagnostics:
    Inverter communication errors:   0
    General errors:                  0
  Result:              no active issues detected
```

Run the tests with:

```bash
python3 -m unittest -v
```

## Sources

- [SunStrong local API documentation](https://github.com/SunStrong-Management/pypvs/blob/main/doc/LocalAPI.md)
- [Public PVS6 Varserver variables](https://github.com/SunStrong-Management/pypvs/blob/main/doc/varserver-variables-public-pvs6.csv)
- [Current PyPVS inverter query](https://github.com/SunStrong-Management/pypvs/blob/main/src/pypvs/updaters/production_inverters.py)
- [Authenticated `devices/list` example](https://github.com/thomastech/SunPower-Web-Monitor/blob/main/html/proxy.py)
- [PyPVS diagnostic metrics discussion](https://github.com/SunStrong-Management/pypvs/issues/38)
