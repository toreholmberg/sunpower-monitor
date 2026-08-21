import io
import json
import unittest
from urllib.error import HTTPError

from pvs_probe import (
    PVSClient,
    PVSProbeError,
    normalize_host,
    normalize_inverters,
    normalize_livedata,
    password_from_serial,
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
