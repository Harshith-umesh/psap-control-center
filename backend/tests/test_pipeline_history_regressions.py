import asyncio
import json
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from fastapi import HTTPException
from pydantic import ValidationError

from app.services import fournos_k8s_client as k8s
from app.services import fournos_watcher as watcher
from app.services.source_provenance import extract_source_request_fields
from app.api import fournos as fournos_api
from app.core import database as database_core
from app.core.config import Settings
from app.services import fournos_db_service as db_service
from app.services import project_ui_schema
from app.schemas.fournos import (
    PullRequestSelection,
    SubmitJobRequest,
    SubmitMatrixModelInput,
    SubmitMatrixRequest,
)
from app.schemas.hearth import HearthClusterResponse


class _AsyncContext:
    def __init__(self, value=None):
        self.value = value

    async def __aenter__(self):
        return self.value

    async def __aexit__(self, _exc_type, _exc, _traceback):
        return False


class _FakeSession:
    async def __aenter__(self):
        return self

    async def __aexit__(self, _exc_type, _exc, _traceback):
        return False

    def begin(self):
        return _AsyncContext()


def test_log_stream_terminal_sentinel_displaces_oldest_item_when_full():
    async def exercise_queue():
        queue = asyncio.Queue(maxsize=1)
        queue.put_nowait("old-line")

        fournos_api._enqueue_stream_item(queue, "dropped-line")
        assert queue.get_nowait() == "old-line"

        queue.put_nowait("last-line")
        fournos_api._enqueue_stream_item(queue, None)
        assert queue.get_nowait() is None

    asyncio.run(exercise_queue())


def test_pod_logs_are_processed_and_downloaded_in_bounded_chunks(monkeypatch):
    class FakeResponse:
        def __init__(self, chunks):
            self.chunks = chunks
            self.released = False
            self.requested_chunk_sizes = []

        def stream(self, amt):
            self.requested_chunk_sizes.append(amt)
            yield from self.chunks

        def release_conn(self):
            self.released = True

    line_response = FakeResponse([b"first\nsec", b"ond\nthird"])
    byte_response = FakeResponse([b"first\n", b"second\n"])
    core_api = MagicMock()
    core_api.read_namespaced_pod_log.side_effect = [line_response, byte_response]
    monkeypatch.setattr(k8s, "_ensure_loaded", lambda: None)
    monkeypatch.setattr(k8s, "_core_api", core_api)

    assert list(k8s.read_pod_log("pod-a", follow=False)) == [
        "first", "second", "third"
    ]
    assert list(k8s.stream_pod_log_bytes("pod-a")) == [
        b"first\n", b"second\n"
    ]
    assert line_response.released is True
    assert byte_response.released is True
    assert all(
        call.kwargs["_preload_content"] is False
        for call in core_api.read_namespaced_pod_log.call_args_list
    )


def test_taskrun_condition_specific_terminal_reasons_win_over_false_status():
    assert k8s._phase_from_conditions(
        [{"reason": "TaskRunCancelled", "status": "False"}]
    ) == "Cancelled"
    assert k8s._phase_from_conditions(
        [{"reason": "SkippingNoMatch", "status": "False"}]
    ) == "Skipped"


def test_extract_pipeline_stages_includes_tekton_skipped_tasks(monkeypatch):
    monkeypatch.setattr(
        k8s,
        "get_taskrun",
        lambda _name: {
            "status": {
                "conditions": [{"reason": "Succeeded", "status": "True"}],
                "startTime": "2026-09-03T12:00:00Z",
                "completionTime": "2026-09-03T12:01:00Z",
            }
        },
    )
    pipelinerun = {
        "status": {
            "childReferences": [
                {"name": "prepare-run", "pipelineTaskName": "prepare"}
            ],
            "skippedTasks": [{"name": "optional-check"}],
            "pipelineSpec": {
                "tasks": [{"name": "prepare"}, {"name": "optional-check"}]
            },
        }
    }

    stages = k8s.extract_pipeline_stages(pipelinerun)

    assert {stage["name"]: stage["status"] for stage in stages} == {
        "prepare": "Succeeded",
        "optional-check": "Skipped",
    }


def test_terminal_snapshot_requires_a_complete_pipelinerun(monkeypatch):
    monkeypatch.setattr(k8s, "get_pipelinerun", lambda _name: None)
    monkeypatch.setattr(k8s, "list_pipelineruns_for_job", lambda _name: [])

    assert watcher._compute_terminal_stages(
        "job-1", {"pipeline": "forge-test-only"}, {"pipelineRun": "missing"}
    ) is None


def test_terminal_snapshot_marks_unstarted_definition_tasks_not_run(monkeypatch):
    monkeypatch.setattr(k8s, "get_pipelinerun", lambda _name: {"status": {}})
    monkeypatch.setattr(
        k8s,
        "extract_pipeline_stages",
        lambda _pr, **_kwargs: [
            {
                "name": "prepare",
                "displayName": "Prepare",
                "status": "Failed",
                "startTime": "2026-09-03T12:00:00Z",
                "completionTime": "2026-09-03T12:01:00Z",
                "finally": False,
            }
        ],
    )
    monkeypatch.setattr(
        watcher.pipeline_definitions,
        "get_definition_sync",
        lambda _name: {
            "name": "forge-test-only",
            "tasks": ["prepare", "test"],
            "finally": [],
        },
    )

    stages = watcher._compute_terminal_stages(
        "job-1", {"pipeline": "forge-test-only"}, {"pipelineRun": "run-1"}
    )

    assert {stage["name"]: stage["status"] for stage in stages} == {
        "prepare": "Failed",
        "test": "NotRun",
    }


def test_terminal_snapshot_propagates_taskrun_authorization_errors(monkeypatch):
    monkeypatch.setattr(k8s, "get_pipelinerun", lambda _name: {"status": {}})

    def fail_lookup(_pr, *, strict_lookup_errors=False):
        assert strict_lookup_errors is True
        raise k8s.TaskRunLookupError("test-run", 403, "Forbidden")

    monkeypatch.setattr(k8s, "extract_pipeline_stages", fail_lookup)

    try:
        watcher._compute_terminal_stages(
            "job-1", {}, {"pipelineRun": "run-1"}
        )
    except k8s.TaskRunLookupError as exc:
        assert exc.status == 403
    else:
        raise AssertionError("authorization failures must remain retryable")


