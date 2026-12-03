from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import httpx
import pytest
import pytest_asyncio
from fastapi import FastAPI
from sqlalchemy import delete
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.api import fournos
from app.core.auth import COOKIE_NAME, create_session_token
from app.core.database import Base
from app.models.account_connection import AccountConnection
from app.models.fournos_job import FournosJob
from app.models.user import User
from app.models.user_identity import UserIdentity
from app.services import cpt_run_views, fournos_db_service
from app.services.job_user_associations import AccountDirectory, load_directory
from app.services.user_identity import bind_google_identity

VIEWER = {"subject": "google:alice-id", "username": "alice@example.com", "name": "Old Session Name"}


def connection(provider="github", subject="google:alice-id", username="different-handle", **kwargs):
    return AccountConnection(subject=subject, provider=provider, username=username,
                             account_id="U123" if provider == "slack" else "123", workspace_id="T123" if provider == "slack" else "",
                             user_name="Old SSO Name", account_name="Provider Profile Name", **kwargs)


@pytest_asyncio.fixture
async def sessions(monkeypatch):
    engine = create_async_engine("sqlite+aiosqlite://")
    monkeypatch.setattr(fournos.settings, "DATABASE_URL", "sqlite+aiosqlite://")
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    factory = async_sessionmaker(engine, expire_on_commit=False)
    async with factory() as session:
        user = User(username="alice@example.com", email="alice@example.com", full_name="Alice SSO Fullname")
        session.add(user)
        await bind_google_identity(session, VIEWER["subject"], user)
        session.add_all([connection(), connection("slack", username="U123")])
        for name, owner, requester in [
            ("github-job", " Different-Handle ", ""),
            ("slack-job", "slack:T123:U123", ""),
            ("email-job", "alice@example.com", ""),
            ("sso-job", "Forge original", VIEWER["subject"]),
            ("unmatched-job", "unknown-forge-user", ""),
            ("other-requester-job", "different-handle", "google:bob"),
        ]:
            session.add(FournosJob(name=name, owner=owner, requester_subject=requester,
                                   requester_name="Bob SSO" if requester == "google:bob" else "",
                                   project="demo", cluster="test", status="Succeeded"))
        await session.commit()
    monkeypatch.setattr(fournos, "AsyncSessionLocal", factory)
    yield factory
    await engine.dispose()


@pytest.mark.asyncio
async def test_same_sso_profile_resolves_all_verified_keys_and_unlink_removes_match(sessions):
    async with sessions() as session:
        directory = await load_directory(session, VIEWER)
        for owner in ["different-handle", "@DIFFERENT-HANDLE", "github:different-handle", "https://github.com/different-handle", "slack:T123:U123", "alice@example.com"]:
            result = directory.association(owner=owner, viewer=VIEWER)
            assert result["display_name"] == "Alice SSO Fullname"
            assert result["is_current_user"]
        assert directory.association(owner="unknown", viewer=VIEWER) is None
        assert directory.association(owner="Provider Profile Name", viewer=VIEWER) is None
        assert directory.association(owner="different-handle", requester_subject="google:bob", requester_name="Bob SSO", viewer=VIEWER)["display_name"] == "Bob SSO"
        assert not directory.matches(VIEWER["subject"], "different-handle", "google:bob")
        # Full name comes from the profile even for another viewer and an old link.
        other = {"subject": "google:viewer", "username": "viewer", "name": "Viewer"}
        assert directory.association(owner="different-handle", viewer=other)["display_name"] == "Alice SSO Fullname"
        profile = await session.get(User, (await session.get(UserIdentity, VIEWER["subject"])).user_id)
        profile.full_name = "Alice Updated Fullname"
        await session.commit()
        directory = await load_directory(session)
        assert directory.association(owner="different-handle", viewer=other)["display_name"] == "Alice Updated Fullname"
        await session.execute(delete(AccountConnection).where(AccountConnection.provider == "github"))
        await session.commit()
        directory = await load_directory(session)
        assert directory.association(owner="different-handle", viewer=VIEWER) is None
        assert directory.association(owner="slack:T123:U123", viewer=VIEWER)


