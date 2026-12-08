"""可信账号与数据作用域的规范化，不解析聊天正文。"""

from __future__ import annotations

import re
import hashlib

SCOPES = ("per_group", "global")
GLOBAL_GROUP = "__global__"


def account_id(value: str) -> str:
    if not is_account_id(value):
        raise ValueError("账号必须是有效的 QQ 号或平台身份 ID")
    return value


def is_account_id(value: object) -> bool:
    return (
        isinstance(value, str)
        and len(value) <= 128
        and re.fullmatch(
            r"[1-9][0-9]{0,31}|[A-Za-z0-9]{32}|(?:ou|oc)_[A-Za-z0-9_-]+|(?:lark|qq_official)_[0-9a-f]{32}",
            value,
        )
        is not None
    )


def platform_bot_id(platform: str, instance_id: str) -> str:
    """新平台以宿主实例隔离，避免 QQ 官方事件的占位 self_id 串库。"""
    if platform not in {"lark", "qq_official"} or not instance_id:
        raise ValueError("缺少可信平台实例")
    return platform + "_" + hashlib.sha256(instance_id.encode()).hexdigest()[:32]


def event_bot_id(event) -> str:
    platform = getattr(event, "get_platform_name", lambda: "")()
    instance = getattr(event, "get_platform_id", lambda: "")()
    if platform in {"lark", "qq_official"} and instance:
        return platform_bot_id(platform, str(instance))
    return str(event.get_self_id() or "")


def scope_mode(value: str) -> str:
    if value not in SCOPES:
        raise ValueError("未知数据作用域")
    return value


def group_key(mode: str, group_id: str | None) -> str | None:
    scope_mode(mode)
    if group_id is None:
        return None
    if mode == "global" and group_id == GLOBAL_GROUP:
        return GLOBAL_GROUP
    account_id(group_id)
    return GLOBAL_GROUP if mode == "global" else group_id