def test_stage_snapshot_retries_are_timed_and_bounded():
    now = datetime.now(timezone.utc)

    assert watcher._stage_snapshot_retry_due(0, None, now) is True
    assert watcher._stage_snapshot_retry_due(1, now, now) is False
    assert watcher._stage_snapshot_retry_due(
        1, now - timedelta(seconds=watcher.STAGE_SNAPSHOT_RETRY_SECONDS + 1), now
    ) is True
    assert watcher._stage_snapshot_retry_due(
        watcher.STAGE_SNAPSHOT_MAX_ATTEMPTS, None, now
    ) is False

    assert watcher._has_usable_stage_snapshot([]) is False
    assert watcher._has_usable_stage_snapshot(
        [{"name": "test", "status": "Pending"}]
    ) is False
    assert watcher._has_usable_stage_snapshot(
        [{"name": "test", "status": "Succeeded"}]
    ) is True


def test_failure_enrichment_retries_are_timed_and_bounded():
    now = datetime.now(timezone.utc)

    assert watcher._failure_enrichment_retry_due(0, None, now) is True
    assert watcher._failure_enrichment_retry_due(1, now, now) is False
    assert watcher._failure_enrichment_retry_due(
        1,
        now - timedelta(seconds=watcher.FAILURE_ENRICHMENT_RETRY_SECONDS + 1),
        now,
    ) is True
    assert watcher._failure_enrichment_retry_due(
        watcher.FAILURE_ENRICHMENT_MAX_ATTEMPTS, None, now
    ) is False


def test_failure_enrichment_does_not_backfill_migrated_history():
    assert watcher._should_enrich_failure(
        mlflow_url="https://mlflow.example/#/runs/abc",
        enrichment_state="pending",
        enrichment_due=True,
        transitioning_into_terminal=False,
        enrichment_attempts=0,
    ) is False
    assert watcher._should_enrich_failure(
        mlflow_url="https://mlflow.example/#/runs/abc",
        enrichment_state="pending",
        enrichment_due=True,
        transitioning_into_terminal=True,
        enrichment_attempts=0,
    ) is True
    assert watcher._should_enrich_failure(
        mlflow_url="https://mlflow.example/#/runs/abc",
        enrichment_state="unavailable",
        enrichment_due=True,
        transitioning_into_terminal=False,
        enrichment_attempts=0,
    ) is True


@pytest.mark.parametrize(
    ("phase", "completed_minutes_ago", "condition_minutes_ago", "visible"),
    [
        ("Failed", 20, [], False),
        ("Failed", 20, [1], False),  # completion time takes precedence
        ("Succeeded", 1, [20], True),
        ("Stopped", None, [1, 20, None], True),  # newest usable transition wins
        ("Failed", None, [20], False),
        ("Failed", None, [None], False),
        ("Running", None, [], True),
    ],
)
def test_live_jobs_age_out_after_terminal_grace(
    phase, completed_minutes_ago, condition_minutes_ago, visible,
):
    now = datetime.now(timezone.utc)

    def timestamp(minutes):
        return (now - timedelta(minutes=minutes)).isoformat()

    status = {
        "phase": phase,
        "conditions": [
            {"lastTransitionTime": timestamp(minutes) if minutes is not None else "invalid"}
            for minutes in condition_minutes_ago
        ],
    }
    if completed_minutes_ago is not None:
        status["completionTime"] = timestamp(completed_minutes_ago)
    job = {"metadata": {"name": "sample"}, "status": status}
    assert bool(fournos_api._visible_live_jobs([job])) is visible


def test_testing_list_sort_uses_latest_available_date():
    rows = [
        {
            "name": "never-run",
            "last_scheduled_time": None,
            "created_at": "2026-09-05T09:00:00Z",
        },
        {
            "name": "older-run",
            "last_scheduled_time": "2026-09-05T10:00:00Z",
            "created_at": "",
        },
        {
            "name": "newer-run",
            "last_scheduled_time": "2026-09-05T12:00:00Z",
            "created_at": "",
        },
    ]

    sorted_rows = fournos_api._sort_latest(
        rows, "last_scheduled_time", "created_at"
    )

    assert [row["name"] for row in sorted_rows] == [
        "newer-run",
        "older-run",
        "never-run",
    ]


def test_unknown_live_sort_key_falls_back_to_latest_age():
    rows = [
        {"name": "older", "created_at": "2026-09-05T09:00:00Z"},
        {"name": "newer", "created_at": "2026-09-05T12:00:00Z"},
    ]

    rows.sort(key=fournos_api._live_sort_key("unsupported"), reverse=True)

    assert [row["name"] for row in rows] == ["newer", "older"]


def test_history_date_sort_falls_back_to_created_at():
    assert "coalesce" in str(db_service._SORT_COLUMNS["date"]).lower()


def test_history_requester_filter_uses_immutable_subject(monkeypatch):
    monkeypatch.setattr(db_service.settings, "DATABASE_URL", "sqlite://")
    jobs_result = MagicMock()
    jobs_result.scalars.return_value.all.return_value = []
    count_result = MagicMock()
    count_result.scalar.return_value = 0
    session = MagicMock()
    session.execute = AsyncMock(side_effect=[jobs_result, count_result])

    asyncio.run(
        db_service.list_jobs(
            session,
            requester_subject="google:12345",
        )
    )

    statement = session.execute.await_args_list[0].args[0]
    compiled = statement.compile()
    assert "requester_subject" in str(compiled)
    assert "google:12345" in compiled.params.values()


def test_recurring_child_inherits_archived_parent_requester():
    fields = {
        "requester_subject": "",
        "requester_email": "",
        "requester_name": "",
        "auth_provider": "",
    }
    parent = SimpleNamespace(
        requester_subject="google:12345",
        requester_email="person@example.com",
        requester_name="Example Person",
        auth_provider="google",
    )

    watcher._inherit_requester_fields(fields, parent)

    assert fields == {
        "requester_subject": "google:12345",
        "requester_email": "person@example.com",
        "requester_name": "Example Person",
        "auth_provider": "google",
    }


def test_archived_parent_requester_lookup_omits_unattributed_jobs():
    result = MagicMock()
    result.all.return_value = [
        ("owned-parent", "google:12345"),
        ("legacy-parent", ""),
    ]
    session = MagicMock()
    session.execute = AsyncMock(return_value=result)

    subjects = asyncio.run(
        db_service.get_requester_subjects_by_names(
            session, ["owned-parent", "legacy-parent"]
        )
    )

    assert subjects == {"owned-parent": "google:12345"}


