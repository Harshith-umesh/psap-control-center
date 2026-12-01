"""Render pytest and Vitest JUnit results in a GitHub Actions job summary."""

import sys
from collections import Counter
from html import escape
from pathlib import Path
from xml.etree import ElementTree


def main(title: str, report: Path) -> int:
    print(f"### {title}\n")
    if not report.is_file():
        print("The test runner did not produce a report. See the job log for the failed step.")
        return 1

    counts = Counter()
    failures = []
    for case in ElementTree.parse(report).iter("testcase"):
        outcome = next(
            (tag for tag in ("error", "failure", "skipped") if case.find(tag) is not None),
            "passed",
        )
        counts[outcome] += 1
        if outcome in ("error", "failure"):
            name = " / ".join(filter(None, (case.get("classname"), case.get("name"))))
            failures.append(name or "Unnamed test")

    print("| Passed | Failed | Errors | Skipped | Total |")
    print("| ---: | ---: | ---: | ---: | ---: |")
    total = sum(counts.values())
    print(f"| {counts['passed']} | {counts['failure']} | {counts['error']} | {counts['skipped']} | {total} |")
    if failures:
        print("\n**Failing tests**\n")
        for name in failures[:50]:
            print(f"- <code>{escape(name)}</code>")
        if len(failures) > 50:
            print(f"\nSee the JUnit artifact for all {len(failures)} failures.")
    return int(bool(failures) or not counts)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1], Path(sys.argv[2])))
