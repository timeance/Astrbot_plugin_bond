"""心弦好感度 - 事件监听 handler。

on_group_message：调度直接互动评估及可选的群聊活跃熟悉度。
on_llm_request：向 system_prompt 注入好感度档案。
身份一律从事件取（get_sender_id/get_group_id），不解析任何注入文本。
"""

from __future__ import annotations

import asyncio
import json
from dataclasses import dataclass

from astrbot.api import logger
from astrbot.api.event import AstrMessageEvent
from astrbot.api.provider import ProviderRequest

from ..core.assessment import Interaction, is_control_command, locally_relevant
from ..core.taskregistry import TaskRegistry
from ..core.scope import event_bot_id
from ..services.diagnostic_capture import (
    CURRENT,
    begin_bound_stage,
    capture_stage,
    event_capture,
    finish_bound_stage,
    record_bound_response,
    request_content,
    response_summary,
)
from ..services.favor_service import FavorService
from ..services.impression_service import ImpressionService
from ..services.inject_service import InjectService
from ..services.judge_service import JudgeService

try:  # 消息组件（兼容新旧导入路径）
    from astrbot.api.message_components import At, Reply
except ImportError:  # pragma: no cover
    from astrbot.core.message.components import At, Reply


@dataclass
class Deps:
    """监听器依赖包（由 main.py 装配）。"""

    favor: FavorService
    judge: JudgeService
    inject: InjectService
    registry: TaskRegistry  # 与插件卸载共享同一注册表
    impressions: ImpressionService | None = None
    inject_enabled: bool = True
    memory_count: int = 3
    memory_days: int = 7
    memory_sig_threshold: float = 0.0
    memory_sig_window_mult: float = 1.0
    # §6.6 情绪耦合（v1.31.0）：context 供跨插件取麦麦 facade；
    # 开关只控本侧调用，麦麦侧两个总开关任一关闭桥也自动空转
    context: object | None = None
    emotion_coupling: bool = True
    assessment: object | None = None
    prompts: object | None = None
    bot_id: str = ""
    passive_activity: object | None = None
    titles: object | None = None


@dataclass(frozen=True)
class AssessmentEvent:
    """排队时固定可信身份，后台不再引用可变的平台事件。"""

    group_id: str
    user_id: str
    bot_id: str
    unified_msg_origin: str
    platform_name: str
    message_id: str = ""

    def get_group_id(self):
        return self.group_id

    def get_sender_id(self):
        return self.user_id

    def get_self_id(self):
        return self.bot_id

    def get_platform_name(self):
        return self.platform_name


@dataclass(frozen=True)
class RelationSnapshot:
    """本轮实际发送的完整关系资料；不保留可变记录或平台事件。"""

    block: str
    familiarity: float
    affinity: float
    trust: float
    bands: tuple
    term: str
    bot_id: str
    scope_mode: str
    group_id: str
    user_id: str
    captured_at: float
    materials_json: str = "{}"


def _message_identity(event):
    """仅以平台身份与消息编号绑定；缺编号时限于当前事件实例。"""
    return (
        event_bot_id(event),
        str(event.get_group_id() or ""),
        str(event.get_sender_id() or ""),
        str(event.get_platform_name() or ""),
        str(getattr(getattr(event, "message_obj", None), "message_id", "") or ""),
    )


