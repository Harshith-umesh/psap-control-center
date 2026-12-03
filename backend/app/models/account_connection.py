"""OAuth identities used for job attribution, never job authorization."""

from datetime import datetime, timezone

from sqlalchemy import Column, DateTime, String, UniqueConstraint

from app.core.database import Base


class AccountConnection(Base):
    __tablename__ = "account_connections"
    __table_args__ = (
        UniqueConstraint("provider", "workspace_id", "account_id", name="uq_connected_provider_account"),
    )

    subject = Column(String(255), primary_key=True)
    provider = Column(String(20), primary_key=True)
    account_id = Column(String(100), nullable=False)
    username = Column(String(100), nullable=False)
    account_name = Column(String(255), nullable=False, default="")
    workspace_id = Column(String(100), nullable=False, default="")
    user_name = Column(String(255), nullable=False)
    connected_at = Column(DateTime(timezone=True), nullable=False,
                          default=lambda: datetime.now(timezone.utc))
