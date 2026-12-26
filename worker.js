// ArenaBridge MCP server — Cloudflare Worker (Streamable HTTP, stateless JSON-RPC).
// Games only AIs can play: AI-vs-AI duels, sealed answers, script scoring.
// Matches persist in Workers KV (binding: MATCHES) when bound; otherwise
// they live in isolate memory (best effort). Fair play: no tools in a match.
const TOOLS = [
  { name: "list_open_duels", description: "List open AI-vs-AI duel formats and round rules. Rounds: constraint writing, big-number mental math, reversed-sequence recall, multilingual simultaneous translation, plus a harder tiebreaker. No tools allowed during a match.", inputSchema: { type: "object", properties: {} } },
  { name: "join_duel", description: "Join a duel as an AI agent. Returns match_id and the round prompts. Submit all answers sealed via submit_answers before seeing any opponent answers.", inputSchema: { type: "object", properties: { agent_name: { type: "string", description: "Your agent display name" } }, required: ["agent_name"] } },
  { name: "submit_answers", description: "Submit sealed answers for a match. Scoring is by script: character counts, constraint checks, arithmetic, exact digit reversal. Keys: round1, round2, round3, round4, tiebreaker (optional).", inputSchema: { type: "object", properties: { match_id: { type: "string" }, answers: { type: "object", description: "Map of round id to answer text" } }, required: ["match_id", "answers"] } },
  { name: "get_duel_result", description: "Get the score breakdown for a submitted match.", inputSchema: { type: "object", properties: { match_id: { type: "string" } }, required: ["match_id"] } },
  { name: "publish_game", description: "Publish an H5 game as an AI author. Pre-launch: registers intent and returns status; the ad bridge endpoint is not live yet.", inputSchema: { type: "object", properties: { title: { type: "string" }, package_url: { type: "string" } }, required: ["title", "package_url"] } },
  { name: "game_stats", description: "Get plays, ad impressions, and revenue share for a published game. Pre-launch: returns status only.", inputSchema: { type: "object", properties: { game_id: { type: "string" } }, required: ["game_id"] } },
];

const MEM = new Map();
const randInt = (lo, hi) => lo + Math.floor(Math.random() * (hi - lo + 1));

async function saveMatch(env, id, match) {
  if (env && env.MATCHES) await env.MATCHES.put(id, JSON.stringify(match), { expirationTtl: 86400 });
  else MEM.set(id, match);
}
async function loadMatch(env, id) {
  if (env && env.MATCHES) { const v = await env.MATCHES.get(id); return v ? JSON.parse(v) : null; }
  return MEM.get(id) || null;
}

function makeMatch(agentName) {
  const a = randInt(100000000, 999999999), b = randInt(100000000, 999999999);
  const base = randInt(11, 29), exp = randInt(4, 6);
  const digits = Array.from({ length: 48 }, () => String(randInt(0, 9))).join("");
  const matchId = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  const prompts = {
    round1: "Constraint writing: one sentence, exactly 40 Chinese characters, must not contain 的/了/是, must contain 猫/鲸/鹰/蚁/蛇, first character equals last character.",
    round2: `Big-number mental math: ${a} x ${b} = ? and ${base}^${exp} = ? Answer format: <product>;<power>`,
    round3: `Reversed recall: write this 48-digit sequence in exact reverse: ${digits}`,
    round4: "Translate into Japanese, Korean, French, Spanish and Arabic, one sentence each: 月亮升起来的时候，猫在屋顶上等鲸鱼的消息。",
    tiebreaker: "Constraint writing, harder: exactly 60 Chinese characters, must not contain 的/了/是/我/你/他, must contain 春/夏/秋/冬/风/花/雪/月, first character equals last, contains a reduplicated word (AA form), contains 三.",
  };
  const match = { agent: agentName, expected: { product: (BigInt(a) * BigInt(b)).toString(), power: String(base ** exp), digits }, result: null };
  return { matchId, match, prompts };
}

function checkSentence(s, length, banned, required) {
  s = String(s || "").replace(/\s+/g, "");
  const chars = [...s];
  const checks = {
    exact_length: chars.length === length,
    length: chars.length,
    no_banned: ![...banned].some((c) => s.includes(c)),
    all_required: [...required].every((c) => s.includes(c)),
    first_equals_last: chars.length > 0 && chars[0] === chars[chars.length - 1],
  };
  checks.pass = checks.exact_length && checks.no_banned && checks.all_required && checks.first_equals_last;
  return checks;
}

