#!/usr/bin/env python3
"""
OTHRYS Fleet Sentinel - Live vital check monitor for critical services.
Detects and reports failures on privacy/legal endpoints and other vital checks.
"""

import json
import logging
import os
import re
import socket
import subprocess
import sys
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from enum import Enum
from typing import Any, Callable, Dict, List, Optional, Tuple
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

# Configure logging
logging.basicConfig(
    level=logging.INFO,
    format='%(asctime)s - %(name)s - %(levelname)s - %(message)s'
)
logger = logging.getLogger(__name__)


class VitalStatus(Enum):
    """Status of a vital check."""
    PASS = "PASS"
    FAIL = "FAIL"
    ERROR = "ERROR"


@dataclass
class VitalCheck:
    """Represents a single vital check configuration."""
    name: str
    url: str
    expected_status: int = 200
    timeout: int = 10
    method: str = "GET"
    headers: Dict[str, str] = field(default_factory=dict)
    critical: bool = True
    description: str = ""


@dataclass
class VitalResult:
    """Result of a vital check execution."""
    check_name: str
    status: VitalStatus
    timestamp: str
    response_code: Optional[int] = None
    error_message: Optional[str] = None
    response_time_ms: Optional[float] = None
    details: Dict[str, Any] = field(default_factory=dict)


class FleetSentinel:
    """
    Monitors critical services and their vital checks.
    Detects failures on privacy/legal endpoints and other critical infrastructure.
    """

    DEFAULT_VITAL_CHECKS: List[VitalCheck] = [
        VitalCheck(
            name="privacy",
            url="https://othrys.be/legal/privacy",
            expected_status=200,
            timeout=10,
            description="Privacy policy endpoint for PDFSplit service"
        ),
        VitalCheck(
            name="terms",
            url="https://othrys.be/legal/terms",
            expected_status=200,
            timeout=10,
            description="Terms of service endpoint for PDFSplit service"
        ),
        VitalCheck(
            name="contact",
            url="https://pdfsplit.othrys.be/",
            expected_status=200,
            timeout=10,
            description="Main service endpoint for PDFSplit"
        ),
    ]

    def __init__(self, vital_checks: Optional[List[VitalCheck]] = None):
        """
        Initialize the Fleet Sentinel.

        Args:
            vital_checks: Optional list of vital checks to monitor.
                         If None, uses default checks.
        """
        self.vital_checks = vital_checks or self.DEFAULT_VITAL_CHECKS
        self.results: List[VitalResult] = []
        self._last_results: Dict[str, VitalResult] = {}

    def check_url(self, check: VitalCheck) -> VitalResult:
        """
        Perform a vital check on a URL.

        Args:
            check: The vital check configuration.

        Returns:
            VitalResult with the check outcome.
        """
        timestamp = datetime.now(timezone.utc).isoformat()
        start_time = time.time()

        try:
            request = Request(
                check.url,
                method=check.method,
                headers=check.headers
            )

            with urlopen(request, timeout=check.timeout) as response:
                response_time = (time.time() - start_time) * 1000
                status_code = response.status

                if status_code == check.expected_status:
                    status = VitalStatus.PASS
                else:
                    status = VitalStatus.FAIL

                return VitalResult(
                    check_name=check.name,
                    status=status,
                    timestamp=timestamp,
                    response_code=status_code,
                    response_time_ms=response_time,
                    details={"url": check.url}
                )

        except HTTPError as e:
            response_time = (time.time() - start_time) * 1000
            return VitalResult(
                check_name=check.name,
                status=VitalStatus.FAIL,
                timestamp=timestamp,
                response_code=e.code,
                error_message=f"HTTP Error {e.code}: {e.reason}",
                response_time_ms=response_time,
                details={"url": check.url}
            )

        except URLError as e:
            return VitalResult(
                check_name=check.name,
                status=VitalStatus.ERROR,
                timestamp=timestamp,
                error_message=f"URL Error: {e.reason}",
                details={"url": check.url}
            )

        except socket.timeout:
            return VitalResult(
                check_name=check.name,
                status=VitalStatus.ERROR,
                timestamp=timestamp,
                error_message="Connection timeout",
                details={"url": check.url}
            )

        except Exception as e:
            return VitalResult(
                check_name=check.name,
                status=VitalStatus.ERROR,
                timestamp=timestamp,
                error_message=str(e),
                details={"url": check.url}
            )

    def run_all_checks(self) -> List[VitalResult]:
        """
        Run all configured vital checks.

        Returns:
            List of VitalResult objects for all checks.
        """
        self.results = []
        for check in self.vital_checks:
            result = self.check_url(check)
            self.results.append(result)
            self._last_results[check.name] = result
            logger.info(
                f"Vital check '{check.name}': {result.status.value} "
                f"(HTTP {result.response_code or 'N/A'}, "
                f"{result.response_time_ms or 0:.2f}ms)"
            )
        return self.results

    def get_failures(self) -> List[VitalResult]:
        """
        Get all failed vital checks from the last run.

        Returns:
            List of failed VitalResult objects.
        """
        return [r for r in self.results if r.status == VitalStatus.FAIL]

    def get_errors(self) -> List[VitalResult]:
        """
        Get all errored vital checks from the last run.

        Returns:
            List of errored VitalResult objects.
        """
        return [r for r in self.results if r.status == VitalStatus.ERROR]

    def has_critical_failures(self) -> bool:
        """
        Check if any critical vital checks have failed.

        Returns:
            True if any critical check has failed, False otherwise.
        """
        for result in self.results:
            check = next(
                (c for c in self.vital_checks if c.name == result.check_name),
                None
            )
            if check and check.critical and result.status in (VitalStatus.FAIL, VitalStatus.ERROR):
                return True
        return False

    def generate_report(self) -> Dict[str, Any]:
        """
        Generate a report of all vital check results.

        Returns:
            Dictionary containing the full report.
        """
        return {
            "timestamp": datetime.now(timezone.utc).isoformat(),
            "total_checks": len(self.results),
            "passed": sum(1 for r in self.results if r.status == VitalStatus.PASS),
            "failed": sum(1 for r in self.results if r.status == VitalStatus.FAIL),
            "errors": sum(1 for r in self.results if r.status == VitalStatus.ERROR),
            "has_critical_failures": self.has_critical_failures(),
            "results": [
                {
                    "name": r.check_name,
                    "status": r.status.value,
                    "response_code": r.response_code,
                    "error_message": r.error_message,
                    "response_time_ms": r.response_time_ms,
                    "timestamp": r.timestamp
                }
                for r in self.results
            ]
        }

    def save_report(self, filepath: str) -> None:
        """
        Save the current report to a file.

        Args:
            filepath: Path to save the report.
        """
        report = self.generate_report()
        with open(filepath, 'w') as f:
            json.dump(report, f, indent=2)
        logger.info(f"Report saved to {filepath}")


def main():
    """Main entry point for the fleet sentinel."""
    sentinel = FleetSentinel()
    results = sentinel.run_all_checks()

    report = sentinel.generate_report()
    print(json.dumps(report, indent=2))

    if sentinel.has_critical_failures():
        logger.error("Critical failures detected!")
        sys.exit(1)
    else:
        logger.info("All vital checks passed.")
        sys.exit(0)


if __name__ == "__main__":
    main()
