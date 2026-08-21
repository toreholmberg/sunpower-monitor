#!/usr/bin/env python3
"""Authenticate with a local SunPower PVS and print current site metrics.

Uses only the Python standard library. The PVS serial is read from a hidden
prompt, used to derive the local API password, and never persisted.

API documentation:
https://github.com/SunStrong-Management/pypvs/blob/main/doc/LocalAPI.md
"""

import argparse
import base64
import getpass
import ipaddress
import json
import math
import ssl
import sys
from datetime import datetime, timezone
from http.cookiejar import CookieJar
from statistics import median
from typing import Any, Dict, List, Optional
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import (
    HTTPCookieProcessor,
    HTTPSHandler,
    OpenerDirector,
    Request,
    build_opener,
)


DEFAULT_TIMEOUT_SECONDS = 10
LIVE_DATA_CACHE = "probe_livedata"
MIN_PRODUCTION_MEDIAN_W = 25
LOW_OUTPUT_RATIO = 0.85
STALE_AFTER_SECONDS = 10 * 60
DIAGNOSTIC_LABELS = {
    "dl_comm_err": "Inverter communication errors",
    "dl_err_count": "General errors",
    "dl_scan_time": "Last scan time",
    "dl_skipped_scans": "Skipped scans",
    "dl_untransmitted": "Untransmitted records",
}
PRIVATE_NETWORKS = (
    ipaddress.ip_network("10.0.0.0/8"),
    ipaddress.ip_network("172.16.0.0/12"),
    ipaddress.ip_network("192.168.0.0/16"),
)


class PVSProbeError(Exception):
    """An expected configuration, authentication, or API error."""


def normalize_host(value: str) -> str:
    """Return a plain RFC1918 IPv4 address suitable for a local PVS URL."""
    candidate = value.strip()
    try:
        address = ipaddress.ip_address(candidate)
    except ValueError as error:
        raise PVSProbeError(
            "Enter the PVS Wi-Fi IP as a plain address, such as 192.168.1.42."
        ) from error

    if not isinstance(address, ipaddress.IPv4Address) or not any(
        address in network for network in PRIVATE_NETWORKS
    ):
        raise PVSProbeError("The PVS address must be a private IPv4 address.")

    return str(address)


def password_from_serial(serial: str) -> str:
    """Derive the documented owner password from a full PVS serial number."""
    normalized = serial.strip()
    if len(normalized) < 5 or not normalized.isalnum():
        raise PVSProbeError("The PVS serial number must contain at least 5 letters or digits.")
    return normalized[-5:]


def _float_or_none(value: Any) -> Optional[float]:
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def _int_or_none(value: Any) -> Optional[int]:
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def normalize_livedata(data: Dict[str, Any]) -> Dict[str, Optional[float]]:
    """Convert documented Varserver live-data fields into readable metrics."""
    battery_soc = _float_or_none(data.get("/sys/livedata/soc"))
    if battery_soc is not None and 0 <= battery_soc <= 1:
        battery_soc *= 100

    return {
        "solar_output_kw": _float_or_none(data.get("/sys/livedata/pv_p")),
        "lifetime_solar_kwh": _float_or_none(data.get("/sys/livedata/pv_en")),
        "site_load_kw": _float_or_none(data.get("/sys/livedata/site_load_p")),
        "net_grid_kw": _float_or_none(data.get("/sys/livedata/net_p")),
        "battery_power_kw": _float_or_none(data.get("/sys/livedata/ess_p")),
        "battery_soc_pct": battery_soc,
        "source_timestamp": _int_or_none(data.get("/sys/livedata/time")),
    }


def _inverter_record(value: Any) -> Optional[Dict[str, Any]]:
    if isinstance(value, dict):
        return value
    if isinstance(value, str):
        try:
            decoded = json.loads(value)
        except json.JSONDecodeError:
            return None
        if isinstance(decoded, dict):
            return decoded
    return None


