"""低强度日常信任的事务额度、上限、修复门槛和撤销。"""

import asyncio
import json
from dataclasses import replace
from unittest.mock import patch

import pytest

from astrbot_plugin_bond.core.assessment import (
    Interaction,
    Verdict,
    verify_trust_evidence,
)
from astrbot_plugin_bond.core.levels import LevelTable
from astrbot_plugin_bond.core.relation_profiles import build_relation_profile
from astrbot_plugin_bond.services.favor_service import FavorService
from astrbot_plugin_bond.storage.sqlite_backend import SQLiteBackend
from astrbot_plugin_bond.tests.test_trust_v2 import proof as strong_proof


def proof(i, group="789"):
    current = Interaction("123", group, "456", "test", f"m{i}", f"长度是{i}厘米")
    first = Verdict(
        "verified_cooperation",
        0.95,
        current.text,
        True,
        f"r{i}",
        "请提供长度",
        current.message_id,
        current.text,
        True,
    )
    result = f"周长是{4 * i}厘米"
    review = replace(first, requires_outcome=False, outcome_excerpt=result)
    return verify_trust_evidence(
        current,
        first,
        review,
        json.dumps(
            dict(
                recent_turns=[dict(message_id=f"r{i}", role="bot", text="请提供长度")],
                outcome=dict(message_id=f"response:m{i}", role="bot", text=result),
            )
        ),
    )


async def apply(favor, evidence):
    return await favor.apply_relation_event(
        evidence.group_id,
        evidence.user_id,
        evidence.event_type,
        event_id=evidence.event_id,
        trust_evidence=evidence,
        cooldown_sec=0,
    )


async def setup(tmp_path, mode="realistic", **kwargs):
    db = SQLiteBackend(tmp_path / "123" / "cooperation.db")
    await db.init()
    policy, caps = build_relation_profile(mode)
    return db, FavorService(
        db,
        LevelTable.from_config(None),
        relation_policy=policy,
        relation_caps=caps,
        **kwargs,
    )


@pytest.mark.parametrize("mode,amount", [("realistic", 0.3), ("galgame", 0.6)])
def test_atomic_daily_cap_dedupe_cross_category_and_undo(tmp_path, mode, amount):
    async def run():
        db, favor = await setup(tmp_path, mode)
        with patch("time.time", return_value=1_800_000_000):
            results = await asyncio.gather(
                *(apply(favor, proof(i)) for i in range(1, 5))
            )
            assert [r["delta"]["trust"] for r in results] == [amount, amount, 0, 0]
            assert (
                results[-1]["maintenance"]["maintenance_reason"]["trust"]
                == "cooperation_quota"
            )
            assert not results[-1]["maintenance"]["maintenance_applied"]["trust"]
            repeated = replace(
                proof(1),
                event_type="verified_correction",
                event_id="different-category",
            )
            assert (await apply(favor, repeated))["skipped"] == "duplicate"
            logs = await favor.query_logs("789", "456")
            log = next(row for row in logs if row["event_id"] == proof(1).event_id)
            await favor.undo_log(log["id"])
            assert (await favor.get_relation("789", "456")).trust == pytest.approx(
                amount
            )
            assert (await apply(favor, proof(5)))["delta"]["trust"] == 0
            assert (await apply(favor, proof(1)))["skipped"] == "duplicate"
            await db.close()
            await db.init()
            assert (await apply(favor, proof(6)))["delta"]["trust"] == 0
        with patch("time.time", return_value=1_800_000_000 + 86400):
            assert (await apply(favor, proof(7)))["delta"]["trust"] == amount
        await db.close()

    asyncio.run(run())


@pytest.mark.parametrize("mode", ["realistic", "galgame"])
@pytest.mark.parametrize(
    "trust,expected", [(19.9, 0.1), (19.95, 0), (20, 0), (60, 0), (-2, 0)]
)
def test_ceiling_and_maintenance_are_not_bypassed_by_rounding(
    tmp_path, mode, trust, expected
):
    async def run():
        db, favor = await setup(tmp_path, mode, maintenance_strategy="independent")
        start = 1_800_000_000
        with patch("time.time", return_value=start):
            await favor.set_relation(
                "789", "456", familiarity=0, affinity=0, trust=trust, event_id="seed"
            )
            if trust == 19.95:
                db._c().execute("UPDATE favor SET trust=19.95")
                db._c().commit()
            before = await db.get("789", "456")
        with patch("time.time", return_value=start + 100):
            result = await apply(favor, proof(1))
            assert result["delta"]["trust"] == pytest.approx(expected)
            after = await db.get("789", "456")
            if expected == 0:
                assert (after.trust_updated_at, after.trust_maintained_at) == (
                    before.trust_updated_at,
                    before.trust_maintained_at,
                )
            else:
                assert after.trust <= 20
        await db.close()

    asyncio.run(run())


@pytest.mark.parametrize(
    "release",
    ["none", "repair", "admin", "undo_negative", "ordinary_positive", "protection"],
)
def test_unresolved_negative_trust_blocks_daily_cooperation(tmp_path, release):
    async def run():
        db, favor = await setup(tmp_path)
        await favor.set_relation(
            "789", "456", familiarity=0, affinity=0, trust=10, event_id="seed"
        )
        if release == "protection":
            await favor.apply_protection_fact("789", "456", "protection-id")
        else:
            await apply(favor, strong_proof("boundary_violation", reference="negative"))
        if release == "repair":
            await apply(
                favor,
                strong_proof("repair_action", current="repair", reference="repair"),
            )
        elif release == "ordinary_positive":
            await apply(
                favor,
                strong_proof(
                    "verified_correction", current="correct", reference="correct"
                ),
            )
        elif release == "admin":
            await favor.set_relation(
                "789", "456", familiarity=0, affinity=0, trust=10, event_id="reset"
            )
        elif release == "undo_negative":
            logs = await favor.query_logs("789", "456")
            negative = next(
                row for row in logs if row["relation_delta"].get("trust", 0) < 0
            )
            await favor.undo_log(negative["id"])
        result = await apply(favor, proof(1))
        assert result["delta"]["trust"] == (
            0.3 if release in {"repair", "admin", "undo_negative"} else 0
        )
        if result["delta"]["trust"] == 0:
            assert (
                result["maintenance"]["maintenance_reason"]["trust"]
                == "trust_repair_required"
            )
        await db.close()

    asyncio.run(run())


def test_global_relation_shares_cooperation_cap_across_groups(tmp_path):
    async def run():
        db, favor = await setup(tmp_path, scope_mode="global")
        assert (await apply(favor, proof(1)))["delta"]["trust"] == 0.3
        assert (await apply(favor, proof(2, "790")))["delta"]["trust"] == 0.3
        assert (await apply(favor, proof(3, "791")))["delta"]["trust"] == 0
        await db.close()

    asyncio.run(run())