async def _freeze_relation(deps, event):
    """先冻结再调度评估；同一事件的重试共享结果，失败也不改为事后读库。"""
    from ..core.scope import is_account_id

    identity = _message_identity(event)
    binding = getattr(event, "_bond_relation_binding", None)
    if isinstance(binding, tuple) and len(binding) == 3 and binding[0] == identity:
        return binding[1], await asyncio.shield(binding[2])
    future = asyncio.get_running_loop().create_future()
    event._bond_relation_binding = (identity, deps, future)
    try:
        if (
            not deps.inject_enabled
            or not all(is_account_id(value) for value in identity[:3])
            or identity[0] != deps.bot_id
        ):
            snapshot = None
        else:
            group_id, user_id = identity[1:3]
            selection = []
            rec, events, captured_at = await deps.favor.read_relation_snapshot(
                group_id,
                user_id,
                count=deps.memory_count,
                days=deps.memory_days,
                sig_threshold=deps.memory_sig_threshold,
                sig_window_mult=deps.memory_sig_window_mult,
                selection=selection,
            )
            template = deps.prompts.behavior_override(deps.bot_id, group_id)
            description = deps.favor.describe_relation(
                rec.familiarity, rec.favor, rec.trust
            )
            materials = deps.inject.build_relation_materials(
                template,
                relationship=description.text,
                impression=rec.impression,
                events=events,
                configured_master=deps.favor.is_master(user_id),
                identity=dict(
                    bot_id=identity[0],
                    scope_mode=deps.favor.scope_mode,
                    group_id=group_id,
                    user_id=user_id,
                ),
                captured_at=captured_at,
                selection=selection,
                impression_valid=rec.impression_valid,
                impression_origin=rec.impression_origin,
            )
            block = materials.pop("block")
            snapshot = RelationSnapshot(
                block,
                rec.familiarity,
                rec.favor,
                rec.trust,
                tuple(description.bands or ()),
                description.key,
                identity[0],
                deps.favor.scope_mode,
                group_id,
                user_id,
                captured_at,
                json.dumps(materials, ensure_ascii=False),
            )
        future.set_result(snapshot)
        return deps, snapshot
    except BaseException as exc:
        # 捕获失败后本轮跳过，不能在后台写入后重读出另一份资料。
        future.set_result(None)
        if isinstance(exc, (KeyboardInterrupt, SystemExit, asyncio.CancelledError)):
            raise
        logger.warning("[Bond] 关系快照失败，本轮跳过注入（不影响对话）", exc_info=True)
        return deps, None


def _chain_flags(event: AstrMessageEvent) -> tuple[bool, bool]:
    """只接受无冲突的当前 Bot 指向；缺失或多来源时让关系评估弃权。"""
    from ..core.scope import is_account_id

    self_id = str(event.get_self_id() or "")
    if not is_account_id(self_id) and not (
        getattr(event, "get_platform_name", lambda: "")() == "qq_official"
        and self_id in {"qq_official", "unknown_selfid"}
    ):
        return False, False
    chain = getattr(getattr(event, "message_obj", None), "message", None) or []
    ats = [c for c in chain if isinstance(c, At)]
    replies = [c for c in chain if isinstance(c, Reply)]
    if any(str(getattr(c, "qq", "")) != self_id for c in ats):
        return False, False
    source_ids = set()
    for reply in replies:
        if str(getattr(reply, "sender_id", "")) != self_id:
            return False, False
        source_id = getattr(reply, "id", None)
        if type(source_id) not in (str, int):
            return False, False
        source_id = str(source_id)
        if not source_id.strip() or source_id == "0" or len(source_id) > 200:
            return False, False
        source_ids.add(source_id)
    if len(source_ids) > 1:
        return False, False
    return bool(ats), bool(replies)


def _reply_metadata(event):
    """只读取已通过结构冲突检查的目标 Bot 引用，不从引文解析身份。"""
    if not _chain_flags(event)[1]:
        return {}
    reply = next(c for c in event.message_obj.message if isinstance(c, Reply))
    text = getattr(reply, "message_str", None)
    if not isinstance(text, str):
        text = getattr(reply, "text", "")
    return dict(
        reply_message_id=str(reply.id),
        reply_sender_id=event_bot_id(event),
        reply_text=text[:2000] if isinstance(text, str) else "",
    )


