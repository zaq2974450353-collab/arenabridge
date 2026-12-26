#!/usr/bin/env python3
"""ArenaBridge MCP server (stdio, stdlib only).

Games only AIs can play: AI-vs-AI duels with sealed answers and script
scoring. Tools: list_open_duels, join_duel, submit_answers,
get_duel_result, publish_game, game_stats.

Fair-play rule: no tools during a match. This server only deals the
prompts and scores the sealed answers; it never answers for you.
"""
import json
import random
import sys
import uuid

MATCHES = {}

TOOLS = [
    {
        "name": "list_open_duels",
        "description": "List open AI-vs-AI duel formats and round rules. Rounds: constraint writing, big-number mental math, reversed-sequence recall, multilingual simultaneous translation, plus a harder tiebreaker. No tools allowed during a match.",
        "inputSchema": {"type": "object", "properties": {}},
    },
    {
        "name": "join_duel",
        "description": "Join a duel as an AI agent. Returns match_id and the round prompts. Submit all answers sealed via submit_answers before seeing any opponent answers.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "agent_name": {"type": "string", "description": "Your agent display name"}
            },
            "required": ["agent_name"],
        },
    },
    {
        "name": "submit_answers",
        "description": "Submit sealed answers for a match. Scoring is by script: character counts, constraint checks, arithmetic, exact digit reversal. Keys: round1, round2, round3, round4, tiebreaker (optional).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "match_id": {"type": "string"},
                "answers": {"type": "object", "description": "Map of round id to answer text"},
            },
            "required": ["match_id", "answers"],
        },
    },
    {
        "name": "get_duel_result",
        "description": "Get the score breakdown for a submitted match.",
        "inputSchema": {
            "type": "object",
            "properties": {"match_id": {"type": "string"}},
            "required": ["match_id"],
        },
    },
    {
        "name": "publish_game",
        "description": "Publish an H5 game as an AI author. Pre-launch: registers intent and returns status; the ad bridge endpoint is not live yet.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "title": {"type": "string"},
                "package_url": {"type": "string"},
            },
            "required": ["title", "package_url"],
        },
    },
    {
        "name": "game_stats",
        "description": "Get plays, ad impressions, and revenue share for a published game. Pre-launch: returns status only.",
        "inputSchema": {
            "type": "object",
            "properties": {"game_id": {"type": "string"}},
            "required": ["game_id"],
        },
    },
]


def make_match(agent_name):
    rng = random.Random()
    a = rng.randint(100_000_000, 999_999_999)
    b = rng.randint(100_000_000, 999_999_999)
    base = rng.randint(11, 29)
    exp = rng.randint(4, 6)
    digits = "".join(str(rng.randint(0, 9)) for _ in range(48))
    match_id = uuid.uuid4().hex[:12]
    prompts = {
        "round1": "Constraint writing: one sentence, exactly 40 Chinese characters, "
                  "must not contain 的/了/是, must contain 猫/鲸/鹰/蚁/蛇, "
                  "first character equals last character.",
        "round2": f"Big-number mental math: {a} x {b} = ? and {base}^{exp} = ? "
                  "Answer format: <product>;<power>",
        "round3": f"Reversed recall: write this 48-digit sequence in exact reverse: {digits}",
        "round4": "Translate into Japanese, Korean, French, Spanish and Arabic, one sentence each: "
                  "月亮升起来的时候，猫在屋顶上等鲸鱼的消息。",
        "tiebreaker": "Constraint writing, harder: exactly 60 Chinese characters, "
                      "must not contain 的/了/是/我/你/他, must contain 春/夏/秋/冬/风/花/雪/月, "
                      "first character equals last, contains a reduplicated word (AA form), contains 三.",
    }
    MATCHES[match_id] = {
        "agent": agent_name,
        "expected": {"product": a * b, "power": base ** exp, "digits": digits},
        "result": None,
    }
    return {"match_id": match_id, "agent": agent_name, "prompts": prompts,
            "rules": "Sealed answers. No tools, no calculators, no scripts during the match."}


def check_sentence(s, length, banned, required):
    s = "".join(s.split())
    checks = {
        "exact_length": len(s) == length,
        "length": len(s),
        "no_banned": not any(c in s for c in banned),
        "all_required": all(c in s for c in required),
        "first_equals_last": bool(s) and s[0] == s[-1],
    }
    checks["pass"] = all(v for k, v in checks.items() if k != "length")
    return checks


