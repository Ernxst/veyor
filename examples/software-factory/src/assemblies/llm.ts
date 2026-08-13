import { claude } from "@veyorhq/anthropic/claude";
import { assemble } from "@veyorhq/core";
import { acceptance, deterministic, preset, prompt, question, review } from "@veyorhq/core/actors";
import { codex } from "@veyorhq/openai/codex";
import * as actors from "../actors.ts";
import { DeliveryBlueprint } from "../blueprint.ts";
import * as policy from "./policy.ts";

const implementerInstructions = `
Execute only the assigned backlog item, honouring its acceptance criteria and the recorded
user decisions. Preserve unrelated work, compatibility, and recoverability. If the item is
ambiguous in a way only the user can resolve, report blocked with the question; if it
conflicts with the plan, report a contradiction. Do not expand scope or certify completion.
`;

// Discovery-heavy workers get a fresh agent per invocation, so the working
// directory is the only thing that persists — this instruction turns it into
// a durable scratchpad instead of re-deriving the repository every call.
const workspaceNotes = `
Before exploring, read \`.veyor/notes.md\` in the working directory if it exists. After
finishing, record non-obvious learnings there — one line each, corrections and confirmed
approaches alike. Revise or delete notes that turned out wrong. Keep the file out of
deliverable commits.
`;

// Claude workers bypass permissions (dontAsk auto-denies whatever would
// prompt, silently stripping workers of edits and commands); effort is the
// only per-role knob.
// Codex tiers escalate by model and effort; the implementer ladder runs
// spark xhigh -> luna max -> sol xhigh while the factory earns its keep.
const fable5Xhigh = preset(claude, {
  model: "claude-fable-5",
  effort: "xhigh",
  permissionMode: "bypassPermissions",
});
const sonnet5High = preset(claude, {
  model: "claude-sonnet-5",
  effort: "high",
  permissionMode: "bypassPermissions",
});
const opus5Xhigh = preset(claude, {
  model: "claude-opus-5",
  effort: "xhigh",
  permissionMode: "bypassPermissions",
});
const sparkXhigh = preset(codex, { model: "gpt-5.3-codex-spark", effort: "xhigh" });
const lunaMax = preset(codex, { model: "gpt-5.6-luna", effort: "max" });
const terraHigh = preset(codex, { model: "gpt-5.6-terra", effort: "high" });
const solXhigh = preset(codex, { model: "gpt-5.6-sol", effort: "xhigh" });
const solHigh = preset(codex, { model: "gpt-5.6-sol", effort: "high" });

/** Every worker below the authority boundary, shared with the headless assembly. */
export const workers = [
  // Planning owns the model of the work: a backlog of items with acceptance
  // criteria and dependencies. On a replan it receives the current backlog
  // and the accumulated decisions as evidence.
  fable5Xhigh(actors.Planner, {
    instructions: `
Investigate the task and repository evidence, then decompose the work into a backlog of
independent items with explicit acceptance criteria, dependencies, complexity, and risk.
Do not emit an item smaller than its ceremony: batch related trivial changes into one item.
On a replan, preserve the intent of integrated items and revise only what the evidence
invalidates. Do not implement, review, or claim completion.

Record durable, non-obvious repository facts — build and test commands, layout, conventions,
constraints — in \`brief\`. Return the full revised brief; drop facts that evidence
invalidated. On a replan, trust the brief and the backlog as your starting map instead of
re-deriving the repository from scratch.
${workspaceNotes}`,
  }),

  // Scheduling, integration, and the free floors of planning, verification,
  // and acceptance are deterministic policy, not judgment.
  policy.PlanAdopter,
  policy.Selector,
  policy.Integrator,
  policy.GateVerifier,
  policy.AutoAcceptance,

  // Execution: harder items and repeated failure escalate to more capable workers.
  sparkXhigh(actors.TrivialImplementer, {
    instructions: `${implementerInstructions}${workspaceNotes}`,
  }),
  lunaMax(actors.Implementer, { instructions: `${implementerInstructions}${workspaceNotes}` }),
  solXhigh(actors.SeniorImplementer, {
    instructions: `${implementerInstructions}${workspaceNotes}`,
  }),

  // Independent evaluation — the reviewer scales with the stakes. Trivial
  // low-risk items get the deterministic quality gate (a real delivery
  // factory shells out to the repository's own checks here); standard items
  // a light model; high-risk items an adversarial cross-vendor review.
  deterministic(actors.GateReviewer, ({ input }) => ({
    outcome: "approved" as const,
    notes: `Quality gate passed for "${input.item.id}".`,
  })),
  sonnet5High(actors.Reviewer, {
    instructions: `
Review the delivered item against its acceptance criteria and engineering quality bar.
Find concrete defects using observable artifacts rather than the implementer's conclusions.
If the item as specified conflicts with the plan, report a contradiction instead of findings.
Do not modify the work or decide whether the overall task is complete.
`,
  }),
  opus5Xhigh(actors.AdversarialReviewer, {
    instructions: `
Independently challenge this high-risk item. Generate the smallest set of rival failure
explanations that could materially change acceptance, then seek observable evidence capable
of falsifying the implementation's claims. Report concrete findings only.
`,
  }),

  // Accepted correction
  terraHigh(actors.Refiner, {
    instructions: `
Apply only the accepted findings while preserving unaffected decisions and work.
If evidence shows a finding invalidates the item's approach rather than requiring a local
correction, report a contradiction instead of patching around it. If a finding cannot be
resolved without a user-owned decision, report blocked with the question.
${workspaceNotes}`,
  }),

  // Verification certifies the whole delivery, once, against the plan.
  solHigh(actors.Verifier, {
    instructions: `
Audit the completed backlog against the original task. Determine whether every item's
acceptance criteria have claim-matched evidence and the delivery is coherent as a whole.
Reject absent, contradictory, stale, or proxy evidence with the specific gaps as evidence.
Do not repair missing work.
`,
  }),

  // Model repair and recovery
  opus5Xhigh(actors.Triage, {
    instructions: `
Diagnose why progress stopped and classify the repair: respecify the failing item
(fix-item, with a revised objective), split it into smaller fragments, defer it so the
rest of the backlog ships, replan because the model itself is invalid, or escalate a
user-owned decision. Identify the earliest invalid assumption.
When the budget is exhausted (spend >= spendBudget), prefer defer — ship the remainder —
or escalate for more funding; never fix or split your way around a budget limit.
Do not implement a fix or defend the current approach.
`,
  }),
] as const;

// Attended assembly: a terminal human holds the authority boundaries.
export default assemble(
  DeliveryBlueprint,
  ...workers,
  prompt(actors.AskUserQuestion, { format: question }),
  prompt(actors.UserReview, { format: review }),
  prompt(actors.Acceptance, { format: acceptance })
);
