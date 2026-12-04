import asyncio
from datetime import datetime, timezone
from typing import Annotated, Literal
from uuid import UUID, uuid4

from botocore.exceptions import BotoCoreError, ClientError
from fastapi import APIRouter, Depends, HTTPException, Path, Query, Request, Response
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, StringConstraints
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.background import BackgroundTask
from starlette.concurrency import run_in_threadpool

from app.core.auth import get_current_user, require_auth
from app.core.config import settings
from app.core.database import AsyncSessionLocal, get_db
from app.models.fournos_job import FournosJob
from app.models.rhaiis_report import ReportCatalogState, RhaiisReport, RhaiisReportNote
from app.services import project_ui_schema
from app.services import rhaiis_reports as catalog
from app.services.report_events import events

router = APIRouter(dependencies=[Depends(require_auth)])
NO_STORE = {"Cache-Control": "private, no-store"}
ReportStatus = Literal["ready", "queued", "generating", "no-report"]
FILTER_FIELDS = ("model", "candidate", "baseline", "cluster", "accelerator")
MODEL_KEY = "tests.rhaiis.model_key"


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


def _model_text(value: object) -> str:
    return value.strip() if isinstance(value, str) else ""


async def _job_model_catalog() -> tuple[dict[str, str], dict[str, str]]:
    schema = await project_ui_schema.get_schema("rhaiis")
    presets: dict[str, str] = {}
    model_ids: dict[str, str] = {}
    if schema:
        for mode in schema.modes:
            for section in mode.sections:
                for field in section.fields:
                    if field.maps_to != MODEL_KEY:
                        continue
                    for option in field.options:
                        key = _model_text(option.overrides.get(MODEL_KEY))
                        if not key:
                            continue
                        presets[option.value] = key
                        model_id = _model_text(option.extra.get("hf_model_id"))
                        if model_id:
                            model_ids[key] = model_id
    return presets, model_ids


def _job_model(
    overrides: dict,
    args: list | None,
    stored_preset: str | None,
    cpt_preset: str | None,
    cluster: str | None,
    presets: dict[str, str],
    model_ids: dict[str, str],
) -> str:
    key = _model_text(overrides.get(MODEL_KEY))
    if not key:
        # Forge applies named presets in argument order. Archived jobs may
        # retain the same arguments only as a space-separated preset string.
        args = args if isinstance(args, list) and args else (stored_preset or "").split()
        key = next(
            (presets[arg] for arg in reversed(args) if isinstance(arg, str) and arg in presets),
            "",
        )
        if not key and cpt_preset:
            key = presets.get(cpt_preset, cpt_preset)
        if (
            not key and len(args) == 4
            and args[0] in ("amd", "nvidia")
            and args[1] in ("vllm", "sglang", "trtllm")
            and args[2] == cluster
        ):
            # Older RHAIIS forms and CPT use this four-argument layout.
            # Preserve the saved model preset if it left the Forge catalog.
            key = _model_text(args[3])
            if key.startswith("-") or "=" in key:
                key = ""
    if key == "custom":
        return _model_text(overrides.get("models.custom.hf_model_id")) or _model_text(
            overrides.get("models.custom.name")
        )
    if not key:
        return ""
    return _model_text(overrides.get(f"models.{key}.hf_model_id")) or model_ids.get(key, key)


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
    include_no_report: bool = True,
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
    state = await db.get(ReportCatalogState, bucket)
    last_sync = catalog.utc(state.last_sync) if state and state.last_sync else None
    confirmed_jobs = set(state.terminal_jobs) if state else set()
    reports = [_published(*row) for row in await db.execute(_published_query(bucket))]
    published_jobs = {row.job for row in reports if row.job}
    forge = FournosJob.fjob_spec["executionEngine"]["forge"]
    jobs = (await db.execute(
        catalog.analysis_jobs(
            FournosJob.id, FournosJob.name, FournosJob.cluster, FournosJob.status,
            FournosJob.created_at, FournosJob.completed_at, FournosJob.config_overrides,
            FournosJob.preset, forge["args"], forge["configOverrides"],
            FournosJob.cpt_run_metadata["model_preset"].as_string(),
        )
    )).all()
    unpublished_jobs = [row for row in jobs if row.name not in published_jobs]
    presets, model_ids = await _job_model_catalog() if unpublished_jobs else ({}, {})
    for (
        job_id, job, job_cluster, phase, requested_at, completed_at, overrides,
        stored_preset, args, forge_overrides, cpt_preset,
    ) in unpublished_jobs:
        settings_by_job = {**(forge_overrides or {}), **(overrides or {})}
        job_status = catalog.report_status(phase, job_id, completed_at, last_sync, confirmed_jobs)
        if job_status == "no-report" and not include_no_report:
            continue
        reports.append(ReportEntry(
            id=f"job:{job}", status=job_status, job=job, has_job=True,
            model=_job_model(
                settings_by_job, args, stored_preset, cpt_preset, job_cluster, presets, model_ids,
            ),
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
        last_synced=last_sync,
        sync_delayed=bool(state and state.sync_delayed),
    )


@router.get("/events", dependencies=[Depends(_bucket)])
async def report_events(request: Request):
    async def stream():
        with events.subscribe() as pending:
            # Subscribe before the first invalidation so a reconnect or an update
            # racing the initial catalog request is recovered by a fresh read.
            pending.set()
            while get_current_user(request):
                try:
                    await asyncio.wait_for(pending.wait(), 15)
                except asyncio.TimeoutError:
                    yield ": heartbeat\n\n"
                    continue
                pending.clear()
                # Check the cookie and current account before sending an update.
                # Use a short-lived session, never a connection per idle browser.
                try:
                    async with AsyncSessionLocal() as db:
                        await require_auth(request, db)
                except HTTPException:
                    return
                yield "event: catalog\ndata: changed\n\n"

    return StreamingResponse(stream(), media_type="text/event-stream",
                             headers={**NO_STORE, "X-Accel-Buffering": "no"})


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


PublishedReportId = Annotated[str, Path(pattern=r"^[0-9a-f]{64}$")]
_NOTES_PAGE_SIZE = 25


class ReportNoteInput(BaseModel):
    body: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=2000)]
    section: Annotated[str, StringConstraints(strip_whitespace=True, max_length=160)] = ""


