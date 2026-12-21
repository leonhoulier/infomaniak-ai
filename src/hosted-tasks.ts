import type {
  CreateTaskParams,
  DetailedTask,
  Task,
  TaskAccess,
  TaskStore,
} from "@modelcontextprotocol/server/ext/tasks";
import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import type { HostedStore } from "./hosted-store.js";
import type { HostedWriteJournal } from "./hosted-writes.js";
import type { Grant } from "./hosted-oauth.js";
import { DEPLOY_SCOPE } from "./hosted-resources.js";
import type { Plan } from "./journal.js";

const ttlMs = 86400000;
interface RunnerJob {
  state: "queued" | "sent" | "finished";
  job: { plan: string; runner: string; app: string; expires: number };
  grant: string;
  owner: string;
  result?: { state: string };
}
/** A task follows one already-approved deployment. The existing journal remains
 * authoritative, including across gateway restarts and ambiguous runner results. */
export class DeploymentTasks implements TaskStore {
  constructor(
    private store: HostedStore,
    private grantId: string,
    private journal: HostedWriteJournal | undefined,
    private reconcile: (id: string) => Promise<Plan>,
  ) {}
  private owned(id: string, access?: TaskAccess) {
    if (access?.principal !== this.grantId || id.length > 64) return;
    const grant = this.store.get<Grant>("grant", this.grantId);
    const plan = this.store.get<Plan>("write-plan", id);
    const job = this.store.get<RunnerJob>("runner-job", id);
    if (
      !grant?.activated ||
      !grant.scopes?.includes(DEPLOY_SCOPE) ||
      !plan ||
      !job ||
      !plan.operation.startsWith("deployment.") ||
      plan.principal !== this.grantId ||
      plan.args.account_id !== grant.account ||
      job.grant !== this.grantId ||
      job.owner !== grant.owner ||
      job.job.plan !== plan.id ||
      job.job.runner !== plan.args.runner_id ||
      job.job.app !== plan.args.app ||
      !grant.resources?.deployments?.some(
        (d) => d.runner === job.job.runner && d.app === job.job.app,
      )
    )
      return;
    return { plan, job };
  }
  async create(params: CreateTaskParams): Promise<Task> {
    const id = String(params.context?.plan ?? "");
    const state = this.owned(id, params);
    if (!state)
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Deployment task unavailable.");
    const created = this.store.now();
    this.store.put("deployment-task", id, { created }, created + ttlMs);
    return this.snapshot(state.plan, state.job, created);
  }
  private snapshot(plan: Plan, job: RunnerJob, created: number): DetailedTask {
    const base = {
      taskId: plan.id,
      createdAt: new Date(created).toISOString(),
      lastUpdatedAt: new Date(Math.max(created, plan.updated_at)).toISOString(),
      ttlMs,
      pollIntervalMs: 5000,
    };
    switch (plan.state) {
      case "verified": {
        const result = { plan_id: plan.id, state: plan.state, operation: plan.operation };
        return {
          ...base,
          status: "completed",
          statusMessage: "This deployment and its health check were verified.",
          result: {
            content: [{ type: "text", text: JSON.stringify(result) }],
            structuredContent: result,
          },
        };
      }
      case "cancelled":
        return { ...base, status: "cancelled", statusMessage: "Cancelled before runner delivery." };
      case "failed":
      case "stale":
        return {
          ...base,
          status: "failed",
          error: {
            code: -32603,
            message:
              "The deployment did not verify. Inspect the operation before preparing another change.",
          },
        };
      default:
        return {
          ...base,
          status: "working",
          statusMessage:
            job.state === "queued"
              ? "Waiting for the paired runner."
              : job.state === "sent"
                ? "The runner has the job. A sent job cannot be recalled."
                : "Waiting for a signed result and matching health report. Do not retry the deployment.",
        };
    }
  }
  async get(id: string, access?: TaskAccess): Promise<DetailedTask | undefined> {
    const state = this.owned(id, access),
      task = this.store.get<{ created: number }>("deployment-task", id);
    if (!state || !task) return;
    const { plan, job } = state;
    if (["pending", "unknown"].includes(plan.state)) {
      if (job.state === "queued" && job.job.expires <= this.store.now()) {
        this.journal?.transition(id, this.grantId, ["pending", "unknown"], "stale", {
          outcome: "The job expired before runner delivery.",
        });
      } else if (job.state === "finished" && job.result && job.result.state !== "unknown") {
        await this.reconcile(id);
      }
    }
    const current = this.owned(id, access);
    if (!current || !this.store.get("deployment-task", id)) return;
    return this.snapshot(current.plan, current.job, task.created);
  }
  async update(): Promise<boolean> {
    return false;
  }
  async cancel(id: string, access?: TaskAccess): Promise<boolean> {
    const state = this.owned(id, access);
    if (!state || !this.store.get("deployment-task", id) || !this.journal) return false;
    const { plan, job } = state;
    if (!["pending", "unknown"].includes(plan.state)) return true;
    if (job.state !== "queued")
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        "Already delivered to the runner. Inspect the task for its outcome.",
      );
    // No yield between checking delivery and the atomic journal transition.
    // The delivery loop also checks the owning plan before signing any job.
    this.journal.assertLease();
    this.journal.transition(id, this.grantId, ["pending", "unknown"], "cancelled", {
      outcome: "Cancelled before runner delivery.",
    });
    return true;
  }
}