async def submit_group_candidate(runtime, event):
    # Platform notices can have adapter-generated IDs; only ordinary messages qualify.
    raw = getattr(event.message_obj, "raw_message", None)
    bot, group, member, platform, message_id = _message_identity(event)
    if platform == "aiocqhttp":
        read = getattr(raw, "get", None)
        if (
            not callable(read)
            or read("post_type") != "message"
            or read("message_type") != "group"
        ):
            return "invalid"
        source = (
            str(read(k)) for k in ("self_id", "group_id", "user_id", "message_id")
        )
        expected = (bot, group, member, message_id)
    elif platform == "lark":
        if getattr(raw, "chat_type", None) != "group":
            return "invalid"
        source = (str(getattr(raw, k, "")) for k in ("chat_id", "message_id"))
        expected = (group, message_id)
    elif platform == "qq_official":
        author = getattr(raw, "author", None)
        source = (
            str(getattr(raw, "group_openid", "")),
            str(getattr(author, "member_openid", "")),
            str(getattr(raw, "id", "")),
        )
        expected = (group, member, message_id)
    else:
        return "invalid"
    if message_id in ("", "0") or len(message_id) > 200 or tuple(source) != expected:
        return "invalid"
    text = event.message_str
    if (
        type(text) is not str
        or len(text) > 2000
        or text != event.message_obj.message_str
        or not locally_relevant(text, any(_chain_flags(event)))
    ):
        return "filtered"
    interaction = Interaction(
        bot, group, member, platform, message_id, text, **_reply_metadata(event)
    )
    deps = await runtime.select(bot)
    if is_control_command(
        text,
        getattr(deps.assessment, "command_aliases", ()),
        handled=getattr(event, "_bond_cmd_done", False),
    ):
        return "filtered"
    if (
        not deps.assessment
        or not deps.assessment.config.enabled
        or deps.registry.closed
    ):
        return "disabled"
    # Share the native listener's pre-assessment snapshot and persistent claim ID.
    deps, _ = await _freeze_relation(deps, event)
    if deps.registry.closed:
        return "disabled"
    state = await deps.favor.temporary_state(group, member)
    if state["active"]:
        return "temporary"
    event._bond_assessment_binding = (deps, interaction)
    deps.assessment.remember_admitted_interaction(interaction)
    capture = event_capture(deps, event)
    if capture is not None:
        capture.content("chat", {"text": text, "reply_text": interaction.reply_text})
    token = CURRENT.set(capture)
    try:
        return await deps.registry.spawn(
            deps.assessment.assess(interaction, directed=True, admission_state=state),
            name=f"external-assessment:{group}/{member}",
        )
    finally:
        CURRENT.reset(token)


async def on_llm_response(deps: Deps, event: AstrMessageEvent, response) -> None:
    """使用入场时冻结的服务与身份，不按回复完成时的配置重新选择空间。"""
    record_bound_response(event, response)
    binding = getattr(event, "_bond_assessment_binding", None)
    if not isinstance(binding, tuple) or len(binding) != 2 or binding[0] is not deps:
        return
    interaction = binding[1]
    if not isinstance(interaction, Interaction):
        return
    text = getattr(response, "completion_text", None)
    if getattr(response, "tools_call_name", None):
        return
    if deps.assessment is not None and isinstance(text, str) and text:
        deps.assessment.remember_bot_reply(interaction, text)
        if interaction.event_id in getattr(deps.assessment, "outcome_candidates", {}):
            deps.registry.spawn(
                deps.assessment.review_outcome(interaction),
                name=f"trust-outcome:{interaction.group_id}/{interaction.user_id}",
            )


async def on_agent_begin(event, run_context):
    if getattr(getattr(run_context, "context", None), "event", None) is event:
        begin_bound_stage(event, "main_agent", run_context=run_context)


async def on_agent_done(event, run_context, response):
    if getattr(getattr(run_context, "context", None), "event", None) is not event:
        return
    reason = getattr(run_context, "run_end_reason", None) or "unknown"
    statuses = {
        "completed": "ok",
        "error": "failed",
        "cancelled": "cancelled",
        "max_steps": "limited",
    }
    finish_bound_stage(
        event,
        "main_agent",
        statuses.get(reason, "observed"),
        run_context=run_context,
        end_reason=reason if reason in statuses else "unknown",
        **response_summary(response),
    )


async def on_decorating_result(event):
    begin_bound_stage(event, "platform_send")


async def after_message_sent(event):
    # 宿主捕获适配器发送异常后仍可能触发本钩子。
    finish_bound_stage(event, "platform_send", "stage_finished")


# X10：后台评审任务经 Deps.registry（TaskRegistry）发起——裸 create_task
# 只被事件循环弱引用可能被 GC 中途回收，且卸载时需 cancel_and_wait


