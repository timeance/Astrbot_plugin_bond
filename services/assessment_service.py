"""受限异步评估流水线；失败停止本次评分，不切换供应商或使用旧标量结果。"""

from __future__ import annotations

import asyncio
import json
import time
from dataclasses import dataclass
from collections import OrderedDict, deque

from .diagnostic_capture import (
    CURRENT,
    Capture,
    capture_content,
    capture_stage,
    interaction_capture,
    response_summary,
)

from ..core.assessment import (
    Interaction,
    Verdict,
    SYSTEM_PROMPT,
    is_control_command,
    locally_relevant,
    needs_review,
    parse_verdict,
    TRUST_CONTRACT,
    verify_trust_evidence,
)
from ..core.relation_policy import TRUST_EVENTS


@dataclass(frozen=True)
class AssessmentConfig:
    enabled: bool = False
    small_provider_id: str = ""
    large_provider_id: str = ""
    assessment_mode: str = "tiered"
    small_timeout_sec: float = 20
    large_timeout_sec: float = 30
    cooldown_sec: float = 120
    window_sec: float = 300
    window_max_calls: int = 5
    per_user_daily_small_cap: int = 30
    per_user_daily_large_cap: int = 8
    per_bot_daily_small_cap: int = 300
    per_bot_daily_large_cap: int = 100
    context_turns: int = 6
    context_chars: int = 4000
    context_events: int = 8
    context_days: int = 7

    def __post_init__(self):
        if type(self.enabled) is not bool:
            raise ValueError("enabled 必须是布尔值")
        if not isinstance(self.small_provider_id, str) or not isinstance(
            self.large_provider_id, str
        ):
            raise ValueError("Provider ID 必须是字符串")
        if self.assessment_mode not in {"single", "tiered"}:
            raise ValueError("未知评估模式")
        for name in (
            "small_timeout_sec",
            "large_timeout_sec",
            "cooldown_sec",
            "window_sec",
        ):
            import math

            value = getattr(self, name)
            if (
                type(value) not in (int, float)
                or not math.isfinite(value)
                or value <= 0
            ):
                raise ValueError(f"{name} 必须是有限正数")
        for name in (
            "per_user_daily_small_cap",
            "per_bot_daily_small_cap",
            "per_user_daily_large_cap",
            "per_bot_daily_large_cap",
            "window_max_calls",
        ):
            if type(getattr(self, name)) is not int or getattr(self, name) < 0:
                raise ValueError(f"{name} 必须是非负整数")
        for name, maximum in (
            ("context_turns", 20),
            ("context_chars", 20000),
            ("context_events", 20),
            ("context_days", 90),
        ):
            value = getattr(self, name)
            if type(value) is not int or not 0 <= value <= maximum:
                raise ValueError(f"{name} 应为 0..{maximum}")
        if self.enabled and not self.small_provider_id.strip():
            raise ValueError("启用评估必须指定 small_provider_id")


class AssessmentCapacity:
    """插件级在途上限；忙时丢弃候选，禁止创建无界等待队列。"""

    def __init__(self, limit=2):
        if type(limit) is not int or not 1 <= limit <= 32:
            raise ValueError("并发上限应为 1..32")
        self.limit, self.active = limit, 0
        self.budget_lock = asyncio.Lock()
        # 仅保存已入场的本人与 Bot 相关上下文；跨空间复用但按真实群严格隔离。
        self.recent = OrderedDict()


@dataclass(frozen=True)
class OutcomeCandidate:
    interaction: Interaction
    first: Verdict
    payload: str
    instructions: str
    revision: int
    created_at: float
    diagnostic_capture: Capture | None = None


