from datetime import datetime, timezone

import pytest
from fastapi import FastAPI
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.api import rhaiis_reports
from app.core.auth import create_session_token
from app.core.config import settings
from app.core.database import get_db
from app.models.rhaiis_report import RhaiisReport, RhaiisReportNote


def report(report_id, bucket):
    return RhaiisReport(
        id=report_id, bucket=bucket, object_key="reports/rhaiis/archived_analysis.html",
        etag="initial", uploaded_at=datetime.now(timezone.utc),
        job="expired-job", model="example-model", candidate="candidate",
        baseline="baseline", accelerator="H200",
    )


@pytest.mark.asyncio
async def test_report_notes_follow_signed_in_report_access_and_author_permissions(tmp_path, monkeypatch):
    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'report-notes.db'}")
    sessions = async_sessionmaker(engine, expire_on_commit=False)
    monkeypatch.setattr(settings, "RHAIIS_REPORTS_S3_BUCKET", "test-reports")
    monkeypatch.setattr(rhaiis_reports, "_NOTES_PAGE_SIZE", 1)
    report_id = "a" * 64
    other_id = "b" * 64
    notes = f"/reports/{report_id}/notes"
    other_notes = f"/reports/{other_id}/notes"
    app = FastAPI()
    app.include_router(rhaiis_reports.router, prefix="/reports")

    async def get_session():
        async with sessions() as db:
            yield db

    app.dependency_overrides[get_db] = get_session
    try:
        async with engine.begin() as conn:
            for model in (RhaiisReport, RhaiisReportNote):
                await conn.run_sync(model.__table__.create)
        async with sessions.begin() as db:
            db.add_all([
                report(report_id, "test-reports"),
                report(other_id, "test-reports"),
                report(report_id, "other-environment"),
            ])

        async with AsyncClient(app=app, base_url="http://testserver") as client:
            assert (await client.get(notes)).status_code == 401
            assert (await client.post(notes, json={"body": "Takeaway"})).status_code == 401

            author = create_session_token("author", "user", subject="local:author", name="Report Author")
            teammate = create_session_token("teammate", "user", subject="local:teammate")
            admin = create_session_token("moderator", "admin", subject="local:moderator")
            client.cookies.set("session", author)
            assert (await client.post(notes, json={"body": "   "})).status_code == 422
            assert (await client.post(notes, json={"body": "z" * 2001})).status_code == 422
            assert (await client.post("/reports/" + "c" * 64 + "/notes", json={"body": "Missing"})).status_code == 404
            response = await client.post(notes, json={"body": " Takeaway ", "section": " Chart 3 "})
            assert response.status_code == 201
            assert response.headers["cache-control"] == "private, no-store"
            note = response.json()
            assert (note["author"], note["body"], note["section"]) == ("Report Author", "Takeaway", "Chart 3")
            assert note["can_edit"] is True and note["can_delete"] is True
            note_url = f"{notes}/{note['id']}"
            edited = await client.patch(note_url, json={"body": "Updated takeaway"})
            assert edited.status_code == 200 and edited.json()["updated_at"]
            assert (await client.patch(f"{other_notes}/{note['id']}", json={"body": "Wrong report"})).status_code == 404

            client.cookies.set("session", teammate)
            assert (await client.patch(note_url, json={"body": "Not mine"})).status_code == 403
            assert (await client.delete(note_url)).status_code == 403
            newer = await client.post(notes, json={"body": "See the other analysis."})
            assert newer.status_code == 201
            first_page = (await client.get(notes, params={"focus": note["id"]})).json()
            assert [n["id"] for n in first_page["notes"]] == [newer.json()["id"]]
            assert first_page["has_more"]
            assert first_page["focused_note"]["body"] == "Updated takeaway"
            assert first_page["focused_note"]["can_edit"] is False
            assert first_page["focused_note"]["can_delete"] is False
            assert (await client.get(notes, params={"page": 2})).json()["notes"][0]["id"] == note["id"]
            assert (await client.get(other_notes, params={"focus": note["id"]})).json()["focused_note"] is None
            monkeypatch.setattr(settings, "RHAIIS_REPORTS_S3_BUCKET", "other-environment")
            assert (await client.get(notes)).json()["notes"] == []
            assert (await client.delete(note_url)).status_code == 404
            monkeypatch.setattr(settings, "RHAIIS_REPORTS_S3_BUCKET", "test-reports")

            client.cookies.set("session", admin)
            assert (await client.patch(note_url, json={"body": "Edited by admin"})).status_code == 403
            assert (await client.delete(note_url)).status_code == 204
            assert (await client.get(notes, params={"focus": note["id"]})).json()["focused_note"] is None
            client.cookies.set("session", teammate)
            assert (await client.delete(f"{notes}/{newer.json()['id']}")).status_code == 204
    finally:
        await engine.dispose()
