"""本轮信任候选的回复核验、调度竞态及查询边界。所有材料均为合成数据。"""

import asyncio
import json
from dataclasses import replace
from types import SimpleNamespace

import pytest

from astrbot_plugin_bond.core.assessment import (
    is_control_command,
    parse_verdict,
    verify_trust_evidence,
)
from astrbot_plugin_bond.tests.test_assessment import (
    setup,
    Provider,
    interaction,
    verdict,
)


def candidate(message="current", kind="verified_cooperation", **overrides):
    fields = dict(
        text="长度是12厘米",
        kind=kind,
        requires_outcome=True,
        reference_message_id="response:prior",
        reference_excerpt="请提供长度",
        behavior_message_id=message,
        behavior_excerpt="长度是12厘米",
    )
    fields.update(overrides)
    return verdict(**fields)


def reviewed(**overrides):
    return candidate(
        requires_outcome=False, outcome_excerpt="周长是48厘米", **overrides
    )


def remember(service, current):
    prior = interaction("请计算正方形周长", message="prior")
    service.remember_admitted_interaction(prior)
    service.remember_bot_reply(prior, "请提供长度")
    service.remember_admitted_interaction(current)


@pytest.mark.parametrize("clear_before_review", [False, True])
def test_deferred_review_reuses_capture_and_clear_generation(
    tmp_path, clear_before_review
):
    from astrbot_plugin_bond.services.diagnostics_service import DiagnosticRecorder
    from astrbot_plugin_bond.core.taskregistry import TaskRegistry

    async def run():
        db, favor, service, _ = await setup(
            tmp_path,
            Provider(candidate()),
            Provider(reviewed()),
            large_provider_id="large",
        )
        recorder = DiagnosticRecorder(
            tmp_path / "diagnostics", TaskRegistry(), True, detail_level="assessment"
        )
        favor.diagnostics = recorder
        current = interaction("长度是12厘米", message="current")
        remember(service, current)
        assert await service.assess(current, directed=True) == "pending_outcome"
        rows = (await recorder.export("123", "per_group"))["rows"]
        assert rows
        trace = rows[0]["fields"]["trace_id"]
        if clear_before_review:
            await recorder.clear("123", "per_group")
        service.remember_bot_reply(current, "按12乘4，周长是48厘米")
        assert await service.review_outcome(current) == "accepted"
        assert (await favor.get_relation("789", "456")).trust == 0.3
        rows = (await recorder.export("123", "per_group"))["rows"]
        if clear_before_review:
            assert not rows
        else:
            assert {r["fields"]["trace_id"] for r in rows} == {trace}
            assert any(r["fields"].get("stage") == "relation_save" for r in rows)
        await recorder.close()
        await db.close()

    asyncio.run(run())


@pytest.mark.parametrize("order", ["before", "after", "during", "finishing"])
def test_candidate_uses_one_review_for_bound_final_response(tmp_path, order):
    async def run():
        gate = asyncio.Event() if order == "during" else None
        small, large = Provider(candidate(), pause=gate), Provider(reviewed())
        db, favor, service, _ = await setup(
            tmp_path, small, large, large_provider_id="large"
        )
        current = interaction("长度是12厘米", message="current")
        remember(service, current)
        if order == "before":
            service.remember_bot_reply(current, "按12乘4，周长是48厘米")
        if order == "finishing":
            finish = db.finish_assessment

            async def interleave(event_id, status):
                if status == "pending_outcome":
                    service.remember_bot_reply(current, "按12乘4，周长是48厘米")
                    assert await service.review_outcome(current) == "pending_outcome"
                await finish(event_id, status)

            db.finish_assessment = interleave
        task = asyncio.create_task(service.assess(current, directed=True))
        if gate:
            while not small.calls:
                await asyncio.sleep(0)
            service.remember_bot_reply(current, "按12乘4，周长是48厘米")
            gate.set()
        status = await task
        if order == "after":
            assert status == "pending_outcome"
            assert (await favor.get_relation("789", "456")).trust == 0
            assert service.capacity.active == 0
            service.remember_bot_reply(current, "按12乘4，周长是48厘米")
            status = await service.review_outcome(current)
        assert status == "accepted"
        assert (await favor.get_relation("789", "456")).trust == 0.3
        assert small.calls == large.calls == 1
        assert not service.outcome_candidates
        assert await service.review_outcome(current) == "missing"
        assert await service.assess(current, directed=True) == "duplicate_or_cooldown"
        logs = await favor.query_logs("789", "456")
        assert len(logs) == 1 and "周长是48厘米" in logs[0]["message"]
        await db.close()

    asyncio.run(run())