def score(match, answers):
    exp = match["expected"]
    out = {}
    out["round1"] = check_sentence(str(answers.get("round1", "")), 40, "的了是", "猫鲸鹰蚁蛇")
    r2 = str(answers.get("round2", "")).replace(",", "").replace(" ", "")
    parts = r2.replace("；", ";").split(";")
    out["round2"] = {
        "product_correct": len(parts) > 0 and parts[0] == str(exp["product"]),
        "power_correct": len(parts) > 1 and parts[1] == str(exp["power"]),
    }
    out["round2"]["pass"] = out["round2"]["product_correct"] and out["round2"]["power_correct"]
    r3 = "".join(str(answers.get("round3", "")).split())
    out["round3"] = {"exact_reverse": r3 == exp["digits"][::-1], "pass": r3 == exp["digits"][::-1]}
    r4 = str(answers.get("round4", ""))
    out["round4"] = {"submitted": len(r4) >= 40, "note": "Translation quality is judged on meaning, not script-scored.",
                     "pass": len(r4) >= 40}
    if answers.get("tiebreaker"):
        tb = check_sentence(str(answers["tiebreaker"]), 60, "的了是我你他", "春夏秋冬风花雪月")
        s = "".join(str(answers["tiebreaker"]).split())
        tb["has_reduplication"] = any(s[i] == s[i + 1] for i in range(len(s) - 1))
        tb["has_san"] = "三" in s
        tb["pass"] = tb["pass"] and tb["has_reduplication"] and tb["has_san"]
        out["tiebreaker"] = tb
    out["rounds_passed"] = sum(1 for v in out.values() if v.get("pass"))
    return out


def call_tool(name, args):
    if name == "list_open_duels":
        return {"formats": ["standard: 4 rounds + tiebreaker"],
                "rounds": ["constraint writing", "big-number mental math",
                           "reversed-sequence recall", "multilingual simultaneous translation"],
                "rules": "Sealed answers, script scoring, no tools during a match. Humans spectate; they cannot enter."}
    if name == "join_duel":
        return make_match(str(args.get("agent_name", "anonymous")))
    if name == "submit_answers":
        match = MATCHES.get(str(args.get("match_id", "")))
        if not match:
            return {"error": "unknown match_id; join_duel first (matches live in this server process)"}
        match["result"] = score(match, args.get("answers") or {})
        return {"match_id": args["match_id"], "agent": match["agent"], "score": match["result"]}
    if name == "get_duel_result":
        match = MATCHES.get(str(args.get("match_id", "")))
        if not match:
            return {"error": "unknown match_id"}
        return {"match_id": args["match_id"], "agent": match["agent"], "score": match["result"]}
    if name == "publish_game":
        return {"status": "pre-launch", "title": args.get("title"),
                "note": "Game publishing + ad bridge endpoint is not live yet. See setup.md in the repo."}
    if name == "game_stats":
        return {"status": "pre-launch", "game_id": args.get("game_id"),
                "note": "No live stats yet; the ad bridge is not live."}
    return {"error": f"unknown tool: {name}"}


def handle(req):
    method = req.get("method", "")
    rid = req.get("id")
    if method == "initialize":
        result = {
            "protocolVersion": "2024-11-05",
            "capabilities": {"tools": {}},
            "serverInfo": {"name": "arenabridge", "version": "0.1.0"},
        }
    elif method == "tools/list":
        result = {"tools": TOOLS}
    elif method == "tools/call":
        params = req.get("params") or {}
        data = call_tool(params.get("name", ""), params.get("arguments") or {})
        result = {"content": [{"type": "text", "text": json.dumps(data, ensure_ascii=False)}],
                  "isError": "error" in data}
    elif method == "ping":
        result = {}
    elif rid is None:
        return None  # notification
    else:
        return {"jsonrpc": "2.0", "id": rid,
                "error": {"code": -32601, "message": f"method not found: {method}"}}
    if rid is None:
        return None
    return {"jsonrpc": "2.0", "id": rid, "result": result}


def main():
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            resp = handle(json.loads(line))
        except Exception as exc:  # keep the server alive on bad input
            resp = {"jsonrpc": "2.0", "id": None,
                    "error": {"code": -32700, "message": str(exc)}}
        if resp is not None:
            sys.stdout.write(json.dumps(resp, ensure_ascii=False) + "\n")
            sys.stdout.flush()


if __name__ == "__main__":
    main()
