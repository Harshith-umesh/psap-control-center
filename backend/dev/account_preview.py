"""Local account-settings preview using real provider OAuth and a test CC user.

Run from backend: PYTHONPATH=. python dev/account_preview.py
Provider credentials are read normally from backend/.env. No provider requests
are mocked. This standalone entry point never starts production integrations.
"""

import os
import secrets
import tempfile
from contextlib import asynccontextmanager
from pathlib import Path

preview_directory = Path(tempfile.gettempdir()) / "psap-real-oauth-preview"
preview_directory.mkdir(mode=0o700, exist_ok=True)
key_path = preview_directory / "session.key"
try:
    descriptor = os.open(key_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
except FileExistsError:
    pass
else:
    with os.fdopen(descriptor, "w") as output:
        output.write(secrets.token_urlsafe(48))

os.environ.update({
    "DATABASE_URL": f"sqlite+aiosqlite:///{preview_directory}/accounts.db",
    "SECRET_KEY": key_path.read_text(),
    "LOCAL_LOGIN_ENABLED": "true", "GOOGLE_OAUTH_ENABLED": "false",
    "ADMIN_USERNAME": "preview-admin", "ADMIN_PASSWORD": secrets.token_urlsafe(32),
    "USER_USERNAME": "oauth-demo", "USER_PASSWORD": "local-demo-only",
})

from fastapi import FastAPI
from sqlalchemy import select

from app.api import auth, account_connections
from app.core.database import Base, engine, AsyncSessionLocal
from app.models.user import User


@asynccontextmanager
async def lifespan(app):
    async with engine.begin() as connection:
        await connection.run_sync(Base.metadata.create_all)
    async with AsyncSessionLocal() as db:
        if not await db.scalar(select(User).where(User.username == "oauth-demo")):
            db.add(User(username="oauth-demo", email="oauth-demo@example.test",
                        full_name="OAuth Test User", is_admin=False, is_active=True))
            await db.commit()
    yield
    await engine.dispose()


app = FastAPI(lifespan=lifespan)
app.include_router(auth.router, prefix="/api/v1/auth")
app.include_router(account_connections.router, prefix="/api/v1/auth/connections")


@app.get("/api/v1/hearth/status")
async def hearth_status():
    return {"available": False, "configured": False}


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="127.0.0.1", port=8022, access_log=False)
