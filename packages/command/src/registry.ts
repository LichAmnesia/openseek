import type { Command, CommandCategory } from "./types.ts";

export class CommandRegistry {
  private cmds = new Map<string, Command>();
  private aliases = new Map<string, string>();

  register(cmd: Command): void {
    for (const name of [cmd.name, ...(cmd.aliases ?? [])]) {
      if (this.has(name)) throw new Error(`command already registered: ${name}`);
    }
    this.cmds.set(cmd.name, cmd);
    for (const alias of cmd.aliases ?? []) this.aliases.set(alias, cmd.name);
  }

  /** Look a command up by name or alias. */
  get(name: string): Command | undefined {
    return this.cmds.get(this.aliases.get(name) ?? name);
  }

  has(name: string): boolean {
    return this.cmds.has(name) || this.aliases.has(name);
  }

  list(): Command[] {
    return Array.from(this.cmds.values());
  }

  byCategory(cat: CommandCategory): Command[] {
    return this.list().filter((c) => c.category === cat);
  }

  size(): number {
    return this.cmds.size;
  }

  names(): string[] {
    return Array.from(this.cmds.keys());
  }
}

export function createRegistry(initial: Command[] = []): CommandRegistry {
  const reg = new CommandRegistry();
  for (const cmd of initial) reg.register(cmd);
  return reg;
}
