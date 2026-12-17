#!/usr/bin/env python3
"""Verify the Skill manifest and QuantDinger bridge expose the same contract."""

from __future__ import annotations

import ast
import json
import sys
from pathlib import Path


def literal_assignment(tree: ast.Module, name: str) -> set[str]:
    for node in tree.body:
        if not isinstance(node, ast.Assign):
            continue
        if not any(isinstance(target, ast.Name) and target.id == name for target in node.targets):
            continue
        value = node.value
        if isinstance(value, ast.Call) and value.args:
            value = value.args[0]
        parsed = ast.literal_eval(value)
        return {str(item) for item in parsed}
    raise ValueError(f"missing literal assignment: {name}")


def main() -> int:
    repo = Path(__file__).resolve().parents[1]
    quantdinger = (
        Path(sys.argv[1]).expanduser().resolve()
        if len(sys.argv) > 1
        else repo.parent / "QuantDinger"
    )
    manifest_path = repo / "openclaw.skill.json"
    catalog_path = quantdinger / "backend_api_python/app/services/ashare_tool_catalog.py"

    if not catalog_path.is_file():
        print(f"SKIP: QuantDinger catalog not found: {catalog_path}")
        return 2

    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    manifest_tools = {str(tool["name"]) for tool in manifest.get("tools", [])}

    catalog_tree = ast.parse(catalog_path.read_text(encoding="utf-8"), filename=str(catalog_path))
    blocked = literal_assignment(catalog_tree, "BLOCKED_TOOLS")
    light = literal_assignment(catalog_tree, "LIGHT_TOOLS")
    heavy = literal_assignment(catalog_tree, "HEAVY_TOOLS")
    orchestrated = literal_assignment(catalog_tree, "ORCHESTRATED_TOOLS")
    platform_tools = blocked | light | heavy | orchestrated

    missing_from_platform = sorted(manifest_tools - platform_tools)
    stale_in_platform = sorted(platform_tools - manifest_tools)
    exposed_blocked = sorted(blocked & (light | heavy))
    exposed_orchestrated = sorted(orchestrated & (light | heavy | blocked))

    print(f"Gabriella top-level tools: {len(manifest_tools)}")
    print(f"QuantDinger research tools: {len(light | heavy)}")
    print(f"QuantDinger blocked tools: {len(blocked)}")
    print(f"QuantDinger orchestrated lifecycle tools: {len(orchestrated)}")

    if missing_from_platform:
        print("ERROR: missing from QuantDinger catalog: " + ", ".join(missing_from_platform))
    if stale_in_platform:
        print("ERROR: stale in QuantDinger catalog: " + ", ".join(stale_in_platform))
    if exposed_blocked:
        print("ERROR: blocked tools are also exposed: " + ", ".join(exposed_blocked))
    if exposed_orchestrated:
        print("ERROR: lifecycle tools must not appear as direct GUI tools: " + ", ".join(exposed_orchestrated))

    if missing_from_platform or stale_in_platform or exposed_blocked or exposed_orchestrated:
        return 1

    print("OK: Gabriella, executor-facing manifest, and QuantDinger catalog agree.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
