"""RHAIIS-specific submission compatibility for the Control Center.

Forge remains the source of truth for RHAIIS presets.  These helpers only
translate the Control Center's legacy-friendly UI values into the keys and
shapes expected by the RHAIIS orchestration code.
"""

from __future__ import annotations

import json
import math
import re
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
CPT_SECRET_REFS = ("psap-forge-dashboard-s3", "psap-forge-notifications")
_TP_KEYS = {
    "vllm": "tensor-parallel-size",
    "sglang": "tp-size",
    "trtllm": "tp_size",
}

# These fields were emitted as strings by older submit forms. Restrict
# compatibility parsing to known typed fields so text overrides stay text.
_BOOLEAN_OVERRIDES = (
    "tests.rhaiis.warmup",
    "tests.rhaiis.run_benchmark",
    "tests.rhaiis.slack_notify_always",
    "rhaiis.profiler.enabled",
    "rhaiis.agent_analysis.enabled",
    "caliper.postprocess.csv_dashboard.enabled",
    "rhaiis.engines.vllm.args.enable-prefix-caching",
    "rhaiis.engines.vllm.args.no-enable-prefix-caching",
    "rhaiis.engines.vllm.args.enable-auto-tool-choice",
    "rhaiis.engines.vllm.args.enable-expert-parallel",
    "rhaiis.engines.vllm.args.language-model-only",
    "rhaiis.engines.vllm.args.no-enable-flashinfer-autotune",
    "rhaiis.engines.vllm.args.no-enable-log-requests",
    "rhaiis.engines.vllm.args.trust-remote-code",
    "rhaiis.engines.sglang.args.disable-radix-cache",
    "rhaiis.engines.trtllm.trtllm_config.kv_cache_config.enable_block_reuse",
)
_NUMBER_OVERRIDES = (
    "rhaiis.engines.vllm.args.tensor-parallel-size",
    "rhaiis.engines.sglang.args.tp-size",
    "rhaiis.engines.trtllm.args.tp_size",
    "workloads.custom.max_seconds",
    "workloads.custom.samples",
    "rhaiis.profiler.max_seconds",
)


def _typed_number(key: str, value: Any) -> int | float:
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except ValueError as exc:
            raise HTTPException(400, f"{key} must be a number") from exc
    if type(value) is int or (type(value) is float and math.isfinite(value)):
        return value
    raise HTTPException(400, f"{key} must be a number")


def _normalize_typed_overrides(overrides: dict[str, Any]) -> None:
    for key in _BOOLEAN_OVERRIDES:
        if key not in overrides:
            continue
        value = overrides[key]
        if isinstance(value, str):
            value = {"true": True, "false": False}.get(value.strip().casefold())
        if not isinstance(value, bool):
            raise HTTPException(400, f"{key} must be true or false")
        overrides[key] = value

    for key in _NUMBER_OVERRIDES:
        if key in overrides:
            overrides[key] = _typed_number(key, overrides[key])

    key = "workloads.custom.rates"
    if key in overrides:
        rates = overrides[key]
        if isinstance(rates, str):
            try:
                rates = json.loads(rates)
            except ValueError as exc:
                raise HTTPException(400, f"{key} must be a list of numbers") from exc
        if not isinstance(rates, list):
            raise HTTPException(400, f"{key} must be a list of numbers")
        overrides[key] = [_typed_number(key, rate) for rate in rates]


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
    _normalize_typed_overrides(normalized)
    return normalized


def add_matrix_workload_override(
    overrides: dict[str, Any], workloads: list[str]
) -> None:
    """Set the RHAIIS workload override for one model's matrix cell set."""
    if workloads:
        overrides[WORKLOAD_KEYS] = list(workloads)


def cpt_model_preset(model_key: str) -> str:
    """Translate a CPT model variant key into its Forge preset."""
    return model_key.partition("/")[0]


def add_cpt_launch_overrides(
    overrides: dict[str, Any],
    *,
    engine: str,
    accelerator: str,
    tp: int | None,
    version_label: str,
    engine_version: str,
) -> None:
    """Apply the selected version and image after merging catalog overrides."""
    if tp is not None and engine in _TP_KEYS:
        overrides.setdefault(f"rhaiis.engines.{engine}.args.{_TP_KEYS[engine]}", tp)
    overrides["rhaiis.accelerator"] = accelerator
    overrides["rhaiis.engine"] = engine
    overrides["tests.rhaiis.version"] = version_label
    overrides[f"rhaiis.engines.{engine}.images.{accelerator}"] = engine_version


def repair_cpt_clone(
    spec: dict[str, Any], forge: dict[str, Any], metadata: dict[str, Any]
) -> dict[str, Any]:
    """Upgrade a saved RHAIIS CPT job when rerunning or editing it."""
    model_key = metadata.get("model_key", "")
    preset = cpt_model_preset(model_key)
    overrides = dict(forge.get("configOverrides") or {})
    tp_suffix = re.search(r"/tp(\d+)$", model_key, re.IGNORECASE)
    engine = metadata.get("engine")
    if tp_suffix and engine in _TP_KEYS:
        overrides.setdefault(f"rhaiis.engines.{engine}.args.{_TP_KEYS[engine]}", int(tp_suffix[1]))
    updated_forge = {
        **forge,
        "configOverrides": overrides,
        "args": [
            preset if arg == model_key else arg
            for arg in forge.get("args", [])
        ],
    }
    spec["executionEngine"] = {**spec["executionEngine"], "forge": updated_forge}
    refs = spec.get("secretRefs")
    refs = [ref for ref in refs if isinstance(ref, str)] if isinstance(refs, list) else []
    spec["secretRefs"] = list(dict.fromkeys([*refs, *CPT_SECRET_REFS]))
    return updated_forge