def test_history_effective_date_index_is_created_for_existing_databases():
    indexes = {name: columns for name, table, columns in database_core._INDEXES}

    assert indexes["ix_fournos_jobs_effective_date"] == (
        "COALESCE(completed_at, created_at)"
    )


def test_structured_pr_selection_is_validated_against_server_snapshot(monkeypatch):
    sha = "a" * 40
    repository = "openshift-psap/forge"
    monkeypatch.setattr(
        fournos_api.settings, "FORGE_GITHUB_REPO", repository
    )
    monkeypatch.setattr(
        fournos_api,
        "_open_prs_cache",
        [{
            "number": 123,
            "title": "Exercise a selected revision",
            "author": "engineer",
            "head_sha": sha,
            "branch": "feature/request-provenance",
            "repository": repository,
            "url": "https://github.com/openshift-psap/forge/pull/123",
            "draft": False,
        }],
    )
    selection = PullRequestSelection(
        repository=repository,
        number=123,
        url="https://github.com/openshift-psap/forge/pull/123",
        head_branch="feature/request-provenance",
        requested_sha=sha,
    )

    env, fields = asyncio.run(
        fournos_api._resolve_source_request(selection, "")
    )

    assert env == {
        "REPO_OWNER": "openshift-psap",
        "REPO_NAME": "forge",
        "PULL_NUMBER": "123",
        "PULL_TITLE": "Exercise a selected revision",
        "PULL_HEAD_REF": "feature/request-provenance",
        "PULL_PULL_SHA": sha,
        "CONTROL_CENTER_REQUESTED_SHA": sha,
        "CONTROL_CENTER_PR_URL": (
            "https://github.com/openshift-psap/forge/pull/123"
        ),
    }
    assert fields["source_repository"] == repository
    assert fields["source_pr_number"] == 123
    assert fields["source_requested_sha"] == sha
    assert fields["source_resolved_sha"] == sha


def test_watcher_archives_pr_request_provenance_from_job_spec():
    sha = "b" * 40
    fields = extract_source_request_fields({
        "env": {
            "REPO_OWNER": "openshift-psap",
            "REPO_NAME": "forge",
            "PULL_NUMBER": "456",
            "PULL_HEAD_REF": "feature/test",
            "PULL_PULL_SHA": sha,
            "CONTROL_CENTER_REQUESTED_SHA": sha,
            "CONTROL_CENTER_PR_URL": (
                "https://github.com/openshift-psap/forge/pull/456"
            ),
        }
    })

    assert fields == {
        "source_repository": "openshift-psap/forge",
        "source_pr_number": 456,
        "source_pr_url": (
            "https://github.com/openshift-psap/forge/pull/456"
        ),
        "source_head_branch": "feature/test",
        "source_requested_sha": sha,
        "source_resolved_sha": sha,
    }


def test_legacy_sha_only_submission_remains_supported():
    sha = "d" * 40

    env, fields = asyncio.run(
        fournos_api._resolve_source_request(None, sha)
    )

    assert env == {"PULL_PULL_SHA": sha}
    assert fields["source_repository"] == ""
    assert fields["source_pr_number"] is None
    assert fields["source_requested_sha"] == sha
    assert fields["source_resolved_sha"] == sha


def test_watcher_archives_cpt_identity_from_fournos_dashboard_annotations():
    fjob = {
        "metadata": {
            "name": "rhaiis-cpt-mi355x-test",
            "creationTimestamp": "2026-10-20T12:30:00Z",
            "annotations": {
                "fournos.dev/cpt-run-id": "run-123",
                "fournos.dev/cpt-pipeline-key": "cpt-rhaiis-3.6-mi355x",
                "fournos.dev/cpt-configured-model-count": "5",
                "fournos.dev/cpt-model-name": "Model A",
                "fournos.dev/cpt-model-preset": "model-a",
                "fournos.dev/cpt-run-metadata": json.dumps({
                    "project": "rhaiis",
                    "pipeline_key": "cpt-rhaiis-3.6-mi355x",
                    "version_label": "RHAIIS-3.6-fast2",
                    "cluster": "mi355x",
                    "accelerator": "amd",
                    "engine": "vllm",
                    "engine_version": "vllm:v0.26.0",
                    "fournos_pipeline": "forge-full",
                    "forge_source": "abc123",
                    "owner": "tester",
                    "configured_model_count": 5,
                    "model_key": "model-a",
                    "model_name": "Model A",
                    "model_preset": "model-a",
                    "workloads": ["profile1", "profile4"],
                }),
            },
        },
        "spec": {
            "cluster": "mi355x",
            "pipeline": "forge-full",
            "owner": "tester",
            "env": {"PULL_PULL_SHA": "abc123"},
            "executionEngine": {
                "forge": {
                    "project": "rhaiis",
                    "args": ["amd", "vllm", "mi355x", "model-a"],
                    "configOverrides": {
                        "tests.rhaiis.version": "RHAIIS-3.6-fast2",
                        "tests.rhaiis.workload_keys": ["profile1", "profile4"],
                        "rhaiis.engines.vllm.images.amd": "vllm:v0.26.0",
                    },
                }
            },
        },
        "status": {"phase": "Running", "conditions": []},
    }

    fields = watcher._extract_forge_fields(fjob)

    assert fields["cpt_run_id"] == "run-123"
    assert fields["cpt_run_metadata"]["pipeline_key"] == "cpt-rhaiis-3.6-mi355x"
    assert fields["cpt_run_metadata"]["configured_model_count"] == 5
    assert fields["cpt_run_metadata"]["version_label"] == "RHAIIS-3.6-fast2"
    assert fields["cpt_run_metadata"]["workloads"] == ["profile1", "profile4"]
    assert fields["cpt_run_metadata"]["engine_version"] == "vllm:v0.26.0"
    assert fields["cpt_run_metadata"]["forge_source"] == "abc123"


@pytest.fixture
def use_default_job_ttl(monkeypatch):
    monkeypatch.delenv("FOURNOS_DEFAULT_JOB_TTL", raising=False)
    monkeypatch.setattr(
        fournos_api.settings, "FOURNOS_DEFAULT_JOB_TTL",
        Settings(_env_file=None).FOURNOS_DEFAULT_JOB_TTL,
    )