def normalize_inverters(data: Dict[str, Any]) -> List[Dict[str, Any]]:
    """Group flat Varserver inverter values into stable per-panel rows."""
    records: Dict[str, Dict[str, Any]] = {}
    prefix = "/sys/devices/inverter/"
    for path, value in data.items():
        if path.startswith(prefix):
            parts = path.split("/")
            if len(parts) == 6 and parts[4] and parts[5]:
                records.setdefault(parts[4], {})[parts[5]] = value
            continue

        # Retain support for the packed object returned by older PVS firmware.
        record = _inverter_record(value)
        if record is not None and path.startswith("/sys/devices/"):
            device_index = path.split("/")[3]
            records.setdefault(device_index, {}).update(record)

    panels = []
    for device_index, record in records.items():
        ac_power_kw = _float_or_none(record.get("p3phsumKw"))
        panel_power_kw = _float_or_none(record.get("pMppt1Kw"))
        power_kw = ac_power_kw if ac_power_kw is not None else panel_power_kw
        power_source = "p3phsumKw" if ac_power_kw is not None else "pMppt1Kw"

        panels.append(
            {
                "serial": str(record.get("sn") or "device-{}".format(device_index)),
                "output_w": power_kw * 1000 if power_kw is not None else None,
                "power_source": power_source if power_kw is not None else None,
                "dc_voltage_v": _float_or_none(record.get("vMppt1V")),
                "dc_current_a": _float_or_none(record.get("iMppt1A")),
                "ac_voltage_v": _float_or_none(record.get("vln3phavgV")),
                "temperature_c": _float_or_none(record.get("tHtsnkDegc")),
                "lifetime_kwh": _float_or_none(record.get("ltea3phsumKwh")),
                "measured_at": record.get("msmtEps"),
            }
        )

    return sorted(panels, key=lambda panel: panel["serial"])


def _safe_text(value: Any, max_length: int = 100) -> str:
    """Return compact terminal-safe text from an untrusted PVS response."""
    if value is None:
        return ""
    printable = "".join(character for character in str(value) if character.isprintable())
    return " ".join(printable.split())[:max_length]


def normalize_device_health(data: Dict[str, Any]) -> Dict[str, Any]:
    """Extract allowlisted health fields from the dl_cgi device list."""
    inverters: Dict[str, Dict[str, str]] = {}
    gateway: Dict[str, Any] = {}
    devices = data.get("devices")
    if not isinstance(devices, list):
        devices = []

    for device in devices:
        if not isinstance(device, dict):
            continue

        if device.get("TYPE") == "SOLARBRIDGE":
            serial = _safe_text(device.get("SERIAL"), 40)
            if serial:
                inverters[serial] = {
                    "state": _safe_text(device.get("STATE"), 30),
                    "description": _safe_text(device.get("STATEDESCR")),
                }
            continue

        if device.get("DEVICE_TYPE") == "PVS":
            diagnostics = {}
            for field in DIAGNOSTIC_LABELS:
                value = _int_or_none(device.get(field))
                if value is not None:
                    diagnostics[field] = value
            gateway = {
                "state": _safe_text(device.get("STATE"), 30),
                "description": _safe_text(device.get("STATEDESCR")),
                "diagnostics": diagnostics,
            }

    return {"inverters": inverters, "gateway": gateway}


def _measurement_timestamp(value: Any) -> Optional[int]:
    if not isinstance(value, str) or not value.strip():
        return None
    try:
        timestamp = value.strip()
        if timestamp.endswith("Z"):
            timestamp = "{}+00:00".format(timestamp[:-1])
        measured_at = datetime.fromisoformat(timestamp)
        if measured_at.tzinfo is None:
            measured_at = measured_at.replace(tzinfo=timezone.utc)
        return int(measured_at.timestamp())
    except (ValueError, OverflowError):
        return None