def test_ambiguous_handles_and_workspace_scoping(monkeypatch):
    directory = AccountDirectory([connection(), connection(subject="google:other")])
    assert directory.association(owner="different-handle", viewer=VIEWER) is None
    assert directory.aliases_for(VIEWER["subject"]) == []
    monkeypatch.setattr(fournos.settings, "JOB_OWNER_SLACK_WORKSPACE", "")
    directory = AccountDirectory([connection("slack", username="U123")])
    assert directory.association(owner="<@U123>", viewer=VIEWER) is None
    assert directory.association(owner="T999:U123", viewer=VIEWER) is None
    monkeypatch.setattr(fournos.settings, "JOB_OWNER_SLACK_WORKSPACE", "T123")
    directory = AccountDirectory([connection("slack", username="U123")])
    assert directory.association(owner="<@U123>", viewer=VIEWER)


@pytest.mark.asyncio
async def test_history_my_jobs_filters_before_pagination(sessions):
    async with sessions() as session:
        directory = await load_directory(session, VIEWER)
        rows, count = await fournos_db_service.list_jobs(session, requester_subject=VIEWER["subject"],
            requester_owner_aliases=directory.aliases_for(VIEWER["subject"]), limit=2, offset=0)
        second, second_count = await fournos_db_service.list_jobs(session, requester_subject=VIEWER["subject"],
            requester_owner_aliases=directory.aliases_for(VIEWER["subject"]), limit=2, offset=2)
        assert count == second_count == 4
        assert {row.name for row in [*rows, *second]} == {"github-job", "slack-job", "email-job", "sso-job"}


@pytest.mark.asyncio
async def test_live_history_detail_and_secondary_views_resolve_names(sessions, monkeypatch):
    live = {"metadata": {"name": "github-job"}, "spec": {"owner": "different-handle", "cluster": "test"}, "status": {"phase": "Running"}}
    unmatched = {"metadata": {"name": "unmatched-job"}, "spec": {"owner": "unknown-forge-user", "cluster": "test"}}
    scheduled = {"metadata": {"name": "schedule"}, "spec": {"owner": "different-handle", "cluster": "test", "schedule": "0 1 * * *"}}
    lock = {"metadata": {"name": "lock"}, "spec": {"owner": "different-handle", "cluster": "test", "lockOnly": True}}
    monkeypatch.setattr(fournos, "_get_live_jobs", AsyncMock(return_value=[live, unmatched]))
    monkeypatch.setattr(fournos.k8s, "get_fournos_job", Mock(return_value=live))
    monkeypatch.setattr(fournos.k8s, "list_pods_for_job", Mock(return_value=[]))
    monkeypatch.setattr(fournos.k8s, "list_pipelineruns_for_job", Mock(return_value=[]))
    monkeypatch.setattr(fournos.k8s, "list_fournos_jobs", Mock(return_value=[live, unmatched, scheduled, lock]))
    monkeypatch.setattr(fournos.k8s, "list_recurring_jobs", Mock(return_value=[scheduled]))
    monkeypatch.setattr(fournos.k8s, "list_cluster_locks", Mock(return_value=[lock]))
    app = FastAPI()
    app.include_router(fournos.router)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://test") as client:
        client.cookies.set(COOKIE_NAME, create_session_token(VIEWER["username"], "user", subject=VIEWER["subject"], name=VIEWER["name"], email=VIEWER["username"], auth_provider="google"))
        for tab in ("live", "history"):
            result = await client.get('/fournos/runs', params={"tab": tab, "requester_scope": "mine"})
            assert result.status_code == 200, result.text
            rows = result.json()["jobs"]
            assert all(row["user_association"]["display_name"] == "Alice SSO Fullname" for row in rows)
            assert any(row["owner"].strip().lower() == "different-handle" for row in rows)
        result = await client.get('/fournos/jobs/github-job')
        assert result.status_code == 200, result.text
        assert result.json()["job"]["user_association"]["display_name"] == "Alice SSO Fullname"
        assert result.json()["job"]["spec"]["owner"] == "different-handle"
        assert result.json()["can_edit_work_items"] is False
        for path in ('recurring-jobs', 'cluster-locks'):
            result = await client.get('/fournos/' + path)
            assert result.status_code == 200, result.text
            assert result.json()[0]["user_association"]["display_name"] == "Alice SSO Fullname"
        result = await client.get('/fournos/clusters/test/overview')
        assert result.status_code == 200, result.text
        for key in ('current_jobs', 'recurring_jobs', 'locks'):
            assert result.json()[key][0]["user_association"]["display_name"] == "Alice SSO Fullname"
        client.cookies.clear()
        public = await client.get('/fournos/runs', params={"tab": "history"})
        assert all(row["user_association"] is None for row in public.json()["jobs"])


