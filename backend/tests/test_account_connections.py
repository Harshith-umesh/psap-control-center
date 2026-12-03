from datetime import datetime, timedelta, timezone
from urllib.parse import parse_qs, urlparse
from unittest.mock import AsyncMock

import httpx
import pytest
import pytest_asyncio
from fastapi import FastAPI
from jose import jwt
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.api import account_connections as api
from app.core.auth import COOKIE_NAME, create_session_token
from app.core.database import Base, get_db
from app.services import account_oauth as oauth

PREFIX = "/api/v1/auth/connections"


def login(client, name="alice"):
    client.cookies.set(COOKIE_NAME, create_session_token(name, "user", subject=f"local:{name}"))


@pytest_asyncio.fixture
async def client(monkeypatch):
    engine = create_async_engine("sqlite+aiosqlite://")
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    sessions = async_sessionmaker(engine, expire_on_commit=False)
    async def db():
        async with sessions() as session:
            yield session
    app = FastAPI()
    app.include_router(api.router, prefix=PREFIX)
    app.dependency_overrides[get_db] = db
    for provider in ("GITHUB", "SLACK"):
        for field in ("CLIENT_ID", "CLIENT_SECRET", "REDIRECT_URI"):
            monkeypatch.setattr(api.settings, f"{provider}_OAUTH_{field}", "configured-for-tests")
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
        yield client
    await engine.dispose()


async def begin(client, provider="github"):
    response = await client.post(f"{PREFIX}/{provider}/connect")
    assert response.status_code == 200
    assert "HttpOnly" in response.headers["set-cookie"]
    params = parse_qs(urlparse(response.json()["url"]).query)
    return params["state"][0]


@pytest.mark.asyncio
async def test_only_oauth_can_create_connections_and_accounts_are_isolated(client, monkeypatch):
    assert (await client.get(PREFIX)).status_code == 401
    assert (await client.post(f"{PREFIX}/github/connect")).status_code == 401
    login(client)
    assert (await client.put(f"{PREFIX}/github", json={"username": "claimed-user"})).status_code == 405
    exchange = AsyncMock(return_value=oauth.ProviderIdentity("123", "octocat", "Octocat"))
    monkeypatch.setattr(oauth, "exchange_identity", exchange)
    state = await begin(client)
    result = await client.get(f"{PREFIX}/github/callback", params={"state": state, "code": "code"})
    assert result.headers["location"] == "/settings?connection=connected"
    assert "connect_github" not in client.cookies
    data = (await client.get(PREFIX)).json()
    assert data["connections"][0]["username"] == "octocat"
    assert "account_id" not in data["connections"][0]
    login(client, "bob")
    assert (await client.get(PREFIX)).json()["connections"] == []
    await client.delete(f"{PREFIX}/github")
    state = await begin(client)
    result = await client.get(f"{PREFIX}/github/callback", params={"state": state, "code": "code"})
    assert result.headers["location"] == "/settings?connection=conflict"
    login(client)
    assert len((await client.get(PREFIX)).json()["connections"]) == 1
    await client.delete(f"{PREFIX}/github")
    assert (await client.get(PREFIX)).json()["connections"] == []


@pytest.mark.asyncio
@pytest.mark.parametrize("scenario", ["other-user", "wrong-state", "expired", "wrong-provider", "replay", "cancelled"])
async def test_callback_rejects_invalid_state_and_does_not_link(client, monkeypatch, scenario):
    login(client)
    exchange = AsyncMock(return_value=oauth.ProviderIdentity("123", "octocat"))
    monkeypatch.setattr(oauth, "exchange_identity", exchange)
    state = await begin(client)
    params = {"state": state, "code": "code"}
    provider = "github"
    if scenario == "other-user": login(client, "bob")
    if scenario == "wrong-state": params["state"] = "wrong"
    if scenario == "wrong-provider": provider = "slack"
    if scenario == "expired":
        saved = jwt.decode(client.cookies.get("connect_github"), api.settings.SECRET_KEY, algorithms=[api.settings.ALGORITHM])
        saved["exp"] = datetime.now(timezone.utc) - timedelta(minutes=1)
        client.cookies.clear()
        login(client)
        client.cookies.set("connect_github", jwt.encode(saved, api.settings.SECRET_KEY, algorithm=api.settings.ALGORITHM))
    if scenario == "cancelled": params["error"] = "access_denied"
    if scenario == "replay":
        await client.get(f"{PREFIX}/github/callback", params=params)
        exchange.reset_mock()
    response = await client.get(f"{PREFIX}/{provider}/callback", params=params)
    assert response.headers["location"] == f"/settings?connection={'cancelled' if scenario == 'cancelled' else 'failed'}"
    exchange.assert_not_awaited()


