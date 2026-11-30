"""RHAIIS-specific submission compatibility for the Control Center.

Forge remains the source of truth for RHAIIS presets.  These helpers only
translate the Control Center's legacy-friendly UI values into the keys and
shapes expected by the RHAIIS orchestration code.
"""

from __future__ import annotations

import json
from typing import Any

from fastapi import HTTPException


def resolve_build_source(pull_sha: str, use_latest_main: bool) -> str:
    """Validate and normalize the RHAIIS build-source controls."""
    pull_sha = pull_sha.strip()
    if use_latest_main and pull_sha:
        raise HTTPException(
            400, "Choose either a pinned build source or latest main, not both."
        )
    if not use_latest_main and not pull_sha:
        raise HTTPException(
            400,
            "RHAIIS build source is required: choose a PR, commit SHA, release tag, or latest main.",
        )
    return "main" if use_latest_main else pull_sha


WORKLOAD_KEY = "tests.rhaiis.workload_key"
WORKLOAD_KEYS = "tests.rhaiis.workload_keys"


def _workload_list(value: Any) -> list[str]:
    # Older Control Center versions shipped JSON arrays as strings. Accept
    # those jobs and scalar presets, but never pass a string through to Forge.
    if isinstance(value, str):
        value = value.strip()
        if value.startswith(("[", '"')):
            try:
                value = json.loads(value)
            except ValueError as exc:
                raise HTTPException(400, f"{WORKLOAD_KEYS} must be a list of workload names") from exc
        if isinstance(value, str):
            value = [value] if value else []
    if value is None:
        return []
    if not isinstance(value, list) or any(
        not isinstance(item, str) or not item.strip() for item in value
    ):
        raise HTTPException(400, f"{WORKLOAD_KEYS} must be a list of workload names")
    return [item.strip() for item in value]


def normalize_overrides(overrides: dict[str, Any]) -> dict[str, Any]:
    """Translate schema-facing RHAIIS keys to Forge's real config keys."""
    normalized = dict(overrides)
    slack_member = normalized.pop("tests.rhaiis.slack_member_id", None)
    if slack_member and "tests.rhaiis.slack_user" not in normalized:
        normalized["tests.rhaiis.slack_user"] = slack_member

    # This is a UI-only toggle in the Forge schema. The orchestration code
    # reads compare_version, not a nonexistent compare_versions.enabled key.
    normalized.pop("rhaiis.compare_versions.enabled", None)

    if WORKLOAD_KEYS in normalized or WORKLOAD_KEY in normalized:
        value = normalized.get(WORKLOAD_KEYS, normalized.get(WORKLOAD_KEY))
        normalized.pop(WORKLOAD_KEY, None)
        normalized[WORKLOAD_KEYS] = _workload_list(value)
    return normalized


def add_matrix_workload_override(
    overrides: dict[str, Any], workloads: list[str]
) -> None:
    """Set the RHAIIS workload override for one model's matrix cell set."""
    if workloads:
        overrides[WORKLOAD_KEYS] = list(workloads)
