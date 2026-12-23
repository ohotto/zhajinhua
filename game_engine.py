"""
摸鱼炸金花 (Golden Flower) 核心游戏引擎
服务端权威状态机：房间管理、发牌、牌型比大小、闷牌/看牌下注、比牌战绩、轮次行动历史、AI速度与多性格决策。
"""

from __future__ import annotations

import random
import time
import uuid
from dataclasses import dataclass, field
from typing import Dict, List, Optional, Tuple

SUITS = ["spades", "hearts", "clubs", "diamonds"]
SUIT_SYMBOLS = {"spades": "♠", "hearts": "♥", "clubs": "♣", "diamonds": "♦"}
RANKS = list(range(2, 15))
RANK_LABELS = {
    2: "2", 3: "3", 4: "4", 5: "5", 6: "6", 7: "7", 8: "8",
    9: "9", 10: "10", 11: "J", 12: "Q", 13: "K", 14: "A",
}

HAND_TYPE_NAMES = {
    6: "豹子",
    5: "顺金",
    4: "金花",
    3: "顺子",
    2: "对子",
    1: "单张",
}

ROOM_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
VALID_AI_SPEEDS = ("slow", "normal", "fast")
VALID_TURN_TIMEOUTS = (0, 15, 20, 30, 45, 60)  # 0 表示无限时间
VALID_AUTO_NEXT_SECONDS = (0, 15, 30, 45, 60)  # 0 表示手动开局，默认 30 秒

BOT_NAMES = [
    "发哥",
    "赌神",
    "阿星",
    "小刀",
    "十三姨",
    "雀圣",
]
BOT_STYLES = ("aggressive", "balanced", "bluffer")


@dataclass(frozen=True)
class Card:
    suit: str
    rank: int  # 2..14

    def to_dict(self) -> dict:
        return {
            "suit": self.suit,
            "symbol": SUIT_SYMBOLS[self.suit],
            "rank": self.rank,
            "label": RANK_LABELS[self.rank],
        }


def create_deck() -> List[Card]:
    deck = [Card(suit=s, rank=r) for s in SUITS for r in RANKS]
    random.shuffle(deck)
    return deck


def is_special_235(cards: List[Card]) -> bool:
    ranks = sorted(c.rank for c in cards)
    suits = {c.suit for c in cards}
    return ranks == [2, 3, 5] and len(suits) == 3


def evaluate_hand(cards: List[Card]) -> Tuple[int, Tuple[int, ...], str]:
    if len(cards) != 3:
        raise ValueError("炸金花手牌必须为3张")

    ranks = sorted((c.rank for c in cards), reverse=True)
    suits = [c.suit for c in cards]
    is_flush = len(set(suits)) == 1

    is_straight = False
    straight_high = 0
    if len(set(ranks)) == 3:
        if ranks[0] - ranks[2] == 2:
            is_straight = True
            straight_high = ranks[0]
        elif ranks == [14, 3, 2]:
            is_straight = True
            straight_high = 3

    if ranks[0] == ranks[1] == ranks[2]:
        return (6, (ranks[0],), HAND_TYPE_NAMES[6])
    if is_flush and is_straight:
        return (5, (straight_high,), HAND_TYPE_NAMES[5])
    if is_flush:
        return (4, tuple(ranks), HAND_TYPE_NAMES[4])
    if is_straight:
        return (3, (straight_high,), HAND_TYPE_NAMES[3])
    if ranks[0] == ranks[1]:
        return (2, (ranks[0], ranks[2]), HAND_TYPE_NAMES[2])
    if ranks[1] == ranks[2]:
        return (2, (ranks[1], ranks[0]), HAND_TYPE_NAMES[2])
    return (1, tuple(ranks), HAND_TYPE_NAMES[1])


def compare_hands(
    cards_a: List[Card],
    cards_b: List[Card],
    rule_235_beats_leopard: bool = True,
) -> int:
    eval_a = evaluate_hand(cards_a)
    eval_b = evaluate_hand(cards_b)

    if rule_235_beats_leopard:
        a_is_leopard = eval_a[0] == 6
        b_is_leopard = eval_b[0] == 6
        a_is_235 = is_special_235(cards_a)
        b_is_235 = is_special_235(cards_b)
        if a_is_235 and b_is_leopard:
            return 1
        if b_is_235 and a_is_leopard:
            return -1

    key_a = (eval_a[0], eval_a[1])
    key_b = (eval_b[0], eval_b[1])
    if key_a > key_b:
        return 1
    if key_a < key_b:
        return -1
    return 0


@dataclass
class Player:
    player_id: str
    name: str
    seat: int
    chips: int = 1000
    is_bot: bool = False
    bot_style: str = "balanced"
    connected: bool = True
    ready: bool = False
    auto_play: bool = False  # AI 托管（手动开启或老板键自动触发）
    # 单局状态
    in_hand: bool = False
    folded: bool = False
    eliminated: bool = False
    all_in: bool = False
    has_seen: bool = False
    cards: List[Card] = field(default_factory=list)
    bet_total: int = 0
    last_action: str = ""
    round_action: str = ""  # 仅记录本轮行动，进入新一轮清空
    action_history: List[dict] = field(default_factory=list)  # 本局行动历史
    pk_wins: List[dict] = field(default_factory=list)  # 本局比牌胜利记录
    turn_order: int = 0
    # 全局账单与战绩统计
    total_in: int = 1000
    borrowed_total: int = 0
    lent_total: int = 0
    hands_played: int = 0
    hands_won: int = 0
    stat_biggest_win: int = 0
    stat_leopards: int = 0
    stat_straight_flushes: int = 0
    stat_flushes: int = 0
    stat_pk_wins_total: int = 0
    stat_blind_hands: int = 0
    stat_blind_wins: int = 0
    # 本局行为与跨局桌内画像 / AI 拟人心态状态
    seen_raises_this_hand: int = 0
    blind_raises_this_hand: int = 0
    profile_raises: int = 0
    profile_bluffs_caught: int = 0
    profile_showdowns: int = 0
    bot_tilt: float = 0.0
    bot_confidence: float = 0.0
    bot_lose_streak: int = 0
    bot_grudge_id: Optional[str] = None
    bot_chatted_this_hand: bool = False

    @property
    def is_active_in_hand(self) -> bool:
        return self.in_hand and not self.folded and not self.eliminated

    @property
    def net_profit(self) -> int:
        return self.chips + self.lent_total - self.borrowed_total - self.total_in

    def reset_for_new_hand(self) -> None:
        self.in_hand = False
        self.folded = False
        self.eliminated = False
        self.all_in = False
        self.has_seen = False
        self.cards = []
        self.bet_total = 0
        self.last_action = ""
        self.round_action = ""
        self.action_history = []
        self.pk_wins = []
        self.turn_order = 0
        self.seen_raises_this_hand = 0
        self.blind_raises_this_hand = 0
        self.bot_chatted_this_hand = False

    def record_action(self, round_num: int, label: str, amount: int = 0, set_round_label: bool = True) -> None:
        self.last_action = label
        if set_round_label:
            self.round_action = label
        self.action_history.append({
            "round": round_num,
            "label": label,
            "amount": amount,
            "ts": int(time.time() * 1000),
        })


@dataclass
class RoomConfig:
    ante: int = 10
    max_bet: int = 200
    starting_chips: int = 1000
    max_rounds: int = 15
    max_players: int = 6
    rule_235_beats_leopard: bool = True
    ai_speed: str = "normal"  # slow | normal | fast
    turn_timeout: int = 30    # 单步行动倒计时（秒），0 表示无限时间
    auto_next_seconds: int = 30  # 局间自动开局倒计时（秒），0 表示仅手动开局

    def to_dict(self) -> dict:
        return {
            "ante": self.ante,
            "max_bet": self.max_bet,
            "starting_chips": self.starting_chips,
            "max_rounds": self.max_rounds,
            "max_players": self.max_players,
            "rule_235_beats_leopard": self.rule_235_beats_leopard,
            "ai_speed": self.ai_speed,
            "turn_timeout": self.turn_timeout,
            "auto_next_seconds": self.auto_next_seconds,
        }


