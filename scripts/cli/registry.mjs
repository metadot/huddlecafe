// Every command the CLI has, in the order --help and docs/CLI.md list them.
import { loginLink, logs, status } from "./commands.mjs";
import { backup } from "./backup.mjs";
import { install } from "./install.mjs";
import { restore } from "./restore.mjs";
import { update } from "./update.mjs";

export const COMMANDS = [install, update, status, logs, backup, restore, loginLink];
