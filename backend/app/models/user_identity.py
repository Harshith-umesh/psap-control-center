"""Stable SSO subjects mapped to their Control Center profile."""

from sqlalchemy import Column, ForeignKey, String

from app.core.database import Base


class UserIdentity(Base):
    __tablename__ = "user_identities"

    subject = Column(String(255), primary_key=True)
    user_id = Column(String(36), ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