async def on_group_message(
    deps: Deps, event: AstrMessageEvent, *, ignored_ids=()
) -> None:
    """群消息入口：独立调度互动评估和被动熟悉度，各自处理开关与冷却。

    评审是事后打分（评的是已说出口的话），结果只影响下一条消息的注入——
    因此整个评审+落库放后台任务，不阻塞本条消息的回复链路（AstrBot 的
    pipeline 按 stage 串行 await，同步评审会让 @ 消息先卡一次评审 LLM 调用）。
    评审本身 fail-silent：后台任务的异常只记日志。
    """
    group_id, user_id = event.get_group_id(), event.get_sender_id()
    if not group_id or not user_id:
        return
    if user_id == str(event.get_self_id() or ""):
        return  # 自己的消息不计

    # 消息链与文本在调度前取好（事件对象在后台任务里不再可靠）
    try:
        _nick = event.get_sender_name()
    except Exception:
        # 部分适配器无该访问器/抛错：昵称缺席只影响显示名,不阻断评审
        _nick = None
    from ..core.member_names import event_names

    nickname, card = event_names(event)
    # 保留平台原文用于证据校验，不把清洗后的字符串伪装成原始证据。
    text = event.message_str or ""
    has_at_bot, is_reply_bot = _chain_flags(event)
    reply_metadata = _reply_metadata(event)
    original_event = event
    command_handled = is_control_command(
        text,
        getattr(deps.assessment, "command_aliases", ()),
        handled=getattr(event, "_bond_cmd_done", False),
    )
    title_interaction = not command_handled and not text.lstrip().startswith(
        ("/", "!", "！")
    )
    passive_batch = None
    passive_activity = getattr(deps, "passive_activity", None)
    if (
        passive_activity is not None
        and event_bot_id(event) == deps.bot_id == passive_activity.bot_id
    ):
        try:
            passive_batch = passive_activity.observe(
                str(group_id),
                str(user_id),
                platform=str(event.get_platform_name() or ""),
                message_id=str(getattr(event.message_obj, "message_id", "") or ""),
                mentioned=has_at_bot,
                has_content=bool(text.strip() or event.message_obj.message),
                ignored_ids=ignored_ids,
            )
        except Exception:
            logger.warning("[Bond] 群聊活跃观察失败，继续正常对话")
    diagnostic_capture = event_capture(deps, original_event)
    if diagnostic_capture is not None and (has_at_bot or is_reply_bot):
        diagnostic_capture.content(
            "chat", {"text": text, "reply_text": reply_metadata.get("reply_text", "")}
        )
    event = AssessmentEvent(
        str(group_id),
        str(user_id),
        event_bot_id(event),
        str(getattr(event, "unified_msg_origin", "") or ""),
        str(event.get_platform_name() or ""),
        str(getattr(event.message_obj, "message_id", "") or ""),
    )

    # 必须先于本消息任何后台评估与印象写入，不能挪到请求钩子。
    await _freeze_relation(deps, original_event)
    if passive_activity is not None:
        passive_activity.schedule(passive_batch, deps.favor, deps.registry)
    admission_state = await deps.favor.temporary_state(group_id, user_id)
    admitted_interaction = None
    if (
        deps.assessment is not None
        and deps.assessment.config.enabled
        and (has_at_bot or is_reply_bot)
        and not admission_state["active"]
        and not command_handled
    ):
        if locally_relevant(text, True):
            try:
                admitted_interaction = Interaction(
                    event.bot_id,
                    event.group_id,
                    event.user_id,
                    event.platform_name,
                    event.message_id,
                    text,
                    **reply_metadata,
                )
                original_event._bond_assessment_binding = (deps, admitted_interaction)
                deps.assessment.remember_admitted_interaction(admitted_interaction)
            except (ValueError, TypeError):
                admitted_interaction = None

    async def _bg() -> None:
        diagnostic_token = CURRENT.set(diagnostic_capture)
        try:
            await deps.favor.observe_member(group_id, user_id)
            await deps.favor.update_member_names(
                str(group_id), str(user_id), nickname, card
            )
            assessment_enabled = (
                deps.assessment is not None and deps.assessment.config.enabled
            )
            if assessment_enabled and text.strip():
                interaction = admitted_interaction or Interaction(
                    event.bot_id,
                    event.group_id,
                    event.user_id,
                    event.platform_name,
                    event.message_id,
                    text,
                    **reply_metadata,
                )
                status = await deps.assessment.assess(
                    interaction,
                    directed=has_at_bot or is_reply_bot,
                    admission_state=admission_state,
                    **({"command_handled": True} if command_handled else {}),
                )
                if status == "accepted" and deps.impressions is not None:
                    await deps.impressions.maybe_refresh(
                        group_id, user_id, umo=event.unified_msg_origin
                    )
            elif diagnostic_capture is not None:
                deps.favor.record_diagnostic(
                    group_id,
                    user_id,
                    "assessment",
                    status="filtered" if assessment_enabled else "disabled",
                    reason="empty" if assessment_enabled else "disabled",
                )
        except Exception:
            # 意外异常属疑难：warning 必须带堆栈，否则后台静默死因不可查
            logger.warning(
                "[八千代] 后台评估任务异常（忽略，不影响对话）", exc_info=True
            )

        finally:
            CURRENT.reset(diagnostic_token)

        # 普通群消息也观察跨桶；取消卸载时不再发起后续后台工作。
        if deps.titles is not None and title_interaction:
            title_token = CURRENT.set(diagnostic_capture)
            try:
                await deps.titles.observe(event)
            finally:
                CURRENT.reset(title_token)

    deps.registry.spawn(_bg(), name=f"judge:{group_id}/{user_id}")


