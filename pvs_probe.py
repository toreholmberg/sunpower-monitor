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
from typing import Any, Dict, Optional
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
            raise PVSProbeError(
                "{} failed with HTTP {}.".format(action, error.code)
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


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Test authentication and fetch current metrics from a local SunPower PVS."
    )
    parser.add_argument(
        "--ip",
        help="PVS Wi-Fi IPv4 address. You will be prompted if omitted.",
    )
    parser.add_argument(
        "--raw",
        action="store_true",
        help="Also print the raw livedata JSON response.",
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
        raw_data = client.fetch_livedata()
        print_summary(normalize_livedata(raw_data))

        if args.raw:
            print("\nRaw livedata")
            print(json.dumps(raw_data, indent=2, sort_keys=True))
        return 0
    except PVSProbeError as error:
        print("Error: {}".format(error), file=sys.stderr)
        return 1
    except (EOFError, KeyboardInterrupt):
        print("\nCancelled.", file=sys.stderr)
        return 130


if __name__ == "__main__":
    sys.exit(main())
