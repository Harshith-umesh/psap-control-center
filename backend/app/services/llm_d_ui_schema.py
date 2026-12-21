"""Submit-form compatibility for the original Forge llm_d preset picker."""

from pathlib import Path
from urllib.error import HTTPError

import yaml

from app.schemas.ui_schema import ProjectUiSchema
from app.services.github_content import fetch_yaml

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


def add_epp_recipe_metadata(schema: ProjectUiSchema) -> None:
    """Show the scorer defaults declared by the 3.5 manifests in Forge."""
    if not schema.defaults.get("llm_d_experiment_form"):
        return
    defaults = {}
    directory = "projects/llm_d/orchestration/manifests/scheduler_config"
    for topology, filename in (("single", "default-3.5GA.yaml"), ("pd", "default-3.5GA-pd.yaml")):
        try:
            recipe = fetch_yaml(f"{directory}/{filename}")
        except HTTPError as exc:
            if exc.code == 404:
                continue
            raise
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
    schema.defaults["llm_d_epp_weights"] = defaults
