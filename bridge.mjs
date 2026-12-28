/**
 * Agent Office Bridge (Zero-dependency Node.js 18+/24)
 * - 支持动态办公桌数量 (deskCount) 与多 Agent 角色配置 (agents)
 * - 支持每个 Harness 默认主角色 + 手动新增额外 Agent（按目录 / 子代理 / 并发分流）
 * - 提供 SSE (/events)、HTTP (/status, /event, /api/layout) 与 WebSocket 实时同步
 */

import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOME = os.homedir();
const configPath = path.join(__dirname, "bridge-config.json");

let config = JSON.parse(fs.readFileSync(configPath, "utf8"));
const PORT = config.port || 4789;
const POLL_MS = config.pollIntervalMs || 500;
const ACTIVE_TIMEOUT_MS = (config.activeTimeoutSec || 35) * 1000;
const BREAK_TIMEOUT_MS = (config.breakTimeoutSec || 75) * 1000;

const BREAK_STATES = ["coffee", "gaming", "pc_gaming", "stock_watching", "restroom", "chatting", "wandering", "ordering_tea", "sleeping"];
const TEA_ORDER_COOLDOWN_MS = 90000;
let lastTeaOrderMs = 0;
let bridgeInitialized = false;
let deskCount = Math.max(1, Number(config.deskCount) || 6);

// 运行时 Agent 状态映射（key = agent.id）
const agentStates = {};

function rebuildRosterFromConfig() {
  const list = Array.isArray(config.agents) ? config.agents : [];
  const nextIds = new Set();

  for (const item of list) {
    const id = String(item.id || `agent-${Date.now()}`);
    nextIds.add(id);
    const prev = agentStates[id];
    agentStates[id] = {
      id,
      name: item.name || id,
      harness: item.harness || "codex",
      isDefault: Boolean(item.isDefault),
      deskId: Number(item.deskId) || 0,
      scarf: item.scarf || "#3b82f6",
      screenTheme: item.screenTheme || "blue",
      matchMode: item.matchMode || (item.isDefault ? "default" : "overflow"),
      matchKeyword: String(item.matchKeyword || ""),
      avatarForm: item.avatarForm || (id === "deepseek" || (item.harness === "deepseek" && Boolean(item.isDefault)) ? "deepseek" : "eggplant"),
      state: prev ? prev.state : "sleeping",
      bubble: prev ? prev.bubble : "",
      lastActiveMs: prev ? prev.lastActiveMs : 0,
      nextBreakSwitchMs: prev ? prev.nextBreakSwitchMs : 0,
      tokensToday: prev ? prev.tokensToday : 0,
      source: prev ? prev.source : "idle",
    };
  }

  for (const existingId of Object.keys(agentStates)) {
    if (!nextIds.has(existingId)) {
      delete agentStates[existingId];
    }
  }
}

rebuildRosterFromConfig();

function saveConfigToDisk() {
  const out = {
    port: PORT,
    pollIntervalMs: POLL_MS,
    activeTimeoutSec: Math.round(ACTIVE_TIMEOUT_MS / 1000),
    breakTimeoutSec: Math.round(BREAK_TIMEOUT_MS / 1000),
    deskCount,
    agents: Object.values(agentStates).map((a) => ({
      id: a.id,
      name: a.name,
      harness: a.harness,
      isDefault: a.isDefault,
      deskId: a.deskId,
      scarf: a.scarf,
      screenTheme: a.screenTheme,
      matchMode: a.matchMode,
      matchKeyword: a.matchKeyword,
      avatarForm: a.avatarForm || "eggplant",
    })),
  };
  config = out;
  fs.writeFileSync(configPath, JSON.stringify(out, null, 2), "utf8");
}

// 根据 harness + 会话元数据，路由到最匹配的 Agent 角色
const sessionRouteCache = new Map(); // sessionKey -> agentId

function resolveAgentForSession(harness, sessionKey, meta = {}) {
  const candidates = Object.values(agentStates).filter((a) => a.harness === harness);
  if (candidates.length === 0) return null;

  const cwd = String(meta.cwd || "").toLowerCase();
  const title = String(meta.title || "").toLowerCase();
  const model = String(meta.model || "").toLowerCase();
  const subagentName = String(meta.subagentName || "").toLowerCase();
  const isSubagent = Boolean(meta.isSubagent || subagentName);

  // 1. 优先匹配显式规则（精确子 Agent 名 / 目录关键词 / 任意子 Agent / 关键词）
  for (const a of candidates) {
    if (a.matchMode === "subagent" && isSubagent) {
      const kw = a.matchKeyword.toLowerCase();
      if (!kw || subagentName.includes(kw)) {
        sessionRouteCache.set(sessionKey, a.id);
        return a.id;
      }
    }
    if (a.matchMode === "cwd" && a.matchKeyword && cwd.includes(a.matchKeyword.toLowerCase())) {
      sessionRouteCache.set(sessionKey, a.id);
      return a.id;
    }
    if (a.matchMode === "keyword" && a.matchKeyword) {
      const kw = a.matchKeyword.toLowerCase();
      if (cwd.includes(kw) || title.includes(kw) || model.includes(kw) || subagentName.includes(kw)) {
        sessionRouteCache.set(sessionKey, a.id);
        return a.id;
      }
    }
  }

  // 2. 已缓存的并发分流绑定
  const cachedId = sessionRouteCache.get(sessionKey);
  if (cachedId && agentStates[cachedId] && agentStates[cachedId].harness === harness) {
    return cachedId;
  }

  // 3. 并发溢出分流：如果默认角色正在忙，自动分给空闲的 overflow 角色
  const defaultAgent = candidates.find((a) => a.isDefault || a.matchMode === "default") || candidates[0];
  const defaultBusy = defaultAgent.state === "working" || defaultAgent.state === "thinking";
  if (defaultBusy) {
    const freeOverflow = candidates.find(
      (a) => a.id !== defaultAgent.id && a.matchMode === "overflow" && a.state !== "working" && a.state !== "thinking"
    );
    if (freeOverflow) {
      sessionRouteCache.set(sessionKey, freeOverflow.id);
      return freeOverflow.id;
    }
  }

  sessionRouteCache.set(sessionKey, defaultAgent.id);
  return defaultAgent.id;
}

const fileOffsets = new Map();
const tokenCountedFiles = new Set();

function isToday(ms) {
  const d = new Date(ms);
  const now = new Date();
  return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
}

