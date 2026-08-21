import io
import json
import unittest
from contextlib import redirect_stdout
from datetime import datetime, timezone
from urllib.error import HTTPError

from pvs_probe import (
    PVSClient,
    PVSProbeError,
    assess_health,
    normalize_host,
    normalize_device_health,
    normalize_inverters,
    normalize_livedata,
    password_from_serial,
    print_health,
)


class FakeResponse:
    def __init__(self, payload, status=200):
        self.payload = json.dumps(payload).encode("utf-8")
        self.status = status

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc_value, traceback):
        return False

    def read(self):
        return self.payload


class FakeOpener:
    def __init__(self, responses):
        self.responses = iter(responses)
        self.requests = []

    def open(self, request, timeout):
        self.requests.append((request, timeout))
        response = next(self.responses)
        if isinstance(response, Exception):
            raise response
        return response


class ConfigurationTests(unittest.TestCase):
    def test_accepts_plain_private_ipv4_address(self):
        self.assertEqual(normalize_host(" 192.168.1.42 "), "192.168.1.42")

    def test_rejects_urls_and_non_ipv4_hosts(self):
        for value in ("https://192.168.1.42", "pvs.local", "192.168.1.42/path"):
            with self.subTest(value=value):
                with self.assertRaises(PVSProbeError):
                    normalize_host(value)

    def test_uses_last_five_serial_characters_as_password(self):
        self.assertEqual(password_from_serial("ZT1234567890A1234"), "A1234")

    def test_rejects_short_serial_number(self):
        with self.assertRaises(PVSProbeError):
            password_from_serial("1234")


class LiveDataTests(unittest.TestCase):
    def test_normalizes_available_live_metrics(self):
        raw = {
            "/sys/livedata/time": "1755721800",
            "/sys/livedata/pv_p": "4.125",
            "/sys/livedata/pv_en": "40747.875",
            "/sys/livedata/site_load_p": "2.250",
            "/sys/livedata/net_p": "-1.875",
            "/sys/livedata/ess_p": "0.5",
            "/sys/livedata/soc": "0.86",
        }

        metrics = normalize_livedata(raw)

        self.assertEqual(metrics["solar_output_kw"], 4.125)
        self.assertEqual(metrics["lifetime_solar_kwh"], 40747.875)
        self.assertEqual(metrics["site_load_kw"], 2.25)
        self.assertEqual(metrics["net_grid_kw"], -1.875)
        self.assertEqual(metrics["battery_power_kw"], 0.5)
        self.assertEqual(metrics["battery_soc_pct"], 86.0)
        self.assertEqual(metrics["source_timestamp"], 1755721800)

    def test_treats_missing_and_invalid_values_as_unavailable(self):
        metrics = normalize_livedata({"/sys/livedata/pv_p": "not-a-number"})

        self.assertIsNone(metrics["solar_output_kw"])
        self.assertIsNone(metrics["site_load_kw"])
        self.assertIsNone(metrics["source_timestamp"])


class InverterDataTests(unittest.TestCase):
    def test_normalizes_and_sorts_per_panel_metrics(self):
        raw = {
            "/sys/devices/inverter/1/sn": "E0002",
            "/sys/devices/inverter/1/p3phsumKw": 0.250,
            "/sys/devices/inverter/1/pMppt1Kw": 0.280,
            "/sys/devices/inverter/1/vMppt1V": 42.5,
            "/sys/devices/inverter/1/iMppt1A": 6.6,
            "/sys/devices/inverter/1/vln3phavgV": 247.8,
            "/sys/devices/inverter/1/tHtsnkDegc": 39,
            "/sys/devices/inverter/1/ltea3phsumKwh": 701.2,
            "/sys/devices/inverter/1/msmtEps": "2026-08-20T20:30:00Z",
            "/sys/devices/inverter/0/sn": "E0001",
            "/sys/devices/inverter/0/pMppt1Kw": 0.200,
            "/sys/devices/inverter/0/vMppt1V": 40.0,
            "/sys/devices/inverter/0/iMppt1A": 5.0,
            "/sys/devices/meter/0/p3phsumKw": 1.23,
        }

        panels = normalize_inverters(raw)

        self.assertEqual([panel["serial"] for panel in panels], ["E0001", "E0002"])
        self.assertEqual(panels[0]["output_w"], 200.0)
        self.assertEqual(panels[0]["power_source"], "pMppt1Kw")
        self.assertEqual(panels[1]["output_w"], 250.0)
        self.assertEqual(panels[1]["power_source"], "p3phsumKw")
        self.assertEqual(panels[1]["dc_voltage_v"], 42.5)
        self.assertEqual(panels[1]["dc_current_a"], 6.6)
        self.assertEqual(panels[1]["ac_voltage_v"], 247.8)
        self.assertEqual(panels[1]["temperature_c"], 39.0)
        self.assertEqual(panels[1]["lifetime_kwh"], 701.2)
        self.assertEqual(panels[1]["measured_at"], "2026-08-20T20:30:00Z")


