// Questions on the terminal (the shim passes -i with /dev/tty only to a plan
// phase). Every question names the flag that answers it: without a terminal it
// refuses with HC_NO_TTY naming that flag, and in an execute phase any
// question is a bug (HC_PROMPT_IN_EXECUTE). Prompts go to stderr.
import readline from "node:readline";
import { CliError } from "./codes.mjs";

/** Read one line, or (hidden) one line with no echo, from a TTY stream. */
function readFrom(input, output, question, { hidden = false } = {}) {
  return new Promise((resolve, reject) => {
    if (!hidden) {
      const rl = readline.createInterface({ input, output, terminal: true });
      rl.question(question, (answer) => { rl.close(); resolve(answer); });
      rl.on("SIGINT", () => { rl.close(); reject(new CliError("HC_USAGE", "stopped with Ctrl-C.")); });
      return;
    }
    output.write(question);
    let value = "";
    input.setRawMode?.(true);
    input.resume();
    const done = (error) => {
      input.setRawMode?.(false);
      input.pause();
      input.removeListener("data", onData);
      output.write("\n");
      if (error) reject(error); else resolve(value);
    };
    const onData = (chunk) => {
      for (const char of String(chunk)) {
        if (char === "\r" || char === "\n") return done();
        if (char === "\u0003") return done(new CliError("HC_USAGE", "stopped with Ctrl-C."));
        if (char === "\u007f" || char === "\b") value = value.slice(0, -1);
        else if (char >= " ") value += char;
      }
    };
    input.on("data", onData);
  });
}

/**
 * A prompter for one phase. `read(question, { hidden })` is injectable for
 * tests; by default it reads stdin when stdin is a terminal.
 */
export function createPrompter({ phase, isTTY = Boolean(process.stdin.isTTY), input = process.stdin, output = process.stderr, read } = {}) {
  const reader = read ?? ((question, options) => readFrom(input, output, question, options));
  const guard = (question, flag) => {
    if (phase === "execute") throw new CliError("HC_PROMPT_IN_EXECUTE", `the execute phase reached a question (${question}).`);
    if (!isTTY) throw new CliError("HC_NO_TTY", `${question} needs a terminal; pass ${flag} instead.`);
  };
  return {
    isTTY,
    /** A free answer; an empty one takes `fallback` when there is one, else asks again. */
    async text(question, { flag, fallback = null, check = (value) => value } = {}) {
      guard(question, flag);
      for (;;) {
        const raw = String(await reader(`${question}${fallback ? ` [${fallback}]` : ""}: `)).trim();
        const value = raw || fallback;
        if (!value) continue;
        try {
          return check(value);
        } catch (error) {
          if (!(error instanceof CliError) || error.code !== "HC_USAGE") throw error;
          output.write(`  ${error.message.replace(/^--[a-z-]+ /, "That ")}\n`);
        }
      }
    },
    /** A secret: read with no echo, confirmed as "ending …1234", never printed. */
    async secret(question, { flag }) {
      guard(question, flag);
      for (;;) {
        const value = String(await reader(`${question} (hidden): `, { hidden: true })).trim();
        if (!value) continue;
        output.write(`  Got it: ${value.length > 8 ? `ending …${value.slice(-4)}` : "a short value"}.\n`);
        return value;
      }
    },
    /** One of `choices` (the first letter answers), `fallback` on an empty line. */
    async choose(question, choices, { flag, fallback = choices[0] } = {}) {
      guard(question, flag);
      for (;;) {
        const raw = String(await reader(`${question} (${choices.join("/")}) [${fallback}]: `)).trim().toLowerCase();
        if (!raw) return fallback;
        const match = choices.find((choice) => choice === raw || choice[0] === raw);
        if (match) return match;
      }
    },
    /** Yes or no; `--yes` answers yes without asking. */
    async confirm(question, { yes = false, flag = "--yes" } = {}) {
      if (yes) return true;
      return (await this.choose(question, ["yes", "no"], { flag })) === "yes";
    },
  };
}
