from sqlalchemy import Column, DateTime, String, Text

from app.core.database import Base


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