def test_submission_persists_pr_provenance_before_kubernetes_create(monkeypatch, use_default_job_ttl):
    sha = "c" * 40
    repository = "openshift-psap/forge"
    events = []
    persisted = {}
    created_body = {}

    monkeypatch.setattr(
        fournos_api.settings, "FORGE_GITHUB_REPO", repository
    )
    monkeypatch.setattr(
        fournos_api,
        "_open_prs_cache",
        [{
            "number": 789,
            "title": "Record the selected request",
            "author": "engineer",
            "head_sha": sha,
            "branch": "feature/record-request",
            "repository": repository,
            "url": "https://github.com/openshift-psap/forge/pull/789",
            "draft": False,
        }],
    )
    monkeypatch.setattr(
        fournos_api, "AsyncSessionLocal", lambda: _FakeSession()
    )

    async def upsert_job(_session, **kwargs):
        events.append("persist")
        persisted.update(kwargs)

    def create_fournos_job(body):
        events.append("create")
        created_body.update(body)
        return body

    monkeypatch.setattr(fournos_api.db_svc, "upsert_job", upsert_job)
    monkeypatch.setattr(
        fournos_api.k8s, "create_fournos_job", create_fournos_job
    )

    request = SubmitJobRequest(
        project="example",
        cluster="cluster-a",
        priority="nightly",
        pull_request=PullRequestSelection(
            repository=repository,
            number=789,
            url="https://github.com/openshift-psap/forge/pull/789",
            head_branch="feature/record-request",
            requested_sha=sha,
        ),
    )
    user = {
        "subject": "google:12345",
        "username": "person@example.com",
        "email": "person@example.com",
        "name": "Example Person",
        "auth_provider": "google",
        "role": "user",
    }

    asyncio.run(fournos_api.submit_job(request, user=user))

    assert events == ["persist", "create"]
    assert persisted["namespace"] == created_body["metadata"]["namespace"]
    assert persisted["source_repository"] == repository
    assert persisted["source_pr_number"] == 789
    assert persisted["source_requested_sha"] == sha
    assert persisted["source_resolved_sha"] == sha
    assert created_body["spec"]["env"]["PULL_PULL_SHA"] == sha
    assert created_body["spec"]["priority"] == "nightly"
    assert created_body["spec"]["ttl"] == "12h"
    assert persisted["fjob_spec"]["env"] == created_body["spec"]["env"]


@pytest.mark.parametrize("requested_gpu_type", [None, "amd", "mi355x"])
def test_matrix_recurring_submission_preserves_pr_provenance(monkeypatch, use_default_job_ttl, requested_gpu_type):
    sha = "e" * 40
    repository = "openshift-psap/forge"
    persisted = []
    created = []

    monkeypatch.setattr(
        fournos_api.settings, "FORGE_GITHUB_REPO", repository
    )
    monkeypatch.setattr(
        fournos_api,
        "_open_prs_cache",
        [{
            "number": 321,
            "title": "Recurring matrix source",
            "author": "engineer",
            "head_sha": sha,
            "branch": "feature/matrix-source",
            "repository": repository,
            "url": "https://github.com/openshift-psap/forge/pull/321",
            "draft": False,
        }],
    )
    monkeypatch.setattr(
        fournos_api, "AsyncSessionLocal", lambda: _FakeSession()
    )

    async def upsert_job(_session, **kwargs):
        persisted.append(kwargs)

    def create_fournos_job(body):
        created.append(body)
        return body

    monkeypatch.setattr(fournos_api.db_svc, "upsert_job", upsert_job)
    monkeypatch.setattr(
        fournos_api.k8s, "create_fournos_job", create_fournos_job
    )
    schema_models = [
        SimpleNamespace(
            key="model-a/tp4", label="Model A",
            overrides={"tests.rhaiis.version": "catalog", "rhaiis.engines.vllm.images.amd": "catalog"},
            tp=4, workloads=["profile1", "profile4"],
        ),
        SimpleNamespace(key="model-b", label="Model B", overrides={}, tp=None, workloads=["profile1"]),
        SimpleNamespace(key="model-legacy", label="Model Legacy", overrides={}, tp=None, workloads=None),
        SimpleNamespace(key="model-no-match", label="Model No Match", overrides={}, tp=None, workloads=["profile2"]),
    ]
    schema_pipeline = SimpleNamespace(
        key="cpt-rhaiis-3.6-mi355x",
        clusters=["mi355x"],
        workloads=["profile1", "profile2", "profile4", "profile5"],
        models=schema_models,
        overrides={
            "rhaiis.engines.vllm.args.enable-prefix-caching": True,
            "tests.rhaiis.warmup": False,
            "workloads.custom.max_seconds": 45,
        },
        gpu_type="mi355x" if requested_gpu_type is not None else None,
    )
    async def get_schema(_project):
        return SimpleNamespace(modes=[SimpleNamespace(
            id="cpt", kind="matrix", pipelines=[schema_pipeline]
        )])
    monkeypatch.setattr(fournos_api.project_ui_schema, "get_schema", get_schema)
    if requested_gpu_type is not None:
        hearth = MagicMock()
        hearth.get_cluster.return_value = HearthClusterResponse(
            name="mi355x",
            kubeconfig_secret="ref",
            hardware={"gpus": [{
                "short_name": "amd", "model": "AMD Instinct MI355X", "vendor": "amd", "count": 8,
            }]},
        )
        monkeypatch.setattr(fournos_api, "get_hearth_service", lambda: hearth)
        monkeypatch.setattr(fournos_api.settings, "HEARTH_ENABLED", True)

    request = SubmitMatrixRequest(
        project="rhaiis",
        cluster="mi355x",
        args=["amd", "vllm", "mi355x"],
        models=[
            SubmitMatrixModelInput(
                key="model-a/tp4",
                label="Model A",
                workloads=["profile1", "profile4"],
            ),
            SubmitMatrixModelInput(
                key="model-b",
                label="Model B",
                workloads=["profile1"],
            ),
            # Older clients omit the per-model field and keep the global behavior.
            SubmitMatrixModelInput(key="model-legacy"),
            # A selected model with no selected supported profiles is not submitted.
            SubmitMatrixModelInput(key="model-no-match", workloads=["profile2"]),
        ],
        workloads=["profile1", "profile4", "profile5"],
        matrix_mode_id="cpt",
        selected_pipeline_key="cpt-rhaiis-3.6-mi355x",
        matrix_pipeline_key="cpt-rhaiis-3.6-mi355x",
        version_label="RHAIIS-test",
        accelerator="amd",
        engine="vllm",
        engine_version="vllm:test",
        configured_model_count=4,
        verify_hearth_target=requested_gpu_type is not None,
        gpu_type=requested_gpu_type or "",
        schedule="0 2 * * *",
        pull_sha=sha,
        pull_request=PullRequestSelection(
            repository=repository,
            number=321,
            url="https://github.com/openshift-psap/forge/pull/321",
            head_branch="feature/matrix-source",
            requested_sha=sha,
        ),
    )
    user = {
        "subject": "google:12345",
        "username": "person@example.com",
        "email": "person@example.com",
        "name": "Example Person",
        "auth_provider": "google",
        "role": "user",
    }

    response = asyncio.run(fournos_api.submit_matrix(request, user=user))

    assert response["status"] == "ok"
    assert len(created) == len(persisted) == 3
    if requested_gpu_type is not None:
        hearth.get_cluster.assert_called_once_with("mi355x")
        assert all(body["spec"]["hardware"]["gpuType"] == "amd" for body in created)
    assert all(body["spec"]["ttl"] == "12h" for body in created)
    assert [row["namespace"] for row in persisted] == [body["metadata"]["namespace"] for body in created]
    assert all("priority" not in body["spec"] for body in created)
    assert [
        body["spec"]["executionEngine"]["forge"]["args"]
        for body in created
    ] == [
        ["amd", "vllm", "mi355x", "model-a"],
        ["amd", "vllm", "mi355x", "model-b"],
        ["amd", "vllm", "mi355x", "model-legacy"],
    ]
    assert persisted[0]["cpt_run_metadata"]["model_key"] == "model-a/tp4"
    assert persisted[0]["cpt_run_metadata"]["model_preset"] == "model-a"
    assert created[0]["spec"]["hardware"]["gpuCount"] == 4
    assert created[0]["spec"]["executionEngine"]["forge"]["configOverrides"][
        "rhaiis.engines.vllm.args.tensor-parallel-size"
    ] == 4
    for body in created:
        assert body["spec"]["secretRefs"] == ["psap-forge-dashboard-s3", "psap-forge-notifications"]
        overrides = body["spec"]["executionEngine"]["forge"]["configOverrides"]
        assert overrides["tests.rhaiis.version"] == "RHAIIS-test"
        assert overrides["rhaiis.engines.vllm.images.amd"] == "vllm:test"
        assert overrides["rhaiis.engines.vllm.args.enable-prefix-caching"] is True
        assert overrides["tests.rhaiis.warmup"] is False
        assert overrides["workloads.custom.max_seconds"] == 45
    # Model A and B get only their supported profile intersection; legacy
    # clients still receive the globally selected list.
    assert created[0]["spec"]["executionEngine"]["forge"]["configOverrides"][
        "tests.rhaiis.workload_keys"
    ] == ["profile1", "profile4"]
    assert created[1]["spec"]["executionEngine"]["forge"]["configOverrides"][
        "tests.rhaiis.workload_keys"
    ] == ["profile1"]
    assert created[2]["spec"]["executionEngine"]["forge"]["configOverrides"][
        "tests.rhaiis.workload_keys"
    ] == ["profile1", "profile4", "profile5"]
    assert [
        item["cpt_run_metadata"]["workloads"] for item in persisted
    ] == [
        ["profile1", "profile4"],
        ["profile1"],
        ["profile1", "profile4", "profile5"],
    ]
    assert all(body["spec"]["schedule"] == "0 2 * * *" for body in created)
    assert all(body["spec"]["env"]["PULL_PULL_SHA"] == sha for body in created)
    assert all(item["trigger_type"] == "recurring-parent" for item in persisted)
    assert all(item["source_pr_number"] == 321 for item in persisted)
    assert all(
        item["fjob_spec"]["env"] == body["spec"]["env"]
        for item, body in zip(persisted, created)
    )


