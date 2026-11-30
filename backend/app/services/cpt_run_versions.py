"""Coordinate CPT version corrections across the watcher, archive importer and editor."""

from collections import defaultdict

from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.fournos_job import FournosCptRunJobArchive, FournosCptRunVersion, FournosJob
from app.services.cpt_run_views import LOCAL_VERSION_OVERRIDE_KEY


async def lock_versions(session: AsyncSession, run_ids: set[str]) -> dict[str, FournosCptRunVersion]:
    """Acquire run locks in a stable order before locking individual children."""
    if not run_ids:
        return {}
    insert = pg_insert if session.get_bind().dialect.name == "postgresql" else sqlite_insert
    await session.execute(
        insert(FournosCptRunVersion)
        .values([{"run_id": key} for key in sorted(run_ids)])
        .on_conflict_do_nothing(index_elements=[FournosCptRunVersion.run_id])
    )
    rows = await session.scalars(
        select(FournosCptRunVersion)
        .where(FournosCptRunVersion.run_id.in_(run_ids))
        .order_by(FournosCptRunVersion.run_id)
        .with_for_update()
    )
    return {row.run_id: row for row in rows}


async def initialize_archive_versions(
    session: AsyncSession, states: dict[str, FournosCptRunVersion], source_labels: dict[str, str]
) -> set[str]:
    """On first contact, preserve divergent legacy labels whose origin is unknown."""
    first_seen = [
        key for key, state in states.items()
        if state.source_label is None and state.local_label is None
    ]
    if not first_seen:
        return set()
    labels = defaultdict(set)
    marked = defaultdict(set)
    for run_id, metadata in (
        (FournosJob.cpt_run_id, FournosJob.cpt_run_metadata),
        (FournosCptRunJobArchive.run_id, FournosCptRunJobArchive.cpt_run_metadata),
    ):
        for key, data in await session.execute(select(run_id, metadata).where(run_id.in_(first_seen))):
            label = (data or {}).get("version_label")
            if isinstance(label, str) and label:
                labels[key].add(label)
                if data.get(LOCAL_VERSION_OVERRIDE_KEY):
                    marked[key].add(label)
    ambiguous = set()
    for key in first_seen:
        candidates = marked[key] or (labels[key] - {source_labels[key]})
        if len(candidates) > 1:
            ambiguous.add(key)
        elif candidates:
            states[key].local_label = next(iter(candidates))
    return ambiguous
