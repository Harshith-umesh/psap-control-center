import base64
import hashlib
import json
from datetime import datetime, timezone
from io import BytesIO
from types import SimpleNamespace

import pytest
from botocore.exceptions import ClientError
from botocore.response import StreamingBody
from fastapi import FastAPI
from httpx import AsyncClient
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.api.rhaiis_reports import router
from app.core.auth import create_session_token
from app.core.config import settings
from app.core.database import get_db
from app.models.fournos_job import FournosJob
from app.models.rhaiis_report import RhaiisReport
from app.schemas.ui_schema import ProjectUiSchema
from app.services import project_ui_schema
from app.services import rhaiis_reports as catalog

LEGACY = b"""
<div class="meta">
<span><strong>Job:</strong> legacy-job</span>
<span><strong>Model:</strong> Legacy &amp; Model</span>
<span><strong>Versions:</strong> 3.6.0 vs 3.5.0</span>
<span><strong>Generated:</strong> 2026-11-02 17:04 UTC</span>
</div><script>document.body.innerHTML = 'not trusted';</script>
"""


class FakeS3:
    def __init__(self):
        self.objects = {}
        self.header_reads = []
        self.denied = set()
        self.listing_fails = False

    def get_paginator(self, operation):
        assert operation == "list_objects_v2"

        def paginate(Bucket, Prefix):
            assert Bucket == "test-reports" and Prefix == "reports/rhaiis/"
            for key, (html, date, _) in self.objects.items():
                yield {"Contents": [{
                    "Key": key, "Size": len(html), "ETag": hashlib.sha256(html).hexdigest(),
                    "LastModified": date,
                }]}
            if self.listing_fails:
                raise ClientError({"Error": {"Code": "AccessDenied"}}, "ListObjectsV2")

        return SimpleNamespace(paginate=paginate)

    def head_object(self, Bucket, Key):
        self.header_reads.append(Key)
        if Key in self.denied:
            raise ClientError({"Error": {"Code": "AccessDenied"}}, "HeadObject")
        metadata = self.objects[Key][2]
        return {"Metadata": {
            catalog.METADATA_KEY: base64.urlsafe_b64encode(json.dumps(metadata).encode()).decode(),
        } if metadata else {}}

    def get_object(self, Bucket, Key, Range=None):
        html = self.objects[Key][0]
        return {"Body": StreamingBody(BytesIO(html), len(html))}


