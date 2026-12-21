from app.services import project_ui_schema


def test_legacy_llm_d_schema_exposes_typed_fields_and_forge_catalogs(monkeypatch):
    legacy = {
        "project": "llm_d",
        "modes": [{"id": "single", "sections": [{"id": "core", "fields": [
            {"key": key, "type": "select"} for key in (
                "preset", "model", "benchmark", "cluster_config", "rhoai_channel", "cpt", "xks",
            )
        ]}]}],
    }
    prefix = "projects/llm_d/"
    files = {
        "ui/submit.yaml": legacy,
        "orchestration/config.d/workloads.yaml": {"benchmarks": {
            "default": {"vllm_args": {}}, "multi-turn": {"benchconf": "psap-inference/multi-turn"},
            "concurrent-8k-1k": {"benchconf": "psap-inference/long"},
        }},
        "orchestration/config.d/deployments.yaml": {"profiles": {"default-3.6GA": {}}},
        "orchestration/presets.d/presets.yaml": {
            "__multiple": True, "smoke": {}, "smoke-base": {}, "other": {},
        },
        "orchestration/presets.d/cpt.yaml": {
            "__multiple": True, "cpt-release-testing-gemma-4-26b-fp8": {}, "cpt-xks": {},
        },
        "orchestration/presets.d/models.yaml": {"__multiple": True, "gpt-oss": {}},
        "orchestration/presets.d/rhoai-rc.yaml": {"__multiple": True, "rhoai-3.6-rc2": {}},
    }
    for filename, profile, weight in (("default-3.5GA.yaml", "default", 2), ("default-3.5GA-pd.yaml", "prefill", 3)):
        files[f"orchestration/manifests/scheduler_config/{filename}"] = {"schedulingProfiles": [{
            "name": profile, "plugins": [
                {"pluginRef": "queue-scorer", "weight": weight}, {"pluginRef": "max-score-picker"},
            ],
        }]}
    monkeypatch.setattr("app.services.llm_d_ui_schema.fetch_yaml", lambda path: files[path.removeprefix(prefix)])
    monkeypatch.setattr(project_ui_schema, "fetch_yaml", lambda path: files[path.removeprefix(prefix)])
    monkeypatch.setattr(project_ui_schema, "list_yamls", lambda path: [
        prefix + name for name in files if name.startswith(path.removeprefix(prefix) + "/")
    ])
    schema = project_ui_schema.fetch_schema("llm_d", strict=True)
    assert schema.typed_overrides
    fields = {field.key: field for section in schema.modes[0].sections for field in section.fields}
    assert [opt.value for opt in fields["smoke_preset"].options] == ["smoke"]
    assert [opt.value for opt in fields["release_recipe"].options] == ["cpt-release-testing-gemma-4-26b-fp8"]
    assert [opt.value for opt in fields["deployment_profiles"].options] == ["default-3.6GA"]
    assert [opt.value for opt in fields["workloads"].options] == ["multi-turn", "concurrent-8k-1k"]
    assert fields["workloads"].maps_to == "runtime.benchmark_key"
    assert fields["additional_presets"].ordered
    assert schema.defaults["llm_d_epp_weights"] == {
        "single": {"default": {"queue-scorer": 2}},
        "pd": {"prefill": {"queue-scorer": 3}},
    }


def test_llm_d_uses_new_forge_schema_when_published(monkeypatch):
    monkeypatch.setattr(project_ui_schema, "fetch_yaml", lambda _: {
        "project": "llm_d", "modes": [{"id": "forge_experiment", "sections": []}],
    })
    assert project_ui_schema.fetch_schema("llm_d", strict=True).modes[0].id == "forge_experiment"
