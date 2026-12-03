"""Provider requests for account linking; credentials and tokens stay on the server."""

import base64
import hashlib
import re
import secrets
from dataclasses import dataclass
from typing import Literal
from urllib.parse import urlencode

import httpx
from jose import jwt

from app.core.config import settings

Provider = Literal["github", "slack"]


@dataclass(frozen=True)
class ProviderIdentity:
    account_id: str
    username: str
    name: str = ""
    workspace_id: str = ""


def configuration(provider: Provider) -> tuple[str, str, str]:
    return tuple(getattr(settings, f"{provider.upper()}_OAUTH_{key}")
                 for key in ("CLIENT_ID", "CLIENT_SECRET", "REDIRECT_URI"))


def enabled(provider: Provider) -> bool:
    return all(configuration(provider))


def authorization_url(provider: Provider, state: dict) -> str:
    client_id, _, redirect_uri = configuration(provider)
    params = {"client_id": client_id, "redirect_uri": redirect_uri, "state": state["state"]}
    if provider == "github":
        challenge = base64.urlsafe_b64encode(hashlib.sha256(state["verifier"].encode()).digest()).rstrip(b"=").decode()
        params.update(scope="read:user", code_challenge=challenge, code_challenge_method="S256", prompt="select_account")
        endpoint = "https://github.com/login/oauth/authorize"
    else:
        params.update(scope="openid profile", response_type="code", nonce=state["nonce"])
        endpoint = "https://slack.com/openid/connect/authorize"
    return endpoint + "?" + urlencode(params)


async def exchange_identity(provider: Provider, code: str, state: dict) -> ProviderIdentity:
    client_id, client_secret, redirect_uri = configuration(provider)
    if not enabled(provider):
        raise ValueError("Provider is not configured")
    payload = {"client_id": client_id, "client_secret": client_secret,
               "redirect_uri": redirect_uri, "code": code}
    async with httpx.AsyncClient(timeout=15) as client:
        if provider == "github":
            payload["code_verifier"] = state["verifier"]
            response = await client.post("https://github.com/login/oauth/access_token", data=payload,
                                         headers={"Accept": "application/json"})
            response.raise_for_status()
            token = response.json().get("access_token")
            if not token:
                raise ValueError("Authorization was rejected")
            response = await client.get("https://api.github.com/user", headers={
                "Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json",
            })
            response.raise_for_status()
            account = response.json()
            username = str(account.get("login") or "").lower()
            if (account.get("type") != "User" or not isinstance(account.get("id"), int)
                    or not re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?", username)):
                raise ValueError("A personal GitHub account is required")
            return ProviderIdentity(str(account["id"]), username, str(account.get("name") or username)[:255])

        payload["grant_type"] = "authorization_code"
        response = await client.post("https://slack.com/api/openid.connect.token", data=payload)
        response.raise_for_status()
        tokens = response.json()
        if not tokens.get("ok") or not tokens.get("id_token") or not tokens.get("access_token"):
            raise ValueError("Authorization was rejected")
        response = await client.get("https://slack.com/openid/connect/keys")
        response.raise_for_status()
        claims = jwt.decode(
            tokens["id_token"], response.json(), algorithms=["RS256"],
            audience=client_id, issuer="https://slack.com", access_token=tokens["access_token"],
            options={"require_exp": True, "require_iat": True, "require_sub": True,
                     "require_aud": True, "require_iss": True},
        )
        member = str(claims.get("https://slack.com/user_id") or "")
        workspace = str(claims.get("https://slack.com/team_id") or "")
        if (not secrets.compare_digest(str(claims.get("nonce") or ""), state["nonce"])
                or member != claims["sub"] or not re.fullmatch(r"[UW][A-Z0-9]{2,63}", member)
                or not re.fullmatch(r"T[A-Z0-9]{2,63}", workspace)):
            raise ValueError("Slack identity validation failed")
        return ProviderIdentity(member, member, str(claims.get("name") or member)[:255], workspace)