class ReportNoteEntry(ReportNoteInput):
    id: str
    author: str
    created_at: datetime
    updated_at: datetime | None
    can_edit: bool
    can_delete: bool


class ReportNoteList(BaseModel):
    notes: list[ReportNoteEntry]
    focused_note: ReportNoteEntry | None
    has_more: bool


def _note_query(report_id: str, bucket: str):
    return select(RhaiisReportNote).where(
        RhaiisReportNote.report_id == report_id, RhaiisReportNote.bucket == bucket,
    )


def _note_entry(note: RhaiisReportNote, user: dict) -> ReportNoteEntry:
    owns_note = note.author_subject == user["subject"]
    return ReportNoteEntry(
        id=note.id, body=note.body, section=note.section, author=note.author_name,
        created_at=catalog.utc(note.created_at),
        updated_at=catalog.utc(note.updated_at) if note.updated_at else None,
        can_edit=owns_note, can_delete=owns_note or user["role"] == "admin",
    )


async def _require_report(db: AsyncSession, report_id: str, bucket: str) -> None:
    if await db.scalar(select(RhaiisReport.id).where(
        RhaiisReport.id == report_id, RhaiisReport.bucket == bucket,
    )) is None:
        raise HTTPException(404, "Report not found.")


async def _note_for_update(
    db: AsyncSession, report_id: str, bucket: str, note_id: UUID,
) -> RhaiisReportNote:
    note = await db.scalar(
        _note_query(report_id, bucket).where(RhaiisReportNote.id == str(note_id)).with_for_update()
    )
    if note is None:
        raise HTTPException(404, "Note not found.")
    return note


@router.get("/{report_id}/notes", response_model=ReportNoteList)
async def list_report_notes(
    response: Response,
    report_id: PublishedReportId,
    page: int = Query(1, ge=1, le=100_000),
    focus: UUID | None = None,
    db: AsyncSession = Depends(get_db),
    bucket: str = Depends(_bucket),
    user: dict = Depends(require_auth),
):
    await _require_report(db, report_id, bucket)
    query = _note_query(report_id, bucket)
    rows = (await db.scalars(
        query.order_by(RhaiisReportNote.created_at.desc(), RhaiisReportNote.id.desc())
        .offset((page - 1) * _NOTES_PAGE_SIZE)
        .limit(_NOTES_PAGE_SIZE + 1)
    )).all()
    notes = [_note_entry(row, user) for row in rows[:_NOTES_PAGE_SIZE]]
    focused_note = None
    if focus:
        focus_id = str(focus)
        focused_note = next((note for note in notes if note.id == focus_id), None)
        if focused_note is None:
            row = await db.scalar(query.where(RhaiisReportNote.id == focus_id))
            focused_note = _note_entry(row, user) if row else None
    response.headers.update(NO_STORE)
    return ReportNoteList(
        notes=notes, focused_note=focused_note, has_more=len(rows) > _NOTES_PAGE_SIZE,
    )


@router.post("/{report_id}/notes", response_model=ReportNoteEntry, status_code=201)
async def add_report_note(
    response: Response,
    report_id: PublishedReportId,
    payload: ReportNoteInput,
    db: AsyncSession = Depends(get_db),
    bucket: str = Depends(_bucket),
    user: dict = Depends(require_auth),
):
    await _require_report(db, report_id, bucket)
    note = RhaiisReportNote(
        id=str(uuid4()), report_id=report_id, bucket=bucket,
        author_subject=user["subject"], author_name=user.get("name") or user["username"],
        created_at=datetime.now(timezone.utc), **payload.model_dump(),
    )
    db.add(note)
    entry = _note_entry(note, user)
    await db.commit()
    response.headers.update(NO_STORE)
    return entry


@router.patch("/{report_id}/notes/{note_id}", response_model=ReportNoteEntry)
async def edit_report_note(
    response: Response,
    report_id: PublishedReportId,
    note_id: UUID,
    payload: ReportNoteInput,
    db: AsyncSession = Depends(get_db),
    bucket: str = Depends(_bucket),
    user: dict = Depends(require_auth),
):
    note = await _note_for_update(db, report_id, bucket, note_id)
    if note.author_subject != user["subject"]:
        raise HTTPException(403, "Only the author can edit this note.")
    note.body, note.section = payload.body, payload.section
    note.updated_at = datetime.now(timezone.utc)
    entry = _note_entry(note, user)
    await db.commit()
    response.headers.update(NO_STORE)
    return entry


@router.delete("/{report_id}/notes/{note_id}", status_code=204)
async def delete_report_note(
    report_id: PublishedReportId,
    note_id: UUID,
    db: AsyncSession = Depends(get_db),
    bucket: str = Depends(_bucket),
    user: dict = Depends(require_auth),
):
    note = await _note_for_update(db, report_id, bucket, note_id)
    if note.author_subject != user["subject"] and user["role"] != "admin":
        raise HTTPException(403, "You do not have permission to remove this note.")
    await db.delete(note)
    await db.commit()
    return Response(status_code=204, headers=NO_STORE)