def test_job_detail_exposes_recorded_pr_association_and_selected_commit():
    sha = "f" * 40
    info = fournos_api._extract_forge_info({
        "spec": {
            "executionEngine": {
                "forge": {"project": "example", "args": ["preset"]}
            },
            "env": {
                "REPO_OWNER": "openshift-psap",
                "REPO_NAME": "forge",
                "PULL_NUMBER": "654",
                "PULL_TITLE": "Expose provenance",
                "PULL_HEAD_REF": "feature/expose-provenance",
                "PULL_PULL_SHA": sha,
                "CONTROL_CENTER_REQUESTED_SHA": sha,
                "CONTROL_CENTER_PR_URL": (
                    "https://github.com/openshift-psap/forge/pull/654"
                ),
            },
        }
    })

    assert info["repository"] == "openshift-psap/forge"
    assert info["pr_number"] == "654"
    assert info["head_branch"] == "feature/expose-provenance"
    assert info["requested_sha"] == sha
    assert info["resolved_sha"] == sha


def test_pr_provenance_schema_migrations_and_indexes_are_registered():
    migrations = {
        (table, column): col_type
        for table, column, col_type in database_core._MIGRATIONS
    }
    indexes = {name: columns for name, _table, columns in database_core._INDEXES}

    for column in (
        "source_repository",
        "source_pr_number",
        "source_pr_url",
        "source_head_branch",
        "source_requested_sha",
        "source_resolved_sha",
    ):
        assert ("fournos_jobs", column) in migrations
    assert indexes["ix_fournos_jobs_source_pr"] == (
        "source_repository, source_pr_number"
    )
@pytest.mark.asyncio
async def test_llm_d_requires_a_build_source_and_maps_it_to_fournos_env():
    from app.api import fournos as fournos_api
    from app.schemas.fournos import PullRequestSelection, SubmitJobRequest
    from fastapi import HTTPException

    with pytest.raises(HTTPException, match="build source is required"):
        fournos_api._resolve_build_source(SubmitJobRequest(project="llm_d", cluster="janus"))

    for options, expected in (
        ({"pull_sha": " v0.24.0 "}, {"PULL_PULL_SHA": "v0.24.0"}),
        ({"use_latest_main": True}, {"PULL_PULL_SHA": "main"}),
    ):
        request = SubmitJobRequest(project="llm_d", cluster="janus", **options)
        env, _ = await fournos_api._resolve_source_request(
            request.pull_request, fournos_api._resolve_build_source(request)
        )
        assert env == expected

    pr = PullRequestSelection(
        repository="openshift-psap/forge", number=42,
        url="https://github.com/openshift-psap/forge/pull/42",
        requested_sha="a" * 40, head_branch="feature",
    )
    with pytest.raises(HTTPException, match="either a pinned build source"):
        fournos_api._resolve_build_source(SubmitJobRequest(
            project="llm_d", cluster="janus", pull_request=pr, use_latest_main=True,
        ))