@pytest.mark.asyncio
async def test_provider_configuration_and_authorization_parameters(client, monkeypatch):
    login(client)
    result = await client.post(f"{PREFIX}/github/connect")
    params = parse_qs(urlparse(result.json()["url"]).query)
    assert params["code_challenge_method"] == ["S256"]
    assert params["scope"] == ["read:user"]
    result = await client.post(f"{PREFIX}/slack/connect")
    params = parse_qs(urlparse(result.json()["url"]).query)
    assert params["scope"] == ["openid profile"] and params["nonce"]
    monkeypatch.setattr(api.settings, "GITHUB_OAUTH_CLIENT_SECRET", "")
    assert (await client.get(PREFIX)).json()["available"]["github"] is False
    assert (await client.post(f"{PREFIX}/github/connect")).status_code == 404


@pytest.mark.asyncio
async def test_github_exchange_uses_pkce_and_reads_authenticated_user(monkeypatch):
    for field in ("CLIENT_ID", "CLIENT_SECRET", "REDIRECT_URI"):
        monkeypatch.setattr(api.settings, f"GITHUB_OAUTH_{field}", "test")
    def handle(request):
        if request.url.path.endswith("access_token"):
            assert parse_qs(request.content.decode())["code_verifier"] == ["verifier"]
            return httpx.Response(200, json={"access_token": "temporary"})
        assert request.url.path == "/user"
        assert request.headers["authorization"] == "Bearer temporary"
        return httpx.Response(200, json={"id": 123, "login": "Octocat", "type": "User", "name": "Octocat"})
    client_class = httpx.AsyncClient
    monkeypatch.setattr(oauth.httpx, "AsyncClient", lambda **_: client_class(transport=httpx.MockTransport(handle)))
    assert await oauth.exchange_identity("github", "code", {"verifier": "verifier"}) == oauth.ProviderIdentity("123", "octocat", "Octocat")


@pytest.mark.asyncio
@pytest.mark.parametrize("invalid", [None, "nonce", "audience", "issuer", "expired", "signature"])
async def test_slack_validates_signed_identity(monkeypatch, invalid):
    from cryptography.hazmat.primitives.asymmetric import rsa
    from cryptography.hazmat.primitives import serialization
    from jose import jwk
    for field in ("CLIENT_ID", "CLIENT_SECRET", "REDIRECT_URI"):
        monkeypatch.setattr(api.settings, f"SLACK_OAUTH_{field}", "test")
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    private = key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption())
    public = key.public_key().public_bytes(serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo)
    claims = {"iss": "https://slack.com", "aud": "test", "sub": "U123ABC", "nonce": "nonce", "name": "Demo User",
              "iat": datetime.now(timezone.utc), "exp": datetime.now(timezone.utc) + timedelta(minutes=5),
              "https://slack.com/user_id": "U123ABC", "https://slack.com/team_id": "T123ABC"}
    if invalid == "nonce": claims["nonce"] = "wrong"
    if invalid == "audience": claims["aud"] = "wrong"
    if invalid == "issuer": claims["iss"] = "https://wrong.example"
    if invalid == "expired": claims["exp"] = datetime.now(timezone.utc) - timedelta(minutes=1)
    token = jwt.encode(claims, private, algorithm="RS256")
    if invalid == "signature": token = token[:-10] + "abcdefghij"
    def handle(request):
        if request.url.path.endswith("token"):
            return httpx.Response(200, json={"ok": True, "id_token": token, "access_token": "temporary"})
        return httpx.Response(200, json={"keys": [jwk.construct(public, "RS256").to_dict()]})
    client_class = httpx.AsyncClient
    monkeypatch.setattr(oauth.httpx, "AsyncClient", lambda **_: client_class(transport=httpx.MockTransport(handle)))
    if invalid:
        with pytest.raises((ValueError, jwt.JWTError)):
            await oauth.exchange_identity("slack", "code", {"nonce": "nonce"})
    else:
        assert await oauth.exchange_identity("slack", "code", {"nonce": "nonce"}) == oauth.ProviderIdentity("U123ABC", "U123ABC", "Demo User", "T123ABC")
