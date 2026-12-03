from datetime import datetime, timezone
from typing import Literal

from botocore.exceptions import BotoCoreError, ClientError
from fastapi import APIRouter, Depends, HTTPException, Path, Query, Response
from fastapi.responses import StreamingResponse
from pydantic import BaseModel
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.background import BackgroundTask
from starlette.concurrency import run_in_threadpool

from app.core.auth import require_auth
from app.core.config import settings
from app.core.database import get_db
from app.models.fournos_job import FournosJob
from app.models.rhaiis_report import RhaiisReport
from app.services import rhaiis_reports as catalog

router = APIRouter(dependencies=[Depends(require_auth)])
NO_STORE = {"Cache-Control": "private, no-store"}
QUEUED = {"Pending", "Resolving", "Admitted", "Queued", "Scheduled"}
TERMINAL = {"Succeeded", "Failed", "Stopped", "Cancelled", "Canceled"}
ReportStatus = Literal["ready", "queued", "generating", "no-report"]
FILTER_FIELDS = ("model", "candidate", "baseline", "cluster", "accelerator")


class ReportEntry(BaseModel):
    id: str
    status: ReportStatus
    job: str
    has_job: bool
    model: str = ""
    candidate: str = ""
    baseline: str = ""
    cluster: str = ""
    accelerator: str = ""
    filename: str = ""
    timestamp: datetime
    timestamp_kind: Literal["generated", "uploaded", "requested"]


class ReportList(BaseModel):
    reports: list[ReportEntry]
    total: int
    facets: dict[str, list[str]]
    last_synced: datetime | None
    sync_delayed: bool


def _bucket() -> str:
    if not settings.RHAIIS_REPORTS_S3_BUCKET:
        raise HTTPException(503, "The RHAIIS report catalog is not configured.")
    return settings.RHAIIS_REPORTS_S3_BUCKET


def _published(record: RhaiisReport, job: str | None, cluster: str | None) -> ReportEntry:
    return ReportEntry(
        id=record.id, status="ready", job=record.job, has_job=bool(job),
        model=record.model, candidate=record.candidate, baseline=record.baseline,
        cluster=cluster or "", accelerator=record.accelerator,
        filename=record.object_key.rsplit("/", 1)[-1],
        timestamp=catalog.utc(record.generated_at or record.uploaded_at),
        timestamp_kind="generated" if record.generated_at else "uploaded",
    )


def _published_query(bucket: str):
    return (
        select(RhaiisReport, FournosJob.name, FournosJob.cluster)
        .outerjoin(FournosJob, (FournosJob.name == RhaiisReport.job) & (FournosJob.project == "rhaiis"))
        .where(RhaiisReport.bucket == bucket)
    )


