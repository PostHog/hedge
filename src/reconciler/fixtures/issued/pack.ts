import type { Pack } from "../../../sdk/index.ts";

export const leakedKey = ["sk", "live", "q7Wm2Rt9".repeat(3)].join("_");

export default {
  sdk: 1,
  name: "issued",
  summary: "A served service that issues a key for each node.",
  register(hedge) {
    const extra = hedge.workflow({ id: "issued-extra", name: "Issued extra", sentence: "The hub serves one more service.", needs: ["devbox"], default: false });
    const installed = hedge.check({
      on: "hub",
      id: "issued-installed",
      say: "The issued service is not installed.",
      test: async (ctx) => (await ctx.secrets.read("installed")) === "yes",
      repair: {
        run: async (ctx) => {
          if (await ctx.secrets.read("broken")) throw new Error("the install failed");
          await ctx.secrets.write("installed", "yes");
        },
      },
    });
    const api = hedge.service({
      on: "hub",
      id: "issued-api",
      after: installed,
      serve: {
        port: 4600,
        health: "/health",
        credential: async (ctx, node) => {
          if (await ctx.secrets.read("refuse")) throw new Error("the service said no");
          if (await ctx.secrets.read("leak")) {
            ctx.print(`hedge: ${leakedKey}`);
            throw new Error(`the issue of ${leakedKey} failed`);
          }
          ctx.print(`Issuing a key for ${node}`);
          const count = Number((await ctx.secrets.read("count")) ?? "0") + 1;
          await ctx.secrets.write("count", String(count));
          return `key-${count}-for-${node}`;
        },
      },
    });
    const spare = hedge.service({ on: "hub", id: "issued-spare", when: extra, serve: { port: 4601, health: "/health", credential: async () => "spare" } });
    hedge.command("issued-admin", {
      on: "hub",
      summary: "Show what the hub holds",
      checkArgs: async (args) => (args.includes("typed-secret") ? "hedge issued-admin: that belongs on standard input." : undefined),
      prepareHubArgs: async (args) => (args[0] === "keyed" ? { args: [...args, "--key", "k1"], noteFailure: (code, stdout) => (stdout.includes("Hedge did not") ? undefined : `hedge issued-admin: exit ${code}; retry with --key k1`) } : { args }),
      run: async (args, ctx) => {
        if (args.includes("refused")) return ctx.print("Hedge did not admit it."), 1;
        ctx.print(`${(await ctx.secrets.read("installed")) ?? "not installed"} ${JSON.stringify(args)}`);
        return args.includes("fail") ? 3 : 0;
      },
    });
    hedge.command("issued-extra-admin", {
      on: "hub",
      when: extra,
      summary: "Show the extra service on the hub",
      run: async (args, ctx) => (ctx.print(`extra ${JSON.stringify(args)}`), 0),
    });
    hedge.command("issued", {
      summary: "Use the issued service",
      run: async ([mode], ctx) => {
        if (mode === "use" || mode === "spare") {
          const { url, credential } = await ctx.use(mode === "use" ? api : spare);
          return ctx.print(`${url} ${credential}`), 0;
        }
        if (mode === "break") return await ctx.secrets.write("broken", "yes"), 0;
        if (mode === "refuse" || mode === "leak") return await ctx.secrets.write(mode, "yes"), 0;
        return 2;
      },
    });
  },
} satisfies Pack;