def assess_health(
    panels: List[Dict[str, Any]],
    device_health: Dict[str, Any],
    now_timestamp: Optional[int] = None,
    device_error: Optional[str] = None,
) -> Dict[str, Any]:
    """Assess current inverter health without treating low light as failure."""
    now = (
        now_timestamp
        if now_timestamp is not None
        else int(datetime.now(timezone.utc).timestamp())
    )
    outputs = []
    for panel in panels:
        output = _float_or_none(panel.get("output_w"))
        if output is not None and math.isfinite(output) and output >= 0:
            outputs.append(output)

    median_output = float(median(outputs)) if outputs else 0.0
    checks_active = median_output >= MIN_PRODUCTION_MEDIAN_W
    inverters = device_health.get("inverters", {})
    if not isinstance(inverters, dict):
        inverters = {}
    gateway = device_health.get("gateway", {})
    if not isinstance(gateway, dict):
        gateway = {}

    known_states = [
        details.get("state", "")
        for details in inverters.values()
        if isinstance(details, dict) and details.get("state")
    ]
    working_state_count = sum(
        state.lower() == "working" for state in known_states
    )

    issues = []
    fresh_count = 0
    timestamp_count = 0
    telemetry_serials = set()
    for panel in panels:
        serial = _safe_text(panel.get("serial"), 40) or "unknown inverter"
        telemetry_serials.add(serial)
        details = inverters.get(serial, {})
        if not isinstance(details, dict):
            details = {}

        state = details.get("state", "")
        description = details.get("description", "")
        if checks_active and state and state.lower() != "working":
            suffix = " ({})".format(description) if description else ""
            issues.append("{}: device state {}{}".format(serial, state, suffix))

        measured_at = _measurement_timestamp(panel.get("measured_at"))
        if measured_at is not None:
            timestamp_count += 1
            age_seconds = max(0, now - measured_at)
            if age_seconds <= STALE_AFTER_SECONDS:
                fresh_count += 1
            elif checks_active:
                issues.append(
                    "{}: telemetry is {} minutes old".format(
                        serial, int(age_seconds // 60)
                    )
                )
        elif checks_active:
            issues.append("{}: measurement timestamp is unavailable".format(serial))

        output = _float_or_none(panel.get("output_w"))
        if (
            checks_active
            and output is not None
            and math.isfinite(output)
            and output < LOW_OUTPUT_RATIO * median_output
        ):
            issues.append(
                "{}: output {:.0f} W is below 85% of the {:.0f} W median".format(
                    serial, output, median_output
                )
            )

    if checks_active:
        for serial in sorted(set(inverters) - telemetry_serials):
            issues.append("{}: no Varserver inverter telemetry".format(serial))

    gateway_state = _safe_text(gateway.get("state"), 30)
    gateway_description = _safe_text(gateway.get("description"))
    if gateway_state and gateway_state.lower() != "working":
        suffix = " ({})".format(gateway_description) if gateway_description else ""
        issues.append("Gateway: state {}{}".format(gateway_state, suffix))

    diagnostics = gateway.get("diagnostics", {})
    if not isinstance(diagnostics, dict):
        diagnostics = {}

    return {
        "production_checks_active": checks_active,
        "median_output_w": median_output,
        "gateway_state": gateway_state,
        "working_state_count": working_state_count,
        "state_count": len(known_states),
        "fresh_count": fresh_count,
        "timestamp_count": timestamp_count,
        "diagnostics": diagnostics,
        "device_error": _safe_text(device_error, 200),
        "issues": issues,
    }


def _http_error_detail(error: HTTPError) -> Optional[str]:
    """Extract a short, non-secret description from a PVS JSON error."""
    try:
        payload = json.loads(error.read(4096).decode("utf-8"))
    except (AttributeError, UnicodeDecodeError, json.JSONDecodeError):
        return None
    if not isinstance(payload, dict):
        return None

    for key in ("description", "message", "error"):
        value = payload.get(key)
        if isinstance(value, str) and value.strip():
            return " ".join(value.split())[:200]
    return None


class PVSClient:
    """Minimal cookie-based client for the authenticated local PVS API."""

    def __init__(
        self,
        host: str,
        password: str,
        opener: Optional[OpenerDirector] = None,
        timeout: int = DEFAULT_TIMEOUT_SECONDS,
    ) -> None:
        self.base_url = "https://{}".format(host)
        self.password = password
        self.timeout = timeout
        self.opener = opener or self._build_opener()

    @staticmethod
    def _build_opener() -> OpenerDirector:
        # PVS gateways use a self-signed certificate. Keep this exception scoped
        # to this client and to the validated private IPv4 address.
        tls_context = ssl.create_default_context()
        tls_context.check_hostname = False
        tls_context.verify_mode = ssl.CERT_NONE
        return build_opener(
            HTTPCookieProcessor(CookieJar()),
            HTTPSHandler(context=tls_context),
        )

    def _read_json(self, request: Request, action: str) -> Dict[str, Any]:
        try:
            with self.opener.open(request, timeout=self.timeout) as response:
                payload = json.loads(response.read().decode("utf-8"))
        except HTTPError as error:
            if error.code in (401, 403):
                raise PVSProbeError(
                    "{} was rejected. Check the PVS serial number.".format(action)
                ) from error
            detail = _http_error_detail(error)
            suffix = ": {}".format(detail) if detail else "."
            raise PVSProbeError(
                "{} failed with HTTP {}{}".format(action, error.code, suffix)
            ) from error
        except (URLError, TimeoutError) as error:
            raise PVSProbeError(
                "{} could not reach the PVS. Check its Wi-Fi IP and your network.".format(
                    action
                )
            ) from error
        except (UnicodeDecodeError, json.JSONDecodeError) as error:
            raise PVSProbeError(
                "{} returned a response that was not valid JSON.".format(action)
            ) from error

        if not isinstance(payload, dict):
            raise PVSProbeError("{} returned an unexpected response.".format(action))
        return payload

    def login(self) -> None:
        credentials = "ssm_owner:{}".format(self.password).encode("utf-8")
        authorization = base64.b64encode(credentials).decode("ascii")
        request = Request(
            "{}/auth?login".format(self.base_url),
            headers={"Authorization": "Basic {}".format(authorization)},
            method="GET",
        )
        payload = self._read_json(request, "Authentication")
        if not payload.get("session"):
            raise PVSProbeError("Authentication did not return a session cookie.")

    def fetch_livedata(self) -> Dict[str, Any]:
        query = urlencode(
            {
                "match": "livedata",
                "fmt": "obj",
                "cache": LIVE_DATA_CACHE,
            }
        )
        request = Request(
            "{}/vars?{}".format(self.base_url, query),
            method="GET",
        )
        return self._read_json(request, "Live-data request")

    def fetch_inverters(self) -> Dict[str, Any]:
        # Current PyPVS queries the flat inverter variable namespace:
        # https://github.com/SunStrong-Management/pypvs/blob/main/src/pypvs/const.py
        query = urlencode(
            {"match": "/sys/devices/inverter/"},
            safe="/",
        )
        request = Request(
            "{}/vars?{}".format(self.base_url, query),
            method="GET",
        )
        payload = self._read_json(request, "Inverter-data request")
        values = payload.get("values")
        if not isinstance(values, list):
            raise PVSProbeError(
                "Inverter-data request returned an unexpected response."
            )

        result: Dict[str, Any] = {}
        for item in values:
            if not isinstance(item, dict):
                continue
            name = item.get("name")
            if isinstance(name, str):
                result[name] = item.get("value")
        return result

    def fetch_device_list(self) -> Dict[str, Any]:
        # This authenticated compatibility endpoint exposes device state fields.
        # Source: https://github.com/thomastech/SunPower-Web-Monitor/blob/main/html/proxy.py
        request = Request(
            "{}/cgi-bin/dl_cgi/devices/list".format(self.base_url),
            method="GET",
        )
        payload = self._read_json(request, "Device-list request")
        if not isinstance(payload.get("devices"), list):
            raise PVSProbeError(
                "Device-list request returned an unexpected response."
            )
        return payload


def _format_number(value: Optional[float], unit: str, decimals: int = 2) -> str:
    if value is None:
        return "unavailable"
    return "{:.{precision}f} {}".format(value, unit, precision=decimals)


def print_summary(metrics: Dict[str, Optional[float]]) -> None:
    print("\nAuthentication successful.\n")
    print("Current PVS metrics")
    print("  Solar output:       {}".format(_format_number(metrics["solar_output_kw"], "kW")))
    print("  Site load:          {}".format(_format_number(metrics["site_load_kw"], "kW")))
    print("  Net grid power:     {}".format(_format_number(metrics["net_grid_kw"], "kW")))
    print(
        "  Lifetime solar:     {}".format(
            _format_number(metrics["lifetime_solar_kwh"], "kWh", 1)
        )
    )

    if metrics["battery_power_kw"] is not None:
        print(
            "  Battery power:      {}".format(
                _format_number(metrics["battery_power_kw"], "kW")
            )
        )
    if metrics["battery_soc_pct"] is not None:
        print(
            "  Battery charge:     {}".format(
                _format_number(metrics["battery_soc_pct"], "%", 1)
            )
        )

    timestamp = metrics["source_timestamp"]
    if timestamp is None:
        print("  PVS measurement:    unavailable")
    else:
        measured_at = datetime.fromtimestamp(timestamp).astimezone()
        print("  PVS measurement:    {}".format(measured_at.isoformat(timespec="seconds")))


def _format_table_number(value: Optional[float], decimals: int = 1) -> str:
    if value is None:
        return "-"
    return "{:.{precision}f}".format(value, precision=decimals)


def print_panels(panels: List[Dict[str, Any]]) -> None:
    print("\nPer-panel output")
    if not panels:
        print("  No inverter telemetry was returned.")
        return

    print("  #  Inverter serial      Output    DC V   DC A    AC V   Temp  Lifetime")
    print("  -- ------------------ -------- ------- ------ ------- ------ ---------")
    for index, panel in enumerate(panels, start=1):
        output = _format_table_number(panel["output_w"], 0)
        print(
            "  {:>2} {:<18} {:>6} W {:>7} {:>6} {:>7} {:>5}C {:>8}".format(
                index,
                panel["serial"],
                output,
                _format_table_number(panel["dc_voltage_v"], 1),
                _format_table_number(panel["dc_current_a"], 2),
                _format_table_number(panel["ac_voltage_v"], 1),
                _format_table_number(panel["temperature_c"], 0),
                _format_table_number(panel["lifetime_kwh"], 1),
            )
        )


def print_health(health: Dict[str, Any]) -> None:
    print("\nHealth checks")
    if health["production_checks_active"]:
        print(
            "  Production checks:   active (median {:.0f} W)".format(
                health["median_output_w"]
            )
        )
    else:
        print("  Production checks:   paused below 25 W median")

    gateway_state = health.get("gateway_state")
    print("  Gateway state:       {}".format(gateway_state or "unavailable"))

    state_count = health["state_count"]
    if state_count:
        print(
            "  Device states:       {}/{} working".format(
                health["working_state_count"], state_count
            )
        )
    else:
        print("  Device states:       unavailable")

    timestamp_count = health["timestamp_count"]
    if timestamp_count:
        print(
            "  Telemetry freshness: {}/{} current".format(
                health["fresh_count"], timestamp_count
            )
        )
    else:
        print("  Telemetry freshness: unavailable")

    device_error = health.get("device_error")
    if device_error:
        print("  Device endpoint:     unavailable ({})".format(device_error))

    diagnostics = health.get("diagnostics", {})
    available_diagnostics = [
        (field, label)
        for field, label in DIAGNOSTIC_LABELS.items()
        if field in diagnostics
    ]
    if available_diagnostics:
        print("  Diagnostic counters (cumulative; changes matter):")
        for field, label in available_diagnostics:
            print("    {:<32} {}".format(label + ":", diagnostics[field]))

    issues = health["issues"]
    if issues:
        print("  Issues:")
        for issue in issues:
            print("    - {}".format(issue))
    elif device_error:
        print("  Result:              health check incomplete")
    else:
        print("  Result:              no active issues detected")


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Fetch site and per-panel metrics from a local SunPower PVS."
    )
    parser.add_argument(
        "--ip",
        help="PVS Wi-Fi IPv4 address. You will be prompted if omitted.",
    )
    parser.add_argument(
        "--raw",
        action="store_true",
        help="Also print the raw live and inverter JSON responses.",
    )
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    try:
        host = normalize_host(args.ip or input("PVS Wi-Fi IP: "))
        serial = getpass.getpass("Full PVS serial (hidden): ")
        password = password_from_serial(serial)

        client = PVSClient(host, password)
        client.login()
        raw_livedata = client.fetch_livedata()
        raw_inverters = client.fetch_inverters()
        raw_device_list = None
        device_error = None
        try:
            raw_device_list = client.fetch_device_list()
        except PVSProbeError as error:
            device_error = str(error)

        metrics = normalize_livedata(raw_livedata)
        panels = normalize_inverters(raw_inverters)
        device_health = normalize_device_health(raw_device_list or {})
        health = assess_health(
            panels,
            device_health,
            device_error=device_error,
        )

        print_summary(metrics)
        print_panels(panels)
        print_health(health)

        if args.raw:
            print("\nRaw livedata")
            print(json.dumps(raw_livedata, indent=2, sort_keys=True))
            print("\nRaw inverter data")
            print(json.dumps(raw_inverters, indent=2, sort_keys=True))
            print("\nRaw device list")
            if raw_device_list is None:
                print("unavailable: {}".format(device_error))
            else:
                print(json.dumps(raw_device_list, indent=2, sort_keys=True))
        return 0
    except PVSProbeError as error:
        print("Error: {}".format(error), file=sys.stderr)
        return 1
    except (EOFError, KeyboardInterrupt):
        print("\nCancelled.", file=sys.stderr)
        return 130


if __name__ == "__main__":
    sys.exit(main())