@pytest.mark.parametrize(
    "failure",
    [
        "no_reply",
        "expired",
        "wrong_member",
        "wrong_group",
        "missing_anchor",
        "fabricated_result",
        "disagrees",
        "abstains",
        "still_pending",
        "budget",
        "single",
        "temporary_revision",
        "cancelled",
        "busy",
        "context_disabled",
        "member_busy",
    ],
)
def test_candidate_failures_never_award_trust(tmp_path, failure):
    async def run():
        large = Provider(reviewed())
        config = {"large_provider_id": "large"}
        if failure == "single":
            config["assessment_mode"] = "single"
        if failure == "context_disabled":
            config["context_turns"] = 0
        if failure == "budget":
            config["per_bot_daily_large_cap"] = 0
        if failure == "disagrees":
            large.result = reviewed(kind="promise_kept")
        if failure == "abstains":
            large.result = reviewed(should_update=False)
        if failure == "still_pending":
            large.result = candidate(outcome_excerpt="周长是48厘米")
        db, favor, service, _ = await setup(
            tmp_path, Provider(candidate()), large, **config
        )
        current = interaction("长度是12厘米", message="current")
        if failure != "missing_anchor":
            remember(service, current)
        status = await service.assess(current, directed=True)
        if failure in {"single", "context_disabled", "missing_anchor"}:
            assert status == "abstained" and not service.outcome_candidates
        else:
            assert status == "pending_outcome"
            if failure == "expired":
                pending = service.outcome_candidates[current.event_id]
                service.outcome_candidates[current.event_id] = replace(
                    pending, created_at=pending.created_at - 301
                )
            if failure == "temporary_revision":
                state = await favor.temporary_state("789", "456")

                async def changed(*args):
                    return dict(active=False, revision=state["revision"] + 1)

                favor.temporary_state = changed
            if failure == "busy":
                service.capacity.active = service.capacity.limit
            if failure == "member_busy":
                service.pending[(favor.group_key("789"), "456")] = "other-message"
            if failure == "cancelled":

                async def cancelled(*args, **kwargs):
                    raise asyncio.CancelledError()

                large.text_chat = cancelled
            if failure != "no_reply":
                recipient = (
                    replace(current, user_id="457")
                    if failure == "wrong_member"
                    else current
                )
                if failure == "wrong_group":
                    recipient = replace(current, group_id="790")
                service.remember_bot_reply(
                    recipient,
                    "你说得对" if failure == "fabricated_result" else "周长是48厘米",
                )
            if failure == "cancelled":
                with pytest.raises(asyncio.CancelledError):
                    await service.review_outcome(current)
                assert service.capacity.active == 0 and not service.pending
            else:
                assert await service.review_outcome(current) in {
                    "abstained",
                    "missing",
                    "temporary",
                    "busy",
                }
        assert (await favor.get_relation("789", "456")).trust == 0
        assert await favor.query_logs("789", "456") == []
        assert not service.outcome_candidates
        await db.close()

    asyncio.run(run())


