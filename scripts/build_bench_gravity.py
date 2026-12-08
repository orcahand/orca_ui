"""Convert the gravity bend bench's STEP into the GLB the Bend tab shows.

The page poses the bench by component name (``FAR`` and ``SLED`` in
frontend/src/bend/scene/bendBench.ts): the far half turns about the card
column and the motor sled slides, so the STEP must keep those names.

    uv run --no-project --with cadquery-ocp python scripts/build_bench_gravity.py \
        ~/Downloads/GravityTestBench_v3.step
"""

from __future__ import annotations

import argparse
from pathlib import Path

from OCP.BRepMesh import BRepMesh_IncrementalMesh
from OCP.IFSelect import IFSelect_RetDone
from OCP.OCP.collections import (
    IndexedDataMap_TCollection_AsciiString_TCollection_AsciiString as FileInfo,
    Sequence_TDF_Label as TDF_LabelSequence)
from OCP.Message import Message_ProgressRange
from OCP.RWGltf import RWGltf_CafWriter
from OCP.RWMesh import RWMesh_CoordinateSystem_Zup
from OCP.STEPCAFControl import STEPCAFControl_Reader
from OCP.TCollection import TCollection_AsciiString, TCollection_ExtendedString
from OCP.TDataStd import TDataStd_Name
from OCP.TDocStd import TDocStd_Document
from OCP.XCAFDoc import XCAFDoc_DocumentTool

OUT = Path(__file__).resolve().parents[1] / "frontend" / "public" / "bench" / "gravity.glb"
# One part of each group the page moves, and the base it moves against.
REQUIRED = ("deck_motor", "deck_far", "motor_sled")


def _name(label) -> str:
    attr = TDataStd_Name()
    return attr.Get().ToExtString() if label.FindAttribute(TDataStd_Name.GetID_s(), attr) else ""


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("step", type=Path)
    parser.add_argument("--out", type=Path, default=OUT)
    parser.add_argument("--deflection", type=float, default=0.1, help="mesh tolerance, mm")
    args = parser.parse_args()

    doc = TDocStd_Document(TCollection_ExtendedString("XmlOcaf"))
    reader = STEPCAFControl_Reader()
    reader.SetNameMode(True)
    reader.SetColorMode(True)
    if reader.ReadFile(str(args.step)) != IFSelect_RetDone or not reader.Transfer(doc):
        raise SystemExit(f"could not read {args.step}")

    shapes = XCAFDoc_DocumentTool.ShapeTool_s(doc.Main())
    roots = TDF_LabelSequence()
    shapes.GetFreeShapes(roots)
    parts: list[str] = []
    for i in range(1, roots.Length() + 1):
        root = roots.Value(i)
        BRepMesh_IncrementalMesh(shapes.GetShape_s(root), args.deflection, False, 0.5, True)
        children = TDF_LabelSequence()
        shapes.GetComponents_s(root, children, False)
        parts += [_name(children.Value(j)) for j in range(1, children.Length() + 1)]
    missing = [r for r in REQUIRED if not any(p.split(":")[0] == r for p in parts)]
    if missing:
        raise SystemExit(f"no component is named {', '.join(missing)} — the page could not pose the bench")

    args.out.parent.mkdir(parents=True, exist_ok=True)
    writer = RWGltf_CafWriter(TCollection_AsciiString(str(args.out)), True)
    # One primitive per part instead of one per CAD face: far fewer draw calls.
    writer.SetMergeFaces(True)
    converter = writer.ChangeCoordinateSystemConverter()
    converter.SetInputLengthUnit(0.001)
    converter.SetInputCoordinateSystem(RWMesh_CoordinateSystem_Zup)
    if not writer.Perform(doc, FileInfo(), Message_ProgressRange()):
        raise SystemExit(f"could not write {args.out}")
    print(f"{args.out}: {args.out.stat().st_size / 1e6:.2f} MB, "
          f"{len(parts)} parts ({', '.join(sorted(parts))})")


if __name__ == "__main__":
    main()