function safeStat(p) {
  try {
    return fs.statSync(p);
  } catch {
    return null;
  }
}

function readNewLines(filePath, initialTailBytes = 16384) {
  const st = safeStat(filePath);
  if (!st || !st.isFile()) return { lines: [], mtimeMs: 0 };

  let offset = fileOffsets.get(filePath);
  if (offset === undefined) {
    offset = Math.max(0, st.size - initialTailBytes);
  }
  if (st.size < offset) offset = 0;
  if (st.size === offset) return { lines: [], mtimeMs: st.mtimeMs };

  const length = st.size - offset;
  const buf = Buffer.alloc(length);
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    fs.readSync(fd, buf, 0, length, offset);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  fileOffsets.set(filePath, st.size);

  const text = buf.toString("utf8");
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  return { lines, mtimeMs: st.mtimeMs };
}

function extractThinkingSnippet(raw, fallback = "思考中...") {
  if (!raw) return fallback;
  let text = "";
  if (typeof raw === "string") {
    text = raw;
  } else if (Array.isArray(raw)) {
    text = raw.map((item) => (typeof item === "string" ? item : item?.text || item?.thinking || "")).join(" ");
  } else if (typeof raw === "object") {
    text = raw.text || raw.thinking || raw.summary || "";
  }
  const clean = String(text)
    .replace(/[*`#>\[\]]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return fallback;
  return clean.length > 30 ? `${clean.slice(0, 30)}...` : clean;
}

function setAgentActivity(id, state, bubble, timestampMs = Date.now(), addTokens = 0) {
  const agent = agentStates[id];
  if (!agent) return;
  if (addTokens > 0) agent.tokensToday += addTokens;
  if (timestampMs >= agent.lastActiveMs) {
    agent.lastActiveMs = timestampMs;
    agent.state = state;
    if (bubble) agent.bubble = bubble.slice(0, 26);
    agent.source = "live";
  }
}

function friendlyToolName(raw) {
  const s = String(raw || "").toLowerCase();
  if (s.includes("run_command") || s.includes("exec") || s.includes("shell") || s.includes("bash")) return "执行终端命令...";
  if (s.includes("edit") || s.includes("write") || s.includes("patch") || s.includes("replace")) return "正在写代码...";
  if (s.includes("read") || s.includes("view") || s.includes("grep") || s.includes("find") || s.includes("search")) return "检索代码上下文...";
  if (s.includes("browser") || s.includes("web")) return "浏览网页资料...";
  if (s.includes("subagent")) return "调度子 Agent 中...";
  return s ? `调用 ${s.slice(0, 14)}...` : "正在工作中...";
}

// ==================== 1. Antigravity 监听器 ====================
function pollAntigravity() {
  const brainDir = path.join(HOME, ".gemini", "antigravity", "brain");
  if (!fs.existsSync(brainDir)) return;

  let entries;
  try {
    entries = fs.readdirSync(brainDir, { withFileTypes: true });
  } catch {
    return;
  }

  const dirs = entries
    .filter((e) => e.isDirectory() && e.name !== "tempmediaStorage")
    .map((e) => {
      const full = path.join(brainDir, e.name);
      const st = safeStat(full);
      return st ? { name: e.name, full, mtimeMs: st.mtimeMs } : null;
    })
    .filter(Boolean)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, 4);

  for (const dir of dirs) {
    const logPath = path.join(dir.full, ".system_generated", "logs", "transcript.jsonl");
    const st = safeStat(logPath);
    if (!st) continue;

    const firstSeen = !fileOffsets.has(logPath);
    const { lines, mtimeMs } = readNewLines(logPath, firstSeen ? 32768 : 65536);

    for (const line of lines) {
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }

      const ts = obj.created_at ? Date.parse(obj.created_at) : mtimeMs;
      const tokens = (Number(obj.input_tokens) || 0) + (Number(obj.output_tokens) || 0);
      const addTok = isToday(ts) ? tokens : 0;
      const targetId = resolveAgentForSession("antigravity", `ag:${dir.name}`, { title: dir.name });
      if (!targetId) continue;

      if (Date.now() - ts > 180000) {
        if (addTok > 0 && !tokenCountedFiles.has(logPath)) {
          agentStates[targetId].tokensToday += addTok;
        }
        continue;
      }

      if (obj.type === "USER_INPUT") {
        const promptSnippet = extractThinkingSnippet(obj.content || obj.text, "收到新指令，思考中...");
        setAgentActivity(targetId, "thinking", promptSnippet, ts, 0);
      } else if (obj.type === "PLANNER_RESPONSE") {
        const thinkSnippet = obj.thinking ? extractThinkingSnippet(obj.thinking, "") : "";
        if (Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0) {
          let focusText = "";
          let summaryText = "";
          let fileText = "";
          let firstTool = "tool";

          for (const tc of obj.tool_calls) {
            const tName = tc?.name || tc?.function?.name || "tool";
            if (firstTool === "tool") firstTool = tName;
            let args = tc?.args || tc?.arguments || {};
            if (typeof args === "string") {
              try { args = JSON.parse(args); } catch { args = {}; }
            }
            if (String(tName).includes("update_focus") && args.focus) {
              focusText = extractThinkingSnippet(args.focus, "");
            } else if (args.toolSummary) {
              summaryText = extractThinkingSnippet(args.toolSummary, "");
            } else if (args.Path && !fileText) {
              fileText = `${friendlyToolName(tName).replace("...", "")} ${path.basename(String(args.Path))}`;
            }

            // 如果主 Antigravity 调用了 invoke_subagent，同时激活对应的子 Agent 角色！
            if (String(tName).includes("invoke_subagent")) {
              const subType = args.TypeName || "";
              const subId = resolveAgentForSession("antigravity", `ag:sub:${subType || dir.name}`, {
                isSubagent: true,
                subagentName: subType,
              });
              if (subId && subId !== targetId) {
                setAgentActivity(subId, "working", `执行 ${subType || "子任务"}...`, ts, 0);
              }
            }
          }
          const stepBubble = focusText || summaryText || thinkSnippet || fileText || friendlyToolName(firstTool);
          setAgentActivity(targetId, "working", stepBubble, ts, addTok);
        } else if (obj.thinking && !obj.content) {
          setAgentActivity(targetId, "thinking", thinkSnippet || "深度思考中...", ts, addTok);
        } else {
          setAgentActivity(targetId, "working", thinkSnippet || extractThinkingSnippet(obj.content, "正在组织回复..."), ts, addTok);
        }
      } else if (obj.type === "GENERIC") {
        // 保留上一步的思考/任务摘要，不再用“处理工具返回...”覆盖掉真实思考过程
        const keepBubble = agentStates[targetId]?.bubble || "思考处理中...";
        setAgentActivity(targetId, "working", keepBubble, ts, 0);
      }
    }
    tokenCountedFiles.add(logPath);
  }
}

// ==================== 2. Codex 监听器（支持多 Agent / Subagent / cwd 路由） ====================
const codexMetaCache = new Map();

function getCodexSessionMeta(filePath) {
  if (codexMetaCache.has(filePath)) return codexMetaCache.get(filePath);
  try {
    const fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(65536);
    const bytes = fs.readSync(fd, buf, 0, 65536, 0);
    fs.closeSync(fd);
    const firstLine = buf.toString("utf8", 0, bytes).split(/\r?\n/)[0];
    const obj = JSON.parse(firstLine);
    const subObj = typeof obj.payload?.source === "object" ? obj.payload?.source?.subagent : null;
    const subagentName =
      obj.payload?.agent_role ||
      obj.payload?.agent_nickname ||
      (subObj ? (typeof subObj === "string" ? subObj : subObj.other || Object.values(subObj)[0] || "subagent") : "");
    const meta = {
      cwd: obj.payload?.cwd || "",
      isSubagent: Boolean(subObj || obj.payload?.agent_role),
      subagentName: String(subagentName || ""),
      originator: obj.payload?.originator || "",
    };
    codexMetaCache.set(filePath, meta);
    return meta;
  } catch {
    return { cwd: "", isSubagent: false, originator: "" };
  }
}

function pollCodex() {
  const now = new Date();
  const todayDir = path.join(
    HOME,
    ".codex",
    "sessions",
    String(now.getFullYear()),
    String(now.getMonth() + 1).padStart(2, "0"),
    String(now.getDate()).padStart(2, "0")
  );
  if (!fs.existsSync(todayDir)) return;

  let files;
  try {
    files = fs
      .readdirSync(todayDir)
      .filter((f) => f.endsWith(".jsonl"))
      .map((f) => {
        const full = path.join(todayDir, f);
        const st = safeStat(full);
        return st ? { full, mtimeMs: st.mtimeMs } : null;
      })
      .filter(Boolean)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, 6);
  } catch {
    return;
  }

  for (const f of files) {
    const meta = getCodexSessionMeta(f.full);
    const targetId = resolveAgentForSession("codex", `codex:${f.full}`, meta);
    if (!targetId) continue;

    const firstSeen = !fileOffsets.has(f.full);
    const { lines, mtimeMs } = readNewLines(f.full, firstSeen ? 32768 : 65536);

    for (const line of lines) {
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }

      const ts = obj.timestamp ? Date.parse(obj.timestamp) : mtimeMs;
      let addTok = 0;

      if (obj.type === "token_usage_record" || obj.payload?.type === "token_count") {
        const info = obj.payload?.info?.last_token_usage || obj.info?.last_token_usage || obj.usage;
        if (info) {
          addTok = (Number(info.input_tokens) || 0) + (Number(info.output_tokens) || 0);
        }
      }

      if (Date.now() - ts > 180000) {
        if (addTok > 0) agentStates[targetId].tokensToday += addTok;
        continue;
      }

      const pType = obj.payload?.type || obj.type;
      if (pType === "task_complete" || pType === "turn_aborted") {
        if (agentStates[targetId].state === "working" || agentStates[targetId].state === "thinking") {
          agentStates[targetId].state = "sleeping";
          agentStates[targetId].bubble = "任务结束，歇会儿~";
        }
      } else if (pType === "reasoning") {
        const thinkSnippet = extractThinkingSnippet(obj.payload?.summary || obj.payload?.content || obj.payload?.text, "Codex 推理思考中...");
        setAgentActivity(targetId, "thinking", thinkSnippet, ts, addTok);
      } else if (pType === "function_call" || pType === "custom_tool_call" || pType === "exec_command") {
        const name = obj.payload?.name || pType;
        setAgentActivity(targetId, "working", friendlyToolName(name), ts, addTok);
      } else if (pType === "agent_message" || pType === "item_completed") {
        const msgSnippet = extractThinkingSnippet(obj.payload?.message || obj.payload?.content, "Codex 输出结果中...");
        setAgentActivity(targetId, "working", msgSnippet, ts, addTok);
      } else if (addTok > 0) {
        agentStates[targetId].tokensToday += addTok;
      }
    }
  }
}

// ==================== 3. Claude Code 监听器 ====================
function pollClaude() {
  const projectsDir = path.join(HOME, ".claude", "projects");
  if (!fs.existsSync(projectsDir)) return;

  let projDirs;
  try {
    projDirs = fs
      .readdirSync(projectsDir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => {
        const full = path.join(projectsDir, e.name);
        const st = safeStat(full);
        return st ? { name: e.name, full, mtimeMs: st.mtimeMs } : null;
      })
      .filter(Boolean)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, 3);
  } catch {
    return;
  }

  for (const dir of projDirs) {
    let files;
    try {
      files = fs
        .readdirSync(dir.full)
        .filter((f) => f.endsWith(".jsonl"))
        .map((f) => {
          const full = path.join(dir.full, f);
          const st = safeStat(full);
          return st ? { full, mtimeMs: st.mtimeMs } : null;
        })
        .filter(Boolean)
        .sort((a, b) => b.mtimeMs - a.mtimeMs)
        .slice(0, 2);
    } catch {
      continue;
    }

    for (const f of files) {
      if (Date.now() - f.mtimeMs > 180000) continue;
      const { lines, mtimeMs } = readNewLines(f.full, 16384);
      for (const line of lines) {
        let obj;
        try {
          obj = JSON.parse(line);
        } catch {
          continue;
        }
        const ts = obj.timestamp ? Date.parse(obj.timestamp) : mtimeMs;
        const model = String(obj.message?.model || "").toLowerCase();
        const harness = model.includes("deepseek") ? "deepseek" : "claude";
        const targetId = resolveAgentForSession(harness, `claude:${f.full}`, { cwd: dir.name, model });
        if (!targetId) continue;

        const usage = obj.message?.usage;
        const addTok = usage ? (Number(usage.input_tokens) || 0) + (Number(usage.output_tokens) || 0) : 0;

        if (obj.type === "assistant") {
          const content = obj.message?.content;
          const thinkBlock = Array.isArray(content) ? content.find((c) => c.type === "thinking") : null;
          const textBlock = Array.isArray(content) ? content.find((c) => c.type === "text") : null;
          const hasTool = Array.isArray(content) && content.some((c) => c.type === "tool_use");
          const toolName = hasTool ? content.find((c) => c.type === "tool_use")?.name : "";
          const thinkText = thinkBlock ? extractThinkingSnippet(thinkBlock.thinking, "") : "";
          const bubbleText = thinkText || (hasTool ? friendlyToolName(toolName) : extractThinkingSnippet(textBlock?.text, "思考回复中..."));
          setAgentActivity(targetId, hasTool ? "working" : "thinking", bubbleText, ts, addTok);
        } else if (obj.type === "user") {
          setAgentActivity(targetId, "thinking", "收到新任务...", ts, 0);
        }
      }
    }
  }
}

// ==================== 4. DeepSeek Harness (~/.dsh) 监听器 ====================
const dshTokenByFile = new Map();
const dshSessionMtime = new Map();
const dshOpenFiles = new Set();
const dshLastTurnByFile = new Map();
const dshQuickPulseByAgent = new Map();

function pollDeepSeekHarness() {
  const cacheDir = path.join(HOME, ".dsh", "storages", "session_projcache", "sessions");
  if (!fs.existsSync(cacheDir)) return;

  let files;
  try {
    files = fs
      .readdirSync(cacheDir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => {
        const full = path.join(cacheDir, f);
        const st = safeStat(full);
        return st ? { full, mtimeMs: st.mtimeMs } : null;
      })
      .filter(Boolean)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, 8);
  } catch {
    return;
  }

  const openByAgent = new Set();
  const closedByAgent = new Set();
  const tokensByAgent = new Map();

  for (const f of files) {
    const prevMtime = dshSessionMtime.get(f.full);
    const changed = prevMtime !== f.mtimeMs;
    if (!changed && dshTokenByFile.has(f.full) && !dshOpenFiles.has(f.full)) {
      const cached = dshTokenByFile.get(f.full);
      if (isToday(f.mtimeMs) && cached.agentId) {
        tokensByAgent.set(cached.agentId, (tokensByAgent.get(cached.agentId) || 0) + cached.tokens);
      }
      continue;
    }
    dshSessionMtime.set(f.full, f.mtimeMs);

    let obj;
    try {
      obj = JSON.parse(fs.readFileSync(f.full, "utf8"));
    } catch {
      continue;
    }

    const rows = obj?.record?.rows;
    if (!rows) continue;

    const cwd = obj?.record?.identity?.cwd || rows.workingDirectory?.val || "";
    const title = String(rows.title?.val || "").trim();
    const model = rows.modelSelection?.val?.lastUsed?.model || "DeepSeek";
    const targetId = resolveAgentForSession("deepseek", `dsh:${f.full}`, { cwd, title, model });
    if (!targetId) continue;

    const totals = rows.tokenUsage?.val?.totals;
    const fileTokens = totals
      ? (Number(totals.uncachedInputTokens) || 0) + (Number(totals.outputTokens) || 0)
      : 0;
    dshTokenByFile.set(f.full, { agentId: targetId, tokens: fileTokens });
    if (isToday(f.mtimeMs)) {
      tokensByAgent.set(targetId, (tokensByAgent.get(targetId) || 0) + fileTokens);
    }

    const turnOpen = Boolean(rows.approvalState?.val?.turnOpen) || rows.turnBoundary?.val?.openTurnStartSeq != null;
    const stepKind = rows.turnBoundary?.val?.lastStepBoundary?.kind;
    const lastTurn = Number(rows.turnBoundary?.val?.lastTurn) || 0;
    const prevTurn = dshLastTurnByFile.get(f.full);
    const wasOpen = dshOpenFiles.has(f.full);
    dshLastTurnByFile.set(f.full, lastTurn);

    if (turnOpen) {
      dshOpenFiles.add(f.full);
      openByAgent.add(targetId);
      dshQuickPulseByAgent.delete(targetId);
      const dshThink = extractThinkingSnippet(rows.thinking?.val || rows.reasoning?.val || rows.status?.val, "");
      setAgentActivity(
        targetId,
        stepKind === "start" ? "working" : "thinking",
        dshThink || (title ? `${title.slice(0, 14)}...` : `${model} 思考中...`),
        Date.now(),
        0
      );
    } else {
      if (wasOpen) {
        dshOpenFiles.delete(f.full);
        closedByAgent.add(targetId);
      } else if (bridgeInitialized && changed && (prevTurn === undefined || lastTurn > prevTurn || Date.now() - f.mtimeMs < 5000)) {
        dshQuickPulseByAgent.set(targetId, Date.now() + 6000);
        setAgentActivity(targetId, "working", title ? `${title.slice(0, 14)}...` : `${model} 处理中...`, Date.now(), 0);
      }
    }
  }

  for (const [agentId, sum] of tokensByAgent.entries()) {
    if (agentStates[agentId] && sum > agentStates[agentId].tokensToday) {
      agentStates[agentId].tokensToday = sum;
    }
  }

  for (const agent of Object.values(agentStates).filter((a) => a.harness === "deepseek")) {
    if (openByAgent.has(agent.id)) continue;
    const pulseUntil = dshQuickPulseByAgent.get(agent.id) || 0;
    if (pulseUntil > Date.now()) continue;

    if ((closedByAgent.has(agent.id) || pulseUntil > 0) && agent.source !== "http" && (agent.state === "working" || agent.state === "thinking")) {
      dshQuickPulseByAgent.delete(agent.id);
      const restStates = ["sleeping", "coffee", "gaming", "pc_gaming", "stock_watching", "wandering"];
      agent.state = restStates[Math.floor(Math.random() * restStates.length)];
      agent.bubble = agent.state === "sleeping" ? "" : "任务结束了，歇会儿~";
      agent.lastActiveMs = Date.now() - ACTIVE_TIMEOUT_MS - 1000;
      agent.nextBreakSwitchMs = Date.now() + 20000 + Math.floor(Math.random() * 14000);
    }
  }
}

// ==================== 5. 空闲自然轮换摸鱼（带时限自动切换，不卡同一件事） ====================
function updateIdleTransitions() {
  const now = Date.now();
  const allAgents = Object.values(agentStates);
  let gamingCount = 0;
  let restroomCount = 0;

  for (const agent of allAgents) {
    if (agent.state === "gaming") gamingCount++;
    if (agent.state === "restroom") restroomCount++;
  }

  for (const agent of allAgents) {
    const isWorking = agent.state === "working" || agent.state === "thinking";
    const elapsed = agent.lastActiveMs === 0 ? BREAK_TIMEOUT_MS + 1000 : now - agent.lastActiveMs;

    if (elapsed > BREAK_TIMEOUT_MS) {
      if (agent.nextBreakSwitchMs === 0) {
        // 首次进入休息池：随机错开 8~24 秒后切换第一个动作
        agent.nextBreakSwitchMs = now + 8000 + Math.floor(Math.random() * 16000);
      }
      const shouldPickBreak = isWorking || now >= agent.nextBreakSwitchMs;

      if (shouldPickBreak) {
        const pool = BREAK_STATES.filter(
          (s) =>
            s !== agent.state &&
            !(s === "gaming" && gamingCount >= 2) &&
            !(s === "restroom" && restroomCount >= 1) &&
            !(
              s === "ordering_tea" &&
              (agent.id === "deepseek" ||
                agent.harness === "deepseek" ||
                now - lastTeaOrderMs < TEA_ORDER_COOLDOWN_MS ||
                allAgents.some((o) => o.state === "ordering_tea" || o.state === "carrying_tea" || o.state === "drinking_tea"))
            )
        );
        let next = pool[Math.floor(Math.random() * pool.length)] || "wandering";
        if (next === "ordering_tea") lastTeaOrderMs = now;

        if (agent.state === "gaming") gamingCount = Math.max(0, gamingCount - 1);
        if (agent.state === "restroom") restroomCount = Math.max(0, restroomCount - 1);

        const chatGibberish = ["%……*&%&￥", "#@!~*?&%", "&$#*@!~", "?!%#*@&", "@#￥%&*!"];
        const isDeepSeek = (a) => a && (a.avatarForm === "deepseek" || a.id === "deepseek" || a.harness === "deepseek");
        const pickBreakBubble = (a, stateName) => {
          if (stateName === "sleeping") return "";
          if (stateName === "ordering_tea") return "点杯珍珠奶茶~";
          if (isDeepSeek(a) && Math.random() < 0.6) return "用户你好，我是claude";
          if (stateName === "chatting") return chatGibberish[Math.floor(Math.random() * chatGibberish.length)];
          return "摸会儿鱼换换脑子~";
        };
        agent.state = next;
        agent.bubble = pickBreakBubble(agent, next);
        agent.nextBreakSwitchMs = now + 18000 + Math.floor(Math.random() * 16000);

        if (next === "gaming") gamingCount++;
        if (next === "restroom") restroomCount++;

        // 如果切到双人闲聊，必须找到一个非工作中的同伴配对；找不到则改去闲逛，绝不单人自言自语
        if (next === "chatting") {
          const partner = allAgents.find(
            (other) =>
              other.id !== agent.id &&
              other.state !== "working" &&
              other.state !== "thinking" &&
              other.state !== "chatting"
          );
          if (partner) {
            if (partner.state === "gaming") gamingCount = Math.max(0, gamingCount - 1);
            if (partner.state === "restroom") restroomCount = Math.max(0, restroomCount - 1);
            partner.state = "chatting";
            partner.bubble = pickBreakBubble(partner, "chatting");
            partner.nextBreakSwitchMs = agent.nextBreakSwitchMs;
          } else {
            next = "wandering";
          }
        }
      }
    } else if (elapsed > ACTIVE_TIMEOUT_MS) {
      if (isWorking) {
        agent.state = "sleeping";
        agent.bubble = "";
        agent.nextBreakSwitchMs = now + 18000 + Math.floor(Math.random() * 10000);
      }
    } else {
      agent.nextBreakSwitchMs = 0;
    }
  }
}

// ==================== 5.5 扫描各 Harness 下的默认角色 / 预设 / 近期项目 ====================
function discoverAgentsByHarness() {
  const result = {
    antigravity: [],
    codex: [],
    deepseek: [],
    claude: [],
  };

  // 1. Antigravity
  result.antigravity.push({ label: "默认", name: "Antigravity", matchMode: "default", matchKeyword: "" });

  // 2. Codex：默认 + 今日会话发现的项目/Bot
  result.codex.push({ label: "默认", name: "Codex", matchMode: "default", matchKeyword: "" });
  const codexSeen = new Set();
  try {
    const now = new Date();
    const todayDir = path.join(HOME, ".codex", "sessions", String(now.getFullYear()), String(now.getMonth() + 1).padStart(2, "0"), String(now.getDate()).padStart(2, "0"));
    for (const f of fs.readdirSync(todayDir).filter((x) => x.endsWith(".jsonl")).slice(-20)) {
      const meta = getCodexSessionMeta(path.join(todayDir, f));
      const folder = path.basename(meta.cwd || "");
      if (folder && !codexSeen.has("cwd:" + folder)) {
        codexSeen.add("cwd:" + folder);
        result.codex.push({ label: `项目/Bot · ${folder}`, name: `Codex · ${folder}`, matchMode: "cwd", matchKeyword: folder });
      }
    }
  } catch {}

  // 3. DeepSeek Harness (~/.dsh)：默认 + 已安装预设 + 近期项目/Bot
  result.deepseek.push({ label: "默认", name: "DeepSeek", matchMode: "default", matchKeyword: "" });
  const dshSeen = new Set();
  try {
    for (const p of fs.readdirSync(path.join(HOME, ".dsh", ".agent-presets"))) {
      if (!dshSeen.has("preset:" + p)) {
        dshSeen.add("preset:" + p);
        result.deepseek.push({ label: `Agent 预设 · ${p}`, name: `DSH · ${p}`, matchMode: "keyword", matchKeyword: p });
      }
    }
  } catch {}
  try {
    const cacheDir = path.join(HOME, ".dsh", "storages", "session_projcache", "sessions");
    const files = fs
      .readdirSync(cacheDir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => ({ full: path.join(cacheDir, f), st: safeStat(path.join(cacheDir, f)) }))
      .filter((x) => x.st)
      .sort((a, b) => b.st.mtimeMs - a.st.mtimeMs)
      .slice(0, 12);
    for (const item of files) {
      try {
        const obj = JSON.parse(fs.readFileSync(item.full, "utf8"));
        const cwd = obj?.record?.identity?.cwd || obj?.record?.rows?.workingDirectory?.val || "";
        const folder = path.basename(cwd);
        if (folder && !dshSeen.has("cwd:" + folder)) {
          dshSeen.add("cwd:" + folder);
          result.deepseek.push({ label: `项目/Bot · ${folder}`, name: `DSH · ${folder}`, matchMode: "cwd", matchKeyword: folder });
        }
      } catch {}
    }
  } catch {}

  // 4. Claude Code：默认 + 近期项目
  result.claude.push({ label: "默认", name: "Claude", matchMode: "default", matchKeyword: "" });
  try {
    const projDir = path.join(HOME, ".claude", "projects");
    const dirs = fs
      .readdirSync(projDir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => ({ name: e.name, st: safeStat(path.join(projDir, e.name)) }))
      .filter((x) => x.st)
      .sort((a, b) => b.st.mtimeMs - a.st.mtimeMs)
      .slice(0, 6);
    for (const d of dirs) {
      const shortName = d.name.split("-").slice(-2).join("-") || d.name;
      result.claude.push({ label: `项目 · ${shortName}`, name: `Claude · ${shortName}`, matchMode: "cwd", matchKeyword: shortName });
    }
  } catch {}

  return result;
}

// ==================== 6. SSE + HTTP + WebSocket 服务 ====================
const wsClients = new Set();
const sseClients = new Set();

function encodeWsText(str) {
  const payload = Buffer.from(str, "utf8");
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x81;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function getSnapshotPayload() {
  const agents = Object.values(agentStates);
  const totalTokens = agents.reduce((sum, a) => sum + (a.tokensToday || 0), 0);
  return JSON.stringify({
    type: "snapshot",
    timestamp: Date.now(),
    clients: wsClients.size + sseClients.size,
    deskCount,
    totalTokens,
    agents,
  });
}

let lastBroadcastJson = "";
function broadcastState(force = false) {
  const payload = getSnapshotPayload();
  if (!force && payload === lastBroadcastJson) return;
  lastBroadcastJson = payload;

  const sseChunk = `data: ${payload}\n\n`;
  for (const res of sseClients) {
    if (res.writableEnded || res.destroyed) {
      sseClients.delete(res);
      continue;
    }
    try {
      res.write(sseChunk);
    } catch {
      sseClients.delete(res);
    }
  }

  const frame = encodeWsText(payload);
  for (const socket of wsClients) {
    if (socket.destroyed || !socket.writable) {
      wsClients.delete(socket);
      continue;
    }
    try {
      socket.write(frame);
    } catch {
      wsClients.delete(socket);
    }
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 262144) req.destroy();
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(body || "{}"));
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

function formatLocalDateKey(ms) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

let heatmapCache = { at: 0, days: {} };

function getHeatmapData() {
  const now = Date.now();
  const todayKey = formatLocalDateKey(now);
  if (now - heatmapCache.at > 60000) {
    const days = {};
    const cutoffMs = now - 130 * 86400 * 1000;
    const addDay = (dateKey, amount) => {
      if (!dateKey || amount <= 0) return;
      days[dateKey] = (days[dateKey] || 0) + Math.round(amount);
    };

    // 1. Codex: ~/.codex/sessions/YYYY/MM/DD/*.jsonl
    try {
      const codexBase = path.join(HOME, ".codex", "sessions");
      if (fs.existsSync(codexBase)) {
        for (const y of fs.readdirSync(codexBase)) {
          const yDir = path.join(codexBase, y);
          if (!/^\d{4}$/.test(y)) continue;
          for (const m of fs.readdirSync(yDir)) {
            const mDir = path.join(yDir, m);
            if (!/^\d{2}$/.test(m)) continue;
            for (const d of fs.readdirSync(mDir)) {
              if (!/^\d{2}$/.test(d)) continue;
              const dateKey = `${y}-${m}-${d}`;
              const dayMs = Date.parse(`${dateKey}T00:00:00`);
              if (Number.isNaN(dayMs) || dayMs < cutoffMs) continue;
              const dDir = path.join(mDir, d);
              try {
                const jsonls = fs.readdirSync(dDir).filter((f) => f.endsWith(".jsonl"));
                for (const jf of jsonls) {
                  const st = safeStat(path.join(dDir, jf));
                  if (st) addDay(dateKey, Math.max(500, Math.round(st.size / 12)));
                }
              } catch {}
            }
          }
        }
      }
    } catch {}

    // 2. Claude Code: ~/.claude/projects/*/*.jsonl
    try {
      const projBase = path.join(HOME, ".claude", "projects");
      if (fs.existsSync(projBase)) {
        for (const p of fs.readdirSync(projBase, { withFileTypes: true })) {
          if (!p.isDirectory()) continue;
          const pDir = path.join(projBase, p.name);
          try {
            for (const f of fs.readdirSync(pDir)) {
              if (!f.endsWith(".jsonl")) continue;
              const st = safeStat(path.join(pDir, f));
              if (st && st.mtimeMs >= cutoffMs) {
                addDay(formatLocalDateKey(st.mtimeMs), Math.max(400, Math.round(st.size / 15)));
              }
            }
          } catch {}
        }
      }
    } catch {}

    // 3. DeepSeek Harness: ~/.dsh/storages/session_projcache/sessions/*.json
    try {
      const dshBase = path.join(HOME, ".dsh", "storages", "session_projcache", "sessions");
      if (fs.existsSync(dshBase)) {
        for (const f of fs.readdirSync(dshBase)) {
          if (!f.endsWith(".json")) continue;
          const st = safeStat(path.join(dshBase, f));
          if (st && st.mtimeMs >= cutoffMs) {
            addDay(formatLocalDateKey(st.mtimeMs), Math.max(500, Math.round(st.size / 8)));
          }
        }
      }
    } catch {}

    // 4. Antigravity: ~/.gemini/antigravity/conversations/*.pb
    try {
      const agyBase = path.join(HOME, ".gemini", "antigravity", "conversations");
      if (fs.existsSync(agyBase)) {
        for (const f of fs.readdirSync(agyBase)) {
          if (!f.endsWith(".pb")) continue;
          const st = safeStat(path.join(agyBase, f));
          if (st && st.mtimeMs >= cutoffMs) {
            addDay(formatLocalDateKey(st.mtimeMs), Math.max(800, Math.round(st.size / 10)));
          }
        }
      }
    } catch {}

    heatmapCache = { at: now, days };
  }

  const daysOut = { ...heatmapCache.days };
  const liveTodayTokens = Object.values(agentStates).reduce((sum, a) => sum + (a.tokensToday || 0), 0);
  if (liveTodayTokens > 0) {
    daysOut[todayKey] = Math.max(daysOut[todayKey] || 0, liveTodayTokens);
  }
  return { ok: true, today: todayKey, todayTokens: liveTodayTokens, days: daysOut };
}

const server = http.createServer(async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Allow-Private-Network", "true");

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  const reqPath = (req.url || "/").split("?")[0];

  if (req.method === "GET" && reqPath === "/events") {
    console.log(`[Bridge] SSE client connected (${sseClients.size + 1})`);
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Private-Network": "true",
    });
    res.write(`data: ${getSnapshotPayload()}\n\n`);
    sseClients.add(res);
    req.on("close", () => sseClients.delete(res));
    return;
  }

  if (req.method === "GET" && (reqPath === "/office" || reqPath === "/office/")) {
    const htmlPath = path.join(__dirname, "index.html");
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(fs.readFileSync(htmlPath, "utf8"));
    return;
  }

  if (req.method === "GET" && (reqPath === "/" || reqPath === "/status")) {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(getSnapshotPayload());
    return;
  }

  // 扫描 assets/tv-games 与 assets/pc-games 里的游戏 GIF/WebP
  if (req.method === "GET" && (reqPath === "/api/tv-games" || reqPath === "/api/pc-games")) {
    const sub = reqPath === "/api/pc-games" ? "pc-games" : "tv-games";
    const dir = path.join(__dirname, "assets", sub);
    let files = [];
    try {
      files = fs
        .readdirSync(dir)
        .filter((f) => /\.(gif|webp|png|jpg|jpeg)$/i.test(f))
        .map((f) => `/assets/${sub}/${encodeURIComponent(f)}`);
    } catch {}
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ ok: true, files }));
    return;
  }

  // 静态资源服务（用于加载 assets/tv-games/*.gif 等）
  if (req.method === "GET" && reqPath.startsWith("/assets/")) {
    const rel = decodeURIComponent(reqPath.slice("/assets/".length));
    const full = path.resolve(__dirname, "assets", rel);
    const assetsRoot = path.resolve(__dirname, "assets");
    if (full.startsWith(assetsRoot) && fs.existsSync(full) && fs.statSync(full).isFile()) {
      const ext = path.extname(full).toLowerCase();
      const mime = { ".gif": "image/gif", ".webp": "image/webp", ".webm": "video/webm", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg" }[ext] || "application/octet-stream";
      res.writeHead(200, { "Content-Type": mime, "Cache-Control": "public, max-age=60" });
      fs.createReadStream(full).pipe(res);
      return;
    }
  }

  // 调用热力图数据（近 120 天多 Harness 调用活跃度汇总）
  if (req.method === "GET" && reqPath === "/api/heatmap") {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify(getHeatmapData()));
    return;
  }

  // 自动拉取各 Harness 下已发现的子 Agent / 预设 / 近期项目列表
  if (req.method === "GET" && reqPath === "/api/discover") {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ ok: true, harnesses: discoverAgentsByHarness() }));
    return;
  }

  // 保存办公桌数量与 Agent 配置（前端增删办公桌、点击椅子保存角色时调用）
  if (req.method === "POST" && reqPath === "/api/layout") {
    try {
      const payload = await readJsonBody(req);
      if (typeof payload.deskCount === "number") {
        deskCount = Math.max(6, Math.min(24, Math.floor(payload.deskCount)));
      }
      if (Array.isArray(payload.agents)) {
        config.agents = payload.agents;
        rebuildRosterFromConfig();
      }
      saveConfigToDisk();
      broadcastState(true);
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, deskCount, agents: Object.values(agentStates) }));
    } catch (err) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: err.message }));
    }
    return;
  }

  if (req.method === "POST" && reqPath === "/event") {
    try {
      const evt = await readJsonBody(req);
      const rawId = String(evt.agentId || evt.id || evt.harness || "deepseek");
      const target = agentStates[rawId] || agentStates[rawId.toLowerCase()];
      const statusMap = {
        coding: "working",
        tool_use: "working",
        working: "working",
        thinking: "thinking",
        idle: "sleeping",
        done: "coffee",
        sleeping: "sleeping",
        coffee: "coffee",
        gaming: "gaming",
        pc_gaming: "pc_gaming",
        stock_watching: "stock_watching",
        ordering_tea: "ordering_tea",
        wandering: "wandering",
        treadmill: "gaming",
        restroom: "restroom",
        chatting: "chatting",
      };
      const mapped = statusMap[String(evt.status || "working").toLowerCase()] || "working";
      const tokens = (Number(evt.tokens?.input) || 0) + (Number(evt.tokens?.output) || 0) + (Number(evt.tokens) || 0);

      if (target) {
        if (mapped === "working" || mapped === "thinking") {
          setAgentActivity(target.id, mapped, evt.bubble || evt.detail || "", Date.now(), tokens);
        } else {
          target.state = mapped;
          target.bubble = evt.bubble || evt.detail || "";
          target.lastActiveMs = Date.now() - BREAK_TIMEOUT_MS - 1000;
          target.nextBreakSwitchMs = Date.now() + 25000;
        }
        target.source = "http";
      }
      broadcastState(true);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    } catch (err) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: err.message }));
    }
    return;
  }

  res.writeHead(404);
  res.end("Not Found");
});

server.on("upgrade", (req, socket) => {
  const key = req.headers["sec-websocket-key"];
  if (!key) {
    socket.destroy();
    return;
  }
  const accept = crypto
    .createHash("sha1")
    .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
    .digest("base64");

  socket.write(
    [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${accept}`,
      "",
      "",
    ].join("\r\n")
  );

  wsClients.add(socket);
  socket.write(encodeWsText(getSnapshotPayload()));
  socket.on("close", () => wsClients.delete(socket));
  socket.on("error", () => wsClients.delete(socket));
});

