"""Resolve names from Control Center profiles, never linked provider profiles."""

from sqlalchemy import select

from app.models.user import User
from app.models.user_identity import UserIdentity


async def bind_google_identity(db, subject: str, user: User):
    await db.flush()
    identity = await db.get(UserIdentity, subject)
    if identity is None:
        db.add(UserIdentity(subject=subject, user_id=user.id))
    elif identity.user_id != user.id:
        raise ValueError("SSO identity already belongs to a different profile")


async def control_center_name(db, user: dict) -> str:
    if user.get("auth_provider") == "google" and user.get("email"):
        profile = await db.scalar(select(User).where(User.email == user["email"].lower()))
    else:
        profile = await db.scalar(select(User).where(User.username == user["username"]))
    return (profile.full_name or "").strip() if profile and (profile.full_name or "").strip() else str(
        user.get("name") or user["username"]
    )
