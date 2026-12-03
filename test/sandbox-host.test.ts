// The process-wide sandbox host (src/backends/sandbox-host.ts): several rail
// instances in one process — a parent and its in-process subagent children —
// share sandbox-runtime's module-global SandboxManager. The first part drives
// the host and SeatbeltBackend against a recording fake manager; the second
// runs real commands under sandbox-exec through two backends at once.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { spawn, execFileSync } from "node:child_process";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import type { SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { acquireSandboxLease, intersectDomainLists, mergedModuleConfig, resetSandboxHostForTests, sandboxHostSnapshot, type SandboxManagerApi } from "../src/backends/sandbox-host.ts";
import { SeatbeltBackend } from "../src/backends/seatbelt.ts";
import { scrubEnvironment } from "../src/policy.ts";
import { makeFixtureDir, testConfig } from "./helpers.ts";

interface FakeManager extends SandboxManagerApi {
  calls: string[];
  moduleConfig: SandboxRuntimeConfig | undefined;
  wrapped: Array<{ command: string; custom: unknown; module: SandboxRuntimeConfig | undefined }>;
}

function fakeManager(): FakeManager {
  const manager: FakeManager = {
    calls: [],
    moduleConfig: undefined,
    wrapped: [],
    async initialize(config) {
      manager.calls.push("initialize");
      manager.moduleConfig = config;
    },
    updateConfig(config) {
      manager.calls.push("updateConfig");
      manager.moduleConfig = config;
    },
    async reset() {
      manager.calls.push("reset");
      manager.moduleConfig = undefined;
    },
    async wrapWithSandboxArgv(command, _shell, custom) {
      manager.wrapped.push({ command, custom, module: manager.moduleConfig });
      return { argv: ["bash", "-c", command], env: process.env };
    },
  };
  return manager;
}

function runtime(writeRoot: string, allowedDomains?: string[], deniedDomains: string[] = []): SandboxRuntimeConfig {
  return {
    filesystem: { allowRead: [], denyRead: [], allowWrite: [writeRoot], denyWrite: [], disabled: false },
    network: allowedDomains ? { allowedDomains, deniedDomains, strictAllowlist: true } : { deniedDomains },
    credentials: { files: [], envVars: [] },
  } as unknown as SandboxRuntimeConfig;
}

afterEach(() => {
  assert.equal(sandboxHostSnapshot().leases, 0, "every test releases its leases");
  resetSandboxHostForTests();
});

describe("shared sandbox host: reference counting", () => {
  it("initializes once for the first lease and resets only when the last one is released", async () => {
    const manager = fakeManager();
    const load = async () => manager;
    const a = await acquireSandboxLease({ load, runtime: runtime("/a"), fixed: "f" });
    const b = await acquireSandboxLease({ load: async () => assert.fail("a live manager is reused, never reloaded"), runtime: runtime("/b"), fixed: "f" });
    assert.deepEqual(manager.calls.filter((call) => call !== "updateConfig"), ["initialize"]);
    await a.release();
    assert.equal(manager.calls.includes("reset"), false, "b still holds a lease");
    assert.equal(sandboxHostSnapshot().leases, 1);
    await b.release();
    assert.equal(manager.calls.at(-1), "reset");
    // Re-acquiring after a full release initializes the same manager again.
    const c = await acquireSandboxLease({ load, runtime: runtime("/c"), fixed: "g" });
    assert.equal(manager.calls.filter((call) => call === "initialize").length, 2);
    await c.release();
  });

  it("release is idempotent and a released lease refuses to wrap or update", async () => {
    const manager = fakeManager();
    const a = await acquireSandboxLease({ load: async () => manager, runtime: runtime("/a"), fixed: "f" });
    await a.release();
    await a.release();
    assert.equal(manager.calls.filter((call) => call === "reset").length, 1);
    await assert.rejects(a.wrap("true", "bash"), /not initialized/);
    assert.throws(() => a.update(runtime("/x")), /not initialized/);
  });

  it("refuses a lease whose fixed settings differ from the live manager's", async () => {
    const manager = fakeManager();
    const a = await acquireSandboxLease({ load: async () => manager, runtime: runtime("/a"), fixed: "network-on" });
    await assert.rejects(acquireSandboxLease({ load: async () => manager, runtime: runtime("/b"), fixed: "network-off" }), /different filesystem.enabled, network.enabled or seatbelt settings/);
    assert.equal(sandboxHostSnapshot().leases, 1);
    await a.release();
  });
});

