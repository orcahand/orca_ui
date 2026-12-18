"""REST routes. Handlers are sync ``def`` so blocking hardware calls run in
FastAPI's threadpool, never on the event loop."""

from __future__ import annotations

import os

from fastapi import APIRouter, HTTPException

from orca_ui.api import schemas
from orca_ui import changelog as changelog_doc
from orca_ui.hand.hand_store import NoHandFolder
from orca_ui.hand.service import HandService, ServiceError
from orca_ui.hand.taxel_geometry import get_taxel_geometry


def build_router(service: HandService) -> APIRouter:
    router = APIRouter(prefix="/api")

    def guard(fn, *args, **kwargs):
        try:
            return fn(*args, **kwargs)
        except ServiceError as e:
            raise HTTPException(status_code=e.status_code, detail=str(e))
        except NoHandFolder as e:
            raise HTTPException(status_code=409, detail=str(e))

    # ----- status / info -----------------------------------------------------

    @router.get("/status")
    def status():
        return service.status()

    @router.get("/hand/info")
    def hand_info():
        return service.hand_info()

    @router.get("/stats")
    def stats():
        return service.stats()

    # ----- travel baselines (named ground truths for tensioning) -------------

    @router.get("/baselines")
    def baselines_state():
        from orca_ui.hand import baselines

        return baselines.state(service.supervisor.config)

    @router.get("/sweeps")
    def sweeps_state():
        from orca_ui.hand import sweeps
        from orca_ui.hand.operations import hand_ops
        from orca_ui.hand.operations.guided_tension import motor_family

        supported = hand_ops.tension_sweep_supported()
        if supported:
            from orca_ui.hand.operations.tension_sweep import sweep_defaults

        return {
            **sweeps.state(service.supervisor.config, motor_family(service)),
            "supported": supported,
            "motor_type": motor_family(service),
            "defaults": sweep_defaults(service) if supported else None,
        }

    @router.get("/sweeps/{name}")
    def sweep_dataset(name: str):
        from orca_ui.hand import sweeps

        found = sweeps.dataset(service.supervisor.config, name)
        if found is None:
            raise HTTPException(404, f"no sweep dataset named {name!r}")
        return {"name": name, **found}

    @router.post("/sweeps/reference")
    def sweeps_reference(body: schemas.SweepReferenceRequest):
        from orca_ui.hand import sweeps

        try:
            guard(sweeps.set_reference, service.supervisor.config, body.name)
        except KeyError as e:
            raise HTTPException(404, str(e))
        return {"reference": body.name}

    @router.get("/slack_tests")
    def slack_tests_state():
        from orca_ui.hand import slack_tests
        from orca_ui.hand.operations import hand_ops
        from orca_ui.hand.operations.guided_tension import motor_family

        supported = hand_ops.slack_test_supported()
        return {
            **slack_tests.state(service.supervisor.config),
            "supported": supported,
            "defaults": hand_ops.slack_setting_defaults(motor_family(service)) if supported else None,
        }

    @router.post("/baselines/promote")
    def baselines_promote(body: schemas.BaselinePromoteRequest):
        from orca_ui.hand import baselines

        try:
            entry = guard(
                baselines.promote,
                service.supervisor.config,
                body.snapshot,
                body.name,
                note=body.note,
                activate_it=body.activate,
            )
        except KeyError as e:
            raise HTTPException(status_code=409, detail=str(e.args[0]))
        except ValueError as e:
            raise HTTPException(status_code=422, detail=str(e))
        return {"name": body.name, **entry}

    @router.post("/baselines/activate")
    def baselines_activate(body: schemas.BaselineActivateRequest):
        from orca_ui.hand import baselines

        try:
            guard(baselines.activate, service.supervisor.config, body.name)
        except KeyError as e:
            raise HTTPException(status_code=404, detail=str(e.args[0]))
        return {"active": body.name}

    @router.get("/changelog")
    def changelog():
        return changelog_doc.changelog()

    @router.post("/changelog/seen")
    def changelog_seen(body: schemas.ChangelogSeenRequest):
        latest = changelog_doc.latest_version()
        changelog_doc.set_seen(latest if body.dismissed else None)
        return changelog_doc.changelog()

    @router.get("/ports")
    def ports():
        import serial.tools.list_ports
        from orca_core.constants import KNOWN_VIDS

        vid_labels = {}
        for kind, vids in KNOWN_VIDS.items():
            for vid in vids if isinstance(vids, (list, tuple)) else [vids]:
                vid_labels.setdefault(vid, kind)

        out = []
        for p in serial.tools.list_ports.comports():
            if p.vid is None:
                continue
            out.append(
                {
                    "device": p.device,
                    "description": p.description,
                    "kind": vid_labels.get(p.vid),
                }
            )
        out.sort(key=lambda x: (x["kind"] is None, x["device"]))
        return out

    @router.get("/models")
    def models():
        return service.models()

    @router.post("/model/select")
    def model_select(body: schemas.ModelSelectRequest):
        """Pin the hand config by name (or null = back to auto-detection).

        The hands that need this are the ones detection cannot name: without
        an ORCA controller board to answer, every hand resolves to the
        default model whatever it actually is.
        """
        return guard(service.select_model, body.name, body.version)

    @router.get("/boards")
    def boards():
        """Every board on this machine and the pin in force. Probes free
        serial ports, so it can take a moment; busy ports are listed, never
        disturbed."""
        return service.boards()

    @router.post("/board/select")
    def board_select(body: schemas.BoardSelectRequest):
        """Pin this console to one board (or null = first to answer).

        The reason to pin: with two consoles and two hands on one machine,
        first-to-answer is a coin toss. A pinned console probes and opens
        only its own board's ports.
        """
        return guard(service.select_board, body.device)

    @router.post("/hardware_version")
    def hardware_version(body: schemas.HardwareVersionRequest):
        """Run the connected hand as this hardware version for the session, or
        (null) as the board reports. Nothing is saved; another hand clears it."""
        return guard(service.set_hardware_version, body.version)

    # ----- the hand's own files ----------------------------------------------

    @router.post("/hand/nickname")
    def hand_nickname(body: schemas.NicknameRequest):
        return guard(service.set_nickname, body.nickname)

    @router.post("/hand/calibration/restore_previous")
    def hand_restore_previous_calibration():
        return guard(service.restore_previous_calibration)

    @router.post("/hand/calibration/board")
    def hand_board_calibration(body: schemas.BoardCalibrationRequest):
        return guard(service.board_calibration_choice, body.choice)

    @router.post("/hand/legacy_files/dismiss")
    def hand_legacy_files_dismiss():
        return guard(service.dismiss_legacy_notice)

    @router.post("/rescan")
    def rescan():
        """Probe again for declared hardware this session did not get.

        The automatic probes stop after a few tries so a hand that is simply
        short-handed is not scanned for the life of the session; this re-arms
        them, keeping the session up.
        """
        return {"ok": True, "status": service.rescan()}
    @router.get("/bench/logs/{name}")
    def bench_log(name: str):
        """A cycle run's CSV, by the file name the run reported."""
        from fastapi.responses import FileResponse

        from orca_ui.hand.operations.bench import cycle_log_dir

        if name != os.path.basename(name) or not name.endswith(".csv"):
            raise HTTPException(status_code=404, detail="no such log")
        path = os.path.join(cycle_log_dir(service.settings), name)
        if not os.path.isfile(path):
            raise HTTPException(status_code=404, detail="no such log")
        return FileResponse(path, media_type="text/csv", filename=name)

    @router.get("/thermal/history")
    def thermal_history():
        """The current (or last) thermal run's temperature history, for a
        page that opens mid-run or reloads."""
        from orca_ui.hand.operations.thermal import ThermalTestOperation

        operation = _manager().operation
        if not isinstance(operation, ThermalTestOperation):
            return {"run_id": None, "t_s": [], "temps": {}, "currents": {}}
        return operation.history()

    @router.get("/thermal/setup")
    def thermal_setup():
        """The thermal page's remembered setup: coupled pairs (with their
        last coupling check), waveform settings, which motors are in."""
        from orca_ui.hand.operations.thermal import load_setup

        return load_setup(service.settings)

    @router.put("/thermal/setup")
    def thermal_setup_save(body: dict):
        from orca_ui.hand.operations.thermal import save_setup

        return guard(save_setup, service.settings, body)

    @router.get("/load/history")
    def load_history():
        """The current (or last) load run's per-cycle history, for a page
        that opens mid-run or reloads."""
        from orca_ui.hand.operations.load import MotorLoadOperation, _empty_history

        operation = _manager().operation
        if not isinstance(operation, MotorLoadOperation):
            return _empty_history(None)
        return operation.history()

    @router.post("/board-run/stop")
    def board_run_stop():
        """End the program the board runs alone, erase it, and reconnect."""
        return guard(service.stop_board_run)

    @router.get("/hang/history")
    def hang_history():
        """The current (or last) hanging-weight run's per-cycle history."""
        from orca_ui.hand.operations.hang import MotorHangOperation, empty_history

        operation = _manager().operation
        if not isinstance(operation, MotorHangOperation):
            return empty_history(None)
        return operation.history()

    @router.get("/hang/calibration")
    def hang_calibration():
        """Each motor's own friction per weight, from calibration runs with no
        tube, and the line a + b × weight (N) fitted through them."""
        from orca_ui.hand.operations.hang import load_calibration

        return load_calibration(service.settings)

    @router.delete("/hang/calibration/{motor_id}")
    def hang_calibration_delete(motor_id: int, mass_kg: float | None = None):
        """Drop a motor's calibration point at ``mass_kg``, or all of its points."""
        from orca_ui.hand.operations.hang import delete_calibration

        return guard(delete_calibration, service.settings, motor_id, mass_kg)

    # ----- bend bench: campaigns and their runs ------------------------------------

    def _bend_free(campaign_id: str) -> None:
        """A campaign whose run is going is not moved from under it."""
        from orca_ui.hand.operations.bend import MotorBendOperation

        manager = _manager()
        operation = manager.operation
        if (isinstance(operation, MotorBendOperation) and manager.active()
                and operation.params["bend"]["campaign"] == campaign_id):
            raise HTTPException(status_code=409, detail="a run of this campaign is going — stop it first")

    @router.get("/bend/settings")
    def bend_settings():
        from orca_ui.hand.operations import bend

        return bend.get_settings(service.settings)

    @router.put("/bend/settings")
    def bend_settings_save(body: dict):
        """Where campaigns are kept: ``root``, or empty for the default."""
        from orca_ui.hand.operations import bend

        return guard(bend.set_root, service.settings, body.get("root"))

    @router.get("/bend/campaigns")
    def bend_campaigns():
        from orca_ui.hand.operations import bend

        return {"campaigns": bend.list_campaigns(service.settings), **bend.get_settings(service.settings)}

    @router.post("/bend/campaigns")
    def bend_campaign_create(body: dict):
        from orca_ui.hand.operations import bend

        return guard(bend.create_campaign, service.settings, body)

    @router.get("/bend/campaigns/{campaign_id}")
    def bend_campaign(campaign_id: str):
        """A campaign and the summary of every run it has."""
        from orca_ui.hand.operations import bend

        return {"campaign": guard(bend.load_campaign, service.settings, campaign_id),
                "runs": guard(bend.list_runs, service.settings, campaign_id)}

    @router.put("/bend/campaigns/{campaign_id}")
    def bend_campaign_update(campaign_id: str, body: dict):
        from orca_ui.hand.operations import bend

        return guard(bend.update_campaign, service.settings, campaign_id, body)

    @router.delete("/bend/campaigns/{campaign_id}")
    def bend_campaign_delete(campaign_id: str):
        """Moves the campaign's folder to ``_trash``; nothing is erased."""
        from orca_ui.hand.operations import bend

        _bend_free(campaign_id)
        guard(bend.delete_campaign, service.settings, campaign_id)
        return {"ok": True}

    @router.patch("/bend/campaigns/{campaign_id}/runs/{run_id}")
    def bend_run_update(campaign_id: str, run_id: str, body: dict):
        from orca_ui.hand.operations import bend

        return guard(bend.update_run, service.settings, campaign_id, run_id, body)

    @router.delete("/bend/campaigns/{campaign_id}/runs/{run_id}")
    def bend_run_delete(campaign_id: str, run_id: str):
        """Moves the run's files to the campaign's ``trash``; nothing is erased."""
        from orca_ui.hand.operations import bend

        guard(bend.trash_run, service.settings, campaign_id, run_id)
        return {"ok": True}

    @router.get("/bend/campaigns/{campaign_id}/files/{name}")
    def bend_run_file(campaign_id: str, name: str):
        from fastapi.responses import FileResponse

        from orca_ui.hand.operations import bend

        path = guard(bend.run_file, service.settings, campaign_id, name)
        return FileResponse(path, media_type="text/csv" if name.endswith(".csv") else "application/json",
                            filename=name)

    @router.get("/bend/campaigns/{campaign_id}/summary.csv")
    def bend_campaign_summary(campaign_id: str):
        from fastapi.responses import Response

        from orca_ui.hand.operations import bend

        text = guard(bend.summary_csv, service.settings, campaign_id)
        return Response(text, media_type="text/csv",
                        headers={"Content-Disposition": f'attachment; filename="{campaign_id}-summary.csv"'})

    @router.get("/bend/campaigns/{campaign_id}/export.zip")
    def bend_campaign_export(campaign_id: str):
        from fastapi.responses import Response

        from orca_ui.hand.operations import bend

        data = guard(bend.export_zip, service.settings, campaign_id)
        return Response(data, media_type="application/zip",
                        headers={"Content-Disposition": f'attachment; filename="{campaign_id}.zip"'})

    @router.post("/bend/campaigns/{campaign_id}/reveal")
    def bend_campaign_reveal(campaign_id: str):
        """Open the campaign's folder on the machine the bench runs on."""
        from orca_ui.hand.operations import bend

        return {"dir": guard(bend.reveal, service.settings, campaign_id)}

    @router.get("/load/setup")
    def load_test_setup():
        """The load page's remembered setup: which motor is under test and
        which loads it, the coupling sense, the DUT's range and the settings.
        ``slack`` says whether run reports can be posted."""
        from orca_ui.hand.operations.load import load_setup

        return load_setup(service.settings)

    @router.put("/load/setup")
    def load_test_setup_save(body: dict):
        from orca_ui.hand.operations.load import save_setup

        return guard(save_setup, service.settings, body)

    @router.get("/fingers/setup")
    def finger_setup():
        """The fingers page's remembered setup: joints (name, motor, the
        captured open and closed shaft positions, group) and its settings."""
        from orca_ui.hand.operations.fingers import load_setup

        return load_setup(service.settings)

    @router.put("/fingers/setup")
    def finger_setup_save(body: dict):
        from orca_ui.hand.operations.fingers import save_setup

        return guard(save_setup, service.settings, body)

    @router.get("/fingers/presets")
    def finger_presets():
        from orca_ui.hand.operations.fingers import list_presets

        return list_presets(service.settings)

    @router.put("/fingers/presets/{name}")
    def finger_preset_save(name: str):
        """Keep the setup in force under a name."""
        from orca_ui.hand.operations.fingers import save_preset

        return guard(save_preset, service.settings, name)

    @router.post("/fingers/presets/{name}/load")
    def finger_preset_load(name: str):
        """Make a saved preset the setup in force. 409 while finger control runs."""
        from orca_ui.hand.operations.fingers import FingerControlOperation, load_preset

        manager = _manager()
        if isinstance(manager.operation, FingerControlOperation) and manager.active():
            raise HTTPException(status_code=409, detail="disengage finger control first")
        return guard(load_preset, service.settings, name)

    @router.delete("/fingers/presets/{name}")
    def finger_preset_delete(name: str):
        from orca_ui.hand.operations.fingers import delete_preset

        return guard(delete_preset, service.settings, name)

    @router.post("/fingers/targets")
    def finger_targets(body: schemas.FingerTargetsRequest):
        """Joint targets for the engaged finger run: a fraction per joint, 0
        open to 1 closed. 409 unless finger control is running."""
        return guard(_finger_run().set_targets, body.targets, body.speed_deg_s)

    def _finger_run():
        from orca_ui.hand.operations.fingers import FingerControlOperation

        manager = _manager()
        operation = manager.operation
        if not isinstance(operation, FingerControlOperation) or not manager.active():
            raise HTTPException(status_code=409, detail="finger control is not engaged")
        return operation

    @router.post("/fingers/cycle")
    def finger_cycle(body: schemas.FingerCycleRequest):
        """Walk the engaged run through poses, dwell_s at each, cycles times
        round (0: until stopped). A slider target ends the cycle."""
        return guard(_finger_run().set_cycle, [p.model_dump() for p in body.poses],
                     body.cycles, body.dwell_s, body.speed_deg_s, body.skip)

    @router.put("/fingers/cycle/skip")
    def finger_cycle_skip(body: schemas.FingerCycleSkipRequest):
        """Joints the cycle leaves alone: they hold, and a slider on one of
        them does not end the cycle. A joint let back in joins the pose."""
        return guard(_finger_run().set_cycle_skip, body.joints)

    @router.delete("/fingers/cycle")
    def finger_cycle_stop():
        """End the cycle; the joints stay where they are."""
        return guard(_finger_run().stop_cycle)

    # ----- strength campaign -----------------------------------------------------

    def _sguard(fn, *args):
        """guard() for the campaign files: a bad id or value is the caller's."""
        try:
            return guard(fn, *args)
        except ValueError as e:
            raise HTTPException(status_code=404 if str(e).startswith("no such") else 400,
                                detail=str(e))
        except OSError as e:
            raise HTTPException(status_code=500, detail=f"campaign files: {e}")

    def _strength_hand() -> dict | None:
        info = service.hand_info() if service.session is not None else None
        hand = (info or {}).get("hand") or {}
        if not hand.get("id"):
            return None
        return {"id": hand["id"], "nickname": hand.get("nickname"),
                "model": (info or {}).get("model_name")}

    @router.get("/strength/campaigns")
    def strength_campaigns():
        from orca_ui.hand.operations import strength

        return {"campaigns": strength.list_campaigns(service.settings)}

    @router.post("/strength/campaigns")
    def strength_campaign_create(body: dict):
        from orca_ui.hand.operations import strength

        campaign = _sguard(strength.create_campaign, service.settings, body, _strength_hand())
        return _sguard(strength.campaign_view, service.settings, campaign["id"])

    @router.get("/strength/campaigns/{campaign_id}")
    def strength_campaign(campaign_id: str):
        """The campaign, every attempt, and each card's state and next weight."""
        from orca_ui.hand.operations import strength

        return _sguard(strength.campaign_view, service.settings, campaign_id)

    @router.put("/strength/campaigns/{campaign_id}")
    def strength_campaign_update(campaign_id: str, body: dict):
        from orca_ui.hand.operations import strength

        _sguard(strength.update_campaign, service.settings, campaign_id, body)
        return _sguard(strength.campaign_view, service.settings, campaign_id)

    @router.patch("/strength/campaigns/{campaign_id}/attempts/{attempt_id}")
    def strength_attempt_update(campaign_id: str, attempt_id: str, body: dict):
        """Confirm or overrule the console's call, annotate, or leave out."""
        from orca_ui.hand.operations import strength

        _sguard(strength.update_attempt, service.settings, campaign_id, attempt_id, body)
        return _sguard(strength.campaign_view, service.settings, campaign_id)

    @router.get("/strength/campaigns/{campaign_id}/traces/{name}")
    def strength_trace(campaign_id: str, name: str):
        from fastapi.responses import FileResponse

        from orca_ui.hand.operations import strength

        path = _sguard(strength.trace_path, service.settings, campaign_id, name)
        return FileResponse(path, media_type="text/csv", filename=name)

    @router.get("/strength/campaigns/{campaign_id}/summary.csv")
    def strength_summary(campaign_id: str):
        from fastapi.responses import Response

        from orca_ui.hand.operations import strength

        text = _sguard(strength.summary_csv, service.settings, campaign_id)
        return Response(text, media_type="text/csv",
                        headers={"Content-Disposition": f'attachment; filename="{campaign_id}-strength.csv"'})

    @router.post("/bench/target")
    def bench_target(body: schemas.BenchTargetRequest):
        """Switch the bench between its loose motors and the whole hand."""
        return guard(service.set_bench_target, body.target)

    @router.post("/bench/motors")
    def bench_motors(body: schemas.BenchMotorsRequest):
        """Adopt a motor set into the bench config and reconnect on it —
        the step after a bus scan. 409 on a hand model."""
        motors = ([m.model_dump() for m in body.motors] if body.motors
                  else list(body.motor_ids or []))
        return guard(service.set_bench_motors, motors)

    @router.post("/reconnect")
    def reconnect():
        # Also lifts a /disconnect hold — this is the way back from one.
        return {"ok": True, "status": service.reconnect()}

    @router.post("/disconnect")
    def disconnect():
        """Close the session and leave the ports free (torque off).

        Not the same as the connect ladder losing the hand: nothing
        reconnects until /reconnect asks it to.
        """
        return {"ok": True, "status": guard(service.disconnect)}

    # ----- operations / e-stop ----------------------------------------------------

    def _manager():
        manager = service.operation_manager
        if manager is None:
            raise HTTPException(status_code=503, detail="operations unavailable")
        return manager

    @router.get("/operation")
    def operation_snapshot():
        return {"operation": _manager().snapshot()}

    @router.get("/operation/log")
    def operation_log():
        return _manager().log_payload()

    @router.post("/operation/{kind}/start")
    def operation_start(kind: str, body: schemas.OperationStartRequest | None = None):
        params = body.params if body else {}
        return {"operation": guard(_manager().start, kind, params)}

    @router.post("/operation/stop")
    def operation_stop():
        stopped = _manager().stop()
        return {"ok": True, "stopped": stopped}

    @router.post("/operation/pause")
    def operation_pause():
        guard(_manager().pause)
        return {"ok": True}

    @router.post("/operation/resume")
    def operation_resume():
        _manager().resume()
        return {"ok": True}

    @router.post("/operation/input")
    def operation_input(body: schemas.OperationInputRequest):
        guard(_manager().send_input, body.value)
        return {"ok": True}

    @router.post("/estop")
    def estop():
        # Never raises; always 200 with a report of what was actioned.
        return {"ok": True, "report": service.estop()}

    @router.post("/motors-holding/dismiss")
    def motors_holding_dismiss():
        service.dismiss_motors_holding()
        return {"ok": True}

    # ----- teleoperation ------------------------------------------------------------

    def _teleop():
        teleop = service.teleop_manager
        if teleop is None:
            raise HTTPException(status_code=503, detail="teleop unavailable")
        return teleop

    @router.get("/teleop/state")
    def teleop_state():
        return {"session": _teleop().snapshot()}

    @router.get("/teleop/sources")
    def teleop_sources():
        return _teleop().sources()

    @router.post("/teleop/cameras/scan")
    def teleop_scan_cameras():
        # Slow (probes each device through the streamer child); the frontend
        # shows a scanning state. 409 while a session owns the camera.
        return guard(_teleop().scan_cameras)

    @router.get("/teleop/log")
    def teleop_log():
        return _teleop().log_payload()

    @router.post("/teleop/start")
    def teleop_start(body: schemas.TeleopStartRequest):
        return guard(_teleop().start, body.source, body.mode, body.config)

    @router.post("/teleop/stop")
    def teleop_stop():
        stopped = _teleop().stop()
        return {"ok": True, "stopped": stopped}

    @router.post("/teleop/engage")
    def teleop_engage(body: schemas.TeleopEngageRequest | None = None):
        ramp_s = body.ramp_s if body else None
        return {"session": guard(_teleop().engage, ramp_s)}

    @router.post("/teleop/disengage")
    def teleop_disengage():
        return {"session": guard(_teleop().disengage)}

    @router.post("/teleop/config")
    def teleop_config(body: schemas.TeleopConfigRequest):
        return {"config": guard(_teleop().set_config, body.config)}

    # ----- motor control -------------------------------------------------------

    @router.post("/torque/enable")
    def torque_enable(_body: schemas.TorqueRequest | None = None):
        return guard(service.enable_torque)

    @router.post("/torque/disable")
    def torque_disable(_body: schemas.TorqueRequest | None = None):
        guard(service.disable_torque)
        return {"ok": True}

    @router.post("/joints/target")
    def joints_target(body: schemas.JointTargets):
        guard(service.set_targets, body.angles)
        return {"ok": True}

    @router.post("/joints/neutral")
    def joints_neutral():
        guard(service.go_neutral)
        return {"ok": True}

    @router.put("/joints/neutral")
    def joints_neutral_save(body: schemas.NeutralPoseUpdate | None = None):
        return guard(service.set_neutral_position, body.angles if body else None)

    @router.delete("/joints/neutral")
    def joints_neutral_reset():
        return guard(service.reset_neutral_position)

    @router.post("/joints/zero")
    def joints_zero():
        guard(service.go_zero)
        return {"ok": True}

    @router.get("/control/gains")
    def control_gains_state():
        return guard(service.gains_state)

    @router.post("/control/gains")
    def control_gains(body: schemas.GainsRequest):
        guard(service.set_gains, body.kp, body.ki, body.correction_max_deg, body.joints)
        return {"ok": True, "control": service.control_state()}

    @router.post("/control/gains/reset")
    def control_gains_reset(body: schemas.GainsResetRequest | None = None):
        guard(service.reset_gains, body.joints if body else None)
        return {"ok": True, "control": service.control_state()}

    @router.post("/control/max_current")
    def control_max_current(body: schemas.MaxCurrentRequest):
        guard(service.set_max_current, body.ma)
        return {"ok": True, "control": service.control_state()}

    @router.post("/control/fault_budgets")
    def control_fault_budgets(body: schemas.FaultBudgetsRequest):
        changes = {key: value for key, value in (
            ("report_after_reboots", body.report_after_reboots),
            ("giveup_after_reboots", body.giveup_after_reboots),
            ("thermal_giveup_after_reboots", body.thermal_giveup_after_reboots),
            ("thermal_clear_margin_c", body.thermal_clear_margin_c),
            ("thermal_hold_all", body.thermal_hold_all),
        ) if value is not None}
        if body.thermal_unlimited:
            changes["thermal_giveup_after_reboots"] = None
        guard(service.set_fault_budgets, **changes)
        return {"ok": True, "control": service.control_state()}

    @router.post("/control/pose_source")
    def control_pose_source(body: schemas.PoseSourceRequest):
        return {"ok": True, "control": guard(service.set_pose_source, body.mode)}

    @router.post("/control/rebase")
    def control_rebase():
        guard(service.rebase)
        return {"ok": True}

    # ----- direct motor control (advanced diagnostics) ---------------------------

    @router.get("/motors/gains")
    def motors_gains():
        return {
            "ok": True,
            "gains": guard(service.read_servo_gains),
            "gain_max": service.servo_gain_max(),
            "persisted": service.has_saved_servo_gains(),
        }

    @router.post("/motors/gains")
    def motors_set_batch_gains(body: schemas.BatchServoGainsRequest):
        fields = body.model_dump(exclude={"motor_ids"})
        gains = guard(service.set_batch_servo_gains, body.motor_ids, fields)
        return {
            "ok": True,
            "gains": gains,
            "gain_max": service.servo_gain_max(),
            "persisted": service.has_saved_servo_gains(),
        }

    @router.delete("/motors/gains")
    def motors_clear_saved_gains():
        guard(service.clear_saved_servo_gains)
        return {
            "ok": True,
            "persisted": False,
        }

    @router.post("/motors/{motor_id}/gains")
    def motors_set_gains(motor_id: int, body: schemas.ServoGainsRequest):
        gains = guard(service.set_servo_gains, motor_id, body.model_dump())
        return {
            "ok": True,
            "gains": gains,
            "persisted": service.has_saved_servo_gains(),
        }

    @router.get("/motors/profile")
    def motors_profile():
        return {
            "ok": True,
            "profile": guard(service.read_servo_profile),
            "limits": service.servo_limits(),
        }

    @router.post("/motors/{motor_id}/profile")
    def motors_set_profile(motor_id: int, body: schemas.ServoProfileRequest):
        profile = guard(service.set_servo_profile, motor_id, body.model_dump())
        return {"ok": True, "profile": profile}

    @router.post("/motors/{motor_id}/torque")
    def motor_torque(motor_id: int, body: schemas.HoldMotorRequest):
        """Hold or release one motor. The torque flag is on while any is held."""
        return guard(service.hold_motor, motor_id, body.enabled)

    @router.post("/motors/{motor_id}/reboot")
    def motor_reboot(motor_id: int):
        """Clear a latched hardware error. Comes back with torque off."""
        return guard(service.reboot_motor, motor_id)

    @router.get("/motors/direct")
    def motors_direct_snapshot():
        return guard(service.motor_snapshot)

    @router.post("/motors/direct/mode")
    def motors_direct_mode(body: schemas.DirectMotorModeRequest):
        return guard(service.set_direct_motor_mode, body.enabled)

    @router.post("/motors/direct/position")
    def motors_direct_position(body: schemas.DirectMotorPositionRequest):
        return guard(service.set_motor_position, body.id, body.position)

    # Bench range finding: loosen one motor, let a human take it to each end,
    # then command only inside what they found.
    @router.post("/motors/direct/torque")
    def motors_direct_torque(body: schemas.MotorTorqueRequest):
        return guard(service.set_motor_torque, body.id, body.enabled)

    @router.post("/motors/direct/range")
    def motors_direct_range(body: schemas.MotorRangeRequest):
        return guard(service.set_motor_range, body.id, body.low, body.high)

    @router.post("/motors/direct/points")
    def motors_direct_points(body: schemas.MotorPointsRequest):
        return guard(service.set_motor_points, body.id, body.points)

    @router.get("/motors/models")
    def motors_models():
        return {"models": service.motor_model_catalogue()}

    @router.post("/motors/direct/declare")
    def motors_direct_declare(body: schemas.MotorDeclareRequest):
        return guard(service.declare_motor, body.id, body.model, body.nickname)

    @router.get("/motors/config/schema")
    def motors_config_schema():
        return guard(service.motor_config_schema)

    @router.get("/motors/config/taken-ids")
    def motors_config_taken_ids():
        return {"ids": guard(service.taken_motor_ids)}

    @router.get("/motors/{motor_id}/config")
    def motors_config_read(motor_id: int):
        return guard(service.read_motor_config, motor_id)

    @router.post("/motors/{motor_id}/config")
    def motors_config_write(motor_id: int, body: schemas.MotorConfigWriteRequest):
        return guard(service.write_motor_config, motor_id, body.key, body.value)

    @router.get("/motors/bus/baud")
    def motors_bus_baud():
        return guard(service.bus_baud_rates)

    @router.post("/motors/bus/baud")
    def motors_bus_baud_set(body: schemas.BusBaudRequest):
        return guard(service.set_bus_baud, body.baud_rate)

    @router.post("/motors/direct/pacing")
    def motors_direct_pacing(body: schemas.BenchPacingRequest):
        return guard(
            service.set_bench_pacing,
            body.interp_steps,
            body.max_settle_ms,
            body.period_ms,
        )

    @router.post("/motors/direct/play")
    def motors_direct_play(body: schemas.MotorPlaybackRequest):
        return guard(service.set_motor_playback, body.id, body.enabled)

    # ----- poses / trajectories / demos --------------------------------------------

    @router.get("/poses")
    def poses_list():
        return {"poses": service.list_poses()}

    @router.put("/poses/{name}")
    def pose_save(name: str, body: schemas.PoseSaveRequest):
        guard(service.save_pose, name, body.angles)
        return {"ok": True}

    @router.delete("/poses/{name}")
    def pose_delete(name: str):
        guard(service.delete_pose, name)
        return {"ok": True}

    @router.post("/poses/{name}/apply")
    def pose_apply(name: str):
        return guard(service.apply_pose, name)

    @router.post("/poses/capture")
    def pose_capture(body: schemas.PoseCaptureRequest):
        return guard(service.capture_pose, body.name)

    @router.get("/trajectories")
    def trajectories_list():
        return {"trajectories": service.library.list_trajectories()}

    def _library_call(fn, *args, **kwargs):
        from orca_ui.library import LibraryError

        try:
            return fn(*args, **kwargs)
        except LibraryError as e:
            raise ServiceError(str(e), status_code=e.status_code)

    @router.get("/trajectories/{name}")
    def trajectory_get(name: str):
        return guard(_library_call, service.library.load_trajectory, name)

    @router.put("/trajectories/{name}")
    def trajectory_update(name: str, body: schemas.TrajectoryUpdateRequest):
        # Waypoint editor save: replace the waypoints of an existing
        # waypoint recording (optionally under a new name), each angle
        # clamped to its joint's ROM. Continuous recordings are sampled
        # motion — there is no meaningful per-frame hand edit.
        def apply():
            from datetime import datetime, timezone

            from orca_ui.library import WAYPOINTS

            data = _library_call(service.library.load_trajectory, name)
            meta = data.get("metadata") or {}
            if meta.get("type") != WAYPOINTS:
                raise ServiceError(
                    "only waypoint recordings are editable — continuous "
                    "recordings are sampled motion",
                    status_code=409,
                )
            joint_ids = list(
                meta.get("joint_ids") or service.supervisor.config.joint_ids
            )
            if not body.waypoints:
                raise ServiceError("a trajectory needs at least one waypoint")
            roms = service.supervisor.config.joint_roms_dict
            clean = []
            for index, waypoint in enumerate(body.waypoints):
                if len(waypoint) != len(joint_ids):
                    raise ServiceError(
                        f"waypoint {index + 1}: expected {len(joint_ids)} "
                        f"joint values, got {len(waypoint)}"
                    )
                row = []
                for joint, value in zip(joint_ids, waypoint):
                    angle = float(value)
                    rom = roms.get(joint)
                    if rom is not None:
                        angle = min(max(angle, float(rom[0])), float(rom[1]))
                    row.append(round(angle, 3))
                clean.append(row)
            data["waypoints"] = clean
            meta["edited_at"] = (
                datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")
            )
            data["metadata"] = meta
            target = body.save_as or name
            _library_call(
                service.library.save_trajectory, target, data, overwrite=target == name
            )
            return {"ok": True, "name": target, "frames": len(clean)}

        return guard(apply)

    @router.post("/trajectories/{name}/to_motor")
    def trajectory_to_motor(name: str, body: schemas.TrajectoryToMotorRequest):
        # Translate a joint-space waypoint recording into raw motor
        # positions via the calibrated joint<->motor map. Refused without a
        # completed calibration — the map does not exist without one.
        def convert():
            import time as _time

            from orca_ui.library import MOTOR_WAYPOINTS, WAYPOINTS

            session = service.session
            if session is None:
                raise ServiceError("hand not connected", status_code=503)
            hand = session.hand
            if not getattr(hand, "calibrated", False):
                raise ServiceError(
                    "joint->motor translation needs a calibrated hand — "
                    "calibrate first",
                    status_code=409,
                )
            data = _library_call(service.library.load_trajectory, name)
            meta = data.get("metadata") or {}
            if meta.get("type") != WAYPOINTS:
                raise ServiceError(
                    "only joint waypoint recordings can be translated to motor space",
                    status_code=409,
                )
            config = service.supervisor.config
            joint_ids = list(meta.get("joint_ids") or config.joint_ids)
            motor_ids = [int(m) for m in config.motor_ids]
            rows = []
            for index, waypoint in enumerate(data.get("waypoints") or []):
                pose = {
                    j: float(v) for j, v in zip(joint_ids, waypoint) if v is not None
                }
                motor_pos = hand._joint_to_motor_pos(pose)
                row = []
                for idx, motor_id in enumerate(motor_ids):
                    value = motor_pos[idx]
                    if value is None:
                        raise ServiceError(
                            f"waypoint {index + 1}: motor {motor_id} has no "
                            "calibrated joint<->motor mapping — recalibrate "
                            "that joint first",
                            status_code=409,
                        )
                    row.append(round(float(value), 5))
                rows.append(row)
            if not rows:
                raise ServiceError("trajectory contains no waypoints")
            target = body.save_as or f"{name}_motor"
            _library_call(
                service.library.save_trajectory,
                target,
                {
                    "metadata": {
                        "type": MOTOR_WAYPOINTS,
                        "motor_ids": motor_ids,
                        "hand_type": config.type,
                        "created_at": _time.strftime("%Y%m%d_%H%M%S"),
                        "translated_from": name,
                    },
                    "waypoints": rows,
                },
            )
            return {"ok": True, "name": target, "frames": len(rows)}

        return guard(convert)

    @router.delete("/trajectories/{name}")
    def trajectory_delete(name: str):
        guard(service.delete_trajectory, name)
        return {"ok": True}

    @router.get("/demos")
    def demos_list():
        return {"demos": service.demos_listing()}

    # ----- tactile ---------------------------------------------------------------

    @router.post("/tactile/mode")
    def tactile_mode(body: schemas.TactileModeRequest):
        guard(service.set_tactile_mode, body.mode)
        return {"ok": True, "mode": body.mode}

    @router.post("/tactile/zero")
    def tactile_zero(body: schemas.ZeroRequest | None = None):
        num_samples = body.num_samples if body else 100
        guard(service.zero_tactile, num_samples)
        return {"ok": True}

    @router.post("/tactile/clear_zero")
    def tactile_clear_zero():
        guard(service.clear_tactile_zero)
        return {"ok": True}

    @router.get("/tactile/geometry")
    def tactile_geometry():
        return get_taxel_geometry(service.session)

    # ----- dev helpers (mock mode only) ------------------------------------------

    if service.settings.mock:
        from orca_ui.hand.sweep import JointSweeper

        sweeper = JointSweeper(service)
        service.attach_sweeper(sweeper)  # so estop can reach it

        @router.post("/mock/joint_sweep")
        def mock_joint_sweep(body: schemas.SweepRequest):
            if body.joint is None:
                sweeper.stop()
            else:
                guard(sweeper.start, body.joint, body.period_s)
            return {"ok": True, "sweeping": sweeper.active_joint}

    return router
