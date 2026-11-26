"""Write to board: the connected hand's calibration and joint ranges onto its own board.

orca_core packs them (``board_push.push_for_hand``: the calibration file in force, the hand's
``joint_ranges.yaml`` (``with_file_ranges``: only this write carries them), and refuses a push that would replace newer ranges on the board unless the
operator chose to: ``replace_newer``) and writes them with the store tool of a private orca_firmware
checkout. Without that checkout nothing is offered: writing a board is an internal step of the
assemblers' rig flow, never a customer's. Only ranges a successful rig measurement of this hand
recorded are written: the rig console's ``service.board_write_guard`` says why not (without a rig
console nothing is written). ``hand``: the hand it is meant for (the one button's), refused for
any other. The hand lets go of its port under a maintenance lease, the board is written and read
back, and the hand reconnects. A stop before the hand lets go of its port writes nothing; once it
has, the write (about a second) runs to its end and says what it did.
"""

from __future__ import annotations

from orca_ui.hand.operations.base import OpContext, Operation


def board_writer() -> dict:
    """Whether this computer can write a hand's board, and why not: the installed orca_core must
    pack the measured ranges (store section 16) and read a board back, and find an orca_firmware
    checkout (`looked_in`: where it looked)."""
    import inspect
    try:
        from orca_core import board_push, board_store
    except ImportError:
        return {"available": False, "tool": None,
                "reason": "the installed orca_core cannot write a hand's board"}
    if not (hasattr(board_push, "board_contents") and hasattr(board_store, "SEC_JOINT_RANGES")
            and "joint_ranges" in inspect.signature(board_store.pack).parameters
            and {"replace_newer", "with_file_ranges"} <= set(inspect.signature(board_push.push_for_hand).parameters)):
        return {"available": False, "tool": None,
                "reason": "this orca_core can't keep the measured ranges on the board (it predates store "
                          "section 16): update orca_core"}
    tool = board_push.firmware_tool()
    if tool is None:
        checkout = str(board_push.firmware_checkout())
        return {"available": False, "tool": None, "looked_in": checkout,
                "reason": f"no orca_firmware checkout with {board_push.TOOL_RELATIVE_PATH.as_posix()} at "
                          f"{checkout} (or set {board_push.FIRMWARE_REPO_ENV}): "
                          "writing a hand's board is an internal tool"}
    return {"available": True, "tool": str(tool), "reason": None}


class BoardWriteOperation(Operation):
    kind = "board_write"

    @classmethod
    def validate(cls, service, params: dict) -> dict:
        from orca_ui.hand.service import ServiceError

        writer = board_writer()
        if not writer["available"]:
            raise ServiceError(writer["reason"], status_code=409)
        session = service.session
        if session is None or not session.caps.motors:
            raise ServiceError("no hand is connected", status_code=409)
        expected = params.get("hand")
        if expected and session.hand.hand_id != expected:
            raise ServiceError(f"a different hand is connected: {session.hand.hand_id}; reconnect {expected}",
                               status_code=409)
        if not getattr(session.hand, "board_hand_id", None):
            raise ServiceError("this hand has no board to write", status_code=409)
        if service.supervisor.status().torque_enabled:
            raise ServiceError("turn torque off before writing the board", status_code=409)
        guard = getattr(service, "board_write_guard", None)
        if guard is None:
            raise ServiceError("the board is written from the rig console only", status_code=409)
        why = guard(session.hand)
        if why:
            raise ServiceError(f"not written: {why}", status_code=409)
        return {"replace_newer": bool(params.get("replace_newer", False)), "hand": expected or session.hand.hand_id}

    def run(self, ctx: OpContext) -> dict:
        from orca_core import board_push, hand_store

        supervisor = ctx.service.supervisor
        session = ctx.service.session
        if session is None:
            raise RuntimeError("the hand disconnected")
        hand = session.hand
        if self.params.get("hand") and hand.hand_id != self.params["hand"]:
            raise RuntimeError(f"a different hand is connected: {hand.hand_id}; reconnect {self.params['hand']}")
        port = hand.config.port
        ctx.check_stop()                           # stopped before anything was released: nothing written
        ctx.set_phase("releasing", "the hand lets go of its port")
        supervisor.enter_maintenance(self.kind, probe=False)
        try:
            ctx.set_phase("writing", f"calibration and joint ranges to the board on {port}")
            result = board_push.push_for_hand(hand, replace_newer=self.params.get("replace_newer", False),
                                              with_file_ranges=True)
            held = None
            if result.written:
                ctx.set_phase("reading back", f"what the board on {port} holds now")
                held = board_push.board_contents(port)
        finally:
            supervisor.exit_maintenance()
        ranges = (hand_store.read_joint_ranges(hand.hand_dir, hand.config.joint_ids) if hand.hand_dir else {})
        out = {"hand": hand.hand_id, "written": result.written, "reason": result.reason or None, "sequence": result.sequence,
               "size": result.size, "port": port, "newer_on_board": getattr(result, "newer_on_board", None),
               "file_ranges": sorted((ranges.get("joint_roms") or {})), "board": None, "confirmed": False}
        if held is not None:
            board_roms = (held.joint_ranges or {}).get("joint_roms") or {}
            file_roms = ranges.get("joint_roms") or {}
            out["board"] = {"sequence": held.sequence, "serial": held.identity.serial,
                            "ranges": sorted(board_roms),
                            "ranges_measured_at": (held.joint_ranges or {}).get("measured_at")}
            out["confirmed"] = held.sequence == result.sequence and \
                all(list(board_roms.get(j) or []) == list(r) for j, r in file_roms.items())
        if result.written and out["newer_on_board"]:
            ctx.log(f"board write: replaced ranges on the board measured {out['newer_on_board']}, as the "
                    "operator chose")
        ctx.log(f"board write: {'written' if result.written else 'not written'}"
                + (f" ({result.reason})" if result.reason else "")
                + (f", read back: sequence {held.sequence}, ranges of {len(out['board']['ranges'])} joints"
                   if held is not None else ""))
        return out