def test_cpt_owner_labels_use_same_sso_name_without_changing_source():
    directory = AccountDirectory([connection()], {VIEWER["subject"]: "Alice SSO Fullname"})
    jobs = [SimpleNamespace(name="job", owner="different-handle", cpt_run_id="run", status="Succeeded",
        cpt_run_metadata={"pipeline_key": "pipeline", "project": "demo", "owner": "different-handle", "model_key": "model", "configured_model_count": 1})]
    groups = cpt_run_views.build_cpt_run_groups(jobs, associate=lambda job: directory.association(owner=job.owner, viewer=VIEWER))
    assert groups[0]["owner_display_label"] == "Alice SSO Fullname"
    assert groups[0]["owners"] == ["different-handle"]
    assert groups[0]["attempts"][0]["user_association"]["display_name"] == "Alice SSO Fullname"

@pytest.mark.asyncio
async def test_missing_live_requester_restores_recorded_sso_name_before_alias(sessions):
    live = {"metadata": {"name": "other-requester-job"}, "spec": {"owner": "different-handle"}}
    async with sessions() as session:
        restored, = await fournos._restore_recorded_requesters(session, [live])
        directory = await load_directory(session, VIEWER)
        association = fournos._live_user_association(restored, directory, VIEWER)
        assert association["display_name"] == "Bob SSO"
        assert association["provider"] == "control-center"
        assert association["is_current_user"] is False
        assert "annotations" not in live["metadata"]

@pytest.mark.asyncio
async def test_google_session_oauth_link_binds_provider_to_sso_profile(sessions, monkeypatch):
    from urllib.parse import parse_qs, urlparse
    from app.api import account_connections
    from app.core.database import get_db
    from app.services import account_oauth

    # An existing Google session can predate the new stable-subject mapping.
    async with sessions() as session:
        await session.execute(delete(UserIdentity))
        await session.execute(delete(AccountConnection).where(AccountConnection.provider == "github"))
        await session.commit()
    async def db():
        async with sessions() as session:
            yield session
    app = FastAPI()
    prefix = '/api/v1/auth/connections'
    app.include_router(account_connections.router, prefix=prefix)
    app.dependency_overrides[get_db] = db
    monkeypatch.setattr(account_oauth, 'enabled', lambda provider: True)
    monkeypatch.setattr(account_oauth, 'exchange_identity', AsyncMock(return_value=account_oauth.ProviderIdentity('123', 'new-github-handle', 'GitHub Profile Name')))
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url='http://test') as client:
        client.cookies.set(COOKIE_NAME, create_session_token(VIEWER['username'], 'user', subject=VIEWER['subject'], email=VIEWER['username'], name='Stale Session Name', auth_provider='google'))
        response = await client.post(prefix + '/github/connect')
        state = parse_qs(urlparse(response.json()['url']).query)['state'][0]
        response = await client.get(prefix + '/github/callback', params={'code': 'test-code', 'state': state})
        assert response.headers['location'] == '/settings?connection=connected'
        assert (await client.get(prefix)).json()['user_display_name'] == 'Alice SSO Fullname'
    async with sessions() as session:
        assert await session.get(UserIdentity, VIEWER['subject']) is not None
        link = await session.get(AccountConnection, (VIEWER['subject'], 'github'))
        assert link.user_name == 'Alice SSO Fullname'
        directory = await load_directory(session, VIEWER)
        assert directory.association(owner='new-github-handle', viewer=VIEWER)['display_name'] == 'Alice SSO Fullname'
