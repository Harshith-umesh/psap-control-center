"""One report scanner per PostgreSQL database/bucket and one listener per API process."""

import asyncio
import logging
from contextlib import contextmanager
from time import monotonic

import asyncpg
from sqlalchemy import event, text
from sqlalchemy.engine import make_url
from sqlalchemy.orm import Session

from app.core.config import settings

logger = logging.getLogger(__name__)
CHANNEL = "psap_rhaiis_reports"


class ReportEvents:
    def __init__(self):
        self.subscribers = set()
        self.loop = None
        self.wake = None
        self.scan_requested = False

    @contextmanager
    def subscribe(self):
        pending = asyncio.Event()
        self.subscribers.add(pending)
        try:
            yield pending
        finally:
            self.subscribers.discard(pending)

    def receive(self, action):
        if action == "changed":
            for pending in self.subscribers:
                pending.set()
        elif action in ("jobs", "scan") and self.wake is not None:
            self.scan_requested |= action == "scan"
            self.wake.set()

    async def _serve(self, bucket, scan, connection=None):
        leader = connection is None
        disconnected = asyncio.Event()
        wake = self.wake

        scan_task = None

        def lost(_conn):
            if scan_task is not None:
                scan_task.cancel()
            disconnected.set()
            wake.set()

        def message(_conn, _pid, _channel, payload):
            target, _, action = payload.partition(":")
            if target == bucket:
                self.receive(action)

        if connection:
            connection.add_termination_listener(lost)
            await connection.add_listener(CHANNEL, message)
            # Recover changes missed while this replica's listener was offline.
            self.receive("changed")
        next_scan = 0
        while not disconnected.is_set():
            wake.clear()
            if not leader:
                leader = await connection.fetchval(
                    "SELECT pg_try_advisory_lock(hashtextextended($1, 0))", CHANNEL + ":" + bucket
                )
            if leader:
                discover = self.scan_requested or monotonic() >= next_scan
                self.scan_requested = False
                try:
                    scan_task = asyncio.create_task(scan(discover=discover))
                    await scan_task
                except asyncio.CancelledError:
                    if disconnected.is_set():
                        return
                    raise
                except Exception:
                    logger.exception("Report catalog refresh failed")
                finally:
                    scan_task = None
                if discover:
                    next_scan = monotonic() + max(5, settings.RHAIIS_REPORTS_SYNC_SECONDS)
            try:
                await asyncio.wait_for(wake.wait(), max(0, next_scan - monotonic()) if leader else 5)
                # Coalesce bursts from a matrix submission or watcher relist.
                await asyncio.sleep(0.2)
            except asyncio.TimeoutError:
                pass

    async def run(self, bucket, scan, database_url):
        self.loop = asyncio.get_running_loop()
        self.wake = asyncio.Event()
        try:
            url = make_url(database_url)
            if url.get_backend_name() == "sqlite":
                await self._serve(bucket, scan)
                return
            dsn = url.set(drivername="postgresql").render_as_string(hide_password=False)
            while True:
                try:
                    conn = await asyncpg.connect(dsn, timeout=10)
                    try:
                        await self._serve(bucket, scan, conn)
                    finally:
                        await conn.close(timeout=5)
                except (OSError, asyncpg.PostgresError, asyncpg.InterfaceError, asyncio.TimeoutError):
                    logger.warning("Report listener disconnected, retrying")
                await asyncio.sleep(2)
        finally:
            self.loop = self.wake = None
            self.scan_requested = False


events = ReportEvents()


async def notify_on_commit(db, bucket: str, action: str):
    if db.get_bind().dialect.name == "postgresql":
        # PostgreSQL delivers NOTIFY only after commit, including writes from the watcher.
        await db.execute(text("SELECT pg_notify(:channel, :payload)"),
                         {"channel": CHANNEL, "payload": f"{bucket}:{action}"})
    elif events.loop is not None:
        # The SQLite developer stack has one process. Its watcher owns a separate thread.
        db.info.setdefault("report_events", set()).add(action)


@event.listens_for(Session, "after_commit")
def _local_commit(session):
    for action in session.info.pop("report_events", ()):
        if events.loop is not None:
            events.loop.call_soon_threadsafe(events.receive, action)


@event.listens_for(Session, "after_rollback")
def _local_rollback(session):
    session.info.pop("report_events", None)