def test_rhaiis_build_source_requires_a_pin_or_explicit_latest_main():
    from app.schemas.fournos import SubmitJobRequest

    with pytest.raises(HTTPException, match="build source is required"):
        fournos_api._resolve_build_source(
            SubmitJobRequest(project="rhaiis", cluster="hera")
        )

    assert fournos_api._resolve_build_source(
        SubmitJobRequest(project="rhaiis", cluster="hera", pull_sha="  abc123  ")
    ) == "abc123"
    assert fournos_api._resolve_build_source(
        SubmitJobRequest(project="rhaiis", cluster="hera", use_latest_main=True)
    ) == "main"

    with pytest.raises(HTTPException, match="either a pinned build source"):
        fournos_api._resolve_build_source(
            SubmitJobRequest(
                project="rhaiis",
                cluster="hera",
                pull_sha="abc123",
                use_latest_main=True,
            )
        )


@pytest.mark.parametrize("request_type", ["single", "matrix"])
def test_submission_rejects_noncanonical_gpu_types(request_type):
    kwargs = {"project": "rhaiis", "cluster": "hera", "gpu_type": "NVIDIA-H200"}
    if request_type == "matrix":
        kwargs.update(models=[{"key": "model"}], workloads=["profile1"])
        model = SubmitMatrixRequest
    else:
        model = SubmitJobRequest

    with pytest.raises(ValidationError, match="lowercase alphanumeric"):
        model(**kwargs)

    assert model(**{**kwargs, "gpu_type": "h200"}).gpu_type == "h200"


def test_rhaiis_overrides_normalize_to_forge_keys():
    assert fournos_api._normalize_rhaiis_overrides(
        "rhaiis",
        {
            "tests.rhaiis.slack_member_id": "U0123456789",
            "rhaiis.compare_versions.enabled": "true",
            "tests.rhaiis.workload_key": '["profile1", "custom"]',
        },
    ) == {
        "tests.rhaiis.slack_user": "U0123456789",
        "tests.rhaiis.workload_keys": ["profile1", "custom"],
    }


@pytest.mark.parametrize(
    ("route", "submitted_workloads"),
    [
        ("submit", ["ci-quick"]),
        ("submit", '["ci-quick"]'),
        ("edit", '["ci-quick"]'),
        ("rerun", '["ci-quick"]'),
    ],
)
def test_rhaiis_submission_preserves_workload_list(monkeypatch, route, submitted_workloads):
    from app.schemas.fournos import EditJobSubmitRequest

    workload_key = "tests.rhaiis.workload_keys"
    spec = {
        "cluster": "zeus",
        "pipeline": "forge-full",
        "executionEngine": {
            "forge": {
                "project": "rhaiis",
                "args": ["ci-test", "zeus"],
                "configOverrides": {
                    workload_key: submitted_workloads,
                    "rhaiis.engines.vllm.args.enable-prefix-caching": "true",
                    "tests.rhaiis.warmup": "false",
                },
            }
        },
    }
    created = []
    persisted = []
    monkeypatch.setattr(fournos_api, "AsyncSessionLocal", lambda: _FakeSession())

    async def upsert_job(_session, **kwargs):
        persisted.append(kwargs)

    async def get_job_by_name(_session, _name):
        return None

    def create_fournos_job(body):
        created.append(body)
        return body

    monkeypatch.setattr(fournos_api.db_svc, "get_job_by_name", get_job_by_name)
    monkeypatch.setattr(fournos_api.db_svc, "upsert_job", upsert_job)
    monkeypatch.setattr(fournos_api.k8s, "get_fournos_job", lambda _name: {"spec": spec})
    monkeypatch.setattr(fournos_api.k8s, "create_fournos_job", create_fournos_job)
    user = {"subject": "local:tester", "name": "tester", "role": "admin"}

    if route == "submit":
        request = SubmitJobRequest(
            project="rhaiis", cluster="zeus", args=["ci-test", "zeus"],
            use_latest_main=True,
            config_overrides=spec["executionEngine"]["forge"]["configOverrides"],
        )
        asyncio.run(fournos_api.submit_job(request, user=user))
    elif route == "edit":
        spec["env"] = {
            "PULL_PULL_SHA": "old-sha", "PULL_NUMBER": "42", "PULL_TITLE": "Old change",
            "PULL_HEAD_REF": "old-branch", "REPO_OWNER": "team", "REPO_NAME": "repo",
            "CONTROL_CENTER_REQUESTED_SHA": "old-sha",
            "CONTROL_CENTER_PR_URL": "https://github.com/team/repo/pull/42",
            "RUN_LABEL": "nightly",
        }
        edited = {**spec, "env": {**spec["env"], "PULL_PULL_SHA": "new-sha"}}
        asyncio.run(fournos_api.edit_and_submit_job("source", EditJobSubmitRequest(spec=edited), user=user))
        assert created[0]["spec"]["env"] == {"PULL_PULL_SHA": "new-sha", "RUN_LABEL": "nightly"}
        assert persisted[0]["source_pr_number"] is None
        assert persisted[0]["source_pr_url"] == persisted[0]["source_head_branch"] == ""
        assert persisted[0]["source_requested_sha"] == persisted[0]["source_resolved_sha"] == "new-sha"
    else:
        asyncio.run(fournos_api.rerun_job("source", user=user))

    assert len(created) == len(persisted) == 1
    submitted = created[0]["spec"]["executionEngine"]["forge"]["configOverrides"]
    assert submitted[workload_key] == ["ci-quick"]
    assert submitted["rhaiis.engines.vllm.args.enable-prefix-caching"] is True
    assert submitted["tests.rhaiis.warmup"] is False
    assert persisted[0]["config_overrides"] == submitted
    assert spec["executionEngine"]["forge"]["configOverrides"][workload_key] == submitted_workloads


