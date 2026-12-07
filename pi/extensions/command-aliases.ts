import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * Command aliases extension - provides alternate names for built-in commands.
 * Since built-in commands are handled at a different layer, we register
 * actual extension commands that perform the equivalent actions.
 */
export default function (pi: ExtensionAPI) {
  // /clear -> same as /new
  pi.registerCommand("clear", {
    description: "Start a new session (alias for /new)",
    handler: async (_args, ctx) => {
      const result = await ctx.newSession();
      if (result.cancelled) {
        ctx.ui.notify("Cancelled", "info");
      }
    },
  });

  // /exit -> same as /quit
  pi.registerCommand("exit", {
    description: "Exit pi (alias for /quit)",
    handler: async (_args, ctx) => {
      ctx.shutdown();
    },
  });

  // /q -> same as /quit
  pi.registerCommand("q", {
    description: "Exit pi (alias for /quit)",
    handler: async (_args, ctx) => {
      ctx.shutdown();
    },
  });

  // /rename -> same as /name
  pi.registerCommand("rename", {
    description: "Set session display name (alias for /name)",
    handler: async (args, ctx) => {
      const name = args.trim();

      // No argument: show the current name, mirroring /name's behavior.
      if (!name) {
        const current = pi.getSessionName();
        if (current) {
          ctx.ui.notify(`Session name: ${current}`, "info");
        } else {
          ctx.ui.notify("Usage: /rename <name>", "warning");
        }
        return;
      }

      pi.setSessionName(name);
      const applied = pi.getSessionName() ?? name;
      if (applied !== name) {
        ctx.ui.notify(
          `Session name was normalized from ${JSON.stringify(name)} to ${JSON.stringify(applied)}`,
          "warning",
        );
      } else {
        ctx.ui.notify(`Session name set: ${applied}`, "info");
      }
    },
  });
}
