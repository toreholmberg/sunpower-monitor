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
import ssl
import sys
from datetime import datetime
from http.cookiejar import CookieJar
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
        print_summary(normalize_livedata(raw_livedata))
        print_panels(normalize_inverters(raw_inverters))

        if args.raw:
            print("\nRaw livedata")
            print(json.dumps(raw_livedata, indent=2, sort_keys=True))
            print("\nRaw inverter data")
            print(json.dumps(raw_inverters, indent=2, sort_keys=True))
        return 0
    except PVSProbeError as error:
        print("Error: {}".format(error), file=sys.stderr)
        return 1
    except (EOFError, KeyboardInterrupt):
        print("\nCancelled.", file=sys.stderr)
        return 130


if __name__ == "__main__":
    sys.exit(main())
