import { SERVICE_VERSION } from "./version.js";
import type { Request, Response } from "express";
import { readFile } from "node:fs/promises";
import { ZodError } from "zod";
import {
  createMcpHandler,
  isLegacyRequest,
  McpServer,
  inputRequired,
  inputResponse,
  type Tool,
} from "@modelcontextprotocol/server";
import { toNodeHandler, toWebRequest } from "@modelcontextprotocol/node";
import { SkillsExtension, memorySkillFiles } from "@modelcontextprotocol/server/ext/skills";
import { TasksExtension, declaresTasksExtension } from "@modelcontextprotocol/server/ext/tasks";
import { toolsFor, INSTRUCTIONS, type createProtocol } from "./protocol.js";
import { documentation, DOCUMENTATION_STATUS } from "./documentation.js";
import { PluginError } from "./errors.js";
import { PromptRequired } from "./native-approval.js";
import type { HostedStore } from "./hosted-store.js";
import type { HostedWriteJournal } from "./hosted-writes.js";
import { DeploymentTasks } from "./hosted-tasks.js";
import type { Plan } from "./journal.js";

const privateHint = { cacheScope: "private" as const, ttlMs: 30000 };
async function loadSkills() {
  const source = await readFile(new URL("../skills/infomaniak/SKILL.md", import.meta.url), "utf8");
  return SkillsExtension.load(memorySkillFiles({ "infomaniak/SKILL.md": source }), {
    prefix: "infomaniak-mcp",
    cacheHint: privateHint,
    strict: true,
  });
}
let skills: ReturnType<typeof loadSkills> | undefined;

/** The SDK classifies the request, including the per-request version envelope.
 * Existing sessions and 2025 clients keep their bidirectional legacy transport. */
export async function handleModern(
  req: Request,
  res: Response,
  options: Parameters<typeof createProtocol>,
  id: string,
  store: HostedStore,
  journal: HostedWriteJournal | undefined,
): Promise<boolean> {
  if (await isLegacyRequest(await toWebRequest(req, req.body), req.body)) return false;
  if (req.headers["mcp-session-id"] !== undefined) {
    res.status(400).json({ error: "unexpected_session" });
    return true;
  }
  const [dispatch, advanced = false, discovery = false, docs = documentation, , reserve, outcome] =
    options;
  const tools = toolsFor(advanced, discovery);
  const catalog = await (skills ??= loadSkills());
  const taskStore = new DeploymentTasks(store, id, journal, async (plan_id) => {
    const release = reserve?.();
    try {
      const r = await dispatch(
        "infomaniak_operation",
        { plan_id, refresh: true },
        AbortSignal.timeout(10000),
        { headers: req.headers, oauthToken: req.auth?.token ?? "" },
      );
      return r.plan as Plan;
    } finally {
      release?.();
    }
  });
  const tasks = new TasksExtension(taskStore, { principal: () => id });
  const handler = createMcpHandler(
    () => {
      const mcp = new McpServer(
        { name: "infomaniak-ai", version: SERVICE_VERSION },
        {
          instructions: INSTRUCTIONS,
          capabilities: { tools: {} },
          extensions: [catalog, ...(advanced ? [tasks] : [])],
          cacheHints: { "server/discover": privateHint, "tools/list": privateHint },
          requestState: {
            verify: (state) => {
              if (!/^[A-Za-z0-9_-]{43}$/.test(state)) throw new Error("Invalid confirmation.");
              return state;
            },
          },
        },
      );
      const server = mcp.server;
      server.setRequestHandler("tools/list", () => ({ tools: tools as Tool[] }));
      server.setRequestHandler("tools/call", async (request, ctx) => {
        const { name, arguments: args = {} } = request.params;
        const signal = ctx.mcpReq.signal;
        let release: (() => void) | undefined;
        let failed: boolean | undefined = true;
        try {
          release = reserve?.();
          if (signal.aborted) throw new PluginError("request_cancelled", "This request ended.");
          if (!tools.some((t) => t.name === name))
            throw new PluginError(
              "operation_denied",
              "This tool is unavailable for this connection.",
            );
          const form = server.getClientCapabilities()?.elicitation?.form !== undefined;
          const state = ctx.mcpReq.requestState();
          const responses = ctx.mcpReq.inputResponses;
          const answer = inputResponse(responses, "confirm");
          if (
            (state !== undefined ||
              responses !== undefined ||
              ctx.mcpReq.droppedInputResponseKeys?.length) &&
            (!form ||
              name !== "infomaniak_execute" ||
              typeof state !== "string" ||
              answer.kind !== "elicit" ||
              Object.keys(responses ?? {}).length !== 1 ||
              ctx.mcpReq.droppedInputResponseKeys?.length)
          ) {
            throw new PluginError(
              "confirmation_invalid",
              "Supply only the response to the open client confirmation.",
            );
          }
          const data =
            (await docs.dispatch(name, args, signal)) ??
            (await dispatch(name, args, signal, {
              headers: req.headers,
              oauthToken: req.auth?.token ?? "",
              ...(form
                ? {
                    resumeWrite: {
                      state,
                      decision: answer.kind === "elicit" ? answer.action : undefined,
                    },
                  }
                : {}),
            }));
          if (name === "infomaniak_status") data.documentation = DOCUMENTATION_STATUS;
          failed = false;
          const plan = data.plan as Plan | undefined;
          if (
            name === "infomaniak_execute" &&
            plan?.operation.startsWith("deployment.") &&
            ["pending", "unknown"].includes(plan.state) &&
            declaresTasksExtension(ctx)
          ) {
            try {
              return await tasks.create(ctx, { context: { plan: plan.id } });
            } catch {
              // Execution has already returned a durable plan. A missing progress
              // task must never suggest that the user should resubmit the write.
              data.next_step =
                "Deployment progress is unavailable. Use infomaniak_operation with this plan ID and refresh=true. Do not retry the release.";
            }
          }
          return server.projectCallToolResult(
            { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data },
            undefined,
          );
        } catch (error) {
          if (error instanceof PromptRequired) {
            failed = undefined;
            return inputRequired({
              requestState: error.ticket,
              inputRequests: {
                confirm: inputRequired.elicit({
                  mode: "form",
                  message: error.preview,
                  requestedSchema: { type: "object", properties: {} },
                }),
              },
            });
          }
          const code =
            error instanceof PluginError
              ? error.code
              : error instanceof ZodError
                ? "invalid_input"
                : "internal_error";
          const message =
            error instanceof PluginError
              ? error.message
              : error instanceof ZodError
                ? "Arguments do not match this operation's schema."
                : "The plugin could not complete the operation.";
          return {
            isError: true,
            content: [
              { type: "text" as const, text: JSON.stringify({ error: true, code, message }) },
            ],
          };
        } finally {
          release?.();
          if (failed !== undefined && tools.some((t) => t.name === name))
            outcome?.(name, failed, req.headers);
        }
      });
      return mcp;
    },
    { legacy: "reject", responseMode: "auto", maxRequestBodySize: 16384 },
  );
  try {
    await toNodeHandler(handler)(req, res, req.body);
  } finally {
    await handler.close();
  }
  return true;
}