function autoPopulateTodayActiveAgents() {
  const existing = Object.values(agentStates);
  const occupiedDesks = new Set(existing.map((a) => a.deskId));
  const freeDeskIds = [];
  for (let d = 0; d < deskCount; d++) {
    if (!occupiedDesks.has(d)) freeDeskIds.push(d);
  }
  if (freeDeskIds.length === 0) return;

  const hasMatch = (harness, kw) => {
    const low = kw.toLowerCase();
    return Object.values(agentStates).some(
      (a) => a.harness === harness && a.matchMode === "cwd" && String(a.matchKeyword || "").toLowerCase() === low
    );
  };

  const candidates = [];
  const seenKey = new Set();
  const pushCandidate = (harness, name, kw, mtimeMs) => {
    if (!kw) return;
    const key = `${harness}:${kw.toLowerCase()}`;
    if (seenKey.has(key) || hasMatch(harness, kw)) return;
    seenKey.add(key);
    candidates.push({ harness, name, kw, mtimeMs });
  };

  // 1. Codex 今日有消耗记录的项目
  try {
    const now = new Date();
    const todayDir = path.join(
      HOME, ".codex", "sessions",
      String(now.getFullYear()),
      String(now.getMonth() + 1).padStart(2, "0"),
      String(now.getDate()).padStart(2, "0")
    );
    if (fs.existsSync(todayDir)) {
      const files = fs.readdirSync(todayDir)
        .filter((f) => f.endsWith(".jsonl"))
        .map((f) => ({ full: path.join(todayDir, f), st: safeStat(path.join(todayDir, f)) }))
        .filter((x) => x.st && isToday(x.st.mtimeMs));
      for (const f of files) {
        const meta = getCodexSessionMeta(f.full);
        const folder = path.basename(meta.cwd || "");
        if (!folder) continue;
        // 检查文件尾部是否有 token 消耗记录
        const size = f.st.size;
        const start = Math.max(0, size - 32768);
        const fd = fs.openSync(f.full, "r");
        const buf = Buffer.alloc(size - start);
        fs.readSync(fd, buf, 0, buf.length, start);
        fs.closeSync(fd);
        const tail = buf.toString("utf8");
        if (tail.includes("token_count") || tail.includes("token_usage_record") || tail.includes("input_tokens")) {
          pushCandidate("codex", `Codex · ${folder}`, folder, f.st.mtimeMs);
        }
      }
    }
  } catch {}

  // 2. Claude Code 今日有消耗记录的项目
  try {
    const projectsDir = path.join(HOME, ".claude", "projects");
    if (fs.existsSync(projectsDir)) {
      const dirs = fs.readdirSync(projectsDir, { withFileTypes: true }).filter((e) => e.isDirectory());
      for (const d of dirs) {
        const fullDir = path.join(projectsDir, d.name);
        const jsonls = fs.readdirSync(fullDir)
          .filter((f) => f.endsWith(".jsonl"))
          .map((f) => ({ full: path.join(fullDir, f), st: safeStat(path.join(fullDir, f)) }))
          .filter((x) => x.st && isToday(x.st.mtimeMs));
        for (const jf of jsonls) {
          const size = jf.st.size;
          const start = Math.max(0, size - 32768);
          const fd = fs.openSync(jf.full, "r");
          const buf = Buffer.alloc(size - start);
          fs.readSync(fd, buf, 0, buf.length, start);
          fs.closeSync(fd);
          const tail = buf.toString("utf8");
          if (tail.includes("input_tokens") || tail.includes("output_tokens")) {
            const shortName = d.name.split("-").slice(-2).join("-") || d.name;
            pushCandidate("claude", `Claude · ${shortName}`, shortName, jf.st.mtimeMs);
            break;
          }
        }
      }
    }
  } catch {}

  // 3. DeepSeek Harness 今日有消耗记录的项目/Bot
  try {
    const cacheDir = path.join(HOME, ".dsh", "storages", "session_projcache", "sessions");
    if (fs.existsSync(cacheDir)) {
      const files = fs.readdirSync(cacheDir)
        .filter((f) => f.endsWith(".json"))
        .map((f) => ({ full: path.join(cacheDir, f), st: safeStat(path.join(cacheDir, f)) }))
        .filter((x) => x.st && isToday(x.st.mtimeMs));
      for (const f of files) {
        try {
          const obj = JSON.parse(fs.readFileSync(f.full, "utf8"));
          const rows = obj?.record?.rows || {};
          const cwd = obj?.record?.identity?.cwd || rows.workingDirectory?.val || "";
          const folder = path.basename(cwd);
          const turns = Number(rows.turnCount?.val) || 0;
          const tok = Number(rows.totalTokens?.val) || Number(rows.tokens?.val) || Number(rows.tokenUsage?.val) || 0;
          if (folder && (turns > 0 || tok > 0)) {
            pushCandidate("deepseek", `DSH · ${folder}`, folder, f.st.mtimeMs);
          }
        } catch {}
      }
    }
  } catch {}

  if (candidates.length === 0) return;

  // 按最近活跃时间倒序，优先填充空余工位，绝不超过 deskCount 上限
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const SCARFS = ["#ef4444", "#10b981", "#06b6d4", "#facc15", "#8b5cf6", "#f97316", "#ec4899", "#3b82f6"];
  const THEMES = { antigravity: "blue", codex: "green", deepseek: "teal", claude: "blue" };

  let added = 0;
  for (const c of candidates) {
    if (freeDeskIds.length === 0) break;
    const deskId = freeDeskIds.shift();
    const slug = c.kw.toLowerCase().replace(/[^a-z0-9]+/g, "").slice(0, 8) || Date.now().toString(36);
    const id = `${c.harness}-auto-${slug}-${deskId}`;
    agentStates[id] = {
      id,
      name: c.name,
      harness: c.harness,
      isDefault: false,
      deskId,
      scarf: SCARFS[deskId % SCARFS.length],
      screenTheme: THEMES[c.harness] || "blue",
      matchMode: "cwd",
      matchKeyword: c.kw,
      state: "sleeping",
      bubble: "",
      lastActiveMs: 0,
      nextBreakSwitchMs: 0,
      tokensToday: 0,
      source: "idle",
    };
    added++;
  }

  if (added > 0) {
    saveConfigToDisk();
    console.log(`[Bridge] Auto-populated ${added} active agent(s) from today's usage (max desks: ${deskCount}).`);
  }
}

function tick() {
  pollAntigravity();
  pollCodex();
  pollClaude();
  pollDeepSeekHarness();
  updateIdleTransitions();
  broadcastState();
  bridgeInitialized = true;
}

server.listen(PORT, "127.0.0.1", () => {
  console.log(`[Agent Office Bridge] Running at http://127.0.0.1:${PORT} (Office: http://127.0.0.1:${PORT}/office)`);
  autoPopulateTodayActiveAgents();
  tick();
  setInterval(tick, POLL_MS);
});
