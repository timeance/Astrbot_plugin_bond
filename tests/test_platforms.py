"""飞书与 QQ 官方身份、作用域及可信消息归因。"""

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from astrbot_plugin_bond.core.scope import account_id, event_bot_id, platform_bot_id
from astrbot_plugin_bond.core.levels import LevelTable
from astrbot_plugin_bond.services.bot_discovery import BotDiscovery
from astrbot_plugin_bond.services.favor_service import FavorService
from astrbot_plugin_bond.services.runtime_service import RuntimeService
from astrbot_plugin_bond.storage.router import BotScopeStorageRouter
from astrbot_plugin_bond.tests.research_support import Event, offline_listener


@pytest.mark.parametrize(
    "platform,bot,group,user",
    [
        ("lark", "ou_bot", "oc_group", "ou_user"),
        ("qq_official", "qq_official", "A" * 32, "B" * 32),
    ],
)
def test_platform_relations_persist_and_isolate_instances(
    tmp_path, platform, bot, group, user
):
    async def run():
        storage = BotScopeStorageRouter(tmp_path)

        def factory(backend, mode):
            return SimpleNamespace(
                favor=FavorService(backend, LevelTable.from_config({}), scope_mode=mode)
            )

        runtime = RuntimeService(storage, {}, factory)
        event = SimpleNamespace(
            get_self_id=lambda: bot,
            get_group_id=lambda: group,
            get_sender_id=lambda: user,
            get_platform_name=lambda: platform,
            get_platform_id=lambda: "adapter-a",
        )
        first = await runtime.for_event(event)
        key = event_bot_id(event)
        await first.favor.set_favor(group, user, 12.5)
        event.get_platform_id = lambda: "adapter-b"
        second = await runtime.for_event(event)
        assert (await second.favor.get(group, user)).favor != 12.5
        assert event_bot_id(event) != key
        assert len(runtime.known_bot_ids()) == 2
        await storage.close()
        reopened = BotScopeStorageRouter(tmp_path)
        backend = await reopened.get(key, "per_group")
        assert (await backend.get(group, user)).favor == 12.5
        await reopened.close()

    asyncio.run(run())


@pytest.mark.parametrize(
    "value", ["../ou_user", "ou_../user", "oc_a/b", "ou_user\n", "ou_" + "a" * 128]
)
def test_platform_ids_keep_path_validation(value):
    with pytest.raises(ValueError):
        account_id(value)


def test_discovery_uses_the_same_keys_as_platform_events():
    platforms = [
        SimpleNamespace(
            meta=lambda p=p: SimpleNamespace(name=p, id="adapter-a"),
            bot_open_id="ou_bot",
            appid="123",
        )
        for p in ("lark", "qq_official")
    ]
    context = SimpleNamespace(
        platform_manager=SimpleNamespace(platform_insts=platforms)
    )
    assert BotDiscovery(context).account_ids() == {
        platform_bot_id("lark", "adapter-a"),
        platform_bot_id("qq_official", "adapter-a"),
    }


@pytest.mark.parametrize(
    "platform,bot,group,user",
    [
        ("lark", "ou_bot", "oc_group", "ou_user"),
        ("qq_official", "qq_official", "A" * 32, "B" * 32),
    ],
)
def test_platform_mentions_replies_and_external_message_validation(
    platform, bot, group, user
):
    async def run():
        with offline_listener() as (listener, components, _):
            event = Event(
                {
                    "bot": bot,
                    "group": group,
                    "user": user,
                    "message_id": "source",
                    "text": "谢谢你的帮助",
                    "chain": [
                        ("At", {"qq": bot}),
                        (
                            "Reply",
                            {
                                "id": "prior",
                                "sender_id": bot,
                                "message_str": "合成回复",
                            },
                        ),
                    ],
                },
                components,
            )
            event.get_platform_name = lambda: platform
            event.get_platform_id = lambda: "adapter-a"
            event.message_obj.message_str = event.message_str
            event.message_obj.raw_message = (
                SimpleNamespace(chat_type="group", chat_id=group, message_id="source")
                if platform == "lark"
                else SimpleNamespace(
                    group_openid=group,
                    id="source",
                    author=SimpleNamespace(member_openid=user),
                )
            )
            assert listener._chain_flags(event) == (True, True)
            assert listener._reply_metadata(event)["reply_sender_id"] == event_bot_id(
                event
            )
            frozen = listener.AssessmentEvent(
                group, user, event_bot_id(event), "origin", platform, "source"
            )
            assert listener._message_identity(event) == (
                event_bot_id(frozen),
                group,
                user,
                platform,
                "source",
            )
            deps = SimpleNamespace(
                assessment=SimpleNamespace(config=SimpleNamespace(enabled=False))
            )
            runtime = SimpleNamespace(select=AsyncMock(return_value=deps))
            assert await listener.submit_group_candidate(runtime, event) == "disabled"
            event.message_obj.raw_message = SimpleNamespace()
            assert await listener.submit_group_candidate(runtime, event) == "invalid"

    asyncio.run(run())
