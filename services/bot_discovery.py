"""发现 OneBot 账号与新平台实例对应的隔离空间。"""

from __future__ import annotations
from ..core.scope import is_account_id, platform_bot_id


class BotDiscovery:
    def __init__(self, context):
        self.context = context

    def account_ids(self) -> set[str]:
        manager = getattr(self.context, "platform_manager", None)
        platforms = getattr(manager, "platform_insts", ())
        ids = set()
        for platform in list(platforms):
            try:
                meta = platform.meta()
                if meta.name in {"lark", "qq_official"}:
                    ready = (
                        getattr(platform, "bot_open_id", "")
                        if meta.name == "lark"
                        else getattr(platform, "appid", "")
                    )
                    if ready:
                        ids.add(platform_bot_id(meta.name, str(meta.id)))
                    continue
                if meta.name != "aiocqhttp":
                    continue
                client = platform.get_client()
                # AstrBot 4.28.0 的 CQHttp 在此按 X-Self-ID 保存当前 API 连接；
                # 一个适配器可同时连接多个真实账号。'*' 路由不能作为账号。
                connections = getattr(client, "_wsr_api_clients", None)
                if not isinstance(connections, dict):
                    continue
                ids.update(
                    key
                    for key in list(connections)
                    if isinstance(key, str)
                    and key.isascii()
                    and key.isdecimal()
                    and is_account_id(key)
                )
            except Exception:
                # 适配器正在启动或卸载时没有可信账号，保留本地已知记录。
                continue
        return ids

    async def fetch_names(self, bot_id, group_id, user_id):
        import asyncio

        if str(bot_id).startswith(("lark_", "qq_official_")):
            raise ValueError("此平台通过收到的消息更新昵称，请让该成员发送消息")
        for platform in self.context.platform_manager.platform_insts:
            if platform.meta().name != "aiocqhttp":
                continue
            client = platform.get_client()
            if bot_id not in getattr(client, "_wsr_api_clients", {}):
                continue
            params = dict(user_id=int(user_id), self_id=bot_id, no_cache=True)
            if group_id:
                result = await asyncio.wait_for(
                    client.get_group_member_info(group_id=int(group_id), **params), 5
                )
            else:
                result = await asyncio.wait_for(client.get_stranger_info(**params), 5)
            if not isinstance(result, dict):
                raise ValueError("平台未返回有效资料")
            if str(result.get("user_id")) != user_id:
                raise ValueError("平台返回的用户身份不符")
            return result
        raise ValueError("当前 Bot 未连接，无法刷新昵称")
