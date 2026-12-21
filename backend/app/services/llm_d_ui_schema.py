"""Submit-form compatibility for the original Forge llm_d preset picker."""

from pathlib import Path

import yaml

from app.schemas.ui_schema import ProjectUiSchema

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