class AssessmentService:
    def __init__(
        self,
        storage,
        favor,
        context,
        config,
        capacity,
        budget_stores,
        prompts=None,
        *,
        command_aliases=(),
    ):
        self.storage, self.favor, self.context = storage, favor, context
        self.config, self.capacity = config, capacity
        self.prompts = prompts
        self.pending = {}
        self.budget_stores = budget_stores
        self.command_aliases = tuple(command_aliases)
        self.outcome_candidates = OrderedDict()

    def is_command(self, text, *, handled=False):
        return is_control_command(text, self.command_aliases, handled=handled)

    def _outcome(self, interaction):
        key = (interaction.bot_id, interaction.group_id, interaction.user_id)
        return next(
            (
                dict(t)
                for t in self.capacity.recent.get(key, ())
                if t["role"] == "bot"
                and t["message_id"] == "response:" + interaction.message_id
            ),
            None,
        )

    async def _expire_outcomes(self):
        now = time.monotonic()
        for event_id, candidate in list(self.outcome_candidates.items()):
            if now - candidate.created_at <= 300:
                continue
            self.outcome_candidates.pop(event_id, None)
            await self.storage.finish_assessment(event_id, "abstained")
            self.favor.record_diagnostic(
                candidate.interaction.group_id,
                candidate.interaction.user_id,
                "assessment",
                event_id=event_id,
                status="abstained",
                reason="outcome_missing",
            )

    async def close_outcomes(self):
        pending, self.outcome_candidates = self.outcome_candidates, OrderedDict()
        for event_id, candidate in pending.items():
            await self.storage.finish_assessment(event_id, "cancelled")
            self.favor.record_diagnostic(
                candidate.interaction.group_id,
                candidate.interaction.user_id,
                "assessment",
                event_id=event_id,
                status="cancelled",
                reason="shutdown",
            )

    async def review_outcome(self, interaction):
        """仅由绑定本轮身份的回复钩子调度；候选一次消费，不持有等待任务。"""
        await self._expire_outcomes()
        candidate = self.outcome_candidates.get(interaction.event_id)
        if candidate is None or candidate.interaction != interaction:
            return "missing"
        key = (self.favor.group_key(interaction.group_id), interaction.user_id)
        if self.pending.get(key) == interaction.event_id:
            return "pending_outcome"
        self.outcome_candidates.pop(interaction.event_id, None)
        if key in self.pending or self.capacity.active >= self.capacity.limit:
            await self.storage.finish_assessment(interaction.event_id, "busy")
            self.favor.record_diagnostic(
                interaction.group_id,
                interaction.user_id,
                "assessment",
                event_id=interaction.event_id,
                status="busy",
                reason="capacity",
            )
            return "busy"
        self.pending[key] = interaction.event_id
        self.capacity.active += 1
        try:
            return await self._review_outcome(candidate)
        finally:
            self.pending.pop(key, None)
            self.capacity.active -= 1

    async def _review_outcome(self, candidate):
        interaction, cfg = candidate.interaction, self.config
        token = CURRENT.set(candidate.diagnostic_capture)
        status, reason = "abstained", "insufficient_evidence"
        try:
            state = await self.favor.temporary_state(
                interaction.group_id, interaction.user_id
            )
            if state["active"] or state["revision"] != candidate.revision:
                status, reason = "temporary", "temporary"
                return status
            outcome = self._outcome(interaction)
            if not outcome:
                reason = "outcome_missing"
                return status
            data = json.loads(candidate.payload)
            data["outcome"] = outcome
            data["candidate_event_type"] = candidate.first.event_type
            payload = json.dumps(data, ensure_ascii=False)
            reviewed = await self._call(
                cfg.large_provider_id,
                cfg.large_timeout_sec,
                interaction,
                "large",
                candidate.instructions + TRUST_CONTRACT + "\n输入：" + payload,
            )
            if reviewed is None:
                reason = "review_unavailable"
                return status
            try:
                proof = verify_trust_evidence(
                    interaction, candidate.first, reviewed, payload
                )
            except (ValueError, KeyError, TypeError):
                return status
            change = await self.favor.apply_relation_event(
                interaction.group_id,
                interaction.user_id,
                reviewed.event_type,
                event_id=proof.event_id,
                reason=reviewed.event_type,
                message=reviewed.evidence,
                cooldown_sec=0,
                expected_revision=candidate.revision,
                trust_evidence=proof,
            )
            status = (
                "accepted"
                if not change["skipped"] and any(change["delta"].values())
                else "unchanged"
            )
            reason = "outcome_verified"
            return status
        except asyncio.CancelledError:
            status, reason = "cancelled", "shutdown"
            raise
        except Exception:
            status, reason = "failed", "error"
            return status
        finally:
            await self.storage.finish_assessment(interaction.event_id, status)
            self.favor.record_diagnostic(
                interaction.group_id,
                interaction.user_id,
                "assessment",
                event_id=interaction.event_id,
                status=status,
                reason=reason,
                event_type=candidate.first.event_type,
            )
            CURRENT.reset(token)

    async def today_usage(self, *, now=None):
        """按 UTC 汇总同 Bot 两个持久空间；配额来自本 bundle 的运行配置。"""
        from datetime import datetime, timedelta, timezone

        now = time.time() if now is None else now
        today = datetime.fromtimestamp(now, timezone.utc).date()
        counts = {"small": 0, "large": 0}
        async with self.capacity.budget_lock:
            stores = (
                list(await self.budget_stores())
                if self.budget_stores
                else [self.storage]
            )
            if self.storage not in stores:
                stores.append(self.storage)
            for store in stores:
                for tier, count in (
                    await store.assessment_day_counts(today.isoformat())
                ).items():
                    counts[tier] += count
        return dict(
            day=today.isoformat(),
            timezone="UTC",
            reset_at=datetime.combine(
                today + timedelta(days=1), datetime.min.time(), timezone.utc
            ).timestamp(),
            initial=dict(used=counts["small"], cap=self.config.per_bot_daily_small_cap),
            review=dict(used=counts["large"], cap=self.config.per_bot_daily_large_cap),
        )

    def _remember(self, interaction, role, text, message_id, reply=None):
        if (
            not self.config.enabled
            or not self.config.context_turns
            or not self.config.context_days
            or not text
        ):
            return
        key = (interaction.bot_id, interaction.group_id, interaction.user_id)
        recent = self.capacity.recent
        turns = recent.pop(key, deque(maxlen=20))
        item = dict(
            role=role,
            message_id=message_id,
            text=text[:2000],
            ts=time.time(),
            reply=reply,
        )
        if not any(t["message_id"] == message_id and t["role"] == role for t in turns):
            turns.append(item)
        recent[key] = turns
        while len(recent) > 128:
            recent.popitem(last=False)

    def remember_admitted_interaction(self, interaction):
        """由可信监听入口在调度前记入；保证先到的 Bot 回复仍可绑定当前成员。"""
        if interaction.bot_id != self.storage.bot_id:
            return
        reply = (
            dict(
                message_id=interaction.reply_message_id,
                sender=interaction.reply_sender_id,
                text=interaction.reply_text,
            )
            if interaction.reply_message_id
            else None
        )
        self._remember(
            interaction, "user", interaction.text, interaction.message_id, reply
        )

    def remember_bot_reply(self, interaction, text):
        """宿主响应钩子传入可信目标 Bot 给本成员的实际回复，不读取第三方会话。"""
        if interaction.bot_id != self.storage.bot_id:
            return
        key = (interaction.bot_id, interaction.group_id, interaction.user_id)
        turns = self.capacity.recent.get(key, ())
        if not any(
            t["role"] == "user" and t["message_id"] == interaction.message_id
            for t in turns
        ):
            return
        self._remember(interaction, "bot", text, "response:" + interaction.message_id)

    async def _snapshot(self, interaction):
        cfg = self.config
        reply = (
            dict(
                message_id=interaction.reply_message_id,
                sender=interaction.reply_sender_id,
                text=interaction.reply_text[: cfg.context_chars],
            )
            if interaction.reply_message_id
            else None
        )
        key = (interaction.bot_id, interaction.group_id, interaction.user_id)
        turns = [
            dict(t)
            for t in self.capacity.recent.get(key, ())
            if time.time() - t["ts"] <= cfg.context_days * 86400
            and t["message_id"]
            not in {interaction.message_id, "response:" + interaction.message_id}
        ]
        self._remember(
            interaction, "user", interaction.text, interaction.message_id, reply
        )
        events = (
            await self.storage.assessment_context_events(
                self.favor.group_key(interaction.group_id),
                interaction.user_id,
                origin_group_id=interaction.group_id,
                limit=cfg.context_events,
                days=cfg.context_days,
            )
            if cfg.context_events and cfg.context_days
            else []
        )
        # 只收取存储提供的受限证据摘要；原始群过滤须在 SQL 分页之前执行。
        scored = []
        for event in events[: cfg.context_events]:
            scored.append(
                {
                    k: event[k]
                    for k in ("event_id", "ts", "reason", "message")
                    if k in event
                }
            )
        remaining = max(0, cfg.context_chars - (len(reply["text"]) if reply else 0))
        bounded_events, bounded_turns = [], []
        bounded_boundary = []
        boundary = await self.storage.boundary_evidence_context(
            self.favor.group_key(interaction.group_id),
            interaction.user_id,
            origin_group_id=interaction.group_id,
        )
        # 固定14天证据窗口独立于普通聊天回看天数；仍受总字符预算约束。
        for item in boundary:
            anchor = dict(
                role="bot",
                message_id=item["reference_id"],
                text=item["reference_excerpt"],
                ts=item["reference_at"],
                source_event_id=item["event_id"],
            )
            add_anchor = (
                item["event_type"] == "boundary_respected"
                and not item["invalidated"]
                and not item["reversed"]
                and not any(
                    turn["message_id"] == anchor["message_id"] for turn in bounded_turns
                )
            )
            cost = len(json.dumps(item, ensure_ascii=False)) + (
                len(json.dumps(anchor, ensure_ascii=False)) if add_anchor else 0
            )
            if cost <= remaining:
                bounded_boundary.append(item)
                if add_anchor:
                    bounded_turns.append(anchor)
                remaining -= cost
        # 证据摘要跨日保留优先级，余量用于最近相关发言；不截断当前证据。
        for item in scored:
            cost = len(json.dumps(item, ensure_ascii=False))
            if cost <= remaining:
                bounded_events.append(item)
                remaining -= cost
        for item in reversed(turns[-cfg.context_turns :] if cfg.context_turns else []):
            if any(turn["message_id"] == item["message_id"] for turn in bounded_turns):
                continue
            cost = len(json.dumps(item, ensure_ascii=False))
            if cost <= remaining:
                bounded_turns.append(item)
                remaining -= cost
        return json.dumps(
            dict(
                target_bot=interaction.bot_id,
                sender=interaction.user_id,
                text=interaction.text,
                trusted_metadata=dict(
                    bot_id=interaction.bot_id,
                    group_id=interaction.group_id,
                    sender_id=interaction.user_id,
                    message_id=interaction.message_id,
                    observed_at=time.time(),
                    reply=reply,
                ),
                recent_turns=list(reversed(bounded_turns)),
                scored_events=bounded_events,
                boundary_evidence=bounded_boundary,
            ),
            ensure_ascii=False,
        )

    async def _reserve_call(self, interaction, tier, provider_id):
        cfg = self.config
        user_cap = getattr(cfg, f"per_user_daily_{tier}_cap")
        bot_cap = getattr(cfg, f"per_bot_daily_{tier}_cap")
        async with self.capacity.budget_lock:
            stores = list(await self.budget_stores())
            if self.storage not in stores:
                stores.append(self.storage)
            # 同一个稳定消息在切换数据空间后也不得再次调用同一级模型。
            for store in stores:
                if await store.assessment_call_exists(interaction.event_id, tier):
                    return None
            counts = [
                await store.assessment_call_counts(
                    interaction.user_id, tier, window_sec=cfg.window_sec
                )
                for store in stores
            ]
            if (
                sum(c[0] for c in counts) >= bot_cap
                or sum(c[1] for c in counts) >= user_cap
                or (
                    tier == "small"
                    and sum(c[2] for c in counts) >= cfg.window_max_calls
                )
            ):
                return None
            return await self.storage.reserve_assessment_call(
                interaction.event_id,
                interaction.group_id,
                interaction.user_id,
                tier,
                provider_id,
                user_cap,
                bot_cap,
                window_sec=cfg.window_sec,
                window_max_calls=cfg.window_max_calls,
            )

    async def _call(self, provider_id, timeout, interaction, tier, prompt):
        started = time.perf_counter() if self.favor.diagnostics_enabled else 0

        async def finish(call_id, status, tokens):
            with capture_stage("call_save", tier=tier):
                await self.storage.finish_assessment_call(call_id, status, tokens)
            if self.favor.diagnostics_enabled:
                self.favor.record_diagnostic(
                    interaction.group_id,
                    interaction.user_id,
                    "call",
                    event_id=interaction.event_id,
                    tier=tier,
                    status=status,
                    tokens=tokens,
                    elapsed_ms=(time.perf_counter() - started) * 1000,
                )

        # 无 Provider 时没有实际调用，不消耗预算。
        try:
            provider = self.context.get_provider_by_id(provider_id)
        except Exception:
            provider = None
        if provider is None:
            self.favor.record_diagnostic(
                interaction.group_id,
                interaction.user_id,
                "call",
                event_id=interaction.event_id,
                tier=tier,
                status="skipped",
                reason="unavailable",
            )
            return None
        call_id = await self._reserve_call(interaction, tier, provider_id)
        if call_id is None:
            self.favor.record_diagnostic(
                interaction.group_id,
                interaction.user_id,
                "call",
                event_id=interaction.event_id,
                tier=tier,
                status="budget",
            )
            return None
        try:
            capture_content("evaluation", {"tier": tier, "prompt": prompt})
            with capture_stage("model_call", tier=tier) as summary:
                response = await asyncio.wait_for(
                    provider.text_chat(prompt=prompt), timeout
                )
                if summary is not None:
                    summary.update(response_summary(response))
            capture_content(
                "evaluation",
                {"tier": tier, "output": getattr(response, "completion_text", None)},
            )
            usage = getattr(response, "usage", None)
            tokens = getattr(usage, "total", None) if usage is not None else None
            try:
                result = parse_verdict(response.completion_text, interaction)
            except (ValueError, TypeError):
                await finish(call_id, "invalid", tokens)
                return None
            await finish(call_id, "ok", tokens)
            return result
        except asyncio.CancelledError:
            await finish(call_id, "cancelled", None)
            raise
        except Exception as exc:
            status = "timeout" if isinstance(exc, asyncio.TimeoutError) else "failed"
            await finish(call_id, status, None)
            return None

    async def assess(
        self,
        interaction: Interaction,
        *,
        directed: bool,
        admission_state=None,
        command_handled=False,
    ):
        if not self.favor.diagnostics_enabled:
            status = await self._assess(
                interaction,
                directed=directed,
                admission_state=admission_state,
                command_handled=command_handled,
            )
            if status == "pending_outcome" and self._outcome(interaction):
                status = await self.review_outcome(interaction)
            return status
        started, status, trace = time.perf_counter(), "failed", {}
        capture = interaction_capture(self.favor, interaction)
        inherited = CURRENT.get() is capture and capture is not None
        token = CURRENT.set(capture)
        if not inherited and directed:
            capture_content(
                "chat", {"text": interaction.text, "reply_text": interaction.reply_text}
            )
        try:
            status = await self._assess(
                interaction,
                directed=directed,
                admission_state=admission_state,
                trace=trace,
                command_handled=command_handled,
            )
            if status == "pending_outcome" and self._outcome(interaction):
                status = await self.review_outcome(interaction)
                trace["reason"] = "outcome_verified" if status == "accepted" else status
            return status
        except asyncio.CancelledError:
            status = "cancelled"
            raise
        finally:
            self.favor.record_diagnostic(
                interaction.group_id,
                interaction.user_id,
                "assessment",
                event_id=interaction.event_id,
                status=status,
                elapsed_ms=(time.perf_counter() - started) * 1000,
                **trace,
            )
            CURRENT.reset(token)

    async def _assess(
        self,
        interaction: Interaction,
        *,
        directed: bool,
        admission_state=None,
        trace=None,
        command_handled=False,
    ):
        cfg = self.config
        if interaction.bot_id != self.storage.bot_id:
            raise ValueError("评估 Bot 与数据库身份不符")
        if not cfg.enabled:
            return "disabled"
        await self._expire_outcomes()
        if self.is_command(interaction.text, handled=command_handled):
            if trace is not None:
                trace["reason"] = "excluded_command"
            await self.storage.record_assessment_skip(interaction, "filtered")
            return "filtered"
        if not locally_relevant(interaction.text, directed):
            if trace is not None:
                trace["reason"] = "not_directed" if not directed else "filtered"
            await self.storage.record_assessment_skip(interaction, "filtered")
            return "filtered"
        temporary = await self.favor.temporary_state(
            interaction.group_id, interaction.user_id
        )
        if temporary["active"] or (
            admission_state is not None
            and (
                admission_state["active"]
                or admission_state["revision"] != temporary["revision"]
            )
        ):
            await self.storage.record_assessment_skip(interaction, "temporary")
            return "temporary"
        key = (self.favor.group_key(interaction.group_id), interaction.user_id)
        if key in self.pending or self.capacity.active >= self.capacity.limit:
            await self.storage.record_assessment_skip(interaction, "busy")
            return "busy"
        self.pending[key] = interaction.event_id
        self.capacity.active += 1
        claimed = False
        try:
            claimed = await self.storage.claim_assessment(
                interaction.event_id, key[0], key[1], 0
            )
            if not claimed:
                return "duplicate_or_cooldown"
            # 同一事件的小模型与复核共享一次模板快照；损坏配置不触发调用。
            instructions = (
                self.prompts.resolve(
                    "assessment", interaction.bot_id, interaction.group_id
                )
                if self.prompts is not None
                else SYSTEM_PROMPT
            )
            payload = await self._snapshot(interaction)
            frozen_prompt = instructions + TRUST_CONTRACT + "\n输入：" + payload
            verdict = await self._call(
                cfg.small_provider_id,
                cfg.small_timeout_sec,
                interaction,
                "small",
                frozen_prompt,
            )
            if verdict is None:
                status = "failed"
            else:
                first_verdict = verdict
                trust_evidence = None
                review = verdict.should_update and needs_review(
                    verdict, interaction.text
                )
                current = await self.favor.temporary_state(
                    interaction.group_id, interaction.user_id
                )
                if current["active"] or current["revision"] != temporary["revision"]:
                    await self.storage.finish_assessment(
                        interaction.event_id, "temporary"
                    )
                    return "temporary"
                if verdict.should_update and (
                    verdict.requires_outcome
                    or verdict.event_type == "verified_cooperation"
                ):
                    status = "abstained"
                    reference_valid = any(
                        turn["role"] == "bot"
                        and turn["message_id"] == verdict.reference_message_id
                        and verdict.reference_excerpt in turn["text"]
                        for turn in json.loads(payload)["recent_turns"]
                    )
                    if (
                        verdict.confidence >= 0.9
                        and reference_valid
                        and cfg.assessment_mode == "tiered"
                        and cfg.large_provider_id
                        and cfg.context_turns
                        and cfg.context_days
                        and len(self.outcome_candidates) < 128
                    ):
                        candidate = OutcomeCandidate(
                            interaction,
                            verdict,
                            payload,
                            instructions,
                            temporary["revision"],
                            time.monotonic(),
                            CURRENT.get(),
                        )
                        if self._outcome(interaction):
                            return await self._review_outcome(candidate)
                        self.outcome_candidates[interaction.event_id] = candidate
                        status = "pending_outcome"
                    if trace is not None:
                        trace.update(
                            event_type=verdict.event_type,
                            reason=(
                                "trust_candidate"
                                if status == "pending_outcome"
                                else (
                                    "insufficient_evidence"
                                    if not reference_valid
                                    else (
                                        "capacity"
                                        if len(self.outcome_candidates) >= 128
                                        else "review_unavailable"
                                    )
                                )
                            ),
                        )
                    await self.storage.finish_assessment(interaction.event_id, status)
                    return status
                if review:
                    verdict = (
                        await self._call(
                            cfg.large_provider_id,
                            cfg.large_timeout_sec,
                            interaction,
                            "large",
                            frozen_prompt,
                        )
                        if cfg.assessment_mode == "tiered" and cfg.large_provider_id
                        else None
                    )
                if verdict is not None and (
                    first_verdict.event_type in TRUST_EVENTS
                    or verdict.event_type in TRUST_EVENTS
                ):
                    try:
                        # 单模型模式、复核升级为新的信任类别或引用不一致均不计 T。
                        if not review:
                            raise ValueError("缺少独立复核")
                        trust_evidence = verify_trust_evidence(
                            interaction, first_verdict, verdict, payload
                        )
                    except (ValueError, KeyError, TypeError):
                        verdict = None
                        if trace is not None:
                            trace["reason"] = "insufficient_evidence"
                if trace is not None and verdict is not None:
                    trace.update(
                        event_type=verdict.event_type, confidence=verdict.confidence
                    )
                if (
                    verdict is None
                    or verdict.confidence < 0.8
                    or verdict.event_type == "uncertain"
                    or not verdict.should_update
                ):
                    status = "abstained"
                else:
                    change = await self.favor.apply_relation_event(
                        interaction.group_id,
                        interaction.user_id,
                        verdict.event_type,
                        event_id=(
                            trust_evidence.event_id
                            if trust_evidence
                            else interaction.event_id
                        ),
                        reason=verdict.event_type,
                        message=verdict.evidence,
                        # 初评窗口由持久化调用账本控制；提交仅检查稳定 ID、额度及临时关系修订。
                        cooldown_sec=0,
                        expected_revision=temporary["revision"],
                        trust_evidence=trust_evidence,
                    )
                    status = (
                        "accepted"
                        if not change["skipped"] and any(change["delta"].values())
                        else "unchanged"
                    )
            await self.storage.finish_assessment(interaction.event_id, status)
            return status
        except asyncio.CancelledError:
            if claimed:
                await self.storage.finish_assessment(interaction.event_id, "cancelled")
            raise
        except Exception:
            if claimed:
                await self.storage.finish_assessment(interaction.event_id, "failed")
            return "failed"
        finally:
            self.pending.pop(key, None)
            self.capacity.active -= 1

    async def stats(self):
        return await self.storage.assessment_stats()
