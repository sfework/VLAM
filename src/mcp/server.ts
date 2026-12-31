import { Hono } from "hono";
import type { Context } from "hono";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createLogger } from "../infra/logger.js";
import { TOOL_DEFS } from "./tool-defs.js";

const log = createLogger("mcp");

/**
 * MCP Server（Streamable HTTP，无状态）。
 *
 * 挂在主服务 /mcp 路径上，与网关（/v1/*）、管理 API（/api/*）共用同一端口。
 * 无状态模式：每个 HTTP 请求新建一对 Server + Transport 处理完即弃
 * （SDK 要求 stateless transport 不可复用；本地单用户无需跨请求会话）。
 * enableJsonResponse=true：以普通 JSON 回应，不维持 SSE 长连接。
 *
 * 工具处理不直连存储：通过 InternalCaller 调 /internal/* 端点。
 * 主服务挂载时注入进程内 app.fetch（免回环 HTTP）；也可注入自定义实现（测试用）。
 */

/** 滚动窗口限流：key → 最近调用时间戳数组。 */
export class RollingLimiter {
  private readonly hits = new Map<string, number[]>();
  private readonly limit: number;
  private readonly windowMs: number;

  constructor(limit: number, windowMs: number) {
    this.limit = limit;
    this.windowMs = windowMs;
  }

  /** 记录一次并返回是否超限。 */
  take(key: string): { allowed: boolean; used: number } {
    const now = Date.now();
    const arr = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
    arr.push(now);
    this.hits.set(key, arr);
    if (this.hits.size > 512) {
      for (const [k, v] of this.hits) if (!v.length || now - v[v.length - 1]! > this.windowMs) this.hits.delete(k);
    }
    return { allowed: arr.length <= this.limit, used: arr.length };
  }
}

export interface InternalResp {
  ok: boolean;
  data?: unknown;
  error?: { code: string; message: string };
}

/** 内部端点调用器：由挂载方注入（进程内 fetch 或回环 HTTP）。 */
export type InternalCaller = (endpoint: string, params: Record<string, unknown>) => Promise<InternalResp>;

/** 检索族限流阈值：防止模型陷入"检索-无果-再检索"死循环烧钱。 */
export const SEARCH_FAMILY_LIMIT = 12;

/** 检索族工具（受限流约束）。 */
export const SEARCH_FAMILY = new Set(["search", "find", "grep", "glob"]);

function textContent(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

/** 项目归属请求头（与网关侧 resolveProject 用同一组键名）。 */
const PROJECT_HEADERS = ["x-project-path", "x-vlam-project"];

/** 从 MCP 请求头取项目路径：SDK 1.32+ 会把原始 HTTP 头放进 extra.requestInfo.headers。 */
function headerProjectPath(extra: { requestInfo?: { headers?: Record<string, unknown> } }): string {
  const headers = extra.requestInfo?.headers;
  if (!headers) return "";
  for (const key of PROJECT_HEADERS) {
    const v = headers[key] ?? headers[key.toLowerCase()];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return "";
}

/** 构建一个 MCP Server 实例（无状态：每请求一个）。 */
export function buildMcpServer(call: InternalCaller, limiter: RollingLimiter, version = "0.1.0"): Server {
  const server = new Server({ name: "vlam", version }, { capabilities: { tools: {} } });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOL_DEFS.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.schema,
      annotations: { title: t.title },
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    const name = req.params.name;
    const args = (req.params.arguments ?? {}) as Record<string, unknown>;
    // 请求头兜底：显式参数优先（模型传的路径更能代表当前意图）。
    // 单项目客户端配一次 header 即可，不必指望模型每轮都记得带上 project_path。
    if (typeof args["project_path"] !== "string" || !String(args["project_path"]).trim()) {
      const fromHeader = headerProjectPath(extra ?? {});
      if (fromHeader) args["project_path"] = fromHeader;
    }
    const start = Date.now();
    const fail = (msg: string, fields?: Record<string, unknown>) =>
      log.error({ tool: name, projectPath: args["project_path"] ?? null, args, ms: Date.now() - start, ...fields }, msg);

    const def = TOOL_DEFS.find((t) => t.name === name);
    if (!def) {
      fail("MCP 未知工具");
      return { ...textContent(`未知工具: ${name}`), isError: true };
    }

    if (SEARCH_FAMILY.has(name)) {
      const key = String(args["project_path"] ?? "_");
      const { allowed, used } = limiter.take(key);
      if (!allowed) {
        return textContent(
          `已达本轮检索上限（${SEARCH_FAMILY_LIMIT} 次，当前第 ${used} 次）。该信息可能未被记录，请基于已有信息作答，不要继续检索。`,
        );
      }
    }

    let resp: InternalResp;
    try {
      resp = await call(`/internal/tools/${name}`, args);
    } catch (err) {
      fail("MCP 调用内部 API 失败", { err: String(err) });
      return { ...textContent(`调用内部 API 失败：${String(err)}`), isError: true };
    }

    if (!resp.ok) {
      fail("MCP 工具返回错误", { message: resp.error?.message ?? "unknown" });
      return { ...textContent(`错误：${resp.error?.message ?? "unknown"}`), isError: true };
    }
    return textContent(formatData(resp.data));
  });

  return server;
}

function formatData(data: unknown): string {
  if (data == null) return "（无结果）";
  if (typeof data === "string") return data;
  return JSON.stringify(data, null, 2);
}

/**
 * 创建 /mcp 路由（Streamable HTTP，无状态）。
 * @param caller 内部端点调用器（主服务传进程内 fetch 适配器）
 * @param windowMs 检索限流滚动窗口（默认 30s，环境变量 MCP_SEARCH_WINDOW_MS 覆盖）
 */
export function createMcpRouter(caller: InternalCaller, windowMs?: number): Hono {
  const mcp = new Hono();
  // 整个 MCP 面共用一个限流器（跨请求生效，防检索死循环）；装配点注入，非模块级单例。
  const limiter = new RollingLimiter(
    SEARCH_FAMILY_LIMIT,
    windowMs ?? Number(process.env["MCP_SEARCH_WINDOW_MS"] || 30_000),
  );

  const handle = async (c: Context): Promise<Response> => {
    const server = buildMcpServer(caller, limiter);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined, // 无状态
      enableJsonResponse: true, // 纯 JSON 应答，不起 SSE 流
    });
    try {
      await server.connect(transport);
      return await transport.handleRequest(c.req.raw);
    } catch (err) {
      log.error({ err: String(err) }, "MCP 请求处理异常");
      return new Response(JSON.stringify({ error: String(err) }), {
        status: 500,
        headers: { "content-type": "application/json" },
      });
    } finally {
      setTimeout(() => void server.close().catch(() => undefined), 0);
    }
  };

  mcp.post("/", handle);
  mcp.get("/", handle);
  mcp.delete("/", handle);

  return mcp;
}
