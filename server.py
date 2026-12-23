#!/usr/bin/env python3
"""
摸鱼炸金花 (Golden Flower) 零依赖 HTTP + WebSocket (RFC 6455) 实时联机服务器。
启动方式: python3 server.py [--host 0.0.0.0] [--port 8765]
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import hashlib
import json
import mimetypes
import os
import random
import re
import socket
import struct
import time
import uuid
from pathlib import Path
from typing import Dict, Optional, Set, Tuple
from urllib.parse import unquote

from game_engine import GameRoom, RoomManager

WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"
BGM_DIR = BASE_DIR / "bgm"


class WebSocketConn:
    """轻量级 RFC 6455 WebSocket 连接封装（纯标准库 asyncio）。"""

    def __init__(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter):
        self.reader = reader
        self.writer = writer
        self.closed = False
        self.player_id: Optional[str] = None
        self.room_code: Optional[str] = None
        self._write_lock = asyncio.Lock()

    async def send_json(self, payload: dict) -> None:
        if self.closed:
            return
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        await self._send_frame(0x1, data)

    async def send_pong(self, data: bytes = b"") -> None:
        if self.closed:
            return
        await self._send_frame(0xA, data)

    async def _send_frame(self, opcode: int, payload: bytes) -> None:
        async with self._write_lock:
            if self.closed:
                return
            header = bytearray()
            header.append(0x80 | (opcode & 0x0F))
            length = len(payload)
            if length < 126:
                header.append(length)
            elif length < 65536:
                header.append(126)
                header.extend(struct.pack("!H", length))
            else:
                header.append(127)
                header.extend(struct.pack("!Q", length))
            try:
                self.writer.write(bytes(header) + payload)
                await self.writer.drain()
            except (ConnectionResetError, BrokenPipeError, OSError):
                self.closed = True

    async def recv_text(self) -> Optional[str]:
        """读取一条完整文本消息；连接关闭时返回 None。"""
        fragments = bytearray()
        while True:
            try:
                hdr = await self.reader.readexactly(2)
            except (asyncio.IncompleteReadError, ConnectionResetError, OSError):
                self.closed = True
                return None

            b1, b2 = hdr[0], hdr[1]
            fin = (b1 & 0x80) != 0
            opcode = b1 & 0x0F
            masked = (b2 & 0x80) != 0
            length = b2 & 0x7F

            try:
                if length == 126:
                    length = struct.unpack("!H", await self.reader.readexactly(2))[0]
                elif length == 127:
                    length = struct.unpack("!Q", await self.reader.readexactly(8))[0]
                if length > 2 * 1024 * 1024:
                    self.closed = True
                    return None
                mask_key = await self.reader.readexactly(4) if masked else b""
                payload = await self.reader.readexactly(length) if length else b""
            except (asyncio.IncompleteReadError, ConnectionResetError, OSError):
                self.closed = True
                return None

            if masked:
                payload = bytes(b ^ mask_key[i % 4] for i, b in enumerate(payload))

            if opcode == 0x8:  # Close
                self.closed = True
                try:
                    await self._send_frame(0x8, b"")
                except Exception:
                    pass
                return None
            if opcode == 0x9:  # Ping
                await self.send_pong(payload)
                continue
            if opcode == 0xA:  # Pong
                continue
            if opcode in (0x1, 0x0):  # Text or continuation
                fragments.extend(payload)
                if fin:
                    try:
                        return fragments.decode("utf-8")
                    except UnicodeDecodeError:
                        return None
            else:
                # 忽略其他二进制帧
                if fin:
                    fragments.clear()

    async def close(self) -> None:
        if not self.closed:
            self.closed = True
            try:
                self.writer.close()
                await self.writer.wait_closed()
            except Exception:
                pass


class ZhajinhuaServer:
    def __init__(self) -> None:
        self.manager = RoomManager()
        self.room_conns: Dict[str, Set[WebSocketConn]] = {}
        self.bot_tasks: Dict[str, asyncio.Task] = {}
        self.turn_timer_tasks: Dict[str, asyncio.Task] = {}
        self.turn_timer_keys: Dict[str, Tuple[int, int]] = {}
        self.auto_next_tasks: Dict[str, asyncio.Task] = {}
        self.auto_next_keys: Dict[str, Tuple[int, float]] = {}

    def _register_conn(self, room_code: str, conn: WebSocketConn) -> None:
        self.room_conns.setdefault(room_code, set()).add(conn)

    def _unregister_conn(self, conn: WebSocketConn) -> None:
        if conn.room_code and conn.room_code in self.room_conns:
            self.room_conns[conn.room_code].discard(conn)
            if not self.room_conns[conn.room_code]:
                del self.room_conns[conn.room_code]

    async def broadcast_room(self, room: GameRoom) -> None:
        conns = list(self.room_conns.get(room.code, set()))
        dead: list[WebSocketConn] = []
        for conn in conns:
            if conn.closed or not conn.player_id:
                dead.append(conn)
                continue
            state = room.serialize_for(conn.player_id)
            try:
                await conn.send_json({"type": "state", "data": state})
            except Exception:
                dead.append(conn)
        for d in dead:
            self._unregister_conn(d)

        # 检查是否轮到机器人行动、当前回合倒计时 & 局间自动开局倒计时
        self._maybe_schedule_bot(room)
        self._maybe_schedule_turn_timer(room)
        self._maybe_schedule_auto_next_hand(room)

    def _cancel_turn_timer(self, room_code: str) -> None:
        task = self.turn_timer_tasks.pop(room_code, None)
        self.turn_timer_keys.pop(room_code, None)
        if task and not task.done():
            task.cancel()

    def _maybe_schedule_turn_timer(self, room: GameRoom) -> None:
        if (
            room.status != "playing"
            or not room.current_turn_id
            or room.config.turn_timeout <= 0
            or room.turn_deadline is None
        ):
            self._cancel_turn_timer(room.code)
            return

        key = (room.hand_number, room.turn_seq)
        existing = self.turn_timer_tasks.get(room.code)
        if existing and not existing.done() and self.turn_timer_keys.get(room.code) == key:
            return

        self._cancel_turn_timer(room.code)
        delay = max(0.05, room.turn_deadline - time.time())
        self.turn_timer_keys[room.code] = key
        self.turn_timer_tasks[room.code] = asyncio.create_task(
            self._run_turn_timer(room.code, room.hand_number, room.turn_seq, room.current_turn_id, delay)
        )

    async def _run_turn_timer(
        self, room_code: str, hand_number: int, turn_seq: int, player_id: str, delay: float
    ) -> None:
        try:
            await asyncio.sleep(delay)
            room = self.manager.get_room(room_code)
            if not room:
                return
            if (
                room.status != "playing"
                or room.hand_number != hand_number
                or room.turn_seq != turn_seq
                or room.current_turn_id != player_id
            ):
                return
            ok, _ = room.action_timeout_fold(player_id)
            if ok:
                await self.broadcast_room(room)
        except asyncio.CancelledError:
            pass
        except Exception as exc:
            print(f"[Timer Error] room={room_code}: {exc}")
        finally:
            current = asyncio.current_task()
            if self.turn_timer_tasks.get(room_code) is current:
                self.turn_timer_tasks.pop(room_code, None)
                self.turn_timer_keys.pop(room_code, None)

    def _cancel_auto_next_timer(self, room_code: str) -> None:
        task = self.auto_next_tasks.pop(room_code, None)
        self.auto_next_keys.pop(room_code, None)
        if task and not task.done():
            task.cancel()

    def _maybe_schedule_auto_next_hand(self, room: GameRoom) -> None:
        if (
            room.status != "showdown"
            or room.hand_number <= 0
            or room.auto_next_hand_deadline is None
        ):
            self._cancel_auto_next_timer(room.code)
            return

        key = (room.hand_number, room.auto_next_hand_deadline)
        existing = self.auto_next_tasks.get(room.code)
        if existing and not existing.done() and self.auto_next_keys.get(room.code) == key:
            return

        self._cancel_auto_next_timer(room.code)
        delay = max(0.05, room.auto_next_hand_deadline - time.time())
        self.auto_next_keys[room.code] = key
        self.auto_next_tasks[room.code] = asyncio.create_task(
            self._run_auto_next_hand(room.code, room.hand_number, room.auto_next_hand_deadline, delay)
        )

    async def _run_auto_next_hand(
        self, room_code: str, hand_number: int, deadline: float, delay: float
    ) -> None:
        try:
            await asyncio.sleep(delay)
            room = self.manager.get_room(room_code)
            if not room:
                return
            if (
                room.status != "showdown"
                or room.hand_number != hand_number
                or room.auto_next_hand_deadline != deadline
            ):
                return
            ok, _ = room.start_hand()
            if ok:
                await self.broadcast_room(room)
        except asyncio.CancelledError:
            pass
        except Exception as exc:
            print(f"[AutoNext Error] room={room_code}: {exc}")
        finally:
            current = asyncio.current_task()
            if self.auto_next_tasks.get(room_code) is current:
                self.auto_next_tasks.pop(room_code, None)
                self.auto_next_keys.pop(room_code, None)

    def _maybe_schedule_bot(self, room: GameRoom) -> None:
        if room.status != "playing" or not room.current_turn_id:
            return
        turn_player = room.players.get(room.current_turn_id)
        if not turn_player or (not turn_player.is_bot and not turn_player.auto_play):
            return
        existing = self.bot_tasks.get(room.code)
        if existing and not existing.done():
            return
        self.bot_tasks[room.code] = asyncio.create_task(self._run_bot_loop(room.code))

    def _bot_delays(self, speed: str) -> Tuple[float, float]:
        if speed == "slow":
            return (random.uniform(4.0, 5.0), random.uniform(2.2, 2.8))
        if speed == "fast":
            return (random.uniform(1.8, 2.4), random.uniform(1.1, 1.5))
        # 默认 normal：从容清晰（略慢于原慢速）
        return (random.uniform(2.8, 3.6), random.uniform(1.7, 2.2))

    async def _run_bot_loop(self, room_code: str) -> None:
        try:
            while True:
                room = self.manager.get_room(room_code)
                if not room or room.status != "playing" or not room.current_turn_id:
                    break
                bot = room.players.get(room.current_turn_id)
                if not bot or (not bot.is_bot and not bot.auto_play):
                    break

                think_delay, look_delay = self._bot_delays(room.config.ai_speed)
                action, params = room.choose_bot_action(bot.player_id)
                delay_mult = float(params.get("delay_mult", 1.0))
                effective_think = max(0.8, think_delay * delay_mult)
                # 托管真人动作略微干脆一点
                if not bot.is_bot and bot.auto_play:
                    effective_think = min(effective_think, 1.8)
                # 若刚发生比牌，留足时间让前端播放指向动画与逐张亮牌弹窗，避免连续比牌打断
                if room.last_pk_event:
                    elapsed_ms = time.time() * 1000 - room.last_pk_event["ts"]
                    if elapsed_ms < 5800:
                        effective_think = max(effective_think, (5800 - elapsed_ms) / 1000.0 + 0.4)
                await asyncio.sleep(effective_think)

                room = self.manager.get_room(room_code)
                if not room or room.status != "playing" or room.current_turn_id != bot.player_id:
                    continue
                cur_bot = room.players.get(bot.player_id)
                if not cur_bot or (not cur_bot.is_bot and not cur_bot.auto_play):
                    break

                if action == "look":
                    room.action_look(bot.player_id)
                    await self.broadcast_room(room)
                    action, params = room.choose_bot_action(bot.player_id)
                    post_mult = float(params.get("delay_mult", 1.0))
                    post_delay = max(0.7, look_delay * post_mult)
                    if not cur_bot.is_bot and cur_bot.auto_play:
                        post_delay = min(post_delay, 1.2)
                    await asyncio.sleep(post_delay)
                    room = self.manager.get_room(room_code)
                    if not room or room.status != "playing" or room.current_turn_id != bot.player_id:
                        continue
                    cur_bot = room.players.get(bot.player_id)
                    if not cur_bot or (not cur_bot.is_bot and not cur_bot.auto_play):
                        break

                quip = params.get("quip")
                if quip and cur_bot.is_bot:
                    room.emit_bot_chat(bot.player_id, str(quip))

                if action == "call":
                    room.action_call(bot.player_id)
                elif action == "raise":
                    ok, _ = room.action_raise(bot.player_id, int(params["stake"]))
                    if not ok:
                        room.action_call(bot.player_id)
                elif action == "pk":
                    ok, _ = room.action_pk(bot.player_id, params["target_id"])
                    if not ok:
                        room.action_call(bot.player_id)
                else:
                    room.action_fold(bot.player_id)

                await self.broadcast_room(room)
        except asyncio.CancelledError:
            pass
        except Exception as exc:
            print(f"[Bot Error] room={room_code}: {exc}")
        finally:
            current = asyncio.current_task()
            if self.bot_tasks.get(room_code) is current:
                self.bot_tasks.pop(room_code, None)
            # 防止边界切换遗漏下一个机器人
            room = self.manager.get_room(room_code)
            if room:
                self._maybe_schedule_bot(room)

    async def handle_ws_message(self, conn: WebSocketConn, raw: str) -> None:
        try:
            msg = json.loads(raw)
        except json.JSONDecodeError:
            await conn.send_json({"type": "error", "message": "消息格式错误"})
            return

        action = msg.get("type")

        if action == "ping":
            await conn.send_json({"type": "pong"})
            return

        if action == "create_room":
            name = str(msg.get("name", "")).strip() or "房主"
            config = msg.get("config") or {}
            player_id = msg.get("player_id") or None
            # 如果已在旧房间先退出
            if conn.room_code:
                await self._leave_current_room(conn)
            room, player = self.manager.create_room(host_name=name, config_data=config, player_id=player_id)
            conn.room_code = room.code
            conn.player_id = player.player_id
            self._register_conn(room.code, conn)
            await conn.send_json({
                "type": "joined",
                "room_code": room.code,
                "player_id": player.player_id,
            })
            await self.broadcast_room(room)
            return

        if action == "join_room":
            code = str(msg.get("room_code", "")).strip().upper()
            name = str(msg.get("name", "")).strip() or "玩家"
            player_id = msg.get("player_id") or None
            room = self.manager.get_room(code)
            if not room:
                await conn.send_json({"type": "error", "message": f"未找到房间 {code}，请检查房间代码"})
                return
            if conn.room_code and conn.room_code != room.code:
                await self._leave_current_room(conn)
            player, err = room.add_player(name=name, player_id=player_id)
            if err or not player:
                await conn.send_json({"type": "error", "message": err or "加入房间失败"})
                return
            # 替换同 player_id 的旧连接
            for old in list(self.room_conns.get(room.code, set())):
                if old is not conn and old.player_id == player.player_id:
                    self._unregister_conn(old)
            conn.room_code = room.code
            conn.player_id = player.player_id
            self._register_conn(room.code, conn)
            await conn.send_json({
                "type": "joined",
                "room_code": room.code,
                "player_id": player.player_id,
            })
            await self.broadcast_room(room)
            return

        # 以下操作必须在房间内
        if not conn.room_code or not conn.player_id:
            await conn.send_json({"type": "error", "message": "请先创建或加入房间"})
            return
        room = self.manager.get_room(conn.room_code)
        if not room:
            await conn.send_json({"type": "error", "message": "房间已不存在"})
            conn.room_code = None
            return

        if action == "leave_room":
            await self._leave_current_room(conn)
            await conn.send_json({"type": "left"})
            return

        if action == "add_bot":
            if room.host_id != conn.player_id:
                await conn.send_json({"type": "error", "message": "只有房主可以添加机器人"})
                return
            _, err = room.add_bot()
            if err:
                await conn.send_json({"type": "error", "message": err})
                return
            await self.broadcast_room(room)
            return

        if action == "remove_bot":
            if room.host_id != conn.player_id:
                await conn.send_json({"type": "error", "message": "只有房主可以移除机器人"})
                return
            bot_id = str(msg.get("bot_id", ""))
            ok, err = room.remove_bot(bot_id)
            if not ok:
                await conn.send_json({"type": "error", "message": err or "移除失败"})
                return
            await self.broadcast_room(room)
            return

        if action == "kick_player":
            target_id = str(msg.get("target_id", ""))
            ok, err = room.kick_player(conn.player_id, target_id)
            if not ok:
                await conn.send_json({"type": "error", "message": err or "移除玩家失败"})
                return
            # 通知被踢玩家并断开其房间绑定
            for other in list(self.room_conns.get(room.code, set())):
                if other.player_id == target_id:
                    self._unregister_conn(other)
                    other.room_code = None
                    try:
                        await other.send_json({"type": "error", "message": "你已被房主移出房间"})
                        await other.send_json({"type": "left"})
                    except Exception:
                        pass
            await self.broadcast_room(room)
            return

        if action == "transfer_host":
            target_id = str(msg.get("target_id", ""))
            ok, err = room.transfer_host(conn.player_id, target_id)
            if not ok:
                await conn.send_json({"type": "error", "message": err or "转让房主失败"})
                return
            await self.broadcast_room(room)
            return

        if action == "update_rules":
            cfg = msg.get("config") or {}
            try:
                ok, err = room.update_rules(conn.player_id, cfg)
            except (TypeError, ValueError):
                await conn.send_json({"type": "error", "message": "无效的规则参数"})
                return
            if not ok:
                await conn.send_json({"type": "error", "message": err or "修改规则失败"})
                return
            await self.broadcast_room(room)
            return

        if action == "toggle_auto_play":
            p = room.players.get(conn.player_id)
            if not p:
                return
            raw = msg.get("enabled")
            enabled = (not p.auto_play) if raw is None else bool(raw)
            ok, err = room.set_auto_play(conn.player_id, enabled)
            if not ok:
                await conn.send_json({"type": "error", "message": err or "切换托管失败"})
                return
            await self.broadcast_room(room)
            return

        if action == "settle_iou":
            from_id = str(msg.get("from_id", ""))
            to_id = str(msg.get("to_id", ""))
            mark_only = bool(msg.get("mark_only", False))
            raw_amt = msg.get("amount")
            amount = None
            if raw_amt is not None:
                try:
                    amount = int(raw_amt)
                except (TypeError, ValueError):
                    await conn.send_json({"type": "error", "message": "无效的结清金额"})
                    return
            ok, err = room.settle_iou(conn.player_id, from_id, to_id, amount=amount, mark_only=mark_only)
            if not ok:
                await conn.send_json({"type": "error", "message": err or "结清失败"})
                return
            await self.broadcast_room(room)
            return

        if action == "start_hand":
            if room.host_id != conn.player_id:
                await conn.send_json({"type": "error", "message": "只有房主可以开始游戏"})
                return
            ok, err = room.start_hand()
            if not ok:
                await conn.send_json({"type": "error", "message": err or "无法开始"})
                return
            await self.broadcast_room(room)
            return

        if action == "pause_auto_next":
            ok, err = room.pause_auto_next(conn.player_id)
            if not ok:
                await conn.send_json({"type": "error", "message": err or "无法暂停"})
                return
            await self.broadcast_room(room)
            return

        if action == "request_pause_auto_next":
            ok, err = room.request_pause_auto_next(conn.player_id)
            if not ok:
                await conn.send_json({"type": "error", "message": err or "无法请求暂停"})
                return
            await self.broadcast_room(room)
            return

        if action == "look":
            ok, err = room.action_look(conn.player_id)
            if not ok:
                await conn.send_json({"type": "error", "message": err or "无法看牌"})
                return
            await self.broadcast_room(room)
            return

        if action == "call":
            ok, err = room.action_call(conn.player_id)
            if not ok:
                await conn.send_json({"type": "error", "message": err or "无法跟注"})
                return
            await self.broadcast_room(room)
            return

        if action == "raise":
            try:
                stake = int(msg.get("stake", 0))
            except (TypeError, ValueError):
                await conn.send_json({"type": "error", "message": "无效的加注金额"})
                return
            ok, err = room.action_raise(conn.player_id, stake)
            if not ok:
                await conn.send_json({"type": "error", "message": err or "无法加注"})
                return
            await self.broadcast_room(room)
            return

        if action == "fold":
            ok, err = room.action_fold(conn.player_id)
            if not ok:
                await conn.send_json({"type": "error", "message": err or "无法弃牌"})
                return
            await self.broadcast_room(room)
            return

        if action == "pk":
            target_id = str(msg.get("target_id", ""))
            ok, err = room.action_pk(conn.player_id, target_id)
            if not ok:
                await conn.send_json({"type": "error", "message": err or "无法比牌"})
                return
            await self.broadcast_room(room)
            return

        if action == "set_ai_speed":
            if room.host_id != conn.player_id:
                await conn.send_json({"type": "error", "message": "只有房主可以调整 AI 速度"})
                return
            speed = str(msg.get("speed", "normal"))
            ok, err = room.set_ai_speed(speed)
            if not ok:
                await conn.send_json({"type": "error", "message": err or "调整失败"})
                return
            await self.broadcast_room(room)
            return

        if action == "set_turn_timeout":
            if room.host_id != conn.player_id:
                await conn.send_json({"type": "error", "message": "只有房主可以调整倒计时"})
                return
            try:
                timeout = int(msg.get("timeout", 30))
            except (TypeError, ValueError):
                await conn.send_json({"type": "error", "message": "无效的倒计时时长"})
                return
            ok, err = room.set_turn_timeout(timeout)
            if not ok:
                await conn.send_json({"type": "error", "message": err or "调整失败"})
                return
            await self.broadcast_room(room)
            return

        if action == "toggle_ready":
            ok, err = room.toggle_ready(conn.player_id)
            if not ok:
                await conn.send_json({"type": "error", "message": err or "无法切换准备状态"})
                return
            await self.broadcast_room(room)
            return

        if action == "host_grant_chips":
            try:
                amount = int(msg.get("amount", 0))
            except (TypeError, ValueError):
                await conn.send_json({"type": "error", "message": "无效的筹码数额"})
                return
            ok, err = room.host_grant_chips(conn.player_id, amount)
            if not ok:
                await conn.send_json({"type": "error", "message": err or "发放筹码失败"})
                return
            await self.broadcast_room(room)
            return

        if action == "request_loan":
            lender_id = str(msg.get("lender_id", ""))
            try:
                amount = int(msg.get("amount", 0))
            except (TypeError, ValueError):
                await conn.send_json({"type": "error", "message": "无效的借款金额"})
                return
            ok, err = room.request_loan(conn.player_id, lender_id, amount)
            if not ok:
                await conn.send_json({"type": "error", "message": err or "借款请求失败"})
                return
            await self.broadcast_room(room)
            return

        if action == "respond_loan":
            loan_id = str(msg.get("loan_id", ""))
            accept = bool(msg.get("accept", False))
            ok, err = room.respond_loan(conn.player_id, loan_id, accept)
            if not ok:
                await conn.send_json({"type": "error", "message": err or "处理借款失败"})
                return
            await self.broadcast_room(room)
            return

        if action == "chat":
            text = str(msg.get("text", "")).strip()[:60]
            if text:
                p = room.players.get(conn.player_id)
                if p:
                    room.last_chat_event = {
                        "id": uuid.uuid4().hex[:8],
                        "player_id": p.player_id,
                        "player_name": p.name,
                        "text": text,
                        "ts": int(time.time() * 1000),
                    }
                    room._log(f"{p.name}：{text}", "chat")
                    await self.broadcast_room(room)
            return

        await conn.send_json({"type": "error", "message": f"未知操作: {action}"})

    async def _leave_current_room(self, conn: WebSocketConn) -> None:
        code = conn.room_code
        pid = conn.player_id
        self._unregister_conn(conn)
        conn.room_code = None
        if not code or not pid:
            return
        room = self.manager.get_room(code)
        if not room:
            return
        room.remove_player(pid)
        self.manager.cleanup_empty_rooms()
        if code in self.manager.rooms:
            await self.broadcast_room(room)
        else:
            self._cancel_turn_timer(code)

    async def handle_disconnect(self, conn: WebSocketConn) -> None:
        code = conn.room_code
        pid = conn.player_id
        self._unregister_conn(conn)
        if not code or not pid:
            return
        room = self.manager.get_room(code)
        if not room:
            return
        # 检查该玩家是否已有其他活跃连接（例如刚刷新重连）
        still_online = any(c.player_id == pid and not c.closed for c in self.room_conns.get(code, set()))
        if still_online:
            return
        room.set_connected(pid, False)
        await self.broadcast_room(room)

    async def handle_client(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        try:
            raw_headers = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), timeout=10.0)
        except Exception:
            writer.close()
            return

        try:
            header_text = raw_headers.decode("utf-8", errors="replace")
            lines = header_text.split("\r\n")
            request_line = lines[0].split(" ")
            if len(request_line) < 2:
                writer.close()
                return
            method, full_path = request_line[0], request_line[1]
            path = full_path.split("?", 1)[0]
            headers: Dict[str, str] = {}
            for line in lines[1:]:
                if ":" in line:
                    k, v = line.split(":", 1)
                    headers[k.strip().lower()] = v.strip()

            if path == "/ws" and headers.get("upgrade", "").lower() == "websocket":
                await self._handle_websocket(reader, writer, headers)
                return

            if method not in ("GET", "HEAD"):
                await self._send_http(writer, 405, "Method Not Allowed", b"Method Not Allowed", "text/plain")
                return

            if path.startswith("/bgm/"):
                await self._handle_bgm(writer, path, headers, head_only=(method == "HEAD"))
                return

            await self._handle_static(writer, path, headers=headers, head_only=(method == "HEAD"))
        except Exception as exc:
            print(f"[HTTP/WS Error] {exc}")
            try:
                writer.close()
            except Exception:
                pass

    async def _handle_websocket(
        self,
        reader: asyncio.StreamReader,
        writer: asyncio.StreamWriter,
        headers: Dict[str, str],
    ) -> None:
        ws_key = headers.get("sec-websocket-key")
        if not ws_key:
            await self._send_http(writer, 400, "Bad Request", b"Missing Sec-WebSocket-Key", "text/plain")
            return

        accept = base64.b64encode(hashlib.sha1((ws_key + WS_GUID).encode("ascii")).digest()).decode("ascii")
        resp = (
            "HTTP/1.1 101 Switching Protocols\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            f"Sec-WebSocket-Accept: {accept}\r\n\r\n"
        )
        writer.write(resp.encode("ascii"))
        await writer.drain()

        conn = WebSocketConn(reader, writer)
        try:
            while not conn.closed:
                text = await conn.recv_text()
                if text is None:
                    break
                await self.handle_ws_message(conn, text)
        finally:
            await self.handle_disconnect(conn)
            await conn.close()

    async def _handle_bgm(
        self,
        writer: asyncio.StreamWriter,
        path: str,
        headers: Dict[str, str],
        head_only: bool = False,
    ) -> None:
        rel = unquote(path[len("/bgm/"):]).lstrip("/")
        if not rel:
            await self._send_http(writer, 404, "Not Found", b"Not Found", "text/plain")
            return

        bgm_root = BGM_DIR.resolve()
        target = (BGM_DIR / rel).resolve()
        try:
            target.relative_to(bgm_root)
        except ValueError:
            await self._send_http(writer, 403, "Forbidden", b"Forbidden", "text/plain")
            return

        if not target.is_file():
            await self._send_http(writer, 404, "Not Found", b"Not Found", "text/plain")
            return

        file_size = target.stat().st_size
        mime, _ = mimetypes.guess_type(str(target))
        content_type = mime or "audio/mpeg"

        start = 0
        end = file_size - 1
        status = 200
        reason = "OK"
        range_header = headers.get("range", "")
        if range_header.startswith("bytes="):
            spec = range_header[6:].split(",", 1)[0].strip()
            parts = spec.split("-", 1)
            if len(parts) == 2:
                try:
                    if parts[0] == "" and parts[1] != "":
                        suffix_len = int(parts[1])
                        start = max(0, file_size - suffix_len)
                        end = file_size - 1
                    else:
                        start = int(parts[0]) if parts[0] else 0
                        end = int(parts[1]) if parts[1] else file_size - 1
                    if start < 0 or start >= file_size or start > end:
                        raise ValueError("out of range")
                    end = min(end, file_size - 1)
                    status = 206
                    reason = "Partial Content"
                except ValueError:
                    resp = (
                        "HTTP/1.1 416 Range Not Satisfiable\r\n"
                        f"Content-Range: bytes */{file_size}\r\n"
                        "Content-Length: 0\r\n"
                        "Connection: close\r\n\r\n"
                    )
                    writer.write(resp.encode("ascii"))
                    await writer.drain()
                    writer.close()
                    try:
                        await writer.wait_closed()
                    except Exception:
                        pass
                    return

        content_length = (end - start + 1) if file_size > 0 else 0
        extra_headers = (
            "Accept-Ranges: bytes\r\n"
            "Cache-Control: public, max-age=86400\r\n"
        )
        if status == 206:
            extra_headers += f"Content-Range: bytes {start}-{end}/{file_size}\r\n"

        header = (
            f"HTTP/1.1 {status} {reason}\r\n"
            f"Content-Type: {content_type}\r\n"
            f"Content-Length: {content_length}\r\n"
            f"{extra_headers}"
            "Connection: close\r\n\r\n"
        )
        try:
            writer.write(header.encode("ascii"))
            await writer.drain()
            if not head_only and content_length > 0:
                remaining = content_length
                chunk_size = 64 * 1024
                with target.open("rb") as fp:
                    fp.seek(start)
                    while remaining > 0:
                        data = fp.read(min(chunk_size, remaining))
                        if not data:
                            break
                        writer.write(data)
                        await writer.drain()
                        remaining -= len(data)
        except (ConnectionResetError, BrokenPipeError, OSError):
            pass
        finally:
            writer.close()
            try:
                await writer.wait_closed()
            except Exception:
                pass

    def _static_file_hash(self, rel: str) -> str:
        cache = getattr(self, "_asset_hash_cache", None)
        if cache is None:
            cache = {}
            self._asset_hash_cache = cache
        target = (STATIC_DIR / rel.lstrip("/")).resolve()
        try:
            target.relative_to(STATIC_DIR.resolve())
            stat = target.stat()
        except Exception:
            return "0"
        sig = (stat.st_mtime_ns, stat.st_size)
        prev = cache.get(rel)
        if prev and prev[0] == sig:
            return prev[1]
        digest = hashlib.sha1(target.read_bytes()).hexdigest()[:8]
        cache[rel] = (sig, digest)
        return digest

    def _render_index_html(self, headers: Optional[Dict[str, str]] = None) -> bytes:
        html = (STATIC_DIR / "index.html").read_text(encoding="utf-8")
        # 静态资源自动版本号（?v=<sha1_8>），避免发版后用户浏览器卡旧缓存
        for asset_path in ("/style.css", "/app.js", "/assets/favicon.png", "/assets/apple-touch-icon.png", "/assets/logo.webp"):
            h = self._static_file_hash(asset_path)
            html = html.replace(f'"{asset_path}"', f'"{asset_path}?v={h}"')

        # 动态补全 og:image / twitter:image 为绝对 URL（兼容反向代理）
        og_hash = self._static_file_hash("/assets/og-cover.jpg")
        host = (headers or {}).get("x-forwarded-host") or (headers or {}).get("host") or ""
        host = host.split(",", 1)[0].strip()
        proto = (headers or {}).get("x-forwarded-proto") or ""
        proto = proto.split(",", 1)[0].strip().lower()
        if proto not in ("http", "https"):
            proto = "https" if (host and not host.startswith(("localhost", "127.", "192.168.", "10.", "172."))) else "http"
        og_url = f"{proto}://{host}/assets/og-cover.jpg?v={og_hash}" if host else f"/assets/og-cover.jpg?v={og_hash}"
        html = re.sub(
            r'(<meta\s+(?:property="og:image"|name="twitter:image")\s+content=")/assets/og-cover\.jpg(")',
            rf"\1{og_url}\2",
            html,
        )
        return html.encode("utf-8")

    async def _handle_static(
        self,
        writer: asyncio.StreamWriter,
        path: str,
        headers: Optional[Dict[str, str]] = None,
        head_only: bool = False,
    ) -> None:
        if path == "/" or path == "":
            body = self._render_index_html(headers)
            await self._send_http(
                writer, 200, "OK", b"" if head_only else body,
                "text/html; charset=utf-8", content_length=len(body),
                cache_control="no-cache",
            )
            return
        rel = path.lstrip("/")

        # 安全防路径穿越
        target = (STATIC_DIR / rel).resolve()
        try:
            target.relative_to(STATIC_DIR.resolve())
        except ValueError:
            await self._send_http(writer, 403, "Forbidden", b"Forbidden", "text/plain")
            return

        if not target.is_file():
            await self._send_http(writer, 404, "Not Found", b"Not Found", "text/plain")
            return

        mime, _ = mimetypes.guess_type(str(target))
        content_type = mime or "application/octet-stream"
        if content_type.startswith("text/") or content_type in ("application/javascript", "application/json"):
            content_type += "; charset=utf-8"
        body = target.read_bytes()
        cc = "public, max-age=86400" if rel.startswith("assets/") or rel in ("style.css", "app.js") else "no-cache"
        await self._send_http(
            writer, 200, "OK", b"" if head_only else body, content_type,
            content_length=len(body), cache_control=cc,
        )

    async def _send_http(
        self,
        writer: asyncio.StreamWriter,
        status: int,
        reason: str,
        body: bytes,
        content_type: str,
        content_length: Optional[int] = None,
        cache_control: str = "no-cache",
    ) -> None:
        length = len(body) if content_length is None else content_length
        header = (
            f"HTTP/1.1 {status} {reason}\r\n"
            f"Content-Type: {content_type}\r\n"
            f"Content-Length: {length}\r\n"
            f"Cache-Control: {cache_control}\r\n"
            "Connection: close\r\n\r\n"
        )
        writer.write(header.encode("ascii") + body)
        await writer.drain()
        writer.close()
        try:
            await writer.wait_closed()
        except Exception:
            pass


def get_lan_ip() -> str:
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except Exception:
        return "127.0.0.1"


async def main() -> None:
    parser = argparse.ArgumentParser(description="摸鱼炸金花联机服务器")
    parser.add_argument("--host", default="0.0.0.0", help="监听地址 (默认 0.0.0.0)")
    parser.add_argument("--port", type=int, default=int(os.environ.get("PORT", "8765")), help="监听端口 (默认 8765)")
    args = parser.parse_args()

    app = ZhajinhuaServer()
    server = await asyncio.start_server(app.handle_client, args.host, args.port)
    lan_ip = get_lan_ip()
    print("=" * 56)
    print("  ♠ ♥ 摸鱼炸金花服务器已启动 ♦ ♣")
    print(f"  本机访问 (PC):     http://localhost:{args.port}")
    print(f"  局域网访问 (手机): http://{lan_ip}:{args.port}")
    print("  按 Ctrl+C 停止服务")
    print("=" * 56)

    async with server:
        await server.serve_forever()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        print("\n服务器已停止。")
