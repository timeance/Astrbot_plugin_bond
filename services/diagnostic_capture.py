"""诊断观察点：冻结可信身份与清除代次，不参与评分或回复决策。"""

from __future__ import annotations

import asyncio
import hashlib
import json
import time
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from ..core.scope import event_bot_id

CURRENT = ContextVar("bond_diagnostic_trace", default=None)


@dataclass(frozen=True)
class Capture:
    recorder: object
    bot: str
    mode: str
    group: str
    user: str
    trace_id: str
    generation: object

    def record(self, stage, status, **fields):
        try:
            self.recorder.emit(
                self.bot,
                self.mode,
                self.group,
                self.user,
                "lifecycle",
                trace_id=self.trace_id,
                generation=self.generation,
                stage=stage,
                status=status,
                **fields,
            )
        except Exception:
            pass

    def content(self, stage, content):
        try:
            self.recorder.emit_content(
                self.bot,
                self.mode,
                self.group,
                self.user,
                trace_id=self.trace_id,
                stage=stage,
                content=content,
                generation=self.generation,
            )
        except Exception:
            pass


def create_capture(favor, bot, group, user, platform, message_id):
    try:
        recorder = favor.diagnostics
        if recorder is None or not recorder.enabled:
            return None
        from ..core.scope import account_id

        for identity in (bot, group, user):
            account_id(identity)
        if not message_id:
            return None
        trace = hashlib.sha256(
            json.dumps(
                [platform, bot, group, user, message_id], ensure_ascii=False
            ).encode()
        ).hexdigest()
        return Capture(
            recorder,
            bot,
            favor.scope_mode,
            group,
            user,
            trace,
            recorder.capture_token(bot, favor.scope_mode),
        )
    except Exception:
        return None


def interaction_capture(favor, interaction):
    current = CURRENT.get()
    if current is not None and current.trace_id == interaction.event_id:
        return current
    return create_capture(
        favor,
        interaction.bot_id,
        interaction.group_id,
        interaction.user_id,
        interaction.platform,
        interaction.message_id,
    )


def event_capture(deps, event):
    try:
        identity = _event_identity(event)
        binding = getattr(event, "_bond_diagnostic_capture", None)
        if isinstance(binding, tuple) and binding[0] == identity:
            return binding[1]
        capture = create_capture(deps.favor, *identity)
        event._bond_diagnostic_capture = (identity, capture)
        return capture
    except Exception:
        return None


def capture_content(stage, content):
    capture = CURRENT.get()
    if capture is not None:
        capture.content(stage, content)


@contextmanager
def capture_stage(stage, **fields):
    """观察本插件实际执行的阶段；错误只记录类别，原异常继续交给调用方。"""
    capture = CURRENT.get()
    if capture is None:
        yield None
        return
    started = time.perf_counter()
    status = None
    capture.record(stage, "started", **fields)
    try:
        yield fields
    except asyncio.CancelledError:
        status = "cancelled"
        raise
    except (TimeoutError, asyncio.TimeoutError):
        status = "timeout"
        raise
    except Exception:
        status = "failed"
        raise
    finally:
        reported_status = fields.pop("status", "ok")
        capture.record(
            stage,
            status or reported_status,
            elapsed_ms=(time.perf_counter() - started) * 1000,
            **fields,
        )


def _event_identity(event):
    return (
        event_bot_id(event),
        str(event.get_group_id() or ""),
        str(event.get_sender_id() or ""),
        str(event.get_platform_name() or ""),
        str(getattr(getattr(event, "message_obj", None), "message_id", "") or ""),
    )


def bound_capture(event):
    """迟到钩子只接受原事件身份与原清除代次，不重新选择 Bot/空间。"""
    try:
        binding = getattr(event, "_bond_diagnostic_capture", None)
        if isinstance(binding, tuple) and binding[0] == _event_identity(event):
            return binding[1]
    except Exception:
        pass
    return None


def begin_bound_stage(event, stage, *, run_context=None):
    capture = bound_capture(event)
    if capture is None:
        return
    binding = getattr(event, "_bond_diagnostic_stages", None)
    if not isinstance(binding, tuple) or binding[0] is not capture:
        binding = (capture, {})
        event._bond_diagnostic_stages = binding
    if stage not in binding[1]:
        binding[1][stage] = (run_context, time.perf_counter())
        capture.record(stage, "started")


def finish_bound_stage(event, stage, status, *, run_context=None, **fields):
    capture = bound_capture(event)
    binding = getattr(event, "_bond_diagnostic_stages", None)
    if capture is None or not isinstance(binding, tuple) or binding[0] is not capture:
        return
    active = binding[1].get(stage)
    if active is None or active[0] is not run_context:
        return
    # 主链只记一次终态。同一事件可经过多轮发送。
    if run_context is None:
        del binding[1][stage]
    else:
        binding[1][stage] = None
    capture.record(
        stage, status, elapsed_ms=(time.perf_counter() - active[1]) * 1000, **fields
    )


def response_summary(response):
    """只保留有界计数，不读取错误描述、思考正文或 Provider 配置。"""
    try:
        text = getattr(response, "completion_text", None)
        tools = getattr(response, "tools_call_name", None)
    except Exception:
        return {"has_response": response is not None}
    return dict(
        has_response=response is not None,
        response_chars=min(len(text), 10**9) if isinstance(text, str) else 0,
        tool_calls=min(len(tools), 10**9) if isinstance(tools, (list, tuple)) else 0,
    )


def request_content(req):
    """只选择模型请求内容；不遍历 Provider、配置或任意对象属性。"""
    content = {}
    for key in ("system_prompt", "prompt", "contexts", "extra_user_content_parts"):
        value = getattr(req, key, None)
        if isinstance(value, (str, list, dict)):
            content[key] = value
    marker = getattr(req, "_bond_injected_snapshot", None)
    if marker is not None and hasattr(marker, "materials_json"):
        # 只保存定位与选择元信息；正文复用同一 request.system_prompt，避免双份。
        start = content.get("system_prompt", "").rfind(marker.block)
        if start >= 0:
            content["bond_materials"] = dict(
                json.loads(marker.materials_json),
                start=start,
                end=start + len(marker.block),
            )
    tools = getattr(req, "func_tool", None)
    if tools is not None:
        try:
            content["tools"] = tools.openai_schema()
        except Exception:
            content["tools_unavailable"] = True
    results = getattr(req, "tool_calls_result", None)
    if results is not None:
        results = results if isinstance(results, list) else [results]
        safe_results = []
        for item in results[:64]:
            if isinstance(item, dict):
                safe_results.append(item)
            else:
                try:
                    safe_results.append(item.to_openai_messages())
                except Exception:
                    safe_results.append({"unavailable": True})
        content["tool_results"] = safe_results
    for field, label in (
        ("image_urls", "images_count"),
        ("audio_urls", "audios_count"),
    ):
        value = getattr(req, field, None)
        if isinstance(value, (list, tuple)) and value:
            content[label] = len(value)
    return content


def record_bound_response(event, response):
    """只补充同一可信消息已有的诊断，不因响应钩子另建采集范围。"""
    try:
        capture = bound_capture(event)
        if capture is not None:
            capture.content(
                "response", {"text": getattr(response, "completion_text", None)}
            )
    except Exception:
        pass
