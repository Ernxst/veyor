import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";
import { validate } from "../lib/schema/validate.ts";
import type { Actor } from "../modules/actor.ts";

export interface PromptOptions<Input, Output> {
  format: PromptFormat<Input, Output>;
}

/** How to render a question to a terminal and parse the typed reply back into the actor's output contract. */
export interface PromptFormat<Input, Output> {
  render: (q: Input) => string;
  parse: (raw: string, q: Input) => Output; // maps raw input -> one of q.options, or throws
}

/**
 * A worker constructor that asks a human at the terminal, using `format` to
 * render the question and parse the reply.
 *
 * @example
 * ```ts
 * const ask = prompt(AskUserQuestion, { format: question });
 * ```
 */
export function prompt<A extends Actor.Any>(
  actor: A,
  { format }: PromptOptions<Actor.InputOf<A>, Actor.OutputOf<A>>
): Actor.ImplementationOf<A> {
  return Object.freeze({
    ...actor,
    interactive: true,
    run(task) {
      const rl = createInterface({ input: stdin, output: stdout });
      return rl
        .question(format.render(task.input), { signal: task.signal })
        .then((raw) => format.parse(raw, task.input))
        .then((output) =>
          validate(actor.contract.Output, output, { label: "prompt output", subject: actor.name })
        )
        .finally(() => rl.close());
    },
  });
}

/** Renders an open or multiple-choice question; accepts a listed option by number or case-insensitive text. */
export const question: PromptFormat<
  {
    question: string;
    options?: string[] | readonly string[] | undefined;
  },
  { outcome: "answered"; answer: string }
> = {
  render: (q) =>
    q.options !== undefined
      ? `${q.question}\n${q.options.map((o, i) => `  ${i + 1}) ${o}`).join("\n")}\n> `
      : `${q.question}\n> `,
  parse: (raw, q) => ({
    outcome: "answered",
    answer: parseQuestionAnswer(raw, q.options),
  }),
};

function parseQuestionAnswer(
  raw: string,
  options: string[] | readonly string[] | undefined
): string {
  if (options === undefined) return raw.trim();

  const input = raw.trim();
  const numericAnswer = options[Number(input) - 1];
  if (numericAnswer !== undefined) return numericAnswer;

  const textAnswer = options.find((option) => option.toLowerCase() === input.toLowerCase());
  if (textAnswer !== undefined) return textAnswer;

  throw new Error(`Enter a number or option from this list: ${options.join(", ")}.`);
}

/** Asks for an "accept"/"reject" verdict on a summary, with optional trailing notes. */
export const acceptance: PromptFormat<
  { summary: string },
  { outcome: "accepted" | "rejected"; notes?: string }
> = {
  render: (q) => `${q.summary}\n\naccept or reject?\n> `,
  parse: (raw) => {
    const [verdictRaw, ...rest] = raw.trim().split(/\s+/);
    const verdict = verdictRaw?.toLowerCase();
    if (verdict !== "accept" && verdict !== "reject") {
      throw new Error('Enter "accept" or "reject".');
    }

    const notes = rest.join(" ").trim();
    return {
      outcome: verdict === "accept" ? "accepted" : "rejected",
      ...(notes.length > 0 ? { notes } : {}),
    };
  },
};

/** Asks to "continue"/"abandon" a summary (with an optional diff shown), with optional trailing notes. */
export const review: PromptFormat<
  { summary: string; diff?: string },
  { outcome: "continue" | "abandon"; notes?: string }
> = {
  render: (q) =>
    `${q.summary}${q.diff !== undefined ? `\n\n${q.diff}` : ""}\n\ncontinue or abandon?\n> `,
  parse: (raw) => {
    const [outcomeRaw, ...rest] = raw.trim().split(/\s+/);
    const outcome = outcomeRaw?.toLowerCase();
    if (outcome !== "continue" && outcome !== "abandon") {
      throw new Error('Enter "continue" or "abandon".');
    }

    const notes = rest.join(" ").trim();
    return { outcome, ...(notes.length > 0 ? { notes } : {}) };
  },
};
