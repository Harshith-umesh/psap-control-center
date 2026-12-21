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
        "orchestration/config.d/deployments.yaml": {
            "profiles": {"default-3.6GA": {
                "topology_from_model": True, "scheduler_manifest": "manifests/deployments/default-3.6GA.yaml",
            }},
            "templates": {
                "simple": {"scheduler_manifest": None},
                "intelligentrouting": {"scheduler_manifest": {}},
                "pd": {"scheduler_manifest": {}, "prefill": {}},
            },
        },
        "orchestration/config.d/runtime.yaml": {"deployment_profile": "approximate-prefix-cache", "router": {
            "peak_prefill_throughput": None, "profile_weights": {},
        }},
        "orchestration/presets.d/presets.yaml": {
            "__multiple": True, "smoke": {}, "smoke-base": {}, "other": {},
        },
        "orchestration/presets.d/cpt.yaml": {
            "__multiple": True, "cpt-release-testing-gemma-4-26b-fp8": {
                "extends": ["gemma-4-26b-fp8"], "runtime.deployment_profile": "default-3.6GA",
            }, "cpt-xks": {},
        },
        "orchestration/presets.d/models.yaml": {
            "__multiple": True, "gpt-oss": {},
            "gemma-4-26b-fp8": {"runtime.model_topology": {"replicas": 8, "tensor_parallelism": 1}},
        },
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
    monkeypatch.setattr(
        "app.services.llm_d_ui_schema.list_yamls", lambda path, **_: project_ui_schema.list_yamls(path)
    )
    schema = project_ui_schema.fetch_schema("llm_d", strict=True)
    assert schema.typed_overrides
    fields = {field.key: field for section in schema.modes[0].sections for field in section.fields}
    assert [opt.value for opt in fields["smoke_preset"].options] == ["smoke"]
    assert [opt.value for opt in fields["release_recipe"].options] == ["cpt-release-testing-gemma-4-26b-fp8"]
    assert [opt.value for opt in fields["deployment_profiles"].options] == ["default-3.6GA"]
    assert [opt.value for opt in fields["workloads"].options] == ["multi-turn", "concurrent-8k-1k"]
    assert "conversations" in fields["workloads"].options[0].description
    assert "default-3.6GA" in fields["release_recipe"].options[0].description
    assert "scheduler" in fields["llm_d_epp"].placeholder_description
    assert fields["workloads"].maps_to == "runtime.benchmark_key"
    assert fields["additional_presets"].ordered
    gemma = next(opt for opt in fields["additional_presets"].options if opt.value == "cpt-release-testing-gemma-4-26b-fp8")
    assert gemma.overrides["runtime.model_topology"] == {"replicas": 8, "tensor_parallelism": 1}
    assert schema.defaults["llm_d_catalog"]["templates"]["simple"]["scheduler"] is False
    assert schema.defaults["llm_d_catalog"]["templates"]["pd"]["kind"] == "pd"
    assert schema.defaults["llm_d_catalog"]["profiles"]["default-3.6GA"] == {
        "kind": "single", "scheduler": True, "schedulerFile": "default-3.6GA.yaml", "needsModelSizing": True,
    }
    assert schema.defaults["llm_d_catalog"]["eppWeights"] == {
        "single": {"default": {"queue-scorer": 2}},
        "pd": {"prefill": {"queue-scorer": 3}},
    }


def test_llm_d_uses_new_forge_schema_when_published(monkeypatch):
    monkeypatch.setattr(project_ui_schema, "fetch_yaml", lambda _: {
        "project": "llm_d", "modes": [{"id": "forge_experiment", "sections": []}],
    })
    assert project_ui_schema.fetch_schema("llm_d", strict=True).modes[0].id == "forge_experiment"