def test_rhaiis_workload_overrides_validate_and_preserve_precedence():
    key = "tests.rhaiis.workload_keys"
    old_key = "tests.rhaiis.workload_key"
    assert fournos_api._normalize_rhaiis_overrides("rhaiis", {old_key: "ci-quick"}) == {key: ["ci-quick"]}
    assert fournos_api._normalize_rhaiis_overrides(
        "rhaiis", {old_key: "ci-quick", key: ["profile4", "profile6"]}
    ) == {key: ["profile4", "profile6"]}
    with pytest.raises(HTTPException, match="must be a list of workload names"):
        fournos_api._normalize_rhaiis_overrides("rhaiis", {key: '["ci-quick"'})
    with pytest.raises(HTTPException, match="must be a list of workload names"):
        fournos_api._normalize_rhaiis_overrides("rhaiis", {key: [["ci-quick"]]})
    assert fournos_api._normalize_rhaiis_overrides("llm_d", {key: "unchanged"}) == {key: "unchanged"}


def test_rhaiis_override_compatibility_converts_only_known_typed_keys():
    values = fournos_api._normalize_rhaiis_overrides("rhaiis", {
        "rhaiis.profiler.enabled": "false",
        "rhaiis.agent_analysis.enabled": "false",
        "tests.rhaiis.slack_notify_always": True,
        "caliper.postprocess.csv_dashboard.enabled": "false",
        "rhaiis.engines.vllm.args.tensor-parallel-size": "4",
        "workloads.custom.rates": "[1, 4, 8.5]",
        "workloads.custom.samples": "100",
        "rhaiis.env_vars.MY_FLAG": "false",
        "tests.rhaiis.version": "123",
        "rhaiis.engines.vllm.images.nvidia": "example/vllm:v0.24.0",
    })
    assert values == {
        "rhaiis.profiler.enabled": False,
        "rhaiis.agent_analysis.enabled": False,
        "tests.rhaiis.slack_notify_always": True,
        "caliper.postprocess.csv_dashboard.enabled": False,
        "rhaiis.engines.vllm.args.tensor-parallel-size": 4,
        "workloads.custom.rates": [1, 4, 8.5],
        "workloads.custom.samples": 100,
        "rhaiis.env_vars.MY_FLAG": "false",
        "tests.rhaiis.version": "123",
        "rhaiis.engines.vllm.images.nvidia": "example/vllm:v0.24.0",
    }
    with pytest.raises(HTTPException, match="must be true or false"):
        fournos_api._normalize_rhaiis_overrides(
            "rhaiis", {"rhaiis.engines.vllm.args.enable-prefix-caching": "maybe"}
        )


def test_rhaiis_schema_adds_legacy_controls(monkeypatch):
    from app.services import rhaiis_ui_schema

    def fake_fetch_yaml(path):
        if path.endswith("config.d/rhaiis.yaml"):
            return {"engines": {"vllm": {"images": {"nvidia": "vllm:latest"}}}}
        raise AssertionError(path)

    monkeypatch.setattr(project_ui_schema, "fetch_yaml", fake_fetch_yaml)
    monkeypatch.setattr(rhaiis_ui_schema, "fetch_yaml", fake_fetch_yaml)
    schema = project_ui_schema.ProjectUiSchema.model_validate(
        {
            "project": "rhaiis",
            "modes": [
                {
                    "id": "single",
                    "sections": [
                        {
                            "id": "infra",
                            "fields": [
                                {"key": "engine", "type": "select", "maps_to": "rhaiis.engine"},
                            ],
                        },
                        {
                            "id": "model",
                            "fields": [
                                {"key": "model", "type": "select"},
                                {"key": "workload", "type": "multiselect"},
                                {"key": "benchmark", "type": "boolean"},
                                {"key": "warmup", "type": "boolean"},
                                {"key": "slack", "type": "boolean"},
                                {"key": "slack_member_id", "type": "text"},
                                {
                                    "key": "compare_version",
                                    "type": "text",
                                    "visible_if": {"field": "compare_versions", "equals": True},
                                },
                            ],
                        },
                    ],
                }
            ],
        }
    )

    resolved = project_ui_schema._resolve_schema("rhaiis", schema, strict=True)
    mode = resolved.modes[0]
    fields = {field.key: field for section in mode.sections for field in section.fields}
    assert "cluster_profile" not in fields
    assert fields["gpu_count"].default == 1
    assert fields["model"].options[-1].value == "__custom_model__"
    assert fields["workload"].options[-1].value == "__custom_workload__"
    assert fields["warmup"].default is True
    assert fields["benchmark"].default is True
    assert fields["slack"].default is True
    assert fields["slack_member_id"].required is True
    assert fields["compare_version"].required is True
    assert fields["prefix_caching"].default is True
    assert fields["engine"].options == []


def test_rhaiis_cpt_cache_uses_pipeline_preset_and_slack_target_is_optional(monkeypatch):
    from app.schemas.ui_schema import ProjectUiSchema
    from app.services import rhaiis_ui_schema

    monkeypatch.setattr(rhaiis_ui_schema, "fetch_yaml", lambda _path: {"engines": {}})
    schema = ProjectUiSchema.model_validate(
        {
            "project": "rhaiis",
            "modes": [
                {
                    "id": "cpt",
                    "kind": "matrix",
                    "sections": [
                        {"id": "infra", "label": "Infrastructure", "fields": []},
                        {
                            "id": "version",
                            "label": "Version & Notifications",
                            "fields": [
                                {"key": "slack_member_id", "type": "text"},
                            ],
                        },
                    ],
                }
            ],
        }
    )

    rhaiis_ui_schema.augment_schema(schema)

    fields = {
        field.key: field
        for section in schema.modes[0].sections
        for field in section.fields
    }
    assert "prefix_caching" not in fields
    assert fields["slack_member_id"].required is False