class GameRoom:
    def __init__(self, code: str, host_id: str, config: Optional[RoomConfig] = None):
        self.code = code
        self.host_id = host_id
        self.config = config or RoomConfig()
        self.players: Dict[str, Player] = {}
        self.status: str = "waiting"
        self.pot: int = 0
        self.current_stake: int = self.config.ante
        self.round_num: int = 0
        self.dealer_seat: int = -1
        self.last_winner_seat: Optional[int] = None
        self.current_turn_id: Optional[str] = None
        self.first_actor_id: Optional[str] = None
        self.acted_this_round: set[str] = set()
        self.pending_round_action_clear: bool = False
        self.hand_number: int = 0
        self.turn_deadline: Optional[float] = None
        self.turn_seq: int = 0
        self.auto_next_hand_deadline: Optional[float] = None
        self.auto_next_paused: bool = False
        self.pause_request_event: Optional[dict] = None
        self.logs: List[dict] = []
        self.last_result: Optional[dict] = None
        self.last_pk_event: Optional[dict] = None
        self.last_action_event: Optional[dict] = None
        self.last_chat_event: Optional[dict] = None
        self.bot_chat_count_this_hand: int = 0
        self.pending_loans: Dict[str, dict] = {}
        self.loan_history: List[dict] = []
        self.left_players_ledger: Dict[str, dict] = {}
        self.grant_count: int = 0
        self.grant_total_per_player: int = 0
        self.created_at: float = time.time()
        self.updated_at: float = time.time()

    def _log(self, text: str, kind: str = "info") -> None:
        self.logs.append({
            "id": uuid.uuid4().hex[:8],
            "text": text,
            "kind": kind,
            "ts": int(time.time() * 1000),
        })
        if len(self.logs) > 50:
            self.logs = self.logs[-50:]

    def _emit_action(self, player: Player, action_type: str, label: str, amount: int = 0) -> None:
        self.last_action_event = {
            "id": uuid.uuid4().hex[:8],
            "player_id": player.player_id,
            "player_name": player.name,
            "action_type": action_type,
            "label": label,
            "amount": amount,
            "ts": int(time.time() * 1000),
        }

    def _reset_turn_deadline(self) -> None:
        self.turn_seq += 1
        if self.status == "playing" and self.current_turn_id and self.config.turn_timeout > 0:
            self.turn_deadline = time.time() + self.config.turn_timeout
        else:
            self.turn_deadline = None

    def _refresh_auto_next_hand_deadline(self, reset: bool = False) -> None:
        if (
            self.status != "showdown"
            or self.hand_number <= 0
            or self.config.auto_next_seconds <= 0
            or self.auto_next_paused
        ):
            self.auto_next_hand_deadline = None
            return
        eligible = [p for p in self.ordered_players() if p.chips >= self.config.ante]
        if len(eligible) < 2:
            self.auto_next_hand_deadline = None
            return
        if reset or self.auto_next_hand_deadline is None:
            self.auto_next_hand_deadline = time.time() + self.config.auto_next_seconds

    def pause_auto_next(self, host_id: str) -> Tuple[bool, Optional[str]]:
        if host_id != self.host_id:
            return False, "只有房主可以暂停倒计时"
        if self.status != "showdown" or self.hand_number <= 0:
            return False, "当前不在局间倒计时中"
        if self.auto_next_hand_deadline is None:
            return False, "当前没有运行中的倒计时"
        self.auto_next_paused = True
        self.auto_next_hand_deadline = None
        self.pause_request_event = None
        host = self.players.get(host_id)
        host_name = host.name if host else "房主"
        self._log(f"⏸ 房主 {host_name} 暂停了下一局自动倒计时", "info")
        self.updated_at = time.time()
        return True, None

    def request_pause_auto_next(self, player_id: str) -> Tuple[bool, Optional[str]]:
        if self.status != "showdown" or self.hand_number <= 0:
            return False, "当前不在局间倒计时中"
        if self.auto_next_hand_deadline is None:
            return False, "当前倒计时已暂停"
        p = self.players.get(player_id)
        if not p or p.is_bot:
            return False, "无效的玩家"
        if p.player_id == self.host_id:
            return self.pause_auto_next(player_id)
        self.pause_request_event = {
            "id": uuid.uuid4().hex[:8],
            "player_id": p.player_id,
            "player_name": p.name,
            "ts": int(time.time() * 1000),
        }
        self._log(f"✋ {p.name} 请求暂停下一局自动倒计时", "info")
        self.updated_at = time.time()
        return True, None

    def _consume_pending_round_action_clear(self) -> None:
        if self.pending_round_action_clear:
            for pl in self.players.values():
                pl.round_action = ""
            self.pending_round_action_clear = False

    def set_ai_speed(self, speed: str) -> Tuple[bool, Optional[str]]:
        if speed not in VALID_AI_SPEEDS:
            return False, "无效的 AI 速度选项"
        self.config.ai_speed = speed
        names = {"slow": "慢速", "normal": "正常", "fast": "快速"}
        self._log(f"房主将 AI 思考速度调整为「{names[speed]}」", "info")
        self.updated_at = time.time()
        return True, None

    def set_turn_timeout(self, timeout: int) -> Tuple[bool, Optional[str]]:
        if self.status == "playing":
            return False, "对局进行中无法修改倒计时，请在开局前调整"
        if timeout not in VALID_TURN_TIMEOUTS:
            return False, "无效的倒计时时长选项"
        self.config.turn_timeout = timeout
        label = "无限时间" if timeout == 0 else f"{timeout} 秒"
        self._log(f"房主将行动倒计时调整为「{label}」", "info")
        self.updated_at = time.time()
        return True, None

    def ordered_players(self) -> List[Player]:
        return sorted(self.players.values(), key=lambda p: p.seat)

    def _next_free_seat(self) -> Optional[int]:
        taken = {p.seat for p in self.players.values()}
        for seat in range(self.config.max_players):
            if seat not in taken:
                return seat
        return None

    def add_player(
        self,
        name: str,
        player_id: Optional[str] = None,
        is_bot: bool = False,
        bot_style: str = "balanced",
    ) -> Tuple[Optional[Player], Optional[str]]:
        if player_id and player_id in self.players:
            p = self.players[player_id]
            p.connected = True
            self.updated_at = time.time()
            return p, None

        if len(self.players) >= self.config.max_players:
            return None, "房间已满"

        seat = self._next_free_seat()
        if seat is None:
            return None, "房间没有空位"

        pid = player_id or uuid.uuid4().hex[:12]
        clean_name = (name or "").strip()[:12] or f"玩家{seat + 1}"
        archived = self.left_players_ledger.pop(pid, None)
        if archived:
            init_chips = archived["chips"]
            init_total_in = archived["total_in"]
            init_borrowed = archived["borrowed_total"]
            init_lent = archived["lent_total"]
            init_played = archived["hands_played"]
            init_won = archived["hands_won"]
        else:
            init_chips = self.config.starting_chips
            init_total_in = self.config.starting_chips
            init_borrowed = 0
            init_lent = 0
            init_played = 0
            init_won = 0

        player = Player(
            player_id=pid,
            name=clean_name,
            seat=seat,
            chips=init_chips,
            is_bot=is_bot,
            bot_style=bot_style,
            connected=True,
            ready=(init_chips >= self.config.ante) if is_bot else False,
            total_in=init_total_in,
            borrowed_total=init_borrowed,
            lent_total=init_lent,
            hands_played=init_played,
            hands_won=init_won,
        )
        self.players[pid] = player
        if not self.host_id or self.host_id not in self.players:
            self.host_id = pid
        self._log(f"{player.name} 加入了房间（{seat + 1}号座）", "join")
        if self.status == "showdown":
            self._refresh_auto_next_hand_deadline(reset=False)
        self.updated_at = time.time()
        return player, None

    def add_bot(self) -> Tuple[Optional[Player], Optional[str]]:
        used = {p.name for p in self.players.values()}
        avail = [n for n in BOT_NAMES if n not in used]
        if avail:
            name = random.choice(avail)
        else:
            name = f"玩家{len(self.players) + 1}"
        style = random.choice(BOT_STYLES)
        return self.add_player(name=name, is_bot=True, bot_style=style)

    def remove_bot(self, bot_id: str) -> Tuple[bool, Optional[str]]:
        if self.status == "playing":
            return False, "对局进行中不能移除机器人"
        p = self.players.get(bot_id)
        if not p or not p.is_bot:
            return False, "未找到该机器人"
        del self.players[bot_id]
        self._log(f"移除了 {p.name}", "leave")
        if self.status == "showdown":
            self._refresh_auto_next_hand_deadline(reset=False)
        self.updated_at = time.time()
        return True, None

    def remove_player(self, player_id: str) -> None:
        p = self.players.get(player_id)
        if not p:
            return
        was_playing = self.status == "playing" and p.is_active_in_hand
        name = p.name
        if was_playing:
            p.folded = True
            p.record_action(self.round_num, "离场弃牌")
        # 归档离场玩家账单，保证全房净盈亏始终零和
        self.left_players_ledger[player_id] = {
            "player_id": p.player_id,
            "name": p.name,
            "is_bot": p.is_bot,
            "chips": p.chips,
            "total_in": p.total_in,
            "borrowed_total": p.borrowed_total,
            "lent_total": p.lent_total,
            "hands_played": p.hands_played,
            "hands_won": p.hands_won,
            "stat_biggest_win": p.stat_biggest_win,
            "stat_leopards": p.stat_leopards,
            "stat_straight_flushes": p.stat_straight_flushes,
            "stat_flushes": p.stat_flushes,
            "stat_pk_wins_total": p.stat_pk_wins_total,
            "stat_blind_hands": p.stat_blind_hands,
            "stat_blind_wins": p.stat_blind_wins,
            "net": p.net_profit,
            "is_left": True,
        }
        # 清理涉及该玩家的待确认借款
        for lid in list(self.pending_loans.keys()):
            ln = self.pending_loans[lid]
            if ln["borrower_id"] == player_id or ln["lender_id"] == player_id:
                del self.pending_loans[lid]
        del self.players[player_id]
        self._log(f"{name} 离开了房间", "leave")

        if self.host_id == player_id:
            humans = [pl for pl in self.ordered_players() if not pl.is_bot]
            if humans:
                self.host_id = humans[0].player_id
                self._log(f"{humans[0].name} 成为新房主", "info")
            elif self.players:
                self.host_id = self.ordered_players()[0].player_id
            else:
                self.host_id = ""

        if self.status == "playing":
            active = self.active_players()
            if len(active) <= 1:
                self._finish_hand_by_last_standing()
            elif self.current_turn_id == player_id:
                self._advance_turn_after(p.seat)
        elif self.status == "showdown":
            self._refresh_auto_next_hand_deadline(reset=False)
        self.updated_at = time.time()

    def set_connected(self, player_id: str, connected: bool) -> None:
        p = self.players.get(player_id)
        if p and not p.is_bot:
            p.connected = connected
            self.updated_at = time.time()

    def set_auto_play(self, player_id: str, enabled: bool) -> Tuple[bool, Optional[str]]:
        p = self.players.get(player_id)
        if not p or p.is_bot:
            return False, "只有真人玩家可以切换 AI 托管"
        target = bool(enabled)
        if p.auto_play == target:
            return True, None
        p.auto_play = target
        if p.auto_play and self.status == "waiting" and self.hand_number == 0 and p.player_id != self.host_id:
            if not p.ready and p.chips >= self.config.ante:
                p.ready = True
        self._log(f"🤖 {p.name} {'开启了 AI 托管' if p.auto_play else '已退出 AI 托管'}", "info")
        self.updated_at = time.time()
        return True, None

    def kick_player(self, host_id: str, target_id: str) -> Tuple[bool, Optional[str]]:
        if host_id != self.host_id:
            return False, "只有房主可以移除玩家"
        if target_id == host_id:
            return False, "不能移除自己"
        target = self.players.get(target_id)
        if not target:
            return False, "玩家不存在"
        if target.is_bot:
            return self.remove_bot(target_id)
        if self.status == "playing" and target.connected:
            return False, "对局进行中只能移除离线玩家"
        self.remove_player(target_id)
        return True, None

    def transfer_host(self, host_id: str, target_id: str) -> Tuple[bool, Optional[str]]:
        if host_id != self.host_id:
            return False, "只有房主可以转让房主"
        if target_id == host_id:
            return False, "你已经是房主"
        target = self.players.get(target_id)
        if not target or target.is_bot:
            return False, "只能将房主转让给其他真人玩家"
        old_host = self.players.get(host_id)
        old_name = old_host.name if old_host else "原房主"
        self.host_id = target_id
        self._log(f"👑 {old_name} 将房主转让给了 {target.name}", "info")
        if self.status == "showdown":
            self._refresh_auto_next_hand_deadline(reset=False)
        self.updated_at = time.time()
        return True, None

    def update_rules(self, host_id: str, data: dict) -> Tuple[bool, Optional[str]]:
        if host_id != self.host_id:
            return False, "只有房主可以修改房间规则"
        if self.status == "playing":
            return False, "请等待本局结束后再修改规则"
        cfg = self.config
        if "ante" in data:
            cfg.ante = max(5, min(500, int(data["ante"])))
        if "max_bet" in data:
            cfg.max_bet = max(cfg.ante, min(5000, int(data["max_bet"])))
        else:
            cfg.max_bet = max(cfg.ante, cfg.max_bet)
        if "max_rounds" in data:
            cfg.max_rounds = max(3, min(50, int(data["max_rounds"])))
        if "turn_timeout" in data:
            tt = int(data["turn_timeout"])
            cfg.turn_timeout = 0 if tt <= 0 else max(10, min(120, tt))
        if "auto_next_seconds" in data:
            an = int(data["auto_next_seconds"])
            cfg.auto_next_seconds = 0 if an <= 0 else max(10, min(120, an))
        if "ai_speed" in data and str(data["ai_speed"]) in ("slow", "normal", "fast"):
            cfg.ai_speed = str(data["ai_speed"])
        if "rule_235_beats_leopard" in data:
            cfg.rule_235_beats_leopard = bool(data["rule_235_beats_leopard"])
        self._log(
            f"⚙️ 房主更新规则：底注 {cfg.ante} / 封顶 {cfg.max_bet} / {cfg.max_rounds} 轮 / "
            f"倒计时 {f'{cfg.turn_timeout}s' if cfg.turn_timeout else '不限时'} / "
            f"235吃豹子{'开启' if cfg.rule_235_beats_leopard else '关闭'}",
            "info",
        )
        if self.status == "showdown":
            self._refresh_auto_next_hand_deadline(reset=True)
        self.updated_at = time.time()
        return True, None

    def toggle_ready(self, player_id: str) -> Tuple[bool, Optional[str]]:
        if self.status == "playing":
            return False, "对局进行中无法切换准备状态"
        if self.hand_number > 0:
            return False, "轮次中间无需准备，即将自动开始下一局"
        p = self.players.get(player_id)
        if not p:
            return False, "玩家不存在"
        if p.is_bot:
            return False, "AI 玩家无需准备"
        if p.player_id == self.host_id:
            return False, "房主无需准备，可直接开始"
        if not p.ready and p.chips < self.config.ante:
            return False, f"筹码不足底注 ({self.config.ante})，请借款或请房主发放"
        p.ready = not p.ready
        self._log(f"{p.name} {'已准备 ✓' if p.ready else '取消了准备'}", "info")
        self.updated_at = time.time()
        return True, None

    def host_grant_chips(self, host_id: str, amount: int) -> Tuple[bool, Optional[str]]:
        if host_id != self.host_id:
            return False, "只有房主可以给全体玩家发放筹码"
        if self.status == "playing":
            return False, "请等待本局结束后再发放筹码"
        if amount < 10 or amount > 50000:
            return False, "单次发放筹码数额须在 10 ~ 50000 之间"
        host = self.players.get(host_id)
        host_name = host.name if host else "房主"
        recipients = self.ordered_players()
        for p in recipients:
            p.chips += amount
            p.total_in += amount
            if p.is_bot and p.chips >= self.config.ante:
                p.ready = True
        self.grant_count += 1
        self.grant_total_per_player += amount
        self.loan_history.append({
            "id": uuid.uuid4().hex[:8],
            "kind": "grant",
            "actor_name": host_name,
            "amount": amount,
            "recipients": len(recipients),
            "ts": int(time.time() * 1000),
        })
        self._log(f"💰 房主 {host_name} 给全体 {len(recipients)} 名玩家每人发放了 {amount} 筹码", "info")
        if self.status == "showdown":
            self._refresh_auto_next_hand_deadline(reset=False)
        self.updated_at = time.time()
        return True, None

    def request_loan(self, borrower_id: str, lender_id: str, amount: int) -> Tuple[bool, Optional[str]]:
        if self.status == "playing":
            return False, "请等待本局结束后再发起借款"
        borrower = self.players.get(borrower_id)
        lender = self.players.get(lender_id)
        if not borrower or borrower.is_bot:
            return False, "无效的借款发起人"
        if not lender or lender.player_id == borrower_id:
            return False, "请选择其他真人玩家作为借款对象"
        if lender.is_bot:
            return False, "不能向机器人借款，请选择其他玩家"
        if amount < self.config.ante or amount > 50000:
            return False, f"借款金额须在 {self.config.ante} ~ 50000 之间"
        if lender.chips < amount:
            return False, f"{lender.name} 当前筹码不足 {amount}（剩余 {lender.chips}）"
        for ln in self.pending_loans.values():
            if ln["borrower_id"] == borrower_id and ln["lender_id"] == lender_id:
                return False, f"你已向 {lender.name} 发起过借款请求，请等待对方处理"

        loan_id = uuid.uuid4().hex[:8]
        self.pending_loans[loan_id] = {
            "id": loan_id,
            "borrower_id": borrower.player_id,
            "borrower_name": borrower.name,
            "lender_id": lender.player_id,
            "lender_name": lender.name,
            "amount": amount,
            "ts": int(time.time() * 1000),
        }
        self._log(f"🤝 {borrower.name} 向 {lender.name} 请求借款 {amount} 筹码，等待对方确认...", "info")
        self.updated_at = time.time()
        return True, None

    def respond_loan(self, lender_id: str, loan_id: str, accept: bool) -> Tuple[bool, Optional[str]]:
        if self.status == "playing":
            return False, "对局进行中无法处理借款"
        loan = self.pending_loans.get(loan_id)
        if not loan:
            return False, "该借款请求已失效或已被处理"
        if loan["lender_id"] != lender_id:
            return False, "只有出借方本人可以处理该借款请求"

        del self.pending_loans[loan_id]
        borrower = self.players.get(loan["borrower_id"])
        lender = self.players.get(lender_id)
        amount = int(loan["amount"])

        if not accept:
            self._log(f"❌ {loan['lender_name']} 拒绝了 {loan['borrower_name']} 的 {amount} 筹码借款请求", "info")
            self.updated_at = time.time()
            return True, None

        if not borrower or not lender:
            return False, "借款双方已有玩家离场"
        if lender.chips < amount:
            return False, f"你的当前筹码不足 {amount}，无法借出"

        lender.chips -= amount
        lender.lent_total += amount
        borrower.chips += amount
        borrower.borrowed_total += amount
        if lender.chips < self.config.ante:
            lender.ready = False

        self.loan_history.append({
            "id": loan_id,
            "kind": "loan",
            "lender_id": lender.player_id,
            "lender_name": lender.name,
            "borrower_id": borrower.player_id,
            "borrower_name": borrower.name,
            "amount": amount,
            "ts": int(time.time() * 1000),
        })
        self._log(f"💸 {lender.name} 借给 {borrower.name} {amount} 筹码", "info")
        if self.status == "showdown":
            self._refresh_auto_next_hand_deadline(reset=False)
        self.updated_at = time.time()
        return True, None

    def settle_iou(
        self,
        actor_id: str,
        from_id: str,
        to_id: str,
        amount: Optional[int] = None,
        mark_only: bool = False,
    ) -> Tuple[bool, Optional[str]]:
        if self.status == "playing" and not mark_only:
            return False, "对局进行中无法用筹码还款，可等待局末或使用线下已结清"
        ledger = self.build_ledger()
        iou = next(
            (x for x in ledger["ious"] if x["from_id"] == from_id and x["to_id"] == to_id),
            None,
        )
        if not iou:
            return False, "当前没有该笔待结清欠款"
        debt = int(iou["amount"])
        pay = debt if amount is None else max(0, min(debt, int(amount)))
        if pay <= 0:
            return False, "无效的结清金额"

        borrower = self.players.get(from_id)
        lender = self.players.get(to_id)
        actor = self.players.get(actor_id)
        actor_name = actor.name if actor else "玩家"

        if mark_only:
            if actor_id not in (to_id, self.host_id):
                return False, "只有债主或房主可以标记已结清"
            self.loan_history.append({
                "id": uuid.uuid4().hex[:8],
                "kind": "repay",
                "mark_only": True,
                "actor_name": actor_name,
                "from_id": from_id,
                "from_name": iou["from_name"],
                "to_id": to_id,
                "to_name": iou["to_name"],
                "amount": pay,
                "ts": int(time.time() * 1000),
            })
            self._log(f"✅ {actor_name} 标记：{iou['from_name']} → {iou['to_name']} {pay} 筹码已线下结清", "info")
            self.updated_at = time.time()
            return True, None

        if actor_id != from_id:
            return False, "只有借款本人可以使用桌面筹码还款"
        if not borrower or not lender:
            return False, "有一方已离场，请使用线下结清标记"
        if borrower.chips < pay:
            return False, f"你的当前筹码不足 {pay}（剩余 {borrower.chips}）"

        borrower.chips -= pay
        borrower.borrowed_total -= pay
        lender.chips += pay
        lender.lent_total -= pay
        if borrower.chips < self.config.ante:
            borrower.ready = False

        self.loan_history.append({
            "id": uuid.uuid4().hex[:8],
            "kind": "repay",
            "mark_only": False,
            "actor_name": actor_name,
            "from_id": from_id,
            "from_name": borrower.name,
            "to_id": to_id,
            "to_name": lender.name,
            "amount": pay,
            "ts": int(time.time() * 1000),
        })
        self._log(f"✅ {borrower.name} 使用筹码向 {lender.name} 归还 {pay} 筹码", "info")
        if self.status == "showdown":
            self._refresh_auto_next_hand_deadline(reset=False)
        self.updated_at = time.time()
        return True, None

    def build_ledger(self) -> dict:
        rows = []
        name_by_id: Dict[str, str] = {}
        for p in self.ordered_players():
            name_by_id[p.player_id] = p.name
            rows.append({
                "player_id": p.player_id,
                "name": p.name,
                "is_bot": p.is_bot,
                "is_left": False,
                "chips": p.chips,
                "total_in": p.total_in,
                "borrowed_total": p.borrowed_total,
                "lent_total": p.lent_total,
                "net": p.net_profit,
                "hands_played": p.hands_played,
                "hands_won": p.hands_won,
                "stat_biggest_win": p.stat_biggest_win,
                "stat_leopards": p.stat_leopards,
                "stat_straight_flushes": p.stat_straight_flushes,
                "stat_flushes": p.stat_flushes,
                "stat_pk_wins_total": p.stat_pk_wins_total,
                "stat_blind_hands": p.stat_blind_hands,
                "stat_blind_wins": p.stat_blind_wins,
            })
        for archived in self.left_players_ledger.values():
            name_by_id[archived["player_id"]] = archived["name"]
            rows.append(dict(archived))
        rows.sort(key=lambda r: (r["is_left"], -r["net"], -r["chips"]))

        # 合并双向借贷净欠款（若 A 借给 B 200，B 借给 A 50 -> B 净欠 A 150）
        pair_debt: Dict[Tuple[str, str], int] = {}
        for ev in self.loan_history:
            kind = ev.get("kind")
            if kind == "loan":
                b_id = ev["borrower_id"]
                l_id = ev["lender_id"]
                name_by_id.setdefault(b_id, ev["borrower_name"])
                name_by_id.setdefault(l_id, ev["lender_name"])
                pair_debt[(b_id, l_id)] = pair_debt.get((b_id, l_id), 0) + int(ev["amount"])
            elif kind == "repay":
                f_id = ev["from_id"]
                t_id = ev["to_id"]
                name_by_id.setdefault(f_id, ev["from_name"])
                name_by_id.setdefault(t_id, ev["to_name"])
                pair_debt[(f_id, t_id)] = pair_debt.get((f_id, t_id), 0) - int(ev["amount"])

        visited_pairs = set()
        ious = []
        for (a, b) in list(pair_debt.keys()):
            key = (a, b) if a < b else (b, a)
            if key in visited_pairs:
                continue
            visited_pairs.add(key)
            u, v = key
            diff = pair_debt.get((u, v), 0) - pair_debt.get((v, u), 0)
            if diff > 0:
                ious.append({
                    "from_id": u,
                    "from_name": name_by_id.get(u, u),
                    "to_id": v,
                    "to_name": name_by_id.get(v, v),
                    "amount": diff,
                })
            elif diff < 0:
                ious.append({
                    "from_id": v,
                    "from_name": name_by_id.get(v, v),
                    "to_id": u,
                    "to_name": name_by_id.get(u, u),
                    "amount": -diff,
                })
        ious.sort(key=lambda x: -x["amount"])

        # 趣味统计称号
        titles = []
        if rows:
            top_mvp = max(rows, key=lambda r: r["net"])
            if top_mvp["net"] > 0:
                titles.append({"player_id": top_mvp["player_id"], "badge": "🏆 全场MVP", "name": top_mvp["name"], "detail": f"+{top_mvp['net']}"})
            top_pot = max(rows, key=lambda r: r.get("stat_biggest_win", 0))
            if top_pot.get("stat_biggest_win", 0) > 0:
                titles.append({"player_id": top_pot["player_id"], "badge": "💰 最大赢池", "name": top_pot["name"], "detail": f"+{top_pot['stat_biggest_win']}"})
            top_leo = max(rows, key=lambda r: r.get("stat_leopards", 0))
            if top_leo.get("stat_leopards", 0) > 0:
                titles.append({"player_id": top_leo["player_id"], "badge": "👑 豹子之王", "name": top_leo["name"], "detail": f"{top_leo['stat_leopards']} 次"})
            else:
                top_sf = max(rows, key=lambda r: r.get("stat_straight_flushes", 0))
                if top_sf.get("stat_straight_flushes", 0) > 0:
                    titles.append({"player_id": top_sf["player_id"], "badge": "🌟 顺金欧皇", "name": top_sf["name"], "detail": f"{top_sf['stat_straight_flushes']} 次"})
                else:
                    top_fl = max(rows, key=lambda r: r.get("stat_flushes", 0))
                    if top_fl.get("stat_flushes", 0) > 0:
                        titles.append({"player_id": top_fl["player_id"], "badge": "💐 金花达人", "name": top_fl["name"], "detail": f"{top_fl['stat_flushes']} 次"})
            top_pk = max(rows, key=lambda r: r.get("stat_pk_wins_total", 0))
            if top_pk.get("stat_pk_wins_total", 0) > 0:
                titles.append({"player_id": top_pk["player_id"], "badge": "⚔️ 比牌战神", "name": top_pk["name"], "detail": f"{top_pk['stat_pk_wins_total']} 胜"})
            top_blind = max(rows, key=lambda r: (r.get("stat_blind_wins", 0), r.get("stat_blind_hands", 0)))
            if top_blind.get("stat_blind_wins", 0) > 0:
                titles.append({"player_id": top_blind["player_id"], "badge": "🙈 头铁王", "name": top_blind["name"], "detail": f"闷胜 {top_blind['stat_blind_wins']} 局"})
            elif top_blind.get("stat_blind_hands", 0) >= 2:
                titles.append({"player_id": top_blind["player_id"], "badge": "🙈 闷牌狂人", "name": top_blind["name"], "detail": f"闷 {top_blind['stat_blind_hands']} 局"})
            low_net = min(rows, key=lambda r: r["net"])
            if low_net["net"] < 0 and len(rows) >= 2:
                titles.append({"player_id": low_net["player_id"], "badge": "💸 慈善大使", "name": low_net["name"], "detail": f"{low_net['net']}"})

        return {
            "hand_number": self.hand_number,
            "grant_count": self.grant_count,
            "grant_total_per_player": self.grant_total_per_player,
            "players": rows,
            "ious": ious,
            "titles": titles,
            "events": self.loan_history[-20:][::-1],
        }

    def active_players(self) -> List[Player]:
        return [p for p in self.ordered_players() if p.is_active_in_hand]

    def next_turn_player_id(self) -> Optional[str]:
        """计算当前行动者之后的顺时针下一位活跃可行动玩家 ID。"""
        if self.status != "playing" or not self.current_turn_id:
            return None
        cur = self.players.get(self.current_turn_id)
        if not cur:
            return None
        candidates = [p for p in self.active_players() if not p.all_in and p.player_id != cur.player_id]
        if not candidates:
            return None
        after = [p for p in candidates if p.seat > cur.seat]
        return (after[0] if after else candidates[0]).player_id

    def can_start(self) -> Tuple[bool, Optional[str]]:
        if self.status == "playing":
            return False, "对局正在进行中"
        eligible = [p for p in self.ordered_players() if p.chips >= self.config.ante]
        if len(eligible) < 2:
            return False, f"至少需要 2 名筹码 ≥ {self.config.ante} 的玩家才能开始"
        if self.hand_number == 0:
            unready = [
                p.name for p in eligible
                if not p.is_bot and p.player_id != self.host_id and not p.ready
            ]
            if unready:
                return False, f"等待玩家准备：{'、'.join(unready)}"
        return True, None

    def start_hand(self) -> Tuple[bool, Optional[str]]:
        ok, err = self.can_start()
        if not ok:
            return False, err

        self.hand_number += 1
        self.status = "playing"
        self.auto_next_hand_deadline = None
        self.auto_next_paused = False
        self.pause_request_event = None
        self.bot_chat_count_this_hand = 0
        self.pot = 0
        self.current_stake = self.config.ante
        self.round_num = 1
        self.acted_this_round = set()
        self.pending_round_action_clear = False
        self.pending_loans.clear()
        self.last_result = None
        self.last_pk_event = None
        self.last_action_event = None

        deck = create_deck()
        participants: List[Player] = []
        for p in self.ordered_players():
            p.reset_for_new_hand()
            if p.chips >= self.config.ante:
                p.in_hand = True
                p.hands_played += 1
                p.cards = [deck.pop(), deck.pop(), deck.pop()]
                p.chips -= self.config.ante
                p.bet_total = self.config.ante
                # 底注记录到行动历史，但本轮行动初始为空，等待玩家本轮正式出手
                p.record_action(1, f"底注 {self.config.ante}", self.config.ante, set_round_label=False)
                self.pot += self.config.ante
                participants.append(p)

        seats = [p.seat for p in participants]
        if self.hand_number == 1:
            self.dealer_seat = random.choice(seats)
            dealer_reason = "首局随机定庄"
        elif self.last_winner_seat is not None and self.last_winner_seat in seats:
            self.dealer_seat = self.last_winner_seat
            dealer_reason = "上局赢家坐庄"
        else:
            next_dealers = [s for s in seats if s > self.dealer_seat]
            self.dealer_seat = next_dealers[0] if next_dealers else seats[0]
            dealer_reason = "顺时针轮庄"

        after_dealer = [p for p in participants if p.seat > self.dealer_seat]
        before_or_dealer = [p for p in participants if p.seat <= self.dealer_seat]
        turn_sequence = after_dealer + before_or_dealer
        for idx, pl in enumerate(turn_sequence, start=1):
            pl.turn_order = idx

        dealer_player = next(p for p in participants if p.seat == self.dealer_seat)
        first_actor = turn_sequence[0]
        self.current_turn_id = first_actor.player_id
        self.first_actor_id = first_actor.player_id
        self._reset_turn_deadline()

        self._log(
            f"第 {self.hand_number} 局开始（{dealer_reason}）：{dealer_player.name} 坐庄，下家「1号先手」{first_actor.name} 率先行动！",
            "system",
        )
        self.updated_at = time.time()
        return True, None

    def call_cost(self, player: Player) -> int:
        mult = 2 if player.has_seen else 1
        return self.current_stake * mult

    def available_raise_stakes(self, player: Player) -> List[int]:
        ante = self.config.ante
        presets = sorted({
            ante, ante * 2, ante * 3, ante * 5, ante * 10, ante * 20, self.config.max_bet
        })
        mult = 2 if player.has_seen else 1
        result = []
        for s in presets:
            if s > self.current_stake and s <= self.config.max_bet:
                if s * mult <= player.chips:
                    result.append(s)
        return result

    def can_pk(self, player: Player) -> bool:
        if self.status != "playing":
            return False
        if self.current_turn_id != player.player_id:
            return False
        if not player.is_active_in_hand:
            return False
        if len(self.active_players()) < 2:
            return False
        return self.round_num >= 2

    def action_look(self, player_id: str) -> Tuple[bool, Optional[str]]:
        if self.status != "playing":
            return False, "当前不在对局中"
        p = self.players.get(player_id)
        if not p or not p.is_active_in_hand:
            return False, "你当前无法看牌"
        if p.has_seen:
            return True, None
        if self.current_turn_id == player_id:
            self._consume_pending_round_action_clear()
        p.has_seen = True
        p.record_action(self.round_num, "看牌", 0, set_round_label=True)
        self._emit_action(p, "look", "看牌 👀")
        self._log(f"{p.name} 看牌了", "action")
        self.updated_at = time.time()
        return True, None

    def action_fold(self, player_id: str) -> Tuple[bool, Optional[str]]:
        if self.status != "playing":
            return False, "当前不在对局中"
        p = self.players.get(player_id)
        if not p or not p.is_active_in_hand:
            return False, "当前无法弃牌"
        if self.current_turn_id != player_id:
            return False, "还没轮到你行动"

        self._consume_pending_round_action_clear()
        p.folded = True
        p.record_action(self.round_num, "弃牌", 0, set_round_label=True)
        self._emit_action(p, "fold", "弃牌 ✕")
        self._log(f"{p.name} 弃牌", "fold")

        if len(self.active_players()) <= 1:
            self._finish_hand_by_last_standing()
        else:
            self._advance_turn_after(p.seat)
        self.updated_at = time.time()
        return True, None

    def action_timeout_fold(self, player_id: str) -> Tuple[bool, Optional[str]]:
        if self.status != "playing":
            return False, "当前不在对局中"
        p = self.players.get(player_id)
        if not p or not p.is_active_in_hand:
            return False, "当前无法超时弃牌"
        if self.current_turn_id != player_id:
            return False, "已非该玩家回合"

        self._consume_pending_round_action_clear()
        p.folded = True
        p.record_action(self.round_num, "超时弃牌", 0, set_round_label=True)
        self._emit_action(p, "fold", "⏰ 超时弃牌")
        self._log(f"⏰ {p.name} 行动超时，自动弃牌", "fold")

        if len(self.active_players()) <= 1:
            self._finish_hand_by_last_standing()
        else:
            self._advance_turn_after(p.seat)
        self.updated_at = time.time()
        return True, None

    def action_call(self, player_id: str) -> Tuple[bool, Optional[str]]:
        if self.status != "playing":
            return False, "当前不在对局中"
        if self.current_turn_id != player_id:
            return False, "还没轮到你行动"
        p = self.players.get(player_id)
        if not p or not p.is_active_in_hand:
            return False, "当前无法跟注"

        self._consume_pending_round_action_clear()
        cost = self.call_cost(p)
        if p.chips <= cost:
            paid = p.chips
            p.chips = 0
            p.bet_total += paid
            p.all_in = True
            self.pot += paid
            p.record_action(self.round_num, f"全压 {paid}", paid, set_round_label=True)
            self._emit_action(p, "all_in", f"全压 🔥 {paid}", paid)
            self._log(f"{p.name} 全压 {paid}", "bet")
        else:
            p.chips -= cost
            p.bet_total += cost
            self.pot += cost
            tag = "跟注" if p.has_seen else "闷跟"
            act_type = "seen_call" if p.has_seen else "blind_call"
            p.record_action(self.round_num, f"{tag} {cost}", cost, set_round_label=True)
            self._emit_action(p, act_type, f"{tag} +{cost}", cost)
            self._log(f"{p.name} {tag} {cost}", "bet")

        self.acted_this_round.add(p.player_id)
        self._after_turn_action(p.seat)
        self.updated_at = time.time()
        return True, None

    def action_raise(self, player_id: str, new_stake: int) -> Tuple[bool, Optional[str]]:
        if self.status != "playing":
            return False, "当前不在对局中"
        if self.current_turn_id != player_id:
            return False, "还没轮到你行动"
        p = self.players.get(player_id)
        if not p or not p.is_active_in_hand:
            return False, "当前无法加注"

        if new_stake <= self.current_stake:
            return False, "加注金额必须大于当前单注"
        if new_stake > self.config.max_bet:
            return False, f"不能超过单注封顶 {self.config.max_bet}"

        mult = 2 if p.has_seen else 1
        cost = new_stake * mult
        if p.chips < cost:
            return False, "筹码不足以加注到该档位"

        self._consume_pending_round_action_clear()
        self.current_stake = new_stake
        if p.has_seen:
            p.seen_raises_this_hand += 1
        else:
            p.blind_raises_this_hand += 1
        p.profile_raises += 1
        p.chips -= cost
        p.bet_total += cost
        self.pot += cost
        if p.chips == 0:
            p.all_in = True
        tag = "加注" if p.has_seen else "闷加"
        act_type = "raise" if p.has_seen else "blind_raise"
        p.record_action(self.round_num, f"{tag} {cost}", cost, set_round_label=True)
        self._emit_action(p, act_type, f"{tag} +{cost}", cost)
        self._log(f"{p.name} {tag}至 {cost}（闷注档位 {new_stake}）", "bet")

        self.acted_this_round.add(p.player_id)
        self._after_turn_action(p.seat)
        self.updated_at = time.time()
        return True, None

    def action_pk(self, player_id: str, target_id: str) -> Tuple[bool, Optional[str]]:
        if self.status != "playing":
            return False, "当前不在对局中"
        if self.current_turn_id != player_id:
            return False, "还没轮到你行动"
        p = self.players.get(player_id)
        t = self.players.get(target_id)
        if not p or not p.is_active_in_hand:
            return False, "你当前无法比牌"
        if not t or not t.is_active_in_hand or t.player_id == player_id:
            return False, "无效的比牌目标"
        if not self.can_pk(p):
            return False, "第 2 轮起才可以比牌"

        self._consume_pending_round_action_clear()
        cost = self.call_cost(p)
        paid = min(p.chips, cost)
        p.chips -= paid
        p.bet_total += paid
        self.pot += paid
        if p.chips == 0:
            p.all_in = True

        cmp_res = compare_hands(p.cards, t.cards, self.config.rule_235_beats_leopard)
        is_tie = cmp_res == 0
        if cmp_res > 0:
            winner, loser = p, t
        else:
            winner, loser = t, p

        init_level, _, init_hand_name = evaluate_hand(p.cards)
        target_level, _, target_hand_name = evaluate_hand(t.cards)

        loser.eliminated = True
        if loser.is_bot:
            loser.bot_grudge_id = winner.player_id
            loser.bot_tilt = min(1.0, loser.bot_tilt + 0.35)
        loser.record_action(self.round_num, f"被 {winner.name} 比牌淘汰", 0, set_round_label=True)
        p.record_action(
            self.round_num,
            f"比牌 {t.name}({'胜' if winner.player_id == p.player_id else '负'})",
            paid,
            set_round_label=True,
        )
        winner.pk_wins.append({
            "round": self.round_num,
            "opponent_id": loser.player_id,
            "opponent_name": loser.name,
            "is_tie": is_tie,
            "as_initiator": winner.player_id == p.player_id,
        })
        winner.stat_pk_wins_total += 1

        self.last_pk_event = {
            "id": uuid.uuid4().hex[:8],
            "initiator_id": p.player_id,
            "initiator_name": p.name,
            "initiator_cards": [c.to_dict() for c in p.cards],
            "initiator_hand_name": init_hand_name,
            "initiator_hand_level": init_level,
            "initiator_has_seen": p.has_seen,
            "target_id": t.player_id,
            "target_name": t.name,
            "target_cards": [c.to_dict() for c in t.cards],
            "target_hand_name": target_hand_name,
            "target_hand_level": target_level,
            "target_has_seen": t.has_seen,
            "winner_id": winner.player_id,
            "winner_name": winner.name,
            "loser_id": loser.player_id,
            "loser_name": loser.name,
            "is_tie": is_tie,
            "cost": paid,
            "ts": int(time.time() * 1000),
        }
        self._emit_action(p, "pk", f"⚔️ 比牌 {t.name}", paid)
        tie_note = "（同牌型先比者负）" if is_tie else ""
        self._log(f"{p.name} 向 {t.name} 发起比牌，{winner.name} 胜出{tie_note}", "pk")

        self.acted_this_round.add(p.player_id)
        if len(self.active_players()) <= 1:
            self._finish_hand_by_last_standing()
        else:
            self._after_turn_action(p.seat)
        self.updated_at = time.time()
        return True, None

    def _after_turn_action(self, last_seat: int) -> None:
        active = self.active_players()
        if len(active) <= 1:
            self._finish_hand_by_last_standing()
            return

        if all(p.all_in for p in active):
            self._finish_hand_by_showdown("全员全压，自动开牌！")
            return

        active_ids = {p.player_id for p in active}
        if active_ids.issubset(self.acted_this_round):
            self.round_num += 1
            self.acted_this_round = set()
            # 保留上回合行动记录，直到新回合第一位玩家行动时再清空
            self.pending_round_action_clear = True
            if self.round_num > self.config.max_rounds:
                self._finish_hand_by_showdown(f"达到最大回合数 ({self.config.max_rounds} 轮)，强制开牌！")
                return

        self._advance_turn_after(last_seat)

    def _advance_turn_after(self, seat: int) -> None:
        active = [p for p in self.active_players() if not p.all_in]
        if not active:
            self._finish_hand_by_showdown("所有活跃玩家均已全压，自动开牌！")
            return
        after = [p for p in active if p.seat > seat]
        nxt = after[0] if after else active[0]
        self.current_turn_id = nxt.player_id
        self._reset_turn_deadline()

    def _build_showdown_hands(self, winner_ids: set[str], gains: Dict[str, int]) -> List[dict]:
        participants = [p for p in self.ordered_players() if p.in_hand and p.cards]
        total = len(participants)
        has_leopard_in_hand = any(evaluate_hand(p.cards)[0] == 6 for p in participants)

        # 计算每位玩家在全场中的实际牌力排名（1 = 全场最大，允许并列）
        rank_map: Dict[str, int] = {}
        for p in participants:
            stronger_count = 0
            for q in participants:
                if q.player_id == p.player_id:
                    continue
                if compare_hands(q.cards, p.cards, self.config.rule_235_beats_leopard) > 0:
                    stronger_count += 1
            rank_map[p.player_id] = stronger_count + 1

        rows = []
        for p in participants:
            level, _, hand_name = evaluate_hand(p.cards)
            hand_rank = rank_map.get(p.player_id, total)
            is_winner = p.player_id in winner_ids
            if is_winner:
                status_label = "本局胜出"
            elif p.eliminated:
                status_label = "比牌出局"
            elif p.folded:
                status_label = "已弃牌"
            else:
                status_label = "摊牌落败"

            # 生成直观的牌局评语 Tag
            comment_tag = ""
            comment_tone = "muted"
            if is_winner:
                if self.config.rule_235_beats_leopard and is_special_235(p.cards) and has_leopard_in_hand:
                    comment_tag = "🔥 235屠豹"
                    comment_tone = "gold"
                elif hand_rank > 1:
                    if level == 1:
                        comment_tag = "🎭 偷鸡成功"
                    else:
                        comment_tag = "🎯 以小博大"
                    comment_tone = "purple"
                elif level >= 4:
                    comment_tag = "👑 实力碾压"
                    comment_tone = "gold"
                else:
                    comment_tag = "🏆 实至名归"
                    comment_tone = "gold"
            else:
                if hand_rank == 1 and p.folded:
                    comment_tag = "😭 弃掉最大牌"
                    comment_tone = "red"
                elif hand_rank == 1 and p.eliminated:
                    comment_tag = "💔 惜败出局"
                    comment_tone = "red"
                elif p.folded and level == 1 and p.bet_total <= self.config.ante * 2:
                    comment_tag = "🛡️ 及时止损"
                    comment_tone = "blue"
                elif p.folded and hand_rank <= 2:
                    comment_tag = "😅 遗憾弃牌"
                    comment_tone = "muted"
                elif p.eliminated and hand_rank <= 2:
                    comment_tag = "⚔️ 棋差一招"
                    comment_tone = "muted"
                elif total >= 3 and hand_rank == total:
                    comment_tag = "🫠 全场最小"
                    comment_tone = "muted"
                else:
                    comment_tag = "🎲 惜败陪跑"
                    comment_tone = "muted"

            won = gains.get(p.player_id, 0)
            rows.append({
                "player_id": p.player_id,
                "name": p.name,
                "is_bot": p.is_bot,
                "is_winner": is_winner,
                "status_label": status_label,
                "cards": [c.to_dict() for c in p.cards],
                "hand_name": hand_name,
                "hand_rank": hand_rank,
                "hand_total": total,
                "is_biggest_hand": hand_rank == 1,
                "comment_tag": comment_tag,
                "comment_tone": comment_tone,
                "bet_total": p.bet_total,
                "won": won,
                "net": won - p.bet_total,
            })
        rows.sort(key=lambda r: (not r["is_winner"], -r["net"], r["hand_rank"]))
        return rows

    def _finish_hand_by_last_standing(self) -> None:
        active = self.active_players()
        winner = active[0] if active else None
        if winner:
            winner.chips += self.pot
            winner.hands_won += 1
            self.last_winner_seat = winner.seat
            _, _, hand_name = evaluate_hand(winner.cards)
            self._log(f"🏆 {winner.name} 亮牌【{hand_name}】赢得底池 {self.pot}！", "win")
            self.last_result = {
                "hand_number": self.hand_number,
                "reason": "其余玩家已弃牌或出局",
                "pot": self.pot,
                "winners": [{
                    "player_id": winner.player_id,
                    "name": winner.name,
                    "won": self.pot,
                    "hand_name": hand_name,
                }],
                "showdown_hands": self._build_showdown_hands({winner.player_id}, {winner.player_id: self.pot}),
                "show_all_cards": True,
            }
        self._end_hand_cleanup()

    def _compute_side_pots(self) -> List[dict]:
        """按各玩家本局累计投入拆分为主池 + 边池（仅在存在全压差额时产生多个池）。"""
        contributors = [p for p in self.ordered_players() if p.in_hand and p.bet_total > 0]
        if not contributors:
            return []
        active = self.active_players()
        levels = sorted({p.bet_total for p in contributors})
        pots: List[dict] = []
        prev = 0
        for lvl in levels:
            slice_amt = lvl - prev
            prev = lvl
            layer_payers = [p for p in contributors if p.bet_total >= lvl]
            amount = slice_amt * len(layer_payers)
            if amount <= 0:
                continue
            eligible = [p for p in active if p.bet_total >= lvl]
            label = "主池" if not pots else f"边池 {len(pots)}"
            pots.append({
                "label": label,
                "amount": amount,
                "cap": lvl,
                "eligible_ids": [p.player_id for p in eligible],
                "refund_id": layer_payers[0].player_id if len(layer_payers) == 1 else None,
            })
        return pots

    def _finish_hand_by_showdown(self, reason: str) -> None:
        active = self.active_players()
        if not active:
            self._end_hand_cleanup()
            return

        pots = self._compute_side_pots()
        # 兜底：若出现筹码池金额与拆分总和不符（理论上不会），回退为单池结算
        if not pots or sum(pt["amount"] for pt in pots) != self.pot:
            pots = [{
                "label": "主池",
                "amount": self.pot,
                "cap": max((p.bet_total for p in active), default=0),
                "eligible_ids": [p.player_id for p in active],
                "refund_id": None,
            }]

        gains: Dict[str, int] = {}
        side_pot_results: List[dict] = []
        overall_winner_ids: set[str] = set()
        first_winner_seat: Optional[int] = None

        for pt in pots:
            eligible_players = [p for p in active if p.player_id in pt["eligible_ids"]]
            if not eligible_players and pt.get("refund_id"):
                rp = self.players.get(pt["refund_id"])
                if rp:
                    rp.chips += pt["amount"]
                    gains[rp.player_id] = gains.get(rp.player_id, 0) + pt["amount"]
                    side_pot_results.append({
                        "label": f"{pt['label']}（退回超额）",
                        "amount": pt["amount"],
                        "winners": [rp.name],
                    })
                    continue
            if not eligible_players:
                # 极端情况：所有有资格玩家均已弃牌，归最高投入的在局者
                max_bet = max(p.bet_total for p in active)
                eligible_players = [p for p in active if p.bet_total == max_bet]

            pot_winners: List[Player] = [eligible_players[0]]
            for contender in eligible_players[1:]:
                cmp_res = compare_hands(contender.cards, pot_winners[0].cards, self.config.rule_235_beats_leopard)
                if cmp_res > 0:
                    pot_winners = [contender]
                elif cmp_res == 0:
                    pot_winners.append(contender)

            share = pt["amount"] // len(pot_winners)
            remainder = pt["amount"] % len(pot_winners)
            for idx, w in enumerate(pot_winners):
                gain = share + (remainder if idx == 0 else 0)
                w.chips += gain
                gains[w.player_id] = gains.get(w.player_id, 0) + gain
                overall_winner_ids.add(w.player_id)
                if first_winner_seat is None:
                    first_winner_seat = w.seat
            side_pot_results.append({
                "label": pt["label"],
                "amount": pt["amount"],
                "winners": [w.name for w in pot_winners],
            })

        winner_entries = []
        for p in self.ordered_players():
            if p.player_id in overall_winner_ids:
                p.hands_won += 1
                _, _, hand_name = evaluate_hand(p.cards)
                winner_entries.append({
                    "player_id": p.player_id,
                    "name": p.name,
                    "won": gains.get(p.player_id, 0),
                    "hand_name": hand_name,
                })
        winner_entries.sort(key=lambda x: -x["won"])

        self.last_winner_seat = first_winner_seat if first_winner_seat is not None else active[0].seat
        if len(side_pot_results) > 1:
            sp_desc = "；".join(f"{sp['label']} {sp['amount']}→{'/'.join(sp['winners'])}" for sp in side_pot_results)
            self._log(f"🏆 {reason} 分池结算：{sp_desc}", "win")
        else:
            names = "、".join(w["name"] for w in winner_entries)
            self._log(f"🏆 {reason} {names} 凭借【{winner_entries[0]['hand_name']}】赢得底池 {self.pot}！", "win")
        self.last_result = {
            "hand_number": self.hand_number,
            "reason": reason,
            "pot": self.pot,
            "winners": winner_entries,
            "side_pots": side_pot_results if len(side_pot_results) > 1 else [],
            "showdown_hands": self._build_showdown_hands(overall_winner_ids, gains),
            "show_all_cards": True,
        }
        self._end_hand_cleanup()

    def emit_bot_chat(self, bot_id: str, text: str) -> None:
        bot = self.players.get(bot_id)
        clean = (text or "").strip()[:60]
        if not bot or not bot.is_bot or not clean:
            return
        bot.bot_chatted_this_hand = True
        self.bot_chat_count_this_hand += 1
        self.last_chat_event = {
            "id": uuid.uuid4().hex[:8],
            "player_id": bot.player_id,
            "player_name": bot.name,
            "text": clean,
            "ts": int(time.time() * 1000),
        }
        self._log(f"{bot.name}：{clean}", "chat")

    def _update_table_profiles_and_moods(self) -> None:
        winner_ids = set()
        if self.last_result and self.last_result.get("winners"):
            winner_ids = {w["player_id"] for w in self.last_result["winners"]}
        showdown_rows = (self.last_result or {}).get("showdown_hands") or []
        showdown_map = {r["player_id"]: r for r in showdown_rows}

        for p in self.players.values():
            if p.in_hand and p.cards and p.player_id in showdown_map:
                p.profile_showdowns += 1
                lv, _, _ = evaluate_hand(p.cards)
                if lv == 6:
                    p.stat_leopards += 1
                elif lv == 5:
                    p.stat_straight_flushes += 1
                elif lv == 4:
                    p.stat_flushes += 1
                if not p.has_seen:
                    p.stat_blind_hands += 1
                    if p.player_id in winner_ids:
                        p.stat_blind_wins += 1
                net_row = int(showdown_map[p.player_id].get("net", 0))
                if net_row > p.stat_biggest_win:
                    p.stat_biggest_win = net_row
                if lv == 1 and (p.seen_raises_this_hand + p.blind_raises_this_hand) > 0:
                    p.profile_bluffs_caught += 1

            if not p.is_bot:
                continue
            p.bot_tilt *= 0.65
            p.bot_confidence *= 0.72
            if not p.in_hand:
                continue
            if p.player_id in winner_ids:
                p.bot_lose_streak = 0
                p.bot_confidence = min(1.0, p.bot_confidence + 0.35)
                p.bot_tilt = max(0.0, p.bot_tilt - 0.35)
                p.bot_grudge_id = None
            else:
                p.bot_lose_streak += 1
                if p.bet_total >= self.config.ante * 6:
                    p.bot_tilt = min(1.0, p.bot_tilt + 0.32)
                    p.bot_confidence = max(-0.5, p.bot_confidence - 0.25)
                if p.bot_lose_streak >= 3:
                    p.bot_tilt = min(1.0, p.bot_tilt + 0.20)

    def _end_hand_cleanup(self) -> None:
        self._update_table_profiles_and_moods()
        self.status = "showdown"
        self.current_turn_id = None
        self._reset_turn_deadline()
        self.auto_next_paused = False
        self.pause_request_event = None
        for p in self.players.values():
            p.ready = (p.chips >= self.config.ante) if p.is_bot else False
        self._refresh_auto_next_hand_deadline(reset=True)

    def _maybe_bot_quip(self, bot: Player, category: str, prob: float) -> Optional[str]:
        if not bot.is_bot:
            return None
        if bot.bot_chatted_this_hand or self.bot_chat_count_this_hand >= 2:
            return None
        if random.random() >= prob:
            return None
        lines = {
            "scared_fold": ["哥们你这牌真这么大？算了算了", "太凶了，溜了溜了", "这注接不起，先撤一步"],
            "grudge_pk": ["刚才那笔账该算算了，开！", "我不信你有那么大，比一下！", "来来来，看看谁在偷鸡"],
            "catch_bluff": ["总感觉你在偷鸡，跟了！", "我就赌你没牌，接了"],
            "short_shove": ["烂命一条，拼了！", "就剩这点筹码，干脆干到底"],
            "big_raise": ["这把我觉得可以加点", "意思意思，跟不跟？"],
            "blind_fun": ["不看牌才刺激，继续闷", "盲人摸象，再闷一手"],
        }.get(category)
        return random.choice(lines) if lines else None

    def choose_bot_action(self, bot_id: str) -> Tuple[str, dict]:
        bot = self.players.get(bot_id)
        if not bot or not bot.is_active_in_hand:
            return ("fold", {"delay_mult": 0.6})

        active = self.active_players()
        others = [p for p in active if p.player_id != bot_id]
        if not others:
            return ("call", {"delay_mult": 0.7})

        level, tiebreak, _ = evaluate_hand(bot.cards)
        raises = self.available_raise_stakes(bot)
        ante = max(1, self.config.ante)
        stake_ratio = self.current_stake / ante
        style = bot.bot_style

        # ==================== 第 1 层：观察对手动作与桌内画像（读牌） ====================
        opponent_threats: Dict[str, float] = {}
        max_threat = 0.0
        bluffer_suspect_ids: set[str] = set()
        for op in others:
            t = op.seen_raises_this_hand * 14.0 + op.blind_raises_this_hand * 7.0
            if op.all_in:
                t += 18.0
            if op.has_seen and self.round_num >= 2:
                t += 4.0
            if op.profile_showdowns >= 2:
                bluff_rate = op.profile_bluffs_caught / op.profile_showdowns
                if bluff_rate >= 0.35:
                    t *= 0.65
                    bluffer_suspect_ids.add(op.player_id)
                elif bluff_rate == 0.0 and op.profile_showdowns >= 3:
                    t *= 1.20
            opponent_threats[op.player_id] = t
            if t > max_threat:
                max_threat = t

        heads_up = len(others) == 1
        multi_way = len(others) >= 3

        # ==================== 第 2 层：筹码得失感与沉没成本 ====================
        start_chips = max(1, self.config.starting_chips)
        stack_ratio = bot.chips / start_chips
        call_cost = self.call_cost(bot)
        cost_ratio = call_cost / max(1, bot.chips)
        pot_odds = call_cost / max(1, self.pot + call_cost)
        sunk_ratio = bot.bet_total / max(1, bot.bet_total + bot.chips)
        is_short_stack = stack_ratio < 0.28 or cost_ratio >= 0.45
        is_big_stack = stack_ratio >= 1.8
        is_pot_committed = sunk_ratio >= 0.36 or pot_odds <= 0.16

        # ==================== 第 3 层：跨局情绪与复仇状态机 ====================
        tilt = bot.bot_tilt
        conf = bot.bot_confidence
        grudge_alive = bool(bot.bot_grudge_id and any(o.player_id == bot.bot_grudge_id for o in others))

        def pick_pk_target() -> str:
            if grudge_alive and random.random() < (0.72 if tilt >= 0.25 else 0.45):
                return bot.bot_grudge_id  # type: ignore[return-value]
            suspects = [p for p in others if p.player_id in bluffer_suspect_ids]
            if suspects and random.random() < 0.65:
                return random.choice(suspects).player_id
            seen_others = [p for p in others if p.has_seen]
            pool = seen_others if seen_others else others
            if level <= 2:
                pool = sorted(pool, key=lambda p: opponent_threats.get(p.player_id, 0.0))
                return pool[0].player_id
            return random.choice(pool).player_id

        # -------------------- 闷牌阶段决策 --------------------
        if not bot.has_seen:
            base_blind = {
                "aggressive": 0.76 if self.round_num == 1 else (0.48 if self.round_num == 2 else 0.22),
                "bluffer": 0.70 if self.round_num == 1 else (0.42 if self.round_num == 2 else 0.18),
                "balanced": 0.54 if self.round_num == 1 else (0.26 if self.round_num == 2 else 0.08),
            }.get(style, 0.54)

            if max_threat >= 14:
                base_blind -= 0.30
            if is_short_stack and style == "balanced":
                base_blind -= 0.22
            if is_big_stack:
                base_blind += 0.10
            if tilt >= 0.35:
                base_blind += 0.16
            if heads_up:
                base_blind += 0.08

            blind_stay_prob = max(0.05, min(0.90, base_blind))
            if stake_ratio <= (5 if is_big_stack or tilt > 0.4 else 4) and random.random() < blind_stay_prob:
                if raises and (style == "aggressive" or is_big_stack) and self.round_num <= 2 and max_threat < 14 and random.random() < 0.32:
                    q = self._maybe_bot_quip(bot, "blind_fun", 0.20)
                    return ("raise", {"stake": raises[0], "delay_mult": 0.85, "quip": q})
                if self.can_pk(bot) and heads_up and random.random() < (0.28 + tilt * 0.18):
                    return ("pk", {"target_id": others[0].player_id, "delay_mult": 1.0})
                q = self._maybe_bot_quip(bot, "blind_fun", 0.12 if self.round_num >= 2 else 0.06)
                return ("call", {"delay_mult": 0.85, "quip": q})
            return ("look", {"delay_mult": 0.95})

        # -------------------- 看牌后基础牌力打分 (0..100) --------------------
        if level == 6:
            score = 98.0
        elif level == 5:
            score = 92.0 + (tiebreak[0] / 14.0) * 4.0
        elif level == 4:
            score = 80.0 + (tiebreak[0] / 14.0) * 10.0
        elif level == 3:
            score = 68.0 + (tiebreak[0] / 14.0) * 10.0
        elif level == 2:
            score = 42.0 + ((tiebreak[0] - 2) / 12.0) * 22.0
        else:
            if self.config.rule_235_beats_leopard and is_special_235(bot.cards) and stake_ratio >= 3:
                score = 54.0
            else:
                score = 10.0 + (tiebreak[0] / 14.0) * 24.0 + (tiebreak[1] / 14.0) * 5.0

        # 融合场内读牌、筹码得失感与情绪，计算「等效决策分 eff_score」
        eff_score = score
        eff_score -= min(22.0, max_threat * 0.62)
        if heads_up:
            eff_score += 6.5
        elif multi_way:
            eff_score -= 5.0
        if is_pot_committed:
            eff_score += 7.0
        if is_short_stack:
            if style == "balanced":
                eff_score -= 8.0
            else:
                eff_score += 6.5
        elif is_big_stack:
            eff_score += 4.5
        eff_score += tilt * 9.0 + conf * 6.0

        # 1) 强牌档
        if score >= 78 or eff_score >= 76:
            if self.round_num <= 2 and max_threat < 14 and random.random() < (0.32 if style == "balanced" else 0.18):
                return ("call", {"delay_mult": 1.25})
            raise_prob = (0.68 if style != "balanced" else 0.48) + conf * 0.12
            if raises and random.random() < min(0.88, raise_prob):
                idx = min(len(raises) - 1, 1 if (score >= 90 or is_big_stack) and random.random() < 0.42 else 0)
                q = self._maybe_bot_quip(bot, "big_raise", 0.22)
                return ("raise", {"stake": raises[idx], "delay_mult": 1.05, "quip": q})
            if self.can_pk(bot) and (self.round_num >= 4 or (heads_up and self.round_num >= 3 and random.random() < 0.45)):
                return ("pk", {"target_id": pick_pk_target(), "delay_mult": 1.0})
            return ("call", {"delay_mult": 0.95})

        # 2) 中强牌档
        if eff_score >= 52:
            if raises and self.round_num <= 3 and stake_ratio <= 5 and max_threat < 18 and random.random() < (0.36 + conf * 0.12):
                return ("raise", {"stake": raises[0], "delay_mult": 1.1})
            if self.can_pk(bot) and (self.round_num >= 3 or (self.round_num == 2 and (max_threat >= 14 or grudge_alive or random.random() < 0.38))):
                target = pick_pk_target()
                q_cat = "grudge_pk" if (grudge_alive and target == bot.bot_grudge_id) else "catch_bluff"
                q = self._maybe_bot_quip(bot, q_cat, 0.24 if (grudge_alive or max_threat >= 14) else 0.12)
                return ("pk", {"target_id": target, "delay_mult": 1.32 if max_threat >= 14 else 1.05, "quip": q})
            q = self._maybe_bot_quip(bot, "short_shove", 0.28) if (call_cost >= bot.chips) else None
            return ("call", {"delay_mult": 1.28 if max_threat >= 14 else 1.0, "quip": q})

        # 3) 纠结边缘牌档
        if eff_score >= 30:
            if max_threat >= 22 and not is_pot_committed and style == "balanced" and random.random() < 0.72:
                q = self._maybe_bot_quip(bot, "scared_fold", 0.26)
                return ("fold", {"delay_mult": 1.35, "quip": q})
            if self.can_pk(bot) and (is_pot_committed or stake_ratio <= 6) and random.random() < (0.56 + tilt * 0.18):
                target = pick_pk_target()
                q = self._maybe_bot_quip(bot, "grudge_pk" if target == bot.bot_grudge_id else "catch_bluff", 0.22)
                return ("pk", {"target_id": target, "delay_mult": 1.35, "quip": q})
            if (self.round_num <= 2 and stake_ratio <= 4) or is_pot_committed:
                if raises and (style == "bluffer" or heads_up) and max_threat < 14 and random.random() < 0.26:
                    return ("raise", {"stake": raises[0], "delay_mult": 1.15})
                q = self._maybe_bot_quip(bot, "short_shove", 0.26) if (call_cost >= bot.chips) else None
                return ("call", {"delay_mult": 1.28 if max_threat >= 14 else 1.0, "quip": q})
            if stake_ratio <= 3 and random.random() < 0.50:
                return ("call", {"delay_mult": 1.2})
            q = self._maybe_bot_quip(bot, "scared_fold", 0.22 if max_threat >= 14 else 0.08)
            return ("fold", {"delay_mult": 1.15 if max_threat >= 14 else 0.72, "quip": q})

        # 4) 弱牌 / 散牌档
        bluff_chance = (0.34 if style == "bluffer" else (0.22 if style == "aggressive" else 0.10))
        if heads_up and max_threat < 14:
            bluff_chance += 0.14
        if multi_way or max_threat >= 16:
            bluff_chance *= 0.35
        if tilt >= 0.4:
            bluff_chance += 0.10

        if raises and stake_ratio <= 3 and max_threat < 14 and random.random() < bluff_chance:
            return ("raise", {"stake": raises[0], "delay_mult": 1.1})
        if self.round_num == 1 and stake_ratio <= 2 and max_threat < 14 and random.random() < (0.40 + bluff_chance * 0.5):
            return ("call", {"delay_mult": 0.9})
        if self.can_pk(bot) and heads_up and is_pot_committed and random.random() < (0.35 + tilt * 0.20):
            return ("pk", {"target_id": others[0].player_id, "delay_mult": 1.3})
        q = self._maybe_bot_quip(bot, "scared_fold", 0.20 if max_threat >= 14 else 0.05)
        return ("fold", {"delay_mult": 0.58 if max_threat < 14 else 0.95, "quip": q})

    def serialize_for(self, viewer_id: str) -> dict:
        viewer = self.players.get(viewer_id)
        show_all = self.status == "showdown" and bool(
            self.last_result and self.last_result.get("show_all_cards")
        )
        next_tid = self.next_turn_player_id()

        players_payload = []
        for p in self.ordered_players():
            reveal_cards = False
            if p.in_hand and p.cards:
                if p.player_id == viewer_id and (
                    p.has_seen or p.folded or p.eliminated or self.status == "showdown"
                ):
                    reveal_cards = True
                elif show_all:
                    reveal_cards = True

            hand_name = None
            hand_level = 0
            cards_data = None
            if p.in_hand and p.cards:
                if reveal_cards:
                    cards_data = [c.to_dict() for c in p.cards]
                    hand_level, _, hand_name = evaluate_hand(p.cards)
                else:
                    cards_data = [None, None, None]

            players_payload.append({
                "player_id": p.player_id,
                "name": p.name,
                "seat": p.seat,
                "turn_order": p.turn_order,
                "is_first_actor": p.player_id == self.first_actor_id and self.status == "playing",
                "chips": p.chips,
                "is_bot": p.is_bot,
                "is_host": p.player_id == self.host_id,
                "is_dealer": p.seat == self.dealer_seat and self.status != "waiting",
                "is_turn": p.player_id == self.current_turn_id and self.status == "playing",
                "is_next_turn": p.player_id == next_tid and self.status == "playing",
                "acted_this_round": (
                    self.status == "playing"
                    and p.is_active_in_hand
                    and p.player_id in self.acted_this_round
                    and p.player_id != self.current_turn_id
                ),
                "connected": p.connected,
                "ready": p.ready,
                "auto_play": p.auto_play,
                "is_busted": p.chips < self.config.ante,
                "total_in": p.total_in,
                "borrowed_total": p.borrowed_total,
                "lent_total": p.lent_total,
                "net_profit": p.net_profit,
                "in_hand": p.in_hand,
                "folded": p.folded,
                "eliminated": p.eliminated,
                "all_in": p.all_in,
                "has_seen": p.has_seen,
                "bet_total": p.bet_total,
                "last_action": p.last_action,
                "round_action": p.round_action,
                "action_history": p.action_history,
                "pk_wins": p.pk_wins,
                "cards": cards_data,
                "hand_name": hand_name,
                "hand_level": hand_level,
            })

        pk_view = None
        if self.last_pk_event:
            pk = self.last_pk_event
            is_self_participant = viewer_id in (pk["initiator_id"], pk["target_id"])
            is_init_viewer = viewer_id == pk["initiator_id"]
            is_target_viewer = viewer_id == pk["target_id"]
            init_seen = bool(pk.get("initiator_has_seen", False))
            target_seen = bool(pk.get("target_has_seen", False))
            if is_init_viewer:
                viewer_seen_at_pk = init_seen if "initiator_has_seen" in pk else bool(viewer and viewer.has_seen)
            elif is_target_viewer:
                viewer_seen_at_pk = target_seen if "target_has_seen" in pk else bool(viewer and viewer.has_seen)
            else:
                viewer_seen_at_pk = False

            # 比牌可见规则：
            # 1) 局末结算 (show_all) 双方全亮；
            # 2) 双方均已看牌时，参与双方可互相看牌；
            # 3) 自己处于闷牌状态时使用荷官暗比（双方均不显示，且继续保持闷牌；
            #    若落败出局，则在比牌弹窗结束后的本人状态栏中再翻牌展示）；
            # 4) 自己已看牌而对手闷牌时，仅显示自己的牌。
            if show_all:
                show_init_cards = True
                show_target_cards = True
            elif is_self_participant and viewer_seen_at_pk:
                if init_seen and target_seen:
                    show_init_cards = True
                    show_target_cards = True
                else:
                    show_init_cards = is_init_viewer
                    show_target_cards = is_target_viewer
            else:
                show_init_cards = False
                show_target_cards = False
            can_reveal_cards = show_init_cards or show_target_cards
            pk_view = {
                "id": pk["id"],
                "initiator_id": pk["initiator_id"],
                "initiator_name": pk["initiator_name"],
                "target_id": pk["target_id"],
                "target_name": pk["target_name"],
                "winner_id": pk["winner_id"],
                "winner_name": pk["winner_name"],
                "loser_id": pk["loser_id"],
                "loser_name": pk["loser_name"],
                "is_tie": pk["is_tie"],
                "cost": pk["cost"],
                "is_participant": is_self_participant,
                "show_initiator_cards": show_init_cards,
                "show_target_cards": show_target_cards,
                "can_reveal_cards": can_reveal_cards,
                "initiator_cards": pk["initiator_cards"] if show_init_cards else [None, None, None],
                "initiator_hand_name": pk["initiator_hand_name"] if show_init_cards else "未公开",
                "initiator_hand_level": pk.get("initiator_hand_level", 0) if show_init_cards else 0,
                "target_cards": pk["target_cards"] if show_target_cards else [None, None, None],
                "target_hand_name": pk["target_hand_name"] if show_target_cards else "未公开",
                "target_hand_level": pk.get("target_hand_level", 0) if show_target_cards else 0,
                "ts": pk["ts"],
            }

        my_actions = {
            "can_look": False,
            "can_fold": False,
            "can_call": False,
            "call_cost": 0,
            "is_all_in_call": False,
            "raise_options": [],
            "can_pk": False,
            "pk_targets": [],
            "can_start": False,
            "start_block_reason": "",
            "can_ready": False,
            "is_ready": False,
            "is_busted": False,
            "can_grant": False,
            "can_borrow": False,
            "loan_lenders": [],
            "can_pause_auto_next": False,
            "can_request_pause": False,
        }

        if viewer:
            my_actions["is_busted"] = viewer.chips < self.config.ante
            if self.status == "playing" and viewer.is_active_in_hand:
                my_actions["can_look"] = not viewer.has_seen
                if self.current_turn_id == viewer.player_id:
                    cost = self.call_cost(viewer)
                    my_actions["can_fold"] = True
                    my_actions["can_call"] = True
                    my_actions["call_cost"] = min(cost, viewer.chips)
                    my_actions["is_all_in_call"] = viewer.chips <= cost
                    mult = 2 if viewer.has_seen else 1
                    my_actions["raise_options"] = [
                        {"stake": s, "cost": s * mult}
                        for s in self.available_raise_stakes(viewer)
                    ]
                    if self.can_pk(viewer):
                        my_actions["can_pk"] = True
                        my_actions["pk_targets"] = [
                            {"player_id": p.player_id, "name": p.name}
                            for p in self.active_players()
                            if p.player_id != viewer.player_id
                        ]
            elif self.status != "playing":
                ok_start, start_err = self.can_start()
                my_actions["can_start"] = (viewer.player_id == self.host_id) and ok_start
                my_actions["start_block_reason"] = "" if ok_start else (start_err or "")
                my_actions["can_ready"] = (self.hand_number == 0) and (viewer.player_id != self.host_id) and (viewer.chips >= self.config.ante)
                my_actions["is_ready"] = bool(viewer.ready)
                my_actions["can_grant"] = (viewer.player_id == self.host_id)
                lenders = [
                    {"player_id": p.player_id, "name": p.name, "chips": p.chips}
                    for p in self.ordered_players()
                    if not p.is_bot and p.player_id != viewer.player_id and p.chips >= self.config.ante
                ]
                my_actions["loan_lenders"] = lenders
                my_actions["can_borrow"] = len(lenders) > 0
                has_auto_timer = (self.status == "showdown" and self.hand_number > 0 and self.auto_next_hand_deadline is not None)
                my_actions["can_pause_auto_next"] = (viewer.player_id == self.host_id) and has_auto_timer
                my_actions["can_request_pause"] = (viewer.player_id != self.host_id) and (not viewer.is_bot) and has_auto_timer

        turn_remaining_ms: Optional[int] = None
        if (
            self.status == "playing"
            and self.current_turn_id
            and self.config.turn_timeout > 0
            and self.turn_deadline is not None
        ):
            turn_remaining_ms = max(0, int((self.turn_deadline - time.time()) * 1000))

        auto_next_remaining_ms: Optional[int] = None
        if (
            self.status == "showdown"
            and self.hand_number > 0
            and self.auto_next_hand_deadline is not None
        ):
            auto_next_remaining_ms = max(0, int((self.auto_next_hand_deadline - time.time()) * 1000))

        return {
            "room_code": self.code,
            "host_id": self.host_id,
            "status": self.status,
            "config": self.config.to_dict(),
            "pot": self.pot,
            "side_pots": self._compute_side_pots() if (self.status == "playing" and any(p.all_in for p in self.active_players())) else [],
            "current_stake": self.current_stake,
            "round_num": self.round_num,
            "hand_number": self.hand_number,
            "current_turn_id": self.current_turn_id,
            "next_turn_id": next_tid,
            "turn_timeout": self.config.turn_timeout,
            "turn_remaining_ms": turn_remaining_ms,
            "auto_next_remaining_ms": auto_next_remaining_ms,
            "auto_next_paused": self.auto_next_paused,
            "pause_request_event": self.pause_request_event,
            "turn_seq": self.turn_seq,
            "players": players_payload,
            "me": viewer_id,
            "my_actions": my_actions,
            "pending_loans_for_me": [
                ln for ln in self.pending_loans.values() if ln["lender_id"] == viewer_id
            ],
            "my_pending_loans": [
                ln for ln in self.pending_loans.values() if ln["borrower_id"] == viewer_id
            ],
            "ledger": self.build_ledger(),
            "last_result": self.last_result,
            "last_pk_event": pk_view,
            "last_action_event": self.last_action_event,
            "last_chat_event": self.last_chat_event,
            "logs": self.logs[-20:],
        }


