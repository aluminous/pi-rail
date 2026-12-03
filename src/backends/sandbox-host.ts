// The process-wide sandbox-runtime host shared by every Seatbelt backend in
// one process.
//
// Since pi-subagents 0.90, children are sessions inside a pi process rather
// than processes of their own: a foreground child's rail instance runs in the
// parent pi process next to the parent's instance, and one background runner
// process hosts a rail instance per child. sandbox-runtime's SandboxManager is
// module-global state (one config, one set of proxy listeners), so instances
// must not each initialize, re-point and reset it:
//
// - Lifecycle is reference-counted. The first lease initializes the manager,
//   the last release resets it; an instance's session_shutdown releases only
//   its own lease, and the others keep enforcing.
// - Filesystem, credential (env -u) and pty policy are per call: every wrap
//   passes the lessee's own runtime config as sandbox-runtime's `customConfig`,
//   which wrapWithSandbox prefers field by field over the module config
//   (filesystem, credentials, network.allowedDomains, allowPty). So a command
//   is never wrapped under another instance's filesystem policy, whatever the
//   module config says at that moment, and no lock is needed around wraps.
// - Network domain filtering cannot be per call: the one proxy consults the
//   module config's domain lists per connection and cannot tell which
//   sandboxed command is connecting. The module config therefore carries the
//   lists every live lessee agrees on — a host is allowed only when every
//   lease allows it, and denied when any lease denies it — so no command ever
//   reaches a host its own policy does not allow. The cost is the fail-closed
//   direction: while two instances with different lists share the process,
//   each sees only the common subset.
// - What initialize fixes for the manager's lifetime (whether the proxy runs
//   at all, the seatbelt overrides that feed module-only getters such as
//   allowUnixSockets / allowMachLookup) must match across lessees. A lease
//   whose fixed settings differ from the live manager's is refused, so that
//   instance's bash stays blocked rather than running under settings it did
//   not choose.
//
// The state lives on globalThis under a versioned Symbol.for key rather than
// in module scope: pi loads every child's extensions with a fresh module
// cache, so each rail instance may hold its own copy of this module (and of
// sandbox-runtime). The first SandboxManager stored here is the one every
// instance uses; the copies other instances imported are never initialized.
import type { SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";

export type SandboxManagerApi = Pick<
  typeof import("@anthropic-ai/sandbox-runtime")["SandboxManager"],
  "initialize" | "updateConfig" | "reset" | "wrapWithSandboxArgv"
>;

const HOST_KEY = Symbol.for("pi-rail.sandbox-host.v1");

interface Lease {
  runtime: SandboxRuntimeConfig;
}

interface HostState {
  version: 1;
  manager: SandboxManagerApi | undefined;
  /** fixedSettings() of the lessee that initialized the live manager. */
  fixed: string | undefined;
  leases: Map<symbol, Lease>;
  /** Serializes initialize/reset so a lease never races a teardown. */
  lifecycle: Promise<unknown>;
}

function hostState(): HostState {
  const root = globalThis as Record<symbol, unknown>;
  const existing = root[HOST_KEY] as HostState | undefined;
  if (existing && existing.version === 1 && existing.leases instanceof Map) return existing;
  const created: HostState = { version: 1, manager: undefined, fixed: undefined, leases: new Map(), lifecycle: Promise.resolve() };
  root[HOST_KEY] = created;
  return created;
}

function serialized<T>(state: HostState, fn: () => Promise<T>): Promise<T> {
  const run = state.lifecycle.then(fn, fn);
  state.lifecycle = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/** sandbox-runtime's own matcher semantics (domain-pattern.js): "*", "*.base" (never an IP), or an exact host. */
function isIpLiteral(host: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":");
}

/** True when every host `pattern` admits is admitted by some entry of `list`. */
function coveredBy(list: string[], pattern: string): boolean {
  const p = pattern.toLowerCase();
  return list.some((entry) => {
    const q = entry.toLowerCase();
    if (q === "*") return true;
    if (p === "*") return false;
    if (q === p) return true;
    if (!q.startsWith("*.")) return false;
    const base = q.slice(2);
    if (p.startsWith("*.")) {
      const inner = p.slice(2);
      return inner === base || inner.endsWith(`.${base}`);
    }
    return !isIpLiteral(p) && p.endsWith(`.${base}`);
  });
}

/**
 * The allowlist admitting exactly the hosts every list admits. A candidate
 * from any list is kept when every list covers it; for each host in the
 * intersection, its most specific matching pattern is covered by all the
 * others, so nothing is lost, and nothing kept reaches beyond any list.
 */
export function intersectDomainLists(lists: string[][]): string[] {
  if (lists.length === 0) return [];
  if (lists.length === 1) return [...lists[0]!];
  const candidates = [...new Set(lists.flat())];
  return candidates.filter((candidate) => lists.every((list) => coveredBy(list, candidate)));
}

/**
 * The module config the proxy filters by: the first lease's config with the
 * network lists every lease agrees on. Exported for tests.
 */
export function mergedModuleConfig(runtimes: SandboxRuntimeConfig[]): SandboxRuntimeConfig {
  const base = runtimes[0]!;
  if (runtimes.length === 1) return base;
  const network = { ...(base.network as Record<string, unknown>) };
  const allowLists = runtimes.map((runtime) => (runtime.network as { allowedDomains?: string[] }).allowedDomains);
  // Fixed settings match across lessees, so either every lease restricts the
  // network (an allowedDomains list) or none does.
  if (allowLists.every((list) => Array.isArray(list))) network.allowedDomains = intersectDomainLists(allowLists as string[][]);
  network.deniedDomains = [...new Set(runtimes.flatMap((runtime) => (runtime.network as { deniedDomains?: string[] }).deniedDomains ?? []))];
  return { ...base, network } as SandboxRuntimeConfig;
}

function applyModuleConfig(state: HostState): void {
  if (!state.manager || state.leases.size === 0) return;
  state.manager.updateConfig(mergedModuleConfig([...state.leases.values()].map((lease) => lease.runtime)));
}

/** One instance's hold on the shared manager. Every method is a no-op or a throw once released. */
export interface SandboxLease {
  /** Re-points this lease's policy; recomputes the shared network lists. Throws when the manager refuses it. */
  update(runtime: SandboxRuntimeConfig): void;
  /** Wraps a command under this lease's own filesystem, credential and network-proxy policy. */
  wrap(command: string, shell: string): Promise<{ argv: string[]; env: NodeJS.ProcessEnv }>;
  release(): Promise<void>;
  readonly released: boolean;
}

/**
 * Takes a lease on the process-wide manager, initializing it when this is the
 * first. `load` supplies this instance's SandboxManager; it is used only when
 * no manager is live yet. `fixed` is the caller's fixed-settings key.
 */
export async function acquireSandboxLease(params: {
  load: () => Promise<SandboxManagerApi>;
  runtime: SandboxRuntimeConfig;
  fixed: string;
}): Promise<SandboxLease> {
  const state = hostState();
  const id = Symbol("pi-rail sandbox lease");
  await serialized(state, async () => {
    if (state.leases.size > 0 && state.manager) {
      if (state.fixed !== params.fixed) {
        throw new Error(
          "another Pi Rail session in this process (a subagent child or its parent) runs the sandbox with different filesystem.enabled, network.enabled or seatbelt settings; this session cannot share it, so its bash stays blocked",
        );
      }
      state.leases.set(id, { runtime: params.runtime });
      try {
        applyModuleConfig(state);
      } catch (error) {
        state.leases.delete(id);
        throw error;
      }
      return;
    }
    const manager = state.manager ?? (await params.load());
    await manager.initialize(params.runtime);
    // initialize() returns early, keeping its old config, when an earlier
    // initialize was never reset (an instance that crashed without release);
    // set the config explicitly so this profile is the one in force.
    manager.updateConfig(params.runtime);
    state.manager = manager;
    state.fixed = params.fixed;
    state.leases.set(id, { runtime: params.runtime });
  });

  let released = false;
  return {
    get released() {
      return released;
    },
    update(runtime) {
      if (released || !state.manager) throw new Error("Seatbelt backend is not initialized");
      const lease = state.leases.get(id);
      if (!lease) throw new Error("Seatbelt backend is not initialized");
      const previous = lease.runtime;
      lease.runtime = runtime;
      try {
        applyModuleConfig(state);
      } catch (error) {
        lease.runtime = previous;
        throw error;
      }
    },
    async wrap(command, shell) {
      const lease = state.leases.get(id);
      if (released || !lease || !state.manager) throw new Error("Seatbelt backend is not initialized");
      // customConfig: filesystem, credentials and allowPty are taken from the
      // lease outright; network.allowedDomains decides whether the proxy is
      // wired in. Never the module config's, which may be another lessee's.
      return state.manager.wrapWithSandboxArgv(command, shell, lease.runtime);
    },
    async release() {
      if (released) return;
      released = true;
      await serialized(state, async () => {
        if (!state.leases.delete(id)) return;
        if (state.leases.size > 0) {
          applyModuleConfig(state);
          return;
        }
        const manager = state.manager;
        state.fixed = undefined;
        if (manager) await manager.reset();
      });
    },
  };
}

/** Test seam: the number of live leases and whether a manager is held. */
export function sandboxHostSnapshot(): { leases: number; fixed: string | undefined } {
  const state = hostState();
  return { leases: state.leases.size, fixed: state.fixed };
}

/** Test seam: forget the stored manager so a test can inject its own. Only valid with no live leases. */
export function resetSandboxHostForTests(): void {
  const state = hostState();
  if (state.leases.size > 0) throw new Error("sandbox host still has live leases");
  state.manager = undefined;
  state.fixed = undefined;
}
