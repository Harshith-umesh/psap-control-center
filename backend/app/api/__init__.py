from fastapi import APIRouter
from app.api import account_connections

from app.api import clusters, reservations, health, auth, hearth, settings, billing, cost_explorer, fournos, rhaiis_reports

api_router = APIRouter()

api_router.include_router(health.router, tags=["health"])
api_router.include_router(auth.router, prefix="/auth", tags=["auth"])
api_router.include_router(account_connections.router, prefix="/auth/connections", tags=["account connections"])
api_router.include_router(clusters.router, prefix="/clusters", tags=["clusters"])
api_router.include_router(reservations.router, prefix="/reservations", tags=["reservations"])
api_router.include_router(hearth.router, prefix="/hearth", tags=["hearth"])
api_router.include_router(settings.router, prefix="/settings", tags=["settings"])
api_router.include_router(billing.router, prefix="/billing", tags=["billing"])
api_router.include_router(cost_explorer.router, prefix="/cost-explorer", tags=["cost-explorer"])
api_router.include_router(fournos.router, tags=["fournos"])
api_router.include_router(rhaiis_reports.router, prefix="/rhaiis/reports", tags=["rhaiis reports"])