class RoomManager:
    def __init__(self) -> None:
        self.rooms: Dict[str, GameRoom] = {}

    def _generate_code(self) -> str:
        for _ in range(100):
            code = "".join(random.choices(ROOM_CODE_ALPHABET, k=6))
            if code not in self.rooms:
                return code
        return uuid.uuid4().hex[:6].upper()

    def create_room(
        self,
        host_name: str,
        config_data: Optional[dict] = None,
        player_id: Optional[str] = None,
    ) -> Tuple[GameRoom, Player]:
        cfg = RoomConfig()
        if config_data:
            cfg.ante = max(5, min(100, int(config_data.get("ante", 10))))
            cfg.max_bet = max(cfg.ante * 4, min(2000, int(config_data.get("max_bet", 200))))
            cfg.starting_chips = max(cfg.ante * 10, min(50000, int(config_data.get("starting_chips", 1000))))
            cfg.max_rounds = max(5, min(30, int(config_data.get("max_rounds", 15))))
            cfg.max_players = max(2, min(6, int(config_data.get("max_players", 6))))
            cfg.rule_235_beats_leopard = bool(config_data.get("rule_235_beats_leopard", True))
            ai_spd = str(config_data.get("ai_speed", "normal"))
            if ai_spd in VALID_AI_SPEEDS:
                cfg.ai_speed = ai_spd
            if "turn_timeout" in config_data:
                try:
                    tt = int(config_data.get("turn_timeout", 30))
                    if tt in VALID_TURN_TIMEOUTS:
                        cfg.turn_timeout = tt
                except (TypeError, ValueError):
                    pass
            if "auto_next_seconds" in config_data:
                try:
                    ans = int(config_data.get("auto_next_seconds", 30))
                    if ans in VALID_AUTO_NEXT_SECONDS:
                        cfg.auto_next_seconds = ans
                except (TypeError, ValueError):
                    pass

        code = self._generate_code()
        pid = player_id or uuid.uuid4().hex[:12]
        room = GameRoom(code=code, host_id=pid, config=cfg)
        player, _ = room.add_player(name=host_name, player_id=pid)
        assert player is not None
        self.rooms[code] = room
        return room, player

    def get_room(self, code: str) -> Optional[GameRoom]:
        if not code:
            return None
        return self.rooms.get(code.strip().upper())

    def cleanup_empty_rooms(self) -> None:
        empty_codes = [
            code for code, room in self.rooms.items()
            if not any(not p.is_bot for p in room.players.values())
        ]
        for code in empty_codes:
            del self.rooms[code]
