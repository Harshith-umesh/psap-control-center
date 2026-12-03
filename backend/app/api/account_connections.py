"""Account-owned OAuth connections. No endpoint accepts a claimed identity."""

import hashlib
import secrets
from datetime import datetime, timedelta, timezone

import httpx
from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.responses import RedirectResponse
from jose import JWTError, jwt
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError

from app.core.auth import COOKIE_NAME, require_auth
from app.core.config import settings
from app.core.database import get_db
from app.models.account_connection import AccountConnection
from app.services import account_oauth as oauth
from app.services.account_oauth import Provider
from app.services.user_identity import control_center_name, bind_google_identity
from app.models.user import User

router = APIRouter()
COOKIE_PATH = f"{settings.API_V1_PREFIX}/auth/connections"


def session_fingerprint(request: Request) -> str:
    return hashlib.sha256(request.cookies.get(COOKIE_NAME, "").encode()).hexdigest()


@router.get("")
async def get_connections(response: Response, user=Depends(require_auth), db=Depends(get_db)):
    response.headers["Cache-Control"] = "private, no-store"
    rows = (await db.scalars(select(AccountConnection).where(AccountConnection.subject == user["subject"]))).all()
    return {
        "connections": [{"provider": row.provider, "username": row.username,
                         "name": row.account_name, "workspace_id": row.workspace_id,
                         "connected_at": row.connected_at.isoformat()} for row in rows],
        "user_display_name": await control_center_name(db, user),
        "available": {provider: oauth.enabled(provider) for provider in ("github", "slack")},
    }


@router.delete("/{provider}", status_code=204)
async def disconnect(provider: Provider, user=Depends(require_auth), db=Depends(get_db)):
    row = await db.get(AccountConnection, (user["subject"], provider))
    if row:
        await db.delete(row)
        await db.commit()


@router.post("/{provider}/connect")
async def connect(provider: Provider, request: Request, response: Response, user=Depends(require_auth)):
    if not oauth.enabled(provider):
        raise HTTPException(404, "This provider has not been configured by an administrator")
    state = {
        "type": "account-connection", "provider": provider, "subject": user["subject"],
        "session": session_fingerprint(request), "state": secrets.token_urlsafe(32),
        "nonce": secrets.token_urlsafe(32), "verifier": secrets.token_urlsafe(32),
        "exp": datetime.now(timezone.utc) + timedelta(minutes=10),
    }
    token = jwt.encode(state, settings.SECRET_KEY, algorithm=settings.ALGORITHM)
    response.set_cookie(
        f"connect_{provider}", token, max_age=600, httponly=True, samesite="lax", path=COOKIE_PATH,
        secure=request.url.scheme == "https" or request.headers.get("x-forwarded-proto") == "https",
    )
    response.headers["Cache-Control"] = "no-store"
    return {"url": oauth.authorization_url(provider, state)}


@router.get("/{provider}/callback")
async def callback(provider: Provider, request: Request, code: str = "", state: str = "", error: str = "",
                   user=Depends(require_auth), db=Depends(get_db)):
    outcome = "failed"
    try:
        saved = jwt.decode(request.cookies.get(f"connect_{provider}", ""), settings.SECRET_KEY,
                           algorithms=[settings.ALGORITHM], options={"require_exp": True})
        if (saved.get("type") != "account-connection" or saved.get("provider") != provider
                or saved.get("subject") != user["subject"] or saved.get("session") != session_fingerprint(request)
                or not state or not secrets.compare_digest(str(saved.get("state", "")), state)):
            raise ValueError("Invalid account-linking state")
        if error or not code:
            outcome = "cancelled"
        else:
            identity = await oauth.exchange_identity(provider, code, saved)
            display_name = await control_center_name(db, user)
            row = await db.get(AccountConnection, (user["subject"], provider))
            if row is None:
                row = AccountConnection(subject=user["subject"], provider=provider)
                db.add(row)
            row.account_id = identity.account_id
            row.username = identity.username
            row.account_name = identity.name
            row.workspace_id = identity.workspace_id
            row.user_name = display_name[:255]
            # Bind pre-existing Google sessions too; they may predate this table.
            if user.get("auth_provider") == "google" and user.get("email"):
                profile = await db.scalar(select(User).where(User.email == user["email"].lower()))
                if profile:
                    await bind_google_identity(db, user["subject"], profile)
            row.connected_at = datetime.now(timezone.utc)
            await db.commit()
            outcome = "connected"
    except IntegrityError:
        await db.rollback()
        outcome = "conflict"
    except (JWTError, httpx.HTTPError, ValueError, KeyError, TypeError):
        # No provider response, authorization code, or token is exposed in a URL.
        pass
    response = RedirectResponse(f"/settings?connection={outcome}", status_code=303)
    response.delete_cookie(f"connect_{provider}", path=COOKIE_PATH)
    response.headers.update({"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"})
    return response
