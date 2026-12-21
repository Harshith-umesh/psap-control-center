"""Submit-form compatibility for the original Forge llm_d preset picker."""

import re
from functools import lru_cache
from pathlib import Path
from typing import Callable
from urllib.error import HTTPError

import yaml

from app.core.config import settings
from app.schemas.ui_schema import ProjectUiSchema, UiOption
from app.services.github_content import fetch_yaml, fetch_yaml_at_ref, list_yamls, list_yamls_at_ref

_ORCHESTRATION = "projects/llm_d/orchestration"
_SCHEDULER_DIRECTORY = f"{_ORCHESTRATION}/manifests/scheduler_config"
_RUNTIME = f"{_ORCHESTRATION}/config.d/runtime.yaml"
_DEPLOYMENTS = f"{_ORCHESTRATION}/config.d/deployments.yaml"
_ROUTER_OPTIONS = {"recipe", "config_file", "config_yaml", "profile_weights", "peak_prefill_throughput"}

_LEGACY_FIELDS = {
    "preset", "model", "benchmark", "cluster_config", "rhoai_channel", "cpt", "xks",
}


def upgrade_legacy_schema(schema: ProjectUiSchema) -> ProjectUiSchema:
    """Use the experiment form until Forge publishes its replacement schema."""
    if len(schema.modes) != 1 or schema.modes[0].id != "single":
        return schema
    fields = [field for section in schema.modes[0].sections for field in section.fields]
    if {field.key for field in fields} != _LEGACY_FIELDS or any(
        field.type != "select" or field.maps_to for field in fields
    ):
        return schema
    with Path(__file__).with_suffix(".yaml").open(encoding="utf-8") as source:
        return ProjectUiSchema.model_validate(yaml.safe_load(source))


def _profile_metadata(profile: dict) -> dict:
    scheduler_manifest = profile.get("scheduler_manifest")
    return {
        "kind": "sim" if profile.get("simulator") else "pd" if "prefill" in profile else "single",
        "scheduler": "scheduler" in profile or scheduler_manifest is not None,
        "schedulerFile": Path(scheduler_manifest).name if isinstance(scheduler_manifest, str) else None,
        "needsModelSizing": bool(profile.get("topology_from_model")),
    }


def _deployment_catalog(deployments: dict, runtime: dict, scheduler_paths: list[str]) -> dict:
    return {
        "profiles": {
            name: _profile_metadata(profile) for name, profile in deployments.get("profiles", {}).items()
        },
        "templates": {
            name: _profile_metadata(profile) for name, profile in deployments.get("templates", {}).items()
        },
        "deployment": runtime.get("deployment_profile"),
        "routerOptions": sorted(_ROUTER_OPTIONS.intersection(runtime.get("router", {}))),
        "schedulerFiles": [
            Path(path).name for path in scheduler_paths if not Path(path).name.startswith("__")
        ],
    }


def _catalog_at_ref(revision: str) -> dict:
    runtime = fetch_yaml_at_ref(_RUNTIME, revision)
    deployments = fetch_yaml_at_ref(_DEPLOYMENTS, revision)
    try:
        files = list_yamls_at_ref(_SCHEDULER_DIRECTORY, revision)
    except HTTPError as exc:
        if exc.code != 404:
            raise
        files = []
    catalog = _deployment_catalog(deployments, runtime, files)
    if "profile_weights" in catalog["routerOptions"]:
        catalog["eppWeights"] = _epp_weights(
            lambda path: fetch_yaml_at_ref(path, revision), set(catalog["schedulerFiles"])
        )
    return catalog


@lru_cache(maxsize=64)
def _catalog_at_commit(commit: str) -> dict:
    return _catalog_at_ref(commit)


def deployment_catalog_at_revision(revision: str) -> dict:
    if re.fullmatch(r"[0-9a-fA-F]{40}", revision):
        return _catalog_at_commit(revision)
    return _catalog_at_ref(revision)


def _epp_weights(read_yaml: Callable[[str], dict], available: set[str]) -> dict:
    defaults = {}
    for topology, filename in (("single", "default-3.5GA.yaml"), ("pd", "default-3.5GA-pd.yaml")):
        if filename not in available:
            continue
        recipe = read_yaml(f"{_SCHEDULER_DIRECTORY}/{filename}")
        weighted_profiles = {}
        for profile in recipe.get("schedulingProfiles", []):
            weighted = {
                entry["pluginRef"]: entry["weight"]
                for entry in profile.get("plugins", [])
                if "pluginRef" in entry and type(entry.get("weight")) in (int, float)
            }
            if weighted:
                weighted_profiles[profile["name"]] = weighted
        defaults[topology] = weighted_profiles
    return defaults


def augment_schema(schema: ProjectUiSchema) -> None:
    """Attach the Forge profile catalog used to constrain the experiment form."""
    if not schema.defaults.get("llm_d_experiment_form"):
        return

    fields = {field.key: field for section in schema.modes[0].sections for field in section.fields}
    descriptions_by_field = schema.defaults.pop("llm_d_option_descriptions", {})
    for field_key, descriptions in descriptions_by_field.items():
        for option in fields[field_key].options:
            option.description = descriptions.get(option.value, option.description)

    for option in fields["model"].options:
        model = option.overrides.get("runtime.model_name")
        if model:
            option.description = f"Use {model} with the serving settings in this model preset."
    fields["model"].options.append(UiOption(
        value="__custom_model__",
        label="Custom Hugging Face model",
        description="Enter a model repository ID for a model outside the preset list.",
    ))

    presets = {option.value: option.overrides for option in fields["additional_presets"].options}
    for option in fields["additional_presets"].options:
        if option.description:
            continue
        if option.value.startswith("cluster_"):
            option.description = f"Load Forge’s environment settings for {option.value.removeprefix('cluster_')}."
        elif option.value.startswith("deployment-"):
            profile = option.overrides.get("runtime.deployment_profile")
            if isinstance(profile, str):
                option.description = f"Use the {profile} deployment profile."
        else:
            option.description = descriptions_by_field.get("workloads", {}).get(option.value, "")

    for option in fields["release_recipe"].options:
        profile = presets.get(option.value, {}).get("runtime.deployment_profile")
        if isinstance(profile, str):
            option.description = f"Run the release workload suite with the {profile} deployment and release reporting."
        elif isinstance(profile, list):
            option.description = f"Run the release workload suite across {len(profile)} deployment profiles, with release reporting."

    for option in fields["llm_d_rhoai"].options:
        version = option.overrides.get("cpt.kpi.labels.product_version")
        if version:
            option.description = f"Install the operator with the catalog preset for {version}."
        elif option.overrides.get("platform.rhoai.custom_catalog.enabled"):
            option.description = "Install RHOAI from a custom release catalog. Enter its image below."

    catalog = _deployment_catalog(
        fetch_yaml(_DEPLOYMENTS), fetch_yaml(_RUNTIME),
        list_yamls(_SCHEDULER_DIRECTORY, extensions=(".yaml", ".yml")),
    )
    catalog["ref"] = settings.FORGE_GITHUB_REF
    if "profile_weights" in catalog["routerOptions"]:
        catalog["eppWeights"] = _epp_weights(fetch_yaml, set(catalog["schedulerFiles"]))
    schema.defaults["llm_d_catalog"] = catalog