@pytest.mark.asyncio
async def test_sync_and_session_protected_report_catalog(tmp_path, monkeypatch):
    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'reports.db'}")
    sessions = async_sessionmaker(engine, expire_on_commit=False)
    s3 = FakeS3()
    old_key = f"{catalog.PREFIX}legacy-job_analysis.html"
    unknown_key = f"{catalog.PREFIX}older.html"
    new_key = f"{catalog.PREFIX}new-job_analysis.html"
    first_date = datetime(2026, 11, 3, tzinfo=timezone.utc)
    latest_date = datetime(2026, 12, 1, tzinfo=timezone.utc)
    s3.objects.update({
        old_key: (LEGACY, first_date, None),
        unknown_key: (b"<p>Old report without a header</p>", first_date, None),
        "reports/llm-d/elsewhere.html": (b"<p>Other project</p>", latest_date, None),
    })
    monkeypatch.setattr(catalog, "s3_client", lambda _: s3)
    monkeypatch.setattr(catalog, "AsyncSessionLocal", sessions)
    monkeypatch.setattr(catalog, "last_sync", None)
    monkeypatch.setattr(catalog, "scanned_terminal_jobs", set())
    monkeypatch.setattr(settings, "RHAIIS_REPORTS_S3_BUCKET", "test-reports")

    async def get_schema(project):
        assert project == "rhaiis"
        return ProjectUiSchema.model_validate({
            "schema_version": 1, "project": "rhaiis", "title": "RHAIIS",
            "modes": [{"id": "single", "label": "Single Job", "sections": [{
                "id": "model", "label": "Model", "fields": [{
                    "key": "model", "type": "select", "maps_to": "tests.rhaiis.model_key",
                    "options": [{
                        "value": "gemma-4-31b-fp8-block",
                        "overrides": {"tests.rhaiis.model_key": "gemma-4-31b-fp8-block"},
                        "extra": {"hf_model_id": "RedHatAI/gemma-4-31B-it-FP8-block"},
                    }, {
                        "value": "gemma-4-31b-bf16",
                        "overrides": {"tests.rhaiis.model_key": "gemma-4-31b-it"},
                        "extra": {"hf_model_id": "google/gemma-4-31B-it"},
                    }],
                }],
            }]}],
        })

    monkeypatch.setattr(project_ui_schema, "get_schema", get_schema)

    app = FastAPI()
    app.include_router(router, prefix="/reports")

    async def db_dependency():
        async with sessions() as db:
            yield db

    app.dependency_overrides[get_db] = db_dependency

    try:
        async with engine.begin() as conn:
            for model in (RhaiisReport, FournosJob):
                await conn.run_sync(model.__table__.create)

        async with sessions() as db:
            db.add_all([
                FournosJob(name="new-job", project="rhaiis", cluster="zeus", status="Succeeded",
                           created_at=latest_date, completed_at=latest_date,
                           config_overrides={"rhaiis.agent_analysis.enabled": True}),
                FournosJob(name="queued-job", project="rhaiis", cluster="hera", status="Pending",
                           created_at=latest_date,
                           config_overrides={
                               "rhaiis.agent_analysis.enabled": "true",
                               "tests.rhaiis.model_key": "custom",
                               "models.custom.name": "Qwen benchmark",
                           },
                           fjob_spec={"executionEngine": {"forge": {
                               "args": ["nvidia", "vllm", "hera", "gemma-4-31b-bf16"],
                               "configOverrides": {"models.custom.hf_model_id": "RedHatAI/Qwen3.8-27B-MXFP4"},
                           }}}),
                FournosJob(name="stopped-job", project="rhaiis", cluster="mi355x", status="Stopped",
                           created_at=latest_date, completed_at=latest_date,
                           config_overrides={"rhaiis.agent_analysis.enabled": True},
                           fjob_spec={"executionEngine": {"forge": {
                               "args": ["amd", "vllm", "mi355x", "gemma-4-31b-fp8-block"],
                           }}}),
                FournosJob(name="archived-job", project="rhaiis", cluster="mi355x", status="Failed",
                           created_at=latest_date, completed_at=latest_date,
                           config_overrides={"rhaiis.agent_analysis.enabled": True},
                           preset="amd vllm mi355x gemma-4-31b-bf16"),
                FournosJob(name="benchmark-only", project="rhaiis", cluster="hera", status="Pending",
                           created_at=latest_date),
                FournosJob(name="template", project="rhaiis", cluster="hera", status="Recurring",
                           trigger_type="recurring-parent", created_at=latest_date,
                           config_overrides={"rhaiis.agent_analysis.enabled": True}),
                FournosJob(name="scheduled-child", project="rhaiis", cluster="hera", status="Pending",
                           trigger_type="recurring-child", created_at=latest_date,
                           config_overrides={"rhaiis.agent_analysis.enabled": True}),
                FournosJob(name="generating-job", project="rhaiis", cluster="hera", status="Running",
                           created_at=latest_date,
                           config_overrides={"rhaiis.agent_analysis.enabled": True}),
                FournosJob(name="stopped-without-completion", project="rhaiis", cluster="hera", status="Running",
                           created_at=first_date,
                           config_overrides={"rhaiis.agent_analysis.enabled": True}),
            ])
            await db.commit()

        await catalog.sync_reports("test-reports", "us-east-1")
        s3.objects[new_key] = (b"<article>New report</article>", latest_date, {
            "job": "new-job", "model": "GLM", "candidate": "3.6.1",
            "baseline": "3.6.0", "accelerator": "H200", "generated_at": latest_date.isoformat(),
        })
        await catalog.sync_reports("test-reports", "us-east-1")
        await catalog.sync_reports("test-reports", "us-east-1")
        assert s3.header_reads == [old_key, unknown_key, new_key]

        async with sessions() as db:
            await db.execute(update(FournosJob).where(
                FournosJob.name == "stopped-without-completion",
            ).values(status="Stopped"))
            await db.commit()

        report_id = hashlib.sha256(old_key.encode()).hexdigest()
        async with AsyncClient(app=app, base_url="http://testserver") as client:
            for path in ("/reports", f"/reports/{report_id}", f"/reports/{report_id}/html"):
                assert (await client.get(path)).status_code == 401

            client.cookies.set("session", create_session_token("viewer", "user"))
            unpublished_job = {"q": "stopped-without-completion", "include_no_report": 0}
            before_sync = (await client.get("/reports", params=unpublished_job)).json()
            assert [row["status"] for row in before_sync["reports"]] == ["generating"]

            unreadable_key = f"{catalog.PREFIX}unreadable.html"
            s3.objects[unreadable_key] = (b"<p>Unreadable</p>", latest_date, None)
            s3.denied.add(unreadable_key)
            assert not await catalog.sync_reports("test-reports", "us-east-1")
            after_partial_sync = (await client.get("/reports", params=unpublished_job)).json()
            assert [row["status"] for row in after_partial_sync["reports"]] == ["generating"]

            del s3.objects[unreadable_key]
            assert await catalog.sync_reports("test-reports", "us-east-1")
            after_complete_sync = (await client.get("/reports", params=unpublished_job)).json()
            assert after_complete_sync["total"] == 0
            assert after_complete_sync["reports"] == []

            listing = (await client.get("/reports")).json()
            assert listing["total"] == 9
            by_job = {row["job"]: row for row in listing["reports"]}
            assert by_job["new-job"]["status"] == "ready"
            assert by_job["new-job"]["cluster"] == "zeus"
            assert by_job["queued-job"]["status"] == "queued"
            assert by_job["queued-job"]["model"] == "RedHatAI/Qwen3.8-27B-MXFP4"
            assert by_job["stopped-job"]["status"] == "no-report"
            assert by_job["stopped-job"]["model"] == "RedHatAI/gemma-4-31B-it-FP8-block"
            assert by_job["stopped-without-completion"]["status"] == "no-report"
            assert by_job["archived-job"]["model"] == "google/gemma-4-31B-it"
            assert by_job["scheduled-child"]["status"] == "queued"
            assert by_job["scheduled-child"]["model"] == ""
            assert "template" not in by_job
            assert by_job["legacy-job"]["timestamp"] == "2026-11-02T17:04:00Z"
            assert by_job["legacy-job"]["model"] == "Legacy & Model"
            assert by_job[""]["timestamp_kind"] == "uploaded"
            assert "3.5.0" in listing["facets"]["baseline"]
            assert "custom" not in listing["facets"]["model"]
            assert "RedHatAI/gemma-4-31B-it-FP8-block" in listing["facets"]["model"]

            without_unpublished = (await client.get("/reports", params={"include_no_report": 0})).json()
            assert without_unpublished["total"] == 6
            assert {row["status"] for row in without_unpublished["reports"]} == {"ready", "queued", "generating"}
            assert "RedHatAI/gemma-4-31B-it-FP8-block" not in without_unpublished["facets"]["model"]

            page = (await client.get("/reports", params={"include_no_report": 0, "per_page": 1, "page": 2})).json()
            assert page["total"] == 6
            assert page["reports"] == without_unpublished["reports"][1:2]

            gemma = await client.get("/reports", params={
                "q": "gemma", "model": "RedHatAI/gemma-4-31B-it-FP8-block", "status": "no-report",
                "include_no_report": 1,
            })
            assert [row["job"] for row in gemma.json()["reports"]] == ["stopped-job"]

            filtered = await client.get("/reports", params={
                "q": "glm new-job", "model": "GLM", "candidate": "3.6.1", "baseline": "3.6.0",
                "cluster": "zeus", "accelerator": "H200", "status": "ready",
                "start": "2026-12-01T00:00:00Z", "end": "2026-12-02T00:00:00Z",
            })
            assert filtered.status_code == 200
            assert [row["job"] for row in filtered.json()["reports"]] == ["new-job"]
            oldest = await client.get("/reports", params={"sort": "oldest", "per_page": 1})
            assert oldest.json()["reports"][0]["job"] == "legacy-job"

            report = await client.get(f"/reports/{report_id}/html")
            assert report.content == LEGACY
            assert report.headers["content-type"] == "text/html; charset=utf-8"
            assert "sandbox;" in report.headers["content-security-policy"]
            assert "default-src 'none'" in report.headers["content-security-policy"]
            assert report.headers["cache-control"] == "private, no-store"
            assert (await client.get(f"/reports/{'0' * 64}/html")).status_code == 404
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_sync_keeps_readable_updates_and_reconciles_after_complete_scan(tmp_path, monkeypatch):
    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'reconcile.db'}")
    sessions = async_sessionmaker(engine, expire_on_commit=False)
    s3 = FakeS3()
    before_key, denied_key, after_key, removed_key = (
        f"{catalog.PREFIX}{name}.html" for name in ("before", "denied", "after", "removed")
    )
    report = (b"<p>Test report</p>", datetime(2026, 12, 1, tzinfo=timezone.utc), None)
    s3.objects[removed_key] = report
    monkeypatch.setattr(catalog, "s3_client", lambda _: s3)
    monkeypatch.setattr(catalog, "AsyncSessionLocal", sessions)
    monkeypatch.setattr(catalog, "last_sync", None)
    monkeypatch.setattr(catalog, "scanned_terminal_jobs", set())

    async def indexed():
        async with sessions() as db:
            return set(await db.scalars(select(RhaiisReport.object_key)))

    try:
        async with engine.begin() as conn:
            for model in (RhaiisReport, FournosJob):
                await conn.run_sync(model.__table__.create)
        assert await catalog.sync_reports("test-reports", "us-east-1")

        s3.objects = dict.fromkeys((before_key, denied_key, after_key), report)
        s3.listing_fails = True
        with pytest.raises(ClientError):
            await catalog.sync_reports("test-reports", "us-east-1")
        assert await indexed() == {removed_key}

        s3.listing_fails = False
        s3.denied.add(denied_key)
        assert not await catalog.sync_reports("test-reports", "us-east-1")
        assert await indexed() == {before_key, after_key}

        s3.denied.clear()
        assert await catalog.sync_reports("test-reports", "us-east-1")
        assert await indexed() == {before_key, denied_key, after_key}
    finally:
        await engine.dispose()
