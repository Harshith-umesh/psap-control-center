from sqlalchemy import Boolean, JSON, Column, DateTime, ForeignKeyConstraint, Index, String, Text

from app.core.database import Base


class ReportCatalogState(Base):
    __tablename__ = "rhaiis_report_catalog_state"

    bucket = Column(String(255), primary_key=True)
    last_sync = Column(DateTime(timezone=True))
    terminal_jobs = Column(JSON, nullable=False, default=list)
    jobs_digest = Column(String(64))
    sync_delayed = Column(Boolean, nullable=False, default=False)


class RhaiisReport(Base):
    __tablename__ = "rhaiis_reports"

    id = Column(String(64), primary_key=True)
    bucket = Column(String(255), primary_key=True)
    object_key = Column(Text, nullable=False)
    etag = Column(String(255), nullable=False)
    uploaded_at = Column(DateTime(timezone=True), nullable=False)
    generated_at = Column(DateTime(timezone=True))
    job = Column(String(255), nullable=False, index=True)
    model = Column(Text, nullable=False)
    candidate = Column(Text, nullable=False)
    baseline = Column(Text, nullable=False)
    accelerator = Column(Text, nullable=False)



class RhaiisReportNote(Base):
    __tablename__ = "rhaiis_report_notes"
    __table_args__ = (
        ForeignKeyConstraint(
            ["report_id", "bucket"], ["rhaiis_reports.id", "rhaiis_reports.bucket"],
            ondelete="CASCADE",
        ),
        Index("ix_rhaiis_report_notes_report", "bucket", "report_id", "created_at", "id"),
    )

    id = Column(String(36), primary_key=True)
    report_id = Column(String(64), nullable=False)
    bucket = Column(String(255), nullable=False)
    author_subject = Column(Text, nullable=False)
    author_name = Column(Text, nullable=False)
    body = Column(Text, nullable=False)
    section = Column(String(160), nullable=False, default="")
    created_at = Column(DateTime(timezone=True), nullable=False)
    updated_at = Column(DateTime(timezone=True))