def test_shutdown_finishes_waiting_candidates(tmp_path):
    async def run():
        db, favor, service, providers = await setup(
            tmp_path, Provider(candidate()), large_provider_id="large"
        )
        current = interaction("长度是12厘米", message="current")
        remember(service, current)
        assert await service.assess(current, directed=True) == "pending_outcome"
        await service.close_outcomes()
        service.remember_bot_reply(current, "周长是48厘米")
        assert await service.review_outcome(current) == "missing"
        assert (await favor.get_relation("789", "456")).trust == 0
        assert providers["large"].calls == 0
        await db.close()

    asyncio.run(run())


@pytest.mark.parametrize(
    "text,excluded",
    [
        ("好感排行", True),
        ("好感排行 456", True),
        ("我的关系", True),
        ("关系设置 456 1 2 3", True),
        ("查看关系榜", True),
        ("查看关系榜 谢谢", False),
        ("为什么最近好感下降？", False),
        ("好感排行为什么不显示？", False),
        ("谢谢你解释我的关系", False),
        ("查一下天气", False),
        ("帮我画一张图", False),
    ],
)
def test_command_boundaries(text, excluded):
    assert is_control_command(text, ("查看关系榜",)) is excluded


def test_control_commands_spend_no_calls_and_keep_directed_gate(tmp_path):
    async def run():
        db, _, service, providers = await setup(tmp_path)
        service.command_aliases = ("查看关系榜",)
        for i, text in enumerate(
            ["好感排行", "我的关系", "查看关系榜", "/其他插件命令"]
        ):
            assert (
                await service.assess(interaction(text, message=str(i)), directed=True)
                == "filtered"
            )
        assert (
            await service.assess(interaction(), directed=True, command_handled=True)
            == "filtered"
        )
        assert (
            await service.assess(interaction(message="ambient"), directed=False)
            == "filtered"
        )
        assert providers["small"].calls == 0
        assert (
            await service.assess(interaction(message="chat"), directed=True)
            == "accepted"
        )
        assert providers["small"].calls == 1
        await db.close()

    asyncio.run(run())


def test_tool_call_response_cannot_complete_candidate(tmp_path):
    from astrbot_plugin_bond.tests.research_support import Event, offline_listener

    async def run():
        db, _, service, _ = await setup(
            tmp_path,
            Provider(candidate()),
            Provider(reviewed()),
            large_provider_id="large",
        )
        current = interaction("长度是12厘米", message="current")
        remember(service, current)
        assert await service.assess(current, directed=True) == "pending_outcome"
        jobs = []
        deps = SimpleNamespace(
            assessment=service,
            registry=SimpleNamespace(spawn=lambda job, **kw: jobs.append(job)),
        )
        with offline_listener() as (listener, components, _):
            event = Event(
                dict(
                    bot="123",
                    group="789",
                    user="456",
                    text=current.text,
                    message_id="current",
                ),
                components,
            )
            event._bond_assessment_binding = (deps, current)
            await listener.on_llm_response(
                deps,
                event,
                SimpleNamespace(completion_text="先查一下", tools_call_name=["lookup"]),
            )
            assert not jobs and service._outcome(current) is None
            await listener.on_llm_response(
                deps, event, SimpleNamespace(completion_text="周长是48厘米")
            )
            assert len(jobs) == 1
            assert await jobs[0] == "accepted"
        await db.close()

    asyncio.run(run())


def test_outcome_contract_requires_current_behavior_and_real_result():
    current = interaction("长度是12厘米", message="current")
    for fields in [
        dict(behavior_message_id="other"),
        dict(requires_outcome="true"),
        dict(kind="thanks"),
    ]:
        with pytest.raises(ValueError):
            parse_verdict(candidate(**fields), current)
    first = parse_verdict(candidate(), current)
    review = parse_verdict(reviewed(), current)
    payload = dict(
        recent_turns=[dict(role="bot", message_id="response:prior", text="请提供长度")]
    )
    for outcome in [
        None,
        dict(role="user", message_id="response:current", text="周长是48厘米"),
        dict(role="bot", message_id="response:other", text="周长是48厘米"),
    ]:
        with pytest.raises(ValueError):
            verify_trust_evidence(
                current, first, review, json.dumps(dict(payload, outcome=outcome))
            )
