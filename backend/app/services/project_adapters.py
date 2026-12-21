"""Optional project-specific adapters for the generic Forge integration.

The default path is deliberately a no-op.  A project gets an adapter only
when it opts into Control Center compatibility behavior; its implementation
lives in a project-specific module.
"""

from __future__ import annotations

from typing import Any, Callable

from fastapi import HTTPException

from app.schemas.ui_schema import ProjectUiSchema
from app.services import llm_d_ui_schema, rhaiis_submission, rhaiis_ui_schema

_SCHEMA_AUGMENTERS: dict[str, Callable[[ProjectUiSchema], None]] = {
    "rhaiis": rhaiis_ui_schema.augment_schema,
    "llm_d": llm_d_ui_schema.add_epp_recipe_metadata,
}


def prepare_schema(project: str, schema: ProjectUiSchema) -> ProjectUiSchema:
    if project == "llm_d":
        return llm_d_ui_schema.upgrade_legacy_schema(schema)
    return schema


def augment_schema(project: str, schema: ProjectUiSchema) -> None:
    augmenter = _SCHEMA_AUGMENTERS.get(project)
    if augmenter is not None:
        augmenter(schema)


def resolve_build_source(
    project: str, pull_sha: str, use_latest_main: bool, *, has_pull_request: bool = False
) -> str:
    revision = pull_sha.strip()
    if project not in {"rhaiis", "llm_d"}:
        return revision
    has_pin = bool(revision) or has_pull_request
    if use_latest_main and has_pin:
        raise HTTPException(400, "Choose either a pinned build source or latest main, not both.")
    if not use_latest_main and not has_pin:
        raise HTTPException(
            400,
            "A build source is required. Choose a pull request, commit SHA, release tag, or latest main.",
        )
    return "main" if use_latest_main else revision


def normalize_overrides(project: str, overrides: dict[str, Any]) -> dict[str, Any]:
    if project == "rhaiis":
        return rhaiis_submission.normalize_overrides(overrides)
    return overrides


def add_matrix_workload_override(
    project: str, overrides: dict[str, Any], workloads: list[str]
) -> None:
    if project == "rhaiis":
        rhaiis_submission.add_matrix_workload_override(overrides, workloads)