class HealthTests(unittest.TestCase):
    def test_detects_device_state_stale_data_low_output_and_missing_telemetry(self):
        panels = [
            {
                "serial": "E0001",
                "output_w": 100.0,
                "measured_at": "2026-08-20T20:34:30Z",
            },
            {
                "serial": "E0002",
                "output_w": 100.0,
                "measured_at": "2026-08-20T20:34:20Z",
            },
            {
                "serial": "E0003",
                "output_w": 30.0,
                "measured_at": "2026-08-20T20:20:00Z",
            },
        ]
        raw_devices = {
            "devices": [
                {
                    "DEVICE_TYPE": "PVS",
                    "SERIAL": "ZT0001",
                    "STATE": "error",
                    "STATEDESCR": "Storage full",
                    "dl_comm_err": "12",
                    "dl_err_count": "0",
                    "dl_skipped_scans": "1",
                },
                {
                    "TYPE": "SOLARBRIDGE",
                    "SERIAL": "E0001",
                    "STATE": "working",
                    "STATEDESCR": "Working",
                },
                {
                    "TYPE": "SOLARBRIDGE",
                    "SERIAL": "E0002",
                    "STATE": "working",
                    "STATEDESCR": "Working",
                },
                {
                    "TYPE": "SOLARBRIDGE",
                    "SERIAL": "E0003",
                    "STATE": "error",
                    "STATEDESCR": "No AC\x1b[31m\n",
                },
                {
                    "TYPE": "SOLARBRIDGE",
                    "SERIAL": "E0004",
                    "STATE": "working",
                    "STATEDESCR": "Working",
                },
            ]
        }
        now = int(datetime(2026, 8, 20, 20, 35, tzinfo=timezone.utc).timestamp())

        device_health = normalize_device_health(raw_devices)
        health = assess_health(panels, device_health, now_timestamp=now)

        self.assertTrue(health["production_checks_active"])
        self.assertEqual(health["working_state_count"], 3)
        self.assertEqual(health["state_count"], 4)
        self.assertEqual(health["fresh_count"], 2)
        self.assertEqual(health["timestamp_count"], 3)
        self.assertEqual(health["diagnostics"]["dl_comm_err"], 12)
        self.assertEqual(health["diagnostics"]["dl_skipped_scans"], 1)
        issues = "\n".join(health["issues"])
        self.assertIn("E0003: device state error (No AC[31m)", issues)
        self.assertIn("E0003: telemetry is 15 minutes old", issues)
        self.assertIn("E0003: output 30 W is below 85% of the 100 W median", issues)
        self.assertIn("E0004: no Varserver inverter telemetry", issues)
        self.assertIn("Gateway: state error (Storage full)", issues)

    def test_pauses_panel_alerts_when_array_is_below_production_threshold(self):
        panels = [
            {
                "serial": "E0001",
                "output_w": 2.0,
                "measured_at": "2026-08-20T08:00:00Z",
            },
            {
                "serial": "E0002",
                "output_w": 0.0,
                "measured_at": "2026-08-20T08:00:00Z",
            },
        ]
        device_health = normalize_device_health(
            {
                "devices": [
                    {
                        "DEVICE_TYPE": "PVS",
                        "STATE": "working",
                    },
                    {
                        "TYPE": "SOLARBRIDGE",
                        "SERIAL": "E0001",
                        "STATE": "error",
                        "STATEDESCR": "Low light",
                    },
                    {
                        "TYPE": "SOLARBRIDGE",
                        "SERIAL": "E0002",
                        "STATE": "error",
                        "STATEDESCR": "Low light",
                    },
                ]
            }
        )
        now = int(datetime(2026, 8, 20, 20, 35, tzinfo=timezone.utc).timestamp())

        health = assess_health(panels, device_health, now_timestamp=now)

        self.assertFalse(health["production_checks_active"])
        self.assertEqual(health["issues"], [])

    def test_prints_concise_healthy_summary(self):
        health = {
            "production_checks_active": True,
            "median_output_w": 143.0,
            "gateway_state": "working",
            "working_state_count": 8,
            "state_count": 8,
            "fresh_count": 8,
            "timestamp_count": 8,
            "diagnostics": {"dl_comm_err": 0, "dl_err_count": 0},
            "issues": [],
        }
        output = io.StringIO()

        with redirect_stdout(output):
            print_health(health)

        text = output.getvalue()
        self.assertIn("Device states:       8/8 working", text)
        self.assertIn("Telemetry freshness: 8/8 current", text)
        self.assertIn("Gateway diagnostics:", text)
        self.assertNotIn("Diagnostic counters (cumulative", text)
        self.assertIn("Result:              no active issues detected", text)