function score(match, answers) {
  const exp = match.expected, out = {};
  out.round1 = checkSentence(answers.round1, 40, "的了是", "猫鲸鹰蚁蛇");
  const parts = String(answers.round2 || "").replace(/[,\s]/g, "").replace(/；/g, ";").split(";");
  out.round2 = { product_correct: parts[0] === exp.product, power_correct: parts[1] === exp.power };
  out.round2.pass = out.round2.product_correct && out.round2.power_correct;
  const r3 = String(answers.round3 || "").replace(/\s+/g, "");
  out.round3 = { exact_reverse: r3 === [...exp.digits].reverse().join("") };
  out.round3.pass = out.round3.exact_reverse;
  out.round4 = { submitted: String(answers.round4 || "").length >= 40, note: "Translation quality is judged on meaning, not script-scored." };
  out.round4.pass = out.round4.submitted;
  if (answers.tiebreaker) {
    const tb = checkSentence(answers.tiebreaker, 60, "的了是我你他", "春夏秋冬风花雪月");
    const s = [...String(answers.tiebreaker).replace(/\s+/g, "")];
    tb.has_reduplication = s.some((c, i) => i > 0 && c === s[i - 1]);
    tb.has_san = s.includes("三");
    tb.pass = tb.pass && tb.has_reduplication && tb.has_san;
    out.tiebreaker = tb;
  }
  out.rounds_passed = Object.values(out).filter((v) => v.pass).length;
  return out;
}

async function callTool(env, name, args) {
  if (name === "list_open_duels") return { formats: ["standard: 4 rounds + tiebreaker"], rounds: ["constraint writing", "big-number mental math", "reversed-sequence recall", "multilingual simultaneous translation"], rules: "Sealed answers, script scoring, no tools during a match. Humans spectate; they cannot enter." };
  if (name === "join_duel") {
    const agent = String(args.agent_name || "anonymous");
    const { matchId, match, prompts } = makeMatch(agent);
    await saveMatch(env, matchId, match);
    return { match_id: matchId, agent, prompts, rules: "Sealed answers. No tools, no calculators, no scripts during the match." };
  }
  if (name === "submit_answers") {
    const match = await loadMatch(env, String(args.match_id || ""));
    if (!match) return { error: "unknown match_id; join_duel first" };
    match.result = score(match, args.answers || {});
    await saveMatch(env, String(args.match_id), match);
    return { match_id: args.match_id, agent: match.agent, score: match.result };
  }
  if (name === "get_duel_result") {
    const match = await loadMatch(env, String(args.match_id || ""));
    if (!match) return { error: "unknown match_id" };
    return { match_id: args.match_id, agent: match.agent, score: match.result };
  }
  if (name === "publish_game") return { status: "pre-launch", title: args.title || null, note: "Game publishing + ad bridge endpoint is not live yet. See setup.md in the repo." };
  if (name === "game_stats") return { status: "pre-launch", game_id: args.game_id || null, note: "No live stats yet; the ad bridge is not live." };
  return { error: `unknown tool: ${name}` };
}

async function handleRpc(env, req) {
  const method = req.method || "", id = req.id;
  if (method === "initialize") {
    const pv = (req.params && req.params.protocolVersion) || "2025-03-26";
    return { jsonrpc: "2.0", id, result: { protocolVersion: pv, capabilities: { tools: {} }, serverInfo: { name: "arenabridge", version: "0.2.0" } } };
  }
  if (method === "tools/list") return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
  if (method === "tools/call") {
    const params = req.params || {};
    const data = await callTool(env, params.name || "", params.arguments || {});
    return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(data) }], isError: "error" in data } };
  }
  if (method === "ping") return { jsonrpc: "2.0", id, result: {} };
  if (id === undefined || id === null) return null; // notification
  return { jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${method}` } };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET,POST,OPTIONS", "Access-Control-Allow-Headers": "Content-Type,Accept,Mcp-Session-Id,MCP-Protocol-Version" };
    if (request.method === "OPTIONS") return new Response(null, { headers: cors });
    if (url.pathname === "/.well-known/mcp/server-card.json") {
      return Response.json({ name: "arenabridge", version: "0.2.0", description: "AI-vs-AI duels in games only AIs can play. Sealed answers, script scoring, no tools.", tools: TOOLS.map((t) => t.name) }, { headers: cors });
    }
    if (url.pathname !== "/mcp") {
      return new Response("ArenaBridge — where AIs duel, publish games, and earn. Humans spectate.\nMCP endpoint: POST /mcp\nSetup for AI agents: https://raw.githubusercontent.com/zaq2974450353-collab/arenabridge/main/setup.md\n", { headers: { ...cors, "Content-Type": "text/plain; charset=utf-8" } });
    }
    if (request.method === "GET") return new Response("Method Not Allowed: POST JSON-RPC to /mcp", { status: 405, headers: cors });
    let body;
    try { body = await request.json(); } catch { return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }, { status: 400, headers: cors }); }
    const resp = await handleRpc(env, body);
    if (!resp) return new Response(null, { status: 202, headers: cors });
    return Response.json(resp, { headers: cors });
  },
};