describe("shared sandbox host: per-instance policy", () => {
  it("wraps every command with its own lease's config, whatever another lease applied last", async () => {
    const manager = fakeManager();
    const a = await acquireSandboxLease({ load: async () => manager, runtime: runtime("/a"), fixed: "f" });
    const b = await acquireSandboxLease({ load: async () => manager, runtime: runtime("/b"), fixed: "f" });
    b.update(runtime("/b2"));
    await a.wrap("echo a", "bash");
    await b.wrap("echo b", "bash");
    const [wa, wb] = manager.wrapped;
    assert.deepEqual((wa!.custom as SandboxRuntimeConfig).filesystem.allowWrite, ["/a"]);
    assert.deepEqual((wb!.custom as SandboxRuntimeConfig).filesystem.allowWrite, ["/b2"]);
    await a.release();
    await b.release();
  });

  it("one instance's shutdown leaves another enforcing its own policy", async () => {
    const manager = fakeManager();
    const parent = await acquireSandboxLease({ load: async () => manager, runtime: runtime("/parent"), fixed: "f" });
    const child = await acquireSandboxLease({ load: async () => manager, runtime: runtime("/child"), fixed: "f" });
    await child.release();
    await parent.wrap("echo still here", "bash");
    assert.deepEqual((manager.wrapped.at(-1)!.custom as SandboxRuntimeConfig).filesystem.allowWrite, ["/parent"]);
    assert.ok(manager.moduleConfig, "the manager was not reset under the parent");
    await parent.release();
  });

  it("keeps only the network every lease allows, and every lease's denials", async () => {
    const manager = fakeManager();
    const a = await acquireSandboxLease({ load: async () => manager, runtime: runtime("/a", ["github.com", "*.npmjs.org", "example.com"], ["evil.com"]), fixed: "f" });
    const b = await acquireSandboxLease({ load: async () => manager, runtime: runtime("/b", ["github.com", "registry.npmjs.org"], ["bad.org"]), fixed: "f" });
    const network = manager.moduleConfig!.network as { allowedDomains: string[]; deniedDomains: string[] };
    assert.deepEqual([...network.allowedDomains].sort(), ["github.com", "registry.npmjs.org"]);
    assert.deepEqual([...network.deniedDomains].sort(), ["bad.org", "evil.com"]);
    // b goes away: a's own lists come back.
    await b.release();
    const restored = manager.moduleConfig!.network as { allowedDomains: string[] };
    assert.deepEqual(restored.allowedDomains, ["github.com", "*.npmjs.org", "example.com"]);
    await a.release();
  });

  it("an update that the manager refuses leaves the lease's previous policy in place", async () => {
    const manager = fakeManager();
    const a = await acquireSandboxLease({ load: async () => manager, runtime: runtime("/a"), fixed: "f" });
    manager.updateConfig = () => {
      throw new Error("refused");
    };
    assert.throws(() => a.update(runtime("/z")), /refused/);
    await a.wrap("true", "bash");
    assert.deepEqual((manager.wrapped.at(-1)!.custom as SandboxRuntimeConfig).filesystem.allowWrite, ["/a"]);
    await a.release();
  });
});

describe("domain list intersection", () => {
  it("admits exactly the hosts every list admits", () => {
    assert.deepEqual(intersectDomainLists([["*.github.com"], ["api.github.com", "x.org"]]), ["api.github.com"]);
    assert.deepEqual(intersectDomainLists([["*.github.com"], ["*.api.github.com"]]), ["*.api.github.com"]);
    assert.deepEqual(intersectDomainLists([["*"], ["a.com", "*.b.com"]]).sort(), ["*.b.com", "a.com"]);
    assert.deepEqual(intersectDomainLists([["*.com"], ["10.0.0.1"]]), [], "a wildcard never admits an IP");
    assert.deepEqual(intersectDomainLists([["a.com"], []]), []);
  });

  it("a single lease's config passes through untouched", () => {
    const only = runtime("/a", ["a.com"]);
    assert.equal(mergedModuleConfig([only]), only);
  });
});

