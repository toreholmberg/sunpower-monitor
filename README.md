# SunPower local monitor

A dependency-free Python proof of concept for reading a SunPower/SunStrong PVS on your local network. It prints site production, per-panel inverter metrics, device states, telemetry freshness, output outliers, and gateway diagnostic counters.

## Run

Requires Python 3, the PVS local IP, and the full PVS serial number.

```bash
python3 pvs_probe.py --ip 192.168.1.42
```

The serial is entered at a hidden prompt and is never saved. Add `--raw` to inspect the API responses.

Panel health checks run only while median output is at least 25 W. Below that threshold, they pause to avoid false alarms at night or in very low light. When active, they flag non-working device states, telemetry older than 10 minutes, missing inverters, and panels below 85% of median output. Error and skipped-scan counts may include old events, so compare them over time. Scan time and untransmitted records are current values.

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
