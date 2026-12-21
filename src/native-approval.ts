import { opaque } from "./hosted-store.js";
import type { Plan } from "./journal.js";
import type { ToolInteraction } from "./protocol.js";
import type { HostedWriteJournal } from "./hosted-writes.js";
import { PluginError } from "./errors.js";
import { writePreview } from "./write-preview.js";

export class PromptRequired extends Error {
  constructor(
    readonly preview: string,
    readonly ticket: string,
  ) {
    super("Confirm this plan in the client.");
  }
}
/** Approval can arrive only through the negotiated client's response, never tool arguments. */
export class NativeApproval {
  private pending = new Map<
    string,
    { principal: string; account: unknown; hash: string; expires: number; ticket?: string }
  >();
  constructor(private journal: HostedWriteJournal) {}
  isPending(id: string): boolean {
    const pending = this.pending.get(id);
    if (pending && pending.expires <= Date.now()) this.pending.delete(id);
    return this.pending.has(id);
  }
  async confirm(
    review: () => Plan,
    confirm:
      | NonNullable<ToolInteraction["confirmWrite"]>
      | NonNullable<ToolInteraction["resumeWrite"]>,
    signal: AbortSignal,
    browserUrl: string,
  ): Promise<Plan> {
    const plan = review();
    const round = typeof confirm === "function" ? undefined : confirm;
    // A resumed request must match an outstanding interaction before we
    // consider even an already-approved plan. A replay has no authority.
    if (round && (round.state !== undefined || round.decision !== undefined)) {
      const entry = this.pending.get(plan.id);
      if (
        !entry?.ticket ||
        entry.ticket !== round.state ||
        entry.expires <= Date.now() ||
        entry.hash !== plan.hash ||
        entry.principal !== plan.principal ||
        !round.decision ||
        signal.aborted
      )
        throw new PluginError(
          "confirmation_invalid",
          "That confirmation expired or belongs to a different plan. Inspect the current operation before continuing.",
        );
      this.pending.delete(plan.id);
      return this.decide(review(), round.decision);
    }
    for (const [id, prompt] of this.pending) {
      if (!this.isPending(id) || !prompt.ticket || prompt.account !== plan.args.account_id)
        continue;
      // A client may lose its reply, then cancel from the browser or another
      // tool request. A cancelled plan must not occupy a prompt slot.
      try {
        if (this.journal.get(id, prompt.principal).state === "cancelled") this.pending.delete(id);
      } catch (error) {
        if (error instanceof PluginError && error.code === "plan_not_found")
          this.pending.delete(id);
        else throw error;
      }
    }
    if (this.isPending(plan.id))
      throw new PluginError("approval_pending", "This exact plan already has a confirmation open.");
    if (plan.state === "approved") return plan;
    if (plan.state !== "planned")
      throw new PluginError("invalid_state", "Inspect this plan before another execution request.");
    if (
      this.pending.size >= 200 ||
      [...this.pending.values()].some((p) => p.principal === plan.principal) ||
      [...this.pending.values()].filter((p) => p.account === plan.args.account_id).length >= 2
    )
      throw new PluginError(
        "approval_pending",
        "Finish the open confirmation before requesting another for this connection or account.",
      );
    const preview = writePreview(plan);
    // Never shorten a review: a client dialog must show the entire proposed effect.
    if (Buffer.byteLength(preview) > 12_000)
      throw new PluginError("approval_required", "Use the complete browser review: " + browserUrl);
    const expires = Math.min(plan.expires_at, Date.now() + 5 * 60000);
    const entry = {
      principal: plan.principal,
      account: plan.args.account_id,
      hash: plan.hash,
      expires,
    };
    if (typeof confirm !== "function") {
      const ticket = opaque();
      this.pending.set(plan.id, { ...entry, ticket });
      throw new PromptRequired(preview, ticket);
    }
    this.pending.set(plan.id, entry);
    try {
      let decision: "accept" | "decline" | "cancel";
      try {
        decision = await confirm(preview, Math.min(5 * 60_000, plan.expires_at - Date.now()));
      } catch {
        throw new PluginError(
          "confirmation_unavailable",
          "No change was approved. Retry confirmation or use " + browserUrl,
        );
      }
      if (signal.aborted)
        throw new PluginError(
          "confirmation_cancelled",
          "The request ended. No change was approved.",
        );
      // Re-read the grant, permissions, contract, state, hash and expiry after human interaction.
      if (this.pending.get(plan.id) !== entry || entry.expires <= Date.now())
        throw new PluginError(
          "confirmation_cancelled",
          "Confirmation expired. No change was approved.",
        );
      return this.decide(review(), decision);
    } finally {
      if (this.pending.get(plan.id) === entry) this.pending.delete(plan.id);
    }
  }
  private decide(current: Plan, decision: "accept" | "decline" | "cancel") {
    const plan = current;
    if (decision !== "accept" && ["planned", "approved"].includes(current.state))
      return this.journal.transition(
        plan.id,
        plan.principal,
        ["planned", "approved"],
        "cancelled",
        {
          outcome: "Declined in the client confirmation. No provider mutation was sent.",
        },
      );
    if (current.state !== "planned")
      throw new PluginError(
        "invalid_state",
        "This plan changed while confirmation was open. Inspect it before proceeding.",
      );
    return this.journal.approve(plan.id, plan.principal, plan.hash);
  }
}
