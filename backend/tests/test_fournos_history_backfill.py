import asyncio
import json
from datetime import datetime, timezone
from unittest.mock import AsyncMock

import pytest
from sqlalchemy import delete, select, text, update
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.api import fournos as fournos_api
from app.core.database import Base
from app.models.fournos_job import FournosCptRunJobArchive, FournosCptRunVersion, FournosJob
from app.services.cpt_run_views import LOCAL_VERSION_OVERRIDE_KEY, cpt_group_id
from app.services.fournos_db_service import upsert_job
from app.services.fournos_history_backfill import (
    backfill_archived_cpt_jobs,
    backfill_archived_jobs,
)


@pytest.mark.parametrize("correction", ["admin", "legacy", "conflicting-legacy"])
def test_backfill_imports_rows_idempotently(tmp_path, monkeypatch, correction):
    source_url = f"sqlite+aiosqlite:///{tmp_path / 'fournos.sqlite'}"
    target_url = f"sqlite+aiosqlite:///{tmp_path / 'control-center.sqlite'}"

    async def run():
        source_engine = create_async_engine(source_url)
        target_engine = create_async_engine(target_url)
        sessions = async_sessionmaker(target_engine, expire_on_commit=False)
        created_at = datetime(2026, 10, 20, 12, 30, tzinfo=timezone.utc)

        async with source_engine.begin() as connection:
            await connection.execute(text(
                "CREATE TABLE jobs ("
                "name TEXT, project TEXT, preset TEXT, cluster TEXT, "
                "pipeline TEXT, owner TEXT, status TEXT, message TEXT, "
                "created_at DATETIME, completed_at DATETIME, "
                "duration_seconds REAL, mlflow_url TEXT, ci_artifacts_url TEXT, "
                "config_overrides TEXT, tags TEXT, fjob_spec TEXT, "
                "fjob_status TEXT, error_message TEXT, "
                "triggered_by_schedule TEXT, trigger_type TEXT)"
            ))
            await connection.execute(text(
                "INSERT INTO jobs VALUES ("
                ":name, :project, :preset, :cluster, :pipeline, :owner, "
                ":status, :message, :created_at, :completed_at, :duration, "
                ":mlflow, :artifacts, :overrides, :tags, :spec, :fjob_status, "
                ":error, :schedule, :trigger_type)"
            ), {
                "name": "rhaiis-hera-example",
                "project": "rhaiis",
                "preset": "vllm hera model-a",
                "cluster": "hera",
                "pipeline": "forge-full",
                "owner": "tester",
                "status": "Failed",
                "message": "test failure",
                "created_at": created_at.isoformat(),
                "completed_at": created_at.isoformat(),
                "duration": 30.0,
                "mlflow": "",
                "artifacts": "",
                "overrides": json.dumps({"tests.rhaiis.version": "v1"}),
                "tags": json.dumps(["cpt"]),
                "spec": json.dumps({"cluster": "hera"}),
                "fjob_status": json.dumps({"phase": "Failed"}),
                "error": "test failure",
                "schedule": None,
                "trigger_type": "manual",
            })
            await connection.execute(text(
                "CREATE TABLE cpt_runs ("
                "id TEXT PRIMARY KEY, project TEXT, pipeline_key TEXT, "
                "forge_pipeline TEXT, version_label TEXT, forge_source TEXT, "
                "owner TEXT, cluster TEXT, accelerator TEXT, engine TEXT, "
                "engine_version TEXT, run_metadata TEXT, created_at DATETIME)"
            ))
            await connection.execute(text(
                "INSERT INTO cpt_runs VALUES ("
                ":id, :project, :pipeline_key, :forge_pipeline, :version, "
                ":source, :owner, :cluster, :accelerator, :engine, :engine_version, "
                ":metadata, :created_at)"
            ), {
                "id": "run-1",
                "project": "rhaiis",
                "pipeline_key": "cpt-rhaiis-hera",
                "forge_pipeline": "forge-full",
                "version": "RHAIIS-test",
                "source": "abc123",
                "owner": "tester",
                "cluster": "hera",
                "accelerator": "nvidia",
                "engine": "vllm",
                "engine_version": "vllm:v1",
                "metadata": json.dumps({"configured_model_count": 2}),
                "created_at": created_at.isoformat(),
            })
            await connection.execute(text(
                "CREATE TABLE cpt_run_jobs ("
                "id TEXT PRIMARY KEY, run_id TEXT, position INTEGER, "
                "job_name TEXT, model_name TEXT, model_preset TEXT, workloads TEXT, "
                "submission_status TEXT, status TEXT, message TEXT, created_at DATETIME)"
            ))
            await connection.execute(text(
                "INSERT INTO cpt_run_jobs VALUES ("
                ":id, :run_id, :position, :job_name, :model_name, :model_preset, "
                ":workloads, :submission_status, :status, :message, :created_at)"
            ), [
                {
                    "id": "child-created",
                    "run_id": "run-1",
                    "position": 0,
                    "job_name": "rhaiis-hera-example",
                    "model_name": "model-a",
                    "model_preset": "model-a",
                    "workloads": json.dumps(["profile1"]),
                    "submission_status": "Created",
                    "status": "Failed",
                    "message": "benchmark failed",
                    "created_at": created_at.isoformat(),
                },
                {
                    "id": "child-not-created",
                    "run_id": "run-1",
                    "position": 1,
                    "job_name": None,
                    "model_name": "model-b",
                    "model_preset": "model-b",
                    "workloads": json.dumps(["profile6"]),
                    "submission_status": "Failed",
                    "status": "Failed",
                    "message": "Kubernetes rejected the request",
                    "created_at": created_at.isoformat(),
                },
            ])

        async with target_engine.begin() as connection:
            await connection.run_sync(Base.metadata.create_all)

        async with source_engine.begin() as connection:
            await connection.execute(text(
                "INSERT INTO jobs (name, project) VALUES ('non-cpt-job', 'rhaiis')"
            ))

        first = await backfill_archived_jobs(
            source_url, target_sessions=sessions, batch_size=1, cpt_only=True
        )
        second = await backfill_archived_jobs(
            source_url, target_sessions=sessions, batch_size=1, cpt_only=True
        )
        first_cpt = await backfill_archived_cpt_jobs(
            source_url, target_sessions=sessions
        )
        second_cpt = await backfill_archived_cpt_jobs(
            source_url, target_sessions=sessions
        )
        async with sessions() as session:
            job = (
                await session.execute(
                    select(
                        FournosJob.project,
                        FournosJob.status,
                        FournosJob.config_overrides,
                        FournosJob.tags,
                        FournosJob.fjob_status,
                        FournosJob.cpt_run_id,
                        FournosJob.cpt_run_metadata,
                    ).where(FournosJob.name == "rhaiis-hera-example")
                )
            ).one_or_none()
            archived = (
                await session.execute(
                    select(FournosCptRunJobArchive).where(
                        FournosCptRunJobArchive.id == "child-not-created"
                    )
                )
            ).scalar_one_or_none()

        async with source_engine.begin() as connection:
            await connection.execute(text(
                "UPDATE cpt_runs SET version_label = 'Fournos correction' WHERE id = 'run-1'"
            ))
        await backfill_archived_cpt_jobs(
            source_url, target_sessions=sessions, sync_versions=True
        )
        async with sessions() as session, session.begin():
            corrected_job = (await session.execute(
                select(FournosJob.cpt_run_metadata, FournosJob.cpt_group_id)
                .where(FournosJob.name == "rhaiis-hera-example")
            )).one()
            corrected_archive = await session.get(FournosCptRunJobArchive, "child-not-created")
            assert corrected_job.cpt_run_metadata["version_label"] == "Fournos correction"
            assert corrected_job.cpt_group_id == cpt_group_id(corrected_job.cpt_run_metadata)
            assert corrected_archive.cpt_group_id == corrected_job.cpt_group_id
            if correction != "admin":
                # Before run-level tracking, corrections existed only on children.
                await session.execute(delete(FournosCptRunVersion))
                metadata = {**corrected_job.cpt_run_metadata, "version_label": "Control Center correction"}
                await session.execute(
                    update(FournosJob).where(FournosJob.name == "rhaiis-hera-example")
                    .values(cpt_run_metadata=metadata, cpt_group_id=cpt_group_id(metadata))
                )
                corrected_archive.cpt_run_metadata = {
                    **corrected_archive.cpt_run_metadata,
                    "version_label": "Other local label" if correction == "conflicting-legacy" else "Control Center correction",
                }
                corrected_archive.cpt_group_id = cpt_group_id(corrected_archive.cpt_run_metadata)
        if correction == "conflicting-legacy":
            counts = await backfill_archived_cpt_jobs(source_url, target_sessions=sessions, sync_versions=True)
            assert counts == (2, 0, 0)
            async with sessions() as session:
                unresolved = await session.get(FournosCptRunJobArchive, "child-not-created")
                assert unresolved.cpt_run_metadata["version_label"] == "Other local label"
        if correction != "legacy":
            monkeypatch.setattr(fournos_api, "AsyncSessionLocal", sessions)
            request = AsyncMock()
            request.json.return_value = {"version_label": "Control Center correction"}
            await fournos_api.update_cpt_run_version("run-1", request, _={"role": "admin"})

        async with source_engine.begin() as connection:
            await connection.execute(text(
                "INSERT INTO cpt_run_jobs (id, run_id, model_name, status) "
                "VALUES ('late-child', 'run-1', 'model-c', 'Pending')"
            ))
        await backfill_archived_cpt_jobs(
            source_url, target_sessions=sessions, sync_versions=True
        )
        async with sessions() as session:
            local_version = await session.scalar(
                select(FournosJob.cpt_run_metadata)
                .where(FournosJob.name == "rhaiis-hera-example")
            )
            local_archive = await session.get(FournosCptRunJobArchive, "child-not-created")
            assert local_version["version_label"] == "Control Center correction"
            assert local_archive.cpt_run_metadata["version_label"] == "Control Center correction"
            late_child = await session.get(FournosCptRunJobArchive, "late-child")
            assert late_child.cpt_run_metadata["version_label"] == "Control Center correction"
            assert late_child.cpt_group_id == local_archive.cpt_group_id

        async with sessions() as session, session.begin():
            original_metadata = {**local_version, "version_label": "original"}
            original_metadata.pop(LOCAL_VERSION_OVERRIDE_KEY, None)
            live_child = await upsert_job(
                session, name="late-live-child", cluster="hera", project="rhaiis",
                cpt_run_id="run-1", cpt_run_metadata=original_metadata,
            )
            assert live_child.cpt_run_metadata["version_label"] == "Control Center correction"
            assert live_child.cpt_group_id == local_archive.cpt_group_id

        await source_engine.dispose()
        await target_engine.dispose()
        return first, second, first_cpt, second_cpt, job, archived

    first, second, first_cpt, second_cpt, job, archived = asyncio.run(run())

    assert first == (1, 1)
    assert second == (1, 0)
    assert first_cpt == (2, 1, 1)
    assert second_cpt == (2, 1, 0)
    assert job is not None
    assert job.project == "rhaiis"
    assert job.status == "Failed"
    assert job.config_overrides == {"tests.rhaiis.version": "v1"}
    assert job.tags == ["cpt"]
    assert job.fjob_status == {"phase": "Failed"}
    assert job.cpt_run_id == "run-1"
    assert job.cpt_run_metadata["pipeline_key"] == "cpt-rhaiis-hera"
    assert job.cpt_run_metadata["version_label"] == "RHAIIS-test"
    assert archived is not None
    assert archived.cpt_run_metadata["model_key"] == "model-b"
    assert archived.submission_status == "Failed"