class ClientTests(unittest.TestCase):
    def test_login_uses_basic_auth_without_exposing_password_in_url(self):
        opener = FakeOpener([FakeResponse({"session": "secret-session-token"})])
        client = PVSClient("192.168.1.42", "A1234", opener=opener)

        client.login()

        request, timeout = opener.requests[0]
        self.assertEqual(request.full_url, "https://192.168.1.42/auth?login")
        self.assertTrue(request.get_header("Authorization").startswith("Basic "))
        self.assertNotIn("A1234", request.full_url)
        self.assertEqual(timeout, 10)

    def test_fetch_livedata_uses_documented_cached_query(self):
        opener = FakeOpener(
            [FakeResponse({"/sys/livedata/pv_p": "1.25"})]
        )
        client = PVSClient("192.168.1.42", "A1234", opener=opener)

        data = client.fetch_livedata()

        request, _ = opener.requests[0]
        self.assertEqual(data["/sys/livedata/pv_p"], "1.25")
        self.assertIn("match=livedata", request.full_url)
        self.assertIn("fmt=obj", request.full_url)
        self.assertIn("cache=probe_livedata", request.full_url)
        self.assertIsNone(request.get_header("Authorization"))

    def test_fetch_inverters_uses_current_flat_varserver_query(self):
        opener = FakeOpener(
            [
                FakeResponse(
                    {
                        "values": [
                            {
                                "name": "/sys/devices/inverter/0/sn",
                                "value": "E0001",
                            },
                            {
                                "name": "/sys/devices/inverter/0/p3phsumKw",
                                "value": 0.25,
                            },
                        ]
                    }
                )
            ]
        )
        client = PVSClient("192.168.1.42", "A1234", opener=opener)

        data = client.fetch_inverters()

        request, _ = opener.requests[0]
        self.assertEqual(data["/sys/devices/inverter/0/sn"], "E0001")
        self.assertEqual(data["/sys/devices/inverter/0/p3phsumKw"], 0.25)
        self.assertIn("match=/sys/devices/inverter/", request.full_url)
        self.assertNotIn("fmt=", request.full_url)
        self.assertNotIn("cache=", request.full_url)

    def test_fetch_device_list_uses_authenticated_read_only_endpoint(self):
        opener = FakeOpener(
            [
                FakeResponse(
                    {
                        "devices": [
                            {
                                "DEVICE_TYPE": "Inverter",
                                "TYPE": "SOLARBRIDGE",
                                "SERIAL": "E0001",
                                "STATE": "working",
                            }
                        ]
                    }
                )
            ]
        )
        client = PVSClient("192.168.1.42", "A1234", opener=opener)

        data = client.fetch_device_list()

        request, _ = opener.requests[0]
        self.assertEqual(
            request.full_url,
            "https://192.168.1.42/cgi-bin/dl_cgi/devices/list",
        )
        self.assertEqual(request.get_method(), "GET")
        self.assertIsNone(request.get_header("Authorization"))
        self.assertEqual(data["devices"][0]["SERIAL"], "E0001")

    def test_fetch_device_list_rejects_missing_devices_array(self):
        client = PVSClient(
            "192.168.1.42",
            "A1234",
            opener=FakeOpener([FakeResponse({"status": "ok"})]),
        )

        with self.assertRaisesRegex(
            PVSProbeError, "Device-list request returned an unexpected response"
        ):
            client.fetch_device_list()

    def test_http_400_includes_safe_gateway_description(self):
        error = HTTPError(
            "https://192.168.1.42/vars",
            400,
            "Bad Request",
            {},
            io.BytesIO(b'{"description":"invalid match expression"}'),
        )
        client = PVSClient("192.168.1.42", "A1234", opener=FakeOpener([error]))

        with self.assertRaisesRegex(
            PVSProbeError, "HTTP 400: invalid match expression"
        ):
            client.fetch_inverters()


if __name__ == "__main__":
    unittest.main()
