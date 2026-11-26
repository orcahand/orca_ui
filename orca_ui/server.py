"""FastAPI app factory: wires the hand service, stream hub, telemetry, and
API routers together. Hardware I/O lives on threads; asyncio only broadcasts."""

from __future__ import annotations

import asyncio
import contextlib
import logging
import os

from fastapi import FastAPI
from fastapi.responses import FileResponse, JSONResponse

from orca_ui.settings import UiSettings
from orca_ui.streaming import topics as T
from orca_ui.streaming.hub import StreamHub

logger = logging.getLogger(__name__)
WEBUI_DIR = os.path.join(os.path.dirname(__file__), "webui")


def create_app(settings: UiSettings) -> FastAPI:
    from orca_ui.api.assembly import build_router as build_assembly_router
    from orca_ui.api.assets import build_router as build_assets_router
    from orca_ui.api.assets import mount_assets
    from orca_ui.api.rest import build_router as build_rest_router
    from orca_ui.api.visual_calibration import build_router as build_visual_calibration_router
    from orca_ui.api.ws import build_ws_router
    from orca_ui.hand.service import HandService
    from orca_ui.hand.telemetry import TelemetryService

    from orca_ui.hand.operations import build_operation_manager

    from orca_ui import research
    research.configure(settings.research_ui)
    hub = StreamHub()
    service = HandService(
        settings,
        publish_status=lambda snapshot: hub.publish(T.STATUS, snapshot),
        publish_error=lambda message: hub.publish(T.ERROR, {"message": message}),
        publish_topic=hub.publish,
    )
    operations = build_operation_manager(service, settings, hub.publish)
    service.attach_operation_manager(operations)
    teleop = None
    if settings.teleop_enabled:
        from orca_ui.hand.teleop import build_teleop_manager
        teleop = build_teleop_manager(service, settings, hub.publish)
        service.attach_teleop_manager(teleop)
    telemetry = TelemetryService(service, hub, settings)
    service.attach_telemetry(telemetry)

    @contextlib.asynccontextmanager
    async def lifespan(app: FastAPI):
        service.start()
        telemetry.start()
        visual.start_rig_watcher()
        broadcaster = asyncio.create_task(hub.broadcaster())
        try:
            yield
        finally:
            broadcaster.cancel()
            # Teleop first: no targets may race into a dying stack.
            if teleop is not None:
                teleop.shutdown()
            visual.stop_rig_chain("the console shut down")
            visual.stop_hand_run("the console shut down")
            # Their steps end at their next look; a save under way completes, none starts after the stop.
            if not visual.join_chains(timeout=15.0):
                logger.warning("a one button was still running 15 s after the shutdown's stop")
            operations.shutdown()
            telemetry.stop()
            service.stop()
            visual.stop_rig_watcher()
            visual.release_turntable(close=True)
            visual.close_cameras()

    app = FastAPI(title="ORCA Hand Console", version="0.2.0", lifespan=lifespan)
    app.state.settings = settings
    app.state.service = service
    app.state.hub = hub
    app.state.operations = operations
    app.state.teleop = teleop

    app.include_router(build_rest_router(service))
    app.include_router(build_assets_router(service))
    app.include_router(build_assembly_router())
    visual = build_visual_calibration_router(mock=settings.mock)
    app.include_router(visual)
    app.state.visual = visual
    # E-STOP also ends the rig's one button and kills the rig's hand run (first: neither may send
    # another command) and drops the visual-calibration turntable's torque.
    hand_estop = service.estop

    def estop() -> dict:
        # Latched first: a plate move in flight, or one a run started from a terminal posts after, is
        # refused (or ends within a tick) until a start or a manual move on the page clears it.
        visual.latch_estop()
        rig_stopped = visual.stop_rig_chain("e-stop")
        run_stopped = visual.stop_hand_run("e-stop", release=False)
        report = hand_estop()
        report["hand_run_stopped"] = run_stopped
        report["rig_chain_stopped"] = rig_stopped
        report["turntable_released"] = visual.release_turntable()
        return report
    service.estop = estop
    visual.attach_service(service, f"http://127.0.0.1:{settings.port}")
    service.hand_run_active = visual.hand_run_active
    service.board_write_guard = visual.board_write_guard

    def hand_ports() -> set[str]:
        """The hand's ports and pinned board: never probed or opened as the rig."""
        status = service.supervisor.status()
        return {p for p in (*status.ports.values(), status.board_pinned) if p}
    visual.attach_hand(hand_ports, service.hand_motion_blocker)

    from orca_ui.hand.study_map import STUDY_MAP
    # The study maps are kept per hand under orca_core's hand id (its folder in <ORCA_HOME>/hands).
    STUDY_MAP.hand_source = lambda: service.supervisor.hand_id
    from orca_ui.hand import overlays
    overlays.config_source = lambda: getattr(service.supervisor.config, "config_path", None)
    service.plate_motion_guard = visual.plate_motion_guard
    app.include_router(build_ws_router(service, hub))
    if teleop is not None:
        from orca_ui.api.teleop_ws import build_teleop_ws_router
        app.include_router(build_teleop_ws_router(teleop))
    # Order matters: /assets/hand (bundle) must register before the frontend's
    # /assets mount so the more specific prefix wins.
    mount_assets(app)
    _mount_webui(app)
    return app


def _mount_webui(app: FastAPI) -> None:
    """Serve the built frontend, or a clear hint when it hasn't been built."""
    index_html = os.path.join(WEBUI_DIR, "index.html")

    if not os.path.isfile(index_html):
        @app.get("/")
        def webui_missing():
            return JSONResponse({
                "error": "frontend not built",
                "hint": "run `npm run build` in frontend/ (or `npm run dev` "
                        "there for a live dev server proxying to this backend)",
            }, status_code=503)
        return

    from fastapi.staticfiles import StaticFiles
    assets_dir = os.path.join(WEBUI_DIR, "assets")
    if os.path.isdir(assets_dir):
        app.mount("/assets", StaticFiles(directory=assets_dir), name="webui-assets")

    # index.html names the content-hashed bundle, so it must be revalidated on
    # every load or a rebuild goes unnoticed: without an explicit Cache-Control
    # browsers fall back to heuristic caching and a soft reload keeps running
    # the old JS. The ETag keeps the common case a 304.
    no_cache = {"Cache-Control": "no-cache"}

    # SPA fallback: any non-API path serves index.html so client-side routes work.
    @app.get("/{path:path}")
    def spa(path: str):
        candidate = os.path.realpath(os.path.join(WEBUI_DIR, path))
        if path and candidate.startswith(os.path.realpath(WEBUI_DIR) + os.sep) \
                and os.path.isfile(candidate):
            return FileResponse(candidate, headers=no_cache)
        return FileResponse(index_html, headers=no_cache)