describe("SeatbeltBackend over the shared host", () => {
  const ctx = (cwd: string) => ({ cwd }) as unknown as ExtensionContext;

  it("two backends in one process share one manager; shutting one down keeps the other wrapping its own profile", async () => {
    const manager = fakeManager();
    const parent = new SeatbeltBackend({ loadManager: async () => manager, platform: "darwin" });
    const child = new SeatbeltBackend({ loadManager: async () => manager, platform: "darwin" });
    await parent.initialize(testConfig(), ctx("/work/parent"));
    await child.initialize(testConfig(), ctx("/work/child-worktree"));
    assert.equal(manager.calls.filter((call) => call === "initialize").length, 1);
    await child.shutdown();
    assert.equal(manager.calls.includes("reset"), false);
    await parent.wrapBash("true", "/work/parent", {});
    const custom = manager.wrapped.at(-1)!.custom as SandboxRuntimeConfig;
    assert.ok(custom.filesystem.allowWrite!.some((root) => root === "/work/parent"), "the parent's own cwd is its write root");
    assert.equal(custom.filesystem.allowWrite!.includes("/work/child-worktree"), false, "the child's root never leaks into the parent's profile");
    await parent.shutdown();
    assert.equal(manager.calls.at(-1), "reset");
  });

  it("blocks a second backend whose restart-only settings differ (its bash stays blocked)", async () => {
    const manager = fakeManager();
    const parent = new SeatbeltBackend({ loadManager: async () => manager, platform: "darwin" });
    const child = new SeatbeltBackend({ loadManager: async () => manager, platform: "darwin" });
    await parent.initialize(testConfig(), ctx("/p"));
    await assert.rejects(child.initialize(testConfig((config) => (config.network.enabled = !config.network.enabled)), ctx("/c")));
    await assert.rejects(child.wrapBash("true", "/c", {}), /not initialized/);
    await parent.shutdown();
  });
});

// ── Real sandbox-exec ────────────────────────────────────────────────────────

function realUnavailable(): string | undefined {
  if (process.platform !== "darwin") return `Seatbelt is macOS-only; current platform is ${process.platform}`;
  if (!existsSync("/usr/bin/sandbox-exec")) return "sandbox-exec is not installed";
  return undefined;
}

async function run(backend: SeatbeltBackend, command: string, cwd: string): Promise<number | null> {
  const wrapped = await backend.wrapBash(command, cwd, scrubEnvironment(process.env, testConfig()));
  return new Promise((resolve, reject) => {
    const child = spawn(wrapped.command, wrapped.args, { cwd: wrapped.cwd, env: wrapped.env, stdio: "ignore" });
    const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

describe("two real Seatbelt backends in one process", () => {
  it("each enforces its own write roots, and one shutting down leaves the other enforcing", async (t) => {
    const reason = realUnavailable();
    if (reason) return t.skip(reason);
    let cacheDir: string;
    try {
      cacheDir = execFileSync("/usr/bin/getconf", ["DARWIN_USER_CACHE_DIR"], { encoding: "utf8" }).trim();
    } catch {
      return t.skip("no per-user cache dir for project roots outside the temp dir");
    }
    // Project roots outside /tmp (a default write root for every profile).
    const base = realpathSync.native(mkdtempSync(path.join(cacheDir, "pi-rail-host-")));
    const fixture = makeFixtureDir();
    const parentDir = path.join(base, "parent");
    const childDir = path.join(base, "child");
    mkdirSync(parentDir);
    mkdirSync(childDir);
    const parent = new SeatbeltBackend();
    const child = new SeatbeltBackend();
    try {
      try {
        await parent.initialize(testConfig(), ctx(parentDir));
        await child.initialize(testConfig(), ctx(childDir));
      } catch (error) {
        return t.skip(`sandbox-runtime could not initialize here: ${error instanceof Error ? error.message : String(error)}`);
      }
      if ((await run(parent, "true", parentDir)) !== 0) return t.skip("sandbox-exec cannot apply the rail's profile here");
      const write = (dir: string) => `echo x > '${path.join(dir, "f.txt")}'`;
      assert.equal(await run(parent, write(parentDir), parentDir), 0, "parent writes its own project");
      assert.notEqual(await run(parent, write(childDir), parentDir), 0, "parent cannot write the child's project");
      assert.equal(await run(child, write(childDir), childDir), 0, "child writes its own project");
      assert.notEqual(await run(child, write(parentDir), childDir), 0, "child cannot write the parent's project");
      await child.shutdown();
      assert.equal(await run(parent, write(parentDir), parentDir), 0, "parent still runs after the child's shutdown");
      assert.notEqual(await run(parent, write(childDir), parentDir), 0, "and still enforces its profile");
    } finally {
      await child.shutdown();
      await parent.shutdown();
      rmSync(base, { recursive: true, force: true });
      fixture.cleanup();
    }
  });

  function ctx(cwd: string): ExtensionContext {
    return { cwd } as unknown as ExtensionContext;
  }
});