def test_rhaiis_workload_presets_are_quick_presets(monkeypatch):
    def fake_fetch_yaml(path):
        if path.endswith("presets.d/workloads.yaml"):
            return {
                "__multiple": True,
                "sglang": {"rhaiis.engine": "sglang"},
                "profile1-balanced": {"tests.rhaiis.workload_key": "profile1"},
                "profile4-long-context": {"tests.rhaiis.workload_key": "profile4"},
                "benchmark-standard": {
                    "extends": ["benchmark"],
                    "tests.rhaiis.workload_key": ["profile1", "profile4"],
                },
                "sglang-ci-quick": {
                    "extends": ["sglang"],
                    "tests.rhaiis.workload_key": "profile1",
                },
            }
        if path.endswith("config.d/rhaiis.yaml"):
            return {"engines": {}}
        raise AssertionError(path)

    monkeypatch.setattr(project_ui_schema, "fetch_yaml", fake_fetch_yaml)
    schema = project_ui_schema.ProjectUiSchema.model_validate(
        {
            "project": "rhaiis",
            "modes": [
                {
                    "id": "single",
                    "presets_ref": {"path": "presets.d/workloads.yaml"},
                    "sections": [
                        {
                            "id": "model",
                            "fields": [
                                {
                                    "key": "engine",
                                    "type": "radio",
                                    "maps_to": "rhaiis.engine",
                                },
                                {
                                    "key": "workload",
                                    "type": "multiselect",
                                    "maps_to": "tests.rhaiis.workload_key",
                                }
                            ],
                        }
                    ],
                }
            ],
        }
    )

    mode = project_ui_schema._resolve_schema("rhaiis", schema, strict=True).modes[0]
    workload = next(field for section in mode.sections for field in section.fields if field.key == "workload")
    quick = {preset.key: preset for preset in mode.quick_presets}

    assert {option.value for option in workload.options if option.value != "__custom_workload__"} == {
        "profile1-balanced",
        "profile4-long-context",
    }
    assert quick["benchmark-standard"].fills["workload"] == [
        "profile1-balanced",
        "profile4-long-context",
    ]
    assert quick["benchmark-standard"].overrides == {}
    assert quick["sglang-ci-quick"].fills["engine"] == "sglang"


@pytest.mark.parametrize(
    ("line", "expected"),
    [
        ("ERROR: failed to resolve the image", True),
        ("warning: retrying request", True),
        ("ERROR: ----------------", False),
        ("normal output", False),
        ("", False),
    ],
)
def test_log_issue_detection_ignores_decoration_only_markers(line, expected):
    assert fournos_api._is_log_issue(line) is expected


def test_release_refresh_replaces_an_existing_cache(monkeypatch):
    monkeypatch.setattr(fournos_api, "_releases_cache", [{"tag_name": "old"}])
    monkeypatch.setattr(fournos_api, "_releases_inflight", None)
    monkeypatch.setattr(
        fournos_api,
        "_fetch_github_releases_sync",
        lambda: [{"tag_name": "new"}],
    )

    refreshed = asyncio.run(fournos_api.refresh_releases())

    assert refreshed == [{"tag_name": "new"}]
    assert fournos_api._releases_cache == refreshed


@pytest.mark.asyncio
async def test_archived_namespace_survives_config_changes_and_missing_watch_metadata(monkeypatch):
    from fastapi import Request, Response
    from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

    engine = create_async_engine("sqlite+aiosqlite://")
    sessions = async_sessionmaker(engine, expire_on_commit=False)
    job = {
        "metadata": {"name": "observed", "namespace": "original", "creationTimestamp": "2026-11-19T00:00:00Z"},
        "spec": {"cluster": "demo"},
        "status": {"phase": "Succeeded"},
    }
    try:
        async with engine.begin() as conn:
            await conn.run_sync(database_core.Base.metadata.create_all)
        async with sessions.begin() as session:
            await db_service.upsert_job(session, **watcher._extract_forge_fields(job))
            del job["metadata"]["namespace"]
            await db_service.upsert_job(session, **watcher._extract_forge_fields(job))
            job["metadata"]["name"] = "legacy"
            await db_service.upsert_job(session, **watcher._extract_forge_fields(job))
        monkeypatch.setattr(fournos_api, "AsyncSessionLocal", sessions)
        monkeypatch.setattr(k8s, "get_fournos_job", lambda name: None)
        monkeypatch.setattr(fournos_api.settings, "FOURNOS_NAMESPACE", "new-default")
        request = Request({"type": "http", "headers": []})
        observed = await fournos_api.get_job("observed", request, Response())
        assert observed["job"]["metadata"]["namespace"] == "original"
        legacy = await fournos_api.get_job("legacy", request, Response())
        assert "namespace" not in legacy["job"]["metadata"]
    finally:
        await engine.dispose()


@pytest.mark.parametrize(("gpu_type", "gpu_count", "error"), [
    ("h200", 8, None),
    ("", 1, None),
    ("amd", 1, 409),
    ("h200", 17, 409),
    ("h200", 0, 400),
])
def test_llm_d_submission_checks_the_selected_hearth_gpu_reservation(
    monkeypatch, gpu_type, gpu_count, error,
):
    hearth = MagicMock()
    hearth.get_cluster.return_value = HearthClusterResponse(
        name="janus", kubeconfig_secret="ref",
        hardware={"gpus": [{
            "short_name": "h200", "model": "NVIDIA-H200", "vendor": "nvidia", "count": 16,
        }]},
    )
    fetch_cluster = hearth.get_cluster
    monkeypatch.setattr(fournos_api, "get_hearth_service", lambda: hearth)
    monkeypatch.setattr(fournos_api.settings, "HEARTH_ENABLED", True)
    monkeypatch.setattr(fournos_api, "AsyncSessionLocal", lambda: _FakeSession())
    monkeypatch.setattr(fournos_api.db_svc, "upsert_job", AsyncMock())
    create = MagicMock(side_effect=lambda body: body)
    monkeypatch.setattr(fournos_api.k8s, "create_fournos_job", create)
    req = SubmitJobRequest(
        project="llm_d", cluster="janus", args=["cluster_janus"], gpu_type=gpu_type,
        use_latest_main=True,
        gpu_count=gpu_count, verify_hearth_target=bool(gpu_type),
    )
    user = {"username": "test", "role": "user"}

    if error:
        with pytest.raises(HTTPException) as rejected:
            asyncio.run(fournos_api.submit_job(req, user=user))
        assert rejected.value.status_code == error
        create.assert_not_called()
    else:
        asyncio.run(fournos_api.submit_job(req, user=user))
        spec = create.call_args.args[0]["spec"]
        assert spec["cluster"] == "janus"
        assert spec["executionEngine"]["forge"]["args"] == ["cluster_janus"]
        if gpu_type:
            assert spec["hardware"] == {"gpuType": gpu_type, "gpuCount": gpu_count}
        else:
            assert "hardware" not in spec
            fetch_cluster.assert_not_called()
