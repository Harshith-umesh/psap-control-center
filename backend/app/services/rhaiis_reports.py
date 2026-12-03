"""Index the private S3 prefix used by Forge's RHAIIS report publisher."""

import asyncio
import base64
import hashlib
import json
import logging
import re
from datetime import datetime, timezone
from functools import lru_cache
from html.parser import HTMLParser

import boto3
from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError
from sqlalchemy import delete, func, select, tuple_
from sqlalchemy.dialects.postgresql import insert as postgres_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert

from app.core.config import settings
from app.core.database import AsyncSessionLocal
from app.models.fournos_job import FournosJob
from app.models.rhaiis_report import RhaiisReport

PREFIX = "reports/rhaiis/"
METADATA_KEY = "rhaiis-report-v1"
HEADER_BYTES = 128 * 1024
MISSING_OBJECT_CODES = {"NoSuchKey", "404", "NotFound"}
TERMINAL_JOB_STATUSES = ("Succeeded", "Failed", "Stopped", "Cancelled", "Canceled")
logger = logging.getLogger(__name__)
last_sync: datetime | None = None
scanned_terminal_jobs: set[str] = set()
sync_delayed = False


def analysis_jobs(*columns):
    return select(*columns).where(
        FournosJob.project == "rhaiis",
        FournosJob.is_lock.is_not(True),
        FournosJob.trigger_type.is_distinct_from("recurring-parent"),
        func.lower(FournosJob.config_overrides["rhaiis.agent_analysis.enabled"].as_string())
        .in_(("true", "1")),
    )


def utc(value: datetime) -> datetime:
    return value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value.astimezone(timezone.utc)


@lru_cache(maxsize=1)
def s3_client(region: str):
    return boto3.client("s3", region_name=region, config=Config(
        connect_timeout=5, read_timeout=20, retries={"max_attempts": 2},
    ))


class LegacyHeader(HTMLParser):
    """Read the Forge metadata header without interpreting report content."""

    def __init__(self):
        super().__init__()
        self.in_header = False
        self.field: list[str] | None = None
        self.values: dict[str, str] = {}

    def handle_starttag(self, tag, attrs):
        if tag == "div" and "meta" in (dict(attrs).get("class") or "").split():
            self.in_header = True
        elif self.in_header and tag == "span":
            self.field = []

    def handle_data(self, data):
        if self.field is not None:
            self.field.append(data)

    def handle_endtag(self, tag):
        if tag == "span" and self.field is not None:
            label, _, value = "".join(self.field).partition(":")
            self.values[label.strip().lower()] = value.strip()
            self.field = None
        elif tag == "div":
            self.in_header = False
            self.field = None


def _timestamp(raw: object) -> datetime | None:
    if not isinstance(raw, str):
        return None
    try:
        return utc(datetime.fromisoformat(raw.replace(" UTC", "+00:00").replace("Z", "+00:00")))
    except ValueError:
        return None


def _metadata(client, bucket: str, key: str) -> dict:
    head = client.head_object(Bucket=bucket, Key=key)
    encoded = head.get("Metadata", {}).get(METADATA_KEY)
    if encoded:
        try:
            decoded = json.loads(base64.urlsafe_b64decode(encoded))
            if isinstance(decoded, dict):
                return decoded
        except (ValueError, TypeError):
            pass

    # A bounded range covers the Forge header and avoids downloading a full
    # report for indexing. Reports without a recognizable header remain openable.
    response = client.get_object(Bucket=bucket, Key=key, Range=f"bytes=0-{HEADER_BYTES - 1}")
    with response["Body"] as body:
        header = LegacyHeader()
        header.feed(body.read(HEADER_BYTES).decode("utf-8", errors="replace"))
    versions = re.split(r"\s+vs\.?\s+", header.values.get("versions", ""), maxsplit=1)
    return {
        "job": header.values.get("job"),
        "model": header.values.get("model"),
        "candidate": versions[0] if len(versions) == 2 else None,
        "baseline": versions[1] if len(versions) == 2 else None,
        "generated_at": header.values.get("generated"),
    }


def _text(data: dict, field: str, max_length: int = 512) -> str:
    value = data.get(field)
    return value.strip()[:max_length] if isinstance(value, str) else ""