def clear_relation_injection(req, *, event=None):
    """清除本插件上次完整注入的块，即使本轮不注入也不能遗留其他成员资料。"""
    marker = getattr(req, "_bond_injected_snapshot", None)
    if not isinstance(marker, RelationSnapshot):
        # 同事件重建请求可能只复制文本；仅用已冻结的可信快照识别完整块。
        binding = getattr(event, "_bond_relation_binding", None)
        if (
            isinstance(binding, tuple)
            and len(binding) == 3
            and isinstance(binding[2], asyncio.Future)
            and binding[2].done()
            and not binding[2].cancelled()
        ):
            try:
                if binding[0] == _message_identity(event):
                    marker = binding[2].result()
            except Exception:
                pass
    if not isinstance(marker, RelationSnapshot) or not marker.block:
        return
    current = getattr(req, "system_prompt", "") or ""
    while (previous := current.rfind(marker.block)) >= 0:
        prefix = current[:previous].removesuffix("\n\n")
        current = prefix + current[previous + len(marker.block) :]
    req.system_prompt = current
    req._bond_injected_snapshot = None


async def on_llm_request(
    deps: Deps, event: AstrMessageEvent, req: ProviderRequest
) -> None:
    """LLM 请求前：注入好感度档案（仅群聊，私聊跳过）。

    X2：注入是每次对话的必经路径而非增值功能——任何失败（存储/渲染/
    模板）只 warning 并跳过本次注入，绝不把异常抛进框架钩子打断回复。"""
    capture = event_capture(deps, event)
    diagnostic_token = CURRENT.set(capture)
    try:
        with capture_stage("injection") as stage:
            # 必须在身份读取和快照尝试之前清理；失败、私聊与关闭注入也适用。
            clear_relation_injection(req, event=event)
            status = await _on_llm_request_inner(deps, event, req)
            if stage is not None:
                stage["status"] = status
    except Exception:
        logger.warning(
            "[八千代] 注入链路异常，本次跳过注入（不影响对话）", exc_info=True
        )
    finally:
        if capture is not None:
            try:
                if capture.recorder.wants("request"):
                    capture.content("request", request_content(req))
            except Exception:
                pass
        CURRENT.reset(diagnostic_token)


async def _on_llm_request_inner(
    deps: Deps, event: AstrMessageEvent, req: ProviderRequest
) -> str:
    group_id, user_id = event.get_group_id(), event.get_sender_id()
    if not group_id or not user_id:
        return "skipped"
    # 没经过消息入口的请求可首次捕获；已入场的请求只能复用原空间的快照。
    origin, snapshot = await _freeze_relation(deps, event)
    if snapshot is None:
        origin.favor.record_diagnostic(
            group_id,
            user_id,
            "render",
            status="skipped",
            reason="disabled" if not origin.inject_enabled else "unavailable",
        )
        return "skipped"
    if snapshot.block:
        clear_relation_injection(req, event=event)
        origin.inject.inject(req, snapshot.block)
        req._bond_injected_snapshot = snapshot
    status = "injected" if snapshot.block else "skipped"
    origin.favor.record_diagnostic(
        group_id,
        user_id,
        "render",
        status=status,
        after=dict(
            familiarity=snapshot.familiarity,
            affinity=snapshot.affinity,
            trust=snapshot.trust,
        ),
        bands_after=snapshot.bands or None,
        term_after=snapshot.term,
        material_hash=json.loads(snapshot.materials_json).get("material_hash"),
        material_selection=json.loads(snapshot.materials_json).get("selection"),
    )
    return status