@router.get("", response_model=ReportList)
async def list_reports(
    response: Response,
    db: AsyncSession = Depends(get_db),
    bucket: str = Depends(_bucket),
    q: str = Query("", max_length=512),
    model: str = Query("", max_length=512),
    candidate: str = Query("", max_length=512),
    baseline: str = Query("", max_length=512),
    cluster: str = Query("", max_length=255),
    accelerator: str = Query("", max_length=512),
    status: ReportStatus | None = None,
    start: datetime | None = None,
    end: datetime | None = None,
    sort: Literal["newest", "oldest"] = "newest",
    page: int = Query(1, ge=1, le=100_000),
    per_page: int = Query(25, ge=1, le=100),
):
    start = catalog.utc(start) if start else None
    end = catalog.utc(end) if end else None
    if start and end and start >= end:
        raise HTTPException(422, "The end of the report date range must be after the start.")

    response.headers.update(NO_STORE)
    reports = [_published(*row) for row in await db.execute(_published_query(bucket))]
    published_jobs = {row.job for row in reports if row.job}
    jobs = await db.execute(
        select(
            FournosJob.name, FournosJob.cluster, FournosJob.status,
            FournosJob.created_at, FournosJob.completed_at, FournosJob.config_overrides,
        ).where(
            FournosJob.project == "rhaiis",
            FournosJob.is_lock.is_not(True),
            FournosJob.trigger_type.is_distinct_from("recurring-parent"),
            func.lower(FournosJob.config_overrides["rhaiis.agent_analysis.enabled"].as_string())
            .in_(("true", "1")),
        )
    )
    for job, job_cluster, phase, requested_at, completed_at, overrides in jobs:
        if job in published_jobs:
            continue
        settings_by_job = overrides or {}
        synchronized_after_completion = (
            completed_at and catalog.last_sync and catalog.last_sync >= catalog.utc(completed_at)
        )
        job_status: ReportStatus = "generating"
        if phase in QUEUED:
            job_status = "queued"
        elif phase in TERMINAL and synchronized_after_completion:
            job_status = "no-report"
        reports.append(ReportEntry(
            id=f"job:{job}", status=job_status, job=job, has_job=True,
            model=str(settings_by_job.get("tests.rhaiis.model_key") or ""),
            candidate=str(settings_by_job.get("tests.rhaiis.version") or ""),
            baseline=str(settings_by_job.get("tests.rhaiis.compare_version") or ""),
            cluster=job_cluster or "",
            accelerator=str(settings_by_job.get("rhaiis.accelerator") or ""),
            timestamp=catalog.utc(requested_at or completed_at or datetime.min.replace(tzinfo=timezone.utc)),
            timestamp_kind="requested",
        ))

    facets = {
        field: sorted({getattr(row, field) for row in reports if getattr(row, field)}, key=str.casefold)
        for field in FILTER_FIELDS
    }
    selected = {"model": model, "candidate": candidate, "baseline": baseline, "cluster": cluster, "accelerator": accelerator}
    terms = q.casefold().split()
    filtered = []
    for row in reports:
        if status and row.status != status:
            continue
        if (start and row.timestamp < start) or (end and row.timestamp >= end):
            continue
        if any(value and getattr(row, field) != value for field, value in selected.items()):
            continue
        searchable = " ".join(
            [row.job, row.filename, *(getattr(row, field) for field in FILTER_FIELDS)]
        ).casefold()
        if all(term in searchable for term in terms):
            filtered.append(row)
    filtered.sort(key=lambda row: (row.timestamp, row.id), reverse=sort == "newest")
    offset = (page - 1) * per_page
    return ReportList(
        reports=filtered[offset:offset + per_page], total=len(filtered), facets=facets,
        last_synced=catalog.last_sync, sync_delayed=catalog.sync_delayed,
    )


@router.get("/{report_id}", response_model=ReportEntry)
async def get_report(
    response: Response,
    report_id: str = Path(..., pattern=r"^[0-9a-f]{64}$"),
    db: AsyncSession = Depends(get_db),
    bucket: str = Depends(_bucket),
):
    result = await db.execute(_published_query(bucket).where(RhaiisReport.id == report_id))
    entry = result.one_or_none()
    if entry is None:
        raise HTTPException(404, "Report not found.")
    response.headers.update(NO_STORE)
    return _published(*entry)


@router.get("/{report_id}/html")
async def get_report_html(
    report_id: str = Path(..., pattern=r"^[0-9a-f]{64}$"),
    db: AsyncSession = Depends(get_db),
    bucket: str = Depends(_bucket),
):
    key = await db.scalar(select(RhaiisReport.object_key).where(
        RhaiisReport.id == report_id, RhaiisReport.bucket == bucket,
    ))
    if not key or not key.startswith(catalog.PREFIX) or not key.lower().endswith(".html"):
        raise HTTPException(404, "Report not found.")

    def get_body():
        client = catalog.s3_client(settings.RHAIIS_REPORTS_S3_REGION)
        return client.get_object(Bucket=bucket, Key=key)["Body"]

    try:
        body = await run_in_threadpool(get_body)
    except ClientError as exc:
        if exc.response["Error"]["Code"] in catalog.MISSING_OBJECT_CODES:
            raise HTTPException(404, "The report is no longer available in S3.") from exc
        raise HTTPException(503, "Report storage is temporarily unavailable.") from exc
    except BotoCoreError as exc:
        raise HTTPException(503, "Report storage is temporarily unavailable.") from exc

    return StreamingResponse(
        body.iter_chunks(chunk_size=64 * 1024),
        media_type="text/html",
        background=BackgroundTask(body.close),
        headers={
            **NO_STORE,
            "Content-Security-Policy": (
                "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; "
                "base-uri 'none'; form-action 'none'; frame-ancestors 'self'"
            ),
            "Referrer-Policy": "no-referrer",
            "X-Content-Type-Options": "nosniff",
        },
    )
