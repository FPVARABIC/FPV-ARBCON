"""Regression for the verified map and session-wide telemetry command owners."""
import importlib
import unittest

location = importlib.import_module("verify-betaflight-location")


class MapReadOwnershipTest(unittest.TestCase):
    def test_session_battery_can_interleave_three_map_samples(self):
        location.assert_map_reads([106, 106, 130, 106])

    def test_native_auditor_trace_includes_session_status_and_battery(self):
        location.assert_map_reads([106, 106, 106, 150, 106, 130])

    def test_cancelled_status_reads_or_any_mutation_fail(self):
        for unexpected_command in (107, 132, 4105, 250):
            with self.subTest(command=unexpected_command), self.assertRaises(AssertionError):
                location.assert_map_reads([106, 106, unexpected_command, 106])

    def test_battery_cannot_count_toward_the_three_map_samples(self):
        with self.assertRaises(AssertionError):
            location.assert_map_reads([106, 130, 106])


if __name__ == "__main__":
    unittest.main()