def _scan(bucket: str, region: str, indexed: dict) -> tuple[list[dict], set[str], bool]:
    client = s3_client(region)
    changed = []
    seen = set()
    complete = True
    paginator = client.get_paginator("list_objects_v2")
    for page in paginator.paginate(Bucket=bucket, Prefix=PREFIX):
        for obj in page.get("Contents", []):
            key = obj["Key"]
            if not key.startswith(PREFIX) or not key.lower().endswith(".html") or not obj["Size"]:
                continue
            seen.add(key)
            etag, uploaded_at = obj["ETag"], utc(obj["LastModified"])
            if indexed.get(key) == (etag, uploaded_at):
                continue
            try:
                metadata = _metadata(client, bucket, key)
            except ClientError as exc:
                code = exc.response["Error"]["Code"]
                if code not in MISSING_OBJECT_CODES:
                    logger.warning("Could not index S3 report %s (%s)", key, code)
                    complete = False
                continue
            except BotoCoreError as exc:
                logger.warning("Could not index S3 report %s (%s)", key, type(exc).__name__)
                complete = False
                continue
            filename = key.rsplit("/", 1)[-1]
            job_hint = filename.removesuffix("_analysis.html") if filename.endswith("_analysis.html") else ""
            changed.append({
                "id": hashlib.sha256(key.encode()).hexdigest(),
                "bucket": bucket,
                "object_key": key,
                "etag": etag,
                "uploaded_at": uploaded_at,
                "generated_at": _timestamp(metadata.get("generated_at")),
                "job": _text(metadata, "job", 255) or job_hint[:255],
                "model": _text(metadata, "model"),
                "candidate": _text(metadata, "candidate"),
                "baseline": _text(metadata, "baseline"),
                "accelerator": _text(metadata, "accelerator"),
            })
    return changed, seen, complete


async def sync_reports(bucket: str, region: str) -> bool:
    global last_sync, scanned_terminal_jobs
    started = datetime.now(timezone.utc)
    async with AsyncSessionLocal() as db:
        # If the job has no completion timestamp, only a scan that starts
        # after we observe it in a terminal state can confirm it has no report.
        terminal_jobs = set(await db.scalars(analysis_jobs(FournosJob.id).where(
            FournosJob.status.in_(TERMINAL_JOB_STATUSES),
            FournosJob.completed_at.is_(None),
        )))
        existing = await db.execute(
            select(RhaiisReport.object_key, RhaiisReport.etag, RhaiisReport.uploaded_at)
            .where(RhaiisReport.bucket == bucket)
        )
        indexed = {key: (etag, utc(modified)) for key, etag, modified in existing}
    changed, seen, complete = await asyncio.to_thread(_scan, bucket, region, indexed)
    # Returning from _scan means every listing page succeeded, even if some
    # listed objects could not be read. Match the previous row version so
    # deletion cannot remove a report refreshed by another replica.
    missing = [(key, *indexed[key]) for key in indexed.keys() - seen]
    if changed or missing:
        async with AsyncSessionLocal() as db:
            insert = postgres_insert if db.get_bind().dialect.name == "postgresql" else sqlite_insert
            # Keep statement parameters bounded on SQLite and handle concurrent
            # Control Center replicas indexing the same upload.
            for offset in range(0, len(changed), 50):
                statement = insert(RhaiisReport).values(changed[offset:offset + 50])
                await db.execute(statement.on_conflict_do_update(
                    index_elements=["id", "bucket"],
                    set_={key: statement.excluded[key] for key in changed[0] if key not in {"id", "bucket"}},
                    where=RhaiisReport.uploaded_at <= statement.excluded.uploaded_at,
                ))
            for offset in range(0, len(missing), 50):
                await db.execute(delete(RhaiisReport).where(
                    RhaiisReport.bucket == bucket,
                    tuple_(RhaiisReport.object_key, RhaiisReport.etag, RhaiisReport.uploaded_at)
                    .in_(missing[offset:offset + 50]),
                ))
            await db.commit()
    if complete:
        last_sync = started
        scanned_terminal_jobs = terminal_jobs
    return complete


async def periodic_sync() -> None:
    global sync_delayed
    while True:
        try:
            complete = await sync_reports(settings.RHAIIS_REPORTS_S3_BUCKET, settings.RHAIIS_REPORTS_S3_REGION)
            sync_delayed = not complete
        except Exception:
            sync_delayed = True
            logger.warning("RHAIIS report index sync failed", exc_info=True)
        await asyncio.sleep(max(5, settings.RHAIIS_REPORTS_SYNC_SECONDS))
