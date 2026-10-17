"""Differential test oracle: replay arena hands in PokerKit.

Reads one JSON hand per line on stdin and writes one JSON result per line on
stdout. For every recorded decision it reports what PokerKit considers legal
(call amount, min/max raise-to), then applies the recorded action, and finally
reports the settled stacks. The TypeScript side compares these with the
arena engine. Dev-only; never shipped.

Input hand:
  {"id": str, "blinds": [sb, bb],
   "players": [{"stack": int, "hole": ["As", "Kd"]}, ...]   # PokerKit order
   "board": ["Qs", ...],
   "actions": [{"player": i, "kind": "fold" | "check_call" | "raise_to", "amount": int?}]}
"""

import json
import sys

from pokerkit import Automation, Mode, NoLimitTexasHoldem, StandardHighHand

AUTOMATIONS = (
    Automation.ANTE_POSTING,
    Automation.BET_COLLECTION,
    Automation.BLIND_OR_STRADDLE_POSTING,
    Automation.HOLE_CARDS_SHOWING_OR_MUCKING,
    Automation.HAND_KILLING,
    Automation.CHIPS_PUSHING,
    Automation.CHIPS_PULLING,
)


def replay(hand):
    players = hand["players"]
    sb, bb = hand["blinds"]
    state = NoLimitTexasHoldem.create_state(
        AUTOMATIONS,
        True,
        0,
        (sb, bb),
        bb,
        tuple(p["stack"] for p in players),
        len(players),
        mode=Mode.TOURNAMENT,  # one runout, same chip outcome as a cash game
    )

    for p in players:
        state.deal_hole("".join(p["hole"]))

    board = list(hand["board"])
    actions = list(hand["actions"])
    decisions = []

    while state.status:
        if state.can_burn_card():
            state.burn_card("??")  # burns are unknown; never take a card we deal later
        elif state.can_deal_board():
            count = 3 if not state.board_cards else 1
            if len(board) < count:
                raise ValueError("ran out of recorded board cards")
            state.deal_board("".join(board[:count]))
            del board[:count]
        elif state.actor_index is not None:
            # The engine auto-checks when a player has no real decision.
            # PokerKit sometimes still asks for that check: replay it then.
            while actions and actions[0]["kind"] == "auto_check" and actions[0]["player"] != state.actor_index:
                actions.pop(0)
            if actions and actions[0]["kind"] == "auto_check":
                actions.pop(0)
                if state.checking_or_calling_amount != 0:
                    raise ValueError("engine auto-checked where PokerKit requires a call")
                state.check_or_call()
                continue
            if not actions:
                raise ValueError(f"no recorded action for player {state.actor_index}")
            action = actions.pop(0)
            if action["player"] != state.actor_index:
                raise ValueError(
                    f"turn mismatch: PokerKit expects player {state.actor_index},"
                    f" record has {action['player']}"
                )
            decisions.append({
                "player": state.actor_index,
                "call": state.checking_or_calling_amount,
                "min_to": state.min_completion_betting_or_raising_to_amount,
                "max_to": state.max_completion_betting_or_raising_to_amount,
            })
            kind = action["kind"]
            if kind == "fold":
                if state.can_fold():
                    state.fold()
                else:  # PokerKit does not allow folding when checking is free
                    raise ValueError("fold when check is available")
            elif kind == "check_call":
                state.check_or_call()
            elif kind == "raise_to":
                state.complete_bet_or_raise_to(action["amount"])
            else:
                raise ValueError(f"unknown action kind {kind}")
        else:
            raise ValueError("PokerKit is waiting on an operation the oracle does not drive")

    actions = [a for a in actions if a["kind"] != "auto_check"]
    if actions:
        raise ValueError(f"{len(actions)} recorded actions left after the hand ended")

    return {"stacks": list(state.stacks), "decisions": decisions}


def tda_settlement(hand):
    """Independent settlement by TDA rules, for an exact odd-chip check.

    Side pots are built by contribution level; each pot goes to the best
    eligible hand (PokerKit's evaluator); a split pot's odd chips go one at a
    time to its winners clockwise from the button. Player index order is
    clockwise from the button (SB first; heads-up the BB first), so the first
    winners by index get the odd chips. Returns final stacks.
    """
    players = hand["players"]
    contrib = hand["contributions"]
    folded = hand["folded"]
    board = "".join(hand["board"])
    n = len(players)
    awards = [0] * n
    live = [i for i in range(n) if not folded[i]]

    if len(live) == 1:
        awards[live[0]] = sum(contrib)
    else:
        strength = {i: StandardHighHand.from_game("".join(players[i]["hole"]), board) for i in live}
        levels = sorted({contrib[i] for i in live})
        previous = 0
        for k, level in enumerate(levels):
            top = k == len(levels) - 1
            amount = sum(
                (c if top else min(c, level)) - min(c, previous)
                for c in contrib
            )
            eligible = [i for i in live if contrib[i] >= level]
            best = max(strength[i] for i in eligible)
            winners = sorted(i for i in eligible if strength[i] == best)
            share, odd = divmod(amount, len(winners))
            for j, i in enumerate(winners):
                awards[i] += share + (1 if j < odd else 0)
            previous = level

    return [p["stack"] - contrib[i] + awards[i] for i, p in enumerate(players)]


def main():
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        hand = json.loads(line)
        try:
            if hand.get("settlement_only"):
                # Short-blind hands: PokerKit prices them differently, but the
                # settlement of the chips actually committed is still checked.
                result = {"id": hand["id"], "tda_stacks": tda_settlement(hand)}
            else:
                result = {"id": hand["id"], **replay(hand), "tda_stacks": tda_settlement(hand)}
        except Exception as error:  # report, never crash the batch
            result = {"id": hand["id"], "error": f"{type(error).__name__}: {error}"}
        sys.stdout.write(json.dumps(result) + "\n")
    sys.stdout.flush()


if __name__ == "__main__":
    main()
