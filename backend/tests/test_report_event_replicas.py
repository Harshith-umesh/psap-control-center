"""Exercise PostgreSQL commit notifications, scanner leadership and failover."""
import asyncio
import os
from uuid import uuid4

import pytest
from sqlalchemy import text
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.services.report_events import ReportEvents, notify_on_commit


@pytest.mark.asyncio
@pytest.mark.skipif(not os.getenv("REPORT_EVENTS_TEST_DATABASE_URL"), reason="requires PostgreSQL")
async def test_two_replicas_share_a_scanner_and_committed_events():
    url = os.environ["REPORT_EVENTS_TEST_DATABASE_URL"]
    bucket = f"report-events-{uuid4()}"
    engine = create_async_engine(url)
    sessions = async_sessionmaker(engine)
    first, second = ReportEvents(), ReportEvents()
    tasks = []
    scans = asyncio.Queue()

    async def scan(replica, discover):
        scans.put_nowait((replica, discover))

    async def next_scan():
        return await asyncio.wait_for(scans.get(), 8)

    try:
        tasks.append(asyncio.create_task(first.run(bucket, lambda **kw: scan("first", **kw), url)))
        assert await next_scan() == ("first", True)
        with second.subscribe() as connected:
            tasks.append(asyncio.create_task(second.run(bucket, lambda **kw: scan("second", **kw), url)))
            await asyncio.wait_for(connected.wait(), 5)

        with first.subscribe() as a, second.subscribe() as b:
            async with sessions() as db:
                await notify_on_commit(db, bucket, "changed")
                await db.rollback()
                await notify_on_commit(db, bucket, "changed")
                await db.execute(text("SELECT 1"))
                await asyncio.sleep(0.1)
                assert not a.is_set() and not b.is_set()
                await db.commit()
            await asyncio.wait_for(asyncio.gather(a.wait(), b.wait()), 5)

        async with sessions.begin() as db:
            await notify_on_commit(db, bucket, "jobs")
        assert await next_scan() == ("first", False)
        async with sessions.begin() as db:
            await notify_on_commit(db, bucket, "scan")
        assert await next_scan() == ("first", True)
        tasks[0].cancel()
        await asyncio.gather(tasks[0], return_exceptions=True)
        assert await next_scan() == ("second", True)
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        await engine.dispose()
