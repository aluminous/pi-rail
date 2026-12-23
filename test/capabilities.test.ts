// Capability taxonomy and disposition table: the shape of the twelve classes,
// scope layering (default < config < session, all folded by the policy store,
// preset tightening on top), and
// severity-max resolution across an action's labels.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  BUILTIN_CAPABILITY_CLASSES,
  BUILTIN_CAPABILITY_IDS,
  applyReadOnlyPreset,
  capabilityDefinitionsForPrompt,
  capabilityRegistry,
  recordCapabilityHits,
  type CapabilityClass,
  capabilityStats,
  createCapabilityState,
  getEffectiveDisposition,
  recordCapabilityOutcome,
  recordScreenVerdict,
  resolveCapabilities,
  strictestDisposition,
  usedCapabilityStats,
} from "../src/capabilities.ts";
import { globalRailConfigPath, mergeConfig } from "../src/config.ts";
import {
  createSessionLayer,
  editSessionAddClass,
  editSessionDefinition,
  editSessionDeleteClass,
  editSessionDisposition,
  withSessionLayer,
} from "../src/policy-store.ts";
import type { CapabilityId } from "../src/capabilities.ts";
import { containmentOf } from "../src/interceptor.ts";
import { testConfig } from "./helpers.ts";

describe("taxonomy", () => {
  it("has exactly twelve classes with unique ids and prose definitions", () => {
    assert.equal(BUILTIN_CAPABILITY_CLASSES.length, 12);
    assert.equal(new Set(BUILTIN_CAPABILITY_IDS).size, 12);
    for (const entry of BUILTIN_CAPABILITY_CLASSES) {
      assert.ok(entry.definition.length > 80, `${entry.id} needs a real definition (it is prompt text)`);
      assert.ok(entry.name.trim().length > 0);
    }
  });

  it("keeps the maintainer's calibration: broad reads allow, machine boundary asks, secrets judge", () => {
    const byId = Object.fromEntries(BUILTIN_CAPABILITY_CLASSES.map((entry) => [entry.id, entry.default]));
    assert.deepEqual(byId, {
      "read-project": "allow",
      "read-system": "allow",
      "run-dev-tools": "allow",
      "modify-project": "allow",
      "install-dependencies": "allow",
      "off-machine-effects": "ask",
      "modify-system": "ask",
      credentials: "judge",
      "local-destructive": "judge",
      persistence: "judge",
      "network-fetch": "judge",
      unclassified: "judge",
    });
  });

  it("defines off-machine-effects by the machine boundary, with the local-cluster carve-out", () => {
    const definition = BUILTIN_CAPABILITY_CLASSES.find((entry) => entry.id === "off-machine-effects")!.definition;
    assert.match(definition, /MACHINE BOUNDARY/);
    assert.match(definition, /minikube/);
    assert.match(definition, /NOT off-machine-effects/);
  });

  it("puts local commits in local-destructive", () => {
    const definition = BUILTIN_CAPABILITY_CLASSES.find((entry) => entry.id === "local-destructive")!.definition;
    assert.match(definition, /local git commit/i);
  });

  it("carves stash create/reapply out of local-destructive but keeps drop and clear in", () => {
    const definition = BUILTIN_CAPABILITY_CLASSES.find((entry) => entry.id === "local-destructive")!.definition;
    assert.match(definition, /stash push \/ pop \/ apply\) is modify-project/);
    assert.match(definition, /git stash drop.*git stash clear.*ARE this class/);
  });
});

describe("severity-max", () => {
  it("orders deny > ask > judge > allow", () => {
    assert.equal(strictestDisposition(["allow", "judge"]), "judge");
    assert.equal(strictestDisposition(["judge", "ask"]), "ask");
    assert.equal(strictestDisposition(["ask", "deny"]), "deny");
    assert.equal(strictestDisposition([]), "allow");
  });

  it("cannot be diluted by extra benign labels", () => {
    const resolution = resolveCapabilities(testConfig(), createCapabilityState(), ["read-project", "off-machine-effects", "read-system"]);
    assert.equal(resolution.disposition, "ask");
    assert.equal(resolution.decidedBy.id, "off-machine-effects");
  });

  it("treats an empty label set as unclassified", () => {
    const resolution = resolveCapabilities(testConfig(), createCapabilityState(), []);
    assert.deepEqual(resolution.labels, ["unclassified"]);
    assert.equal(resolution.disposition, "judge");
  });
});

describe("disposition scopes", () => {
  it("layers default < config < session", () => {
    const state = createCapabilityState();
    const base = testConfig();
    assert.deepEqual(getEffectiveDisposition(base, state, "install-dependencies"), {
      id: "install-dependencies",
      disposition: "allow",
      scope: "default",
    });

    const configured = mergeConfig(base, { dispositions: { "install-dependencies": "ask" } }, globalRailConfigPath());
    const fromConfig = getEffectiveDisposition(configured, state, "install-dependencies");
    assert.equal(fromConfig.disposition, "ask");
    assert.equal(fromConfig.scope, "config");
    assert.deepEqual(fromConfig.provenance, { layer: "global", file: globalRailConfigPath() });

    // The session layer is folded into the config, not consulted beside it.
    const session = createSessionLayer();
    editSessionDisposition(session, "install-dependencies", "allow");
    const effective = withSessionLayer(configured, session);
    assert.equal(getEffectiveDisposition(effective, state, "install-dependencies").scope, "session");
    assert.equal(getEffectiveDisposition(effective, state, "install-dependencies").disposition, "allow");
    assert.equal(getEffectiveDisposition(configured, state, "install-dependencies").disposition, "ask", "the base is untouched");

    editSessionDisposition(session, "install-dependencies", undefined);
    assert.equal(getEffectiveDisposition(withSessionLayer(configured, session), state, "install-dependencies").disposition, "ask");
  });

  it("merges the table per row, keeping untouched classes on their defaults", () => {
    const merged = mergeConfig(testConfig(), { dispositions: { credentials: "deny" } }, globalRailConfigPath());
    assert.equal(merged.dispositions.credentials, "deny");
    assert.equal(merged.dispositions["local-destructive"], "judge");
    assert.deepEqual(merged.provenance.dispositions["local-destructive"], { layer: "default" });
  });

  it("rejects unknown classes and unknown dispositions with a diagnostic", () => {
    const merged = mergeConfig(testConfig(), { dispositions: { "prod-deploy": "deny", credentials: "maybe" } }, "/cfg.json");
    assert.ok(merged.diagnostics.some((line) => /prod-deploy: unknown capability class/.test(line)));
    assert.ok(merged.diagnostics.some((line) => /credentials: expected "allow", "judge", "ask", or "deny"/.test(line)));
    assert.equal(merged.dispositions.credentials, "judge");
  });

  it("lets the read-only preset tighten but never loosen", () => {
    const state = createCapabilityState();
    const config = mergeConfig(testConfig(), { dispositions: { "modify-project": "allow", credentials: "deny" } }, "/cfg.json");
    applyReadOnlyPreset(state);
    const write = getEffectiveDisposition(config, state, "modify-project");
    assert.equal(write.disposition, "deny");
    assert.equal(write.scope, "preset");
    // A session edit cannot re-open a class the preset denies.
    const session = createSessionLayer();
    editSessionDisposition(session, "modify-project", "allow");
    assert.equal(getEffectiveDisposition(withSessionLayer(config, session), state, "modify-project").disposition, "deny");
    // Classes outside the preset are untouched; reads stay allowed.
    assert.equal(getEffectiveDisposition(config, state, "read-project").disposition, "allow");
    assert.equal(getEffectiveDisposition(config, state, "credentials").disposition, "deny");
  });
});

describe("per-class stats", () => {
  it("counts hits, outcomes, and screen verdicts per class", () => {
    const state = createCapabilityState();
    recordCapabilityOutcome(state, ["modify-project", "persistence"], "ask-denied");
    recordScreenVerdict(state, ["modify-project"], true);
    recordScreenVerdict(state, ["modify-project"], false);
    assert.equal(capabilityStats(state, "modify-project").outcomes["ask-denied"], 1);
    assert.equal(capabilityStats(state, "persistence").outcomes["ask-denied"], 1);
    assert.equal(capabilityStats(state, "modify-project").screenTripped, 1);
    assert.equal(capabilityStats(state, "modify-project").screenClean, 1);
    assert.deepEqual(usedCapabilityStats(state, capabilityRegistry(undefined)).map((entry) => entry.id), ["modify-project", "persistence"]);
  });
});

describe("capability registry", () => {
  const customConfig = (classes: CapabilityClass[], definitions: Record<string, string> = {}) =>
    testConfig((config) => {
      config.capabilities = { classes, definitions };
    });

  const touchesData: CapabilityClass = {
    id: "touches-customer-data",
    name: "Touches customer data",
    definition: "Reading or writing records in the customer database.",
    default: "ask",
  };

  it("orders built-ins first, then config classes, then session additions", () => {
    const session = createSessionLayer();
    editSessionAddClass(session, { id: "session-only", name: "Session only", definition: "Added this session.", default: "ask" });
    const registry = capabilityRegistry(withSessionLayer(customConfig([touchesData]), session));
    assert.deepEqual(registry.slice(0, 12).map((entry) => entry.id), [...BUILTIN_CAPABILITY_IDS]);
    assert.deepEqual(registry.slice(12).map((entry) => entry.id), ["touches-customer-data", "session-only"]);
  });

  it("layers definition edits session over config over built-in", () => {
    const config = customConfig([], { "read-project": "Config wording." });
    assert.equal(capabilityRegistry(config).find((e) => e.id === "read-project")!.definition, "Config wording.");

    const session = createSessionLayer();
    editSessionDefinition(session, "read-project", "Session wording.");
    assert.equal(capabilityRegistry(withSessionLayer(config, session)).find((e) => e.id === "read-project")!.definition, "Session wording.");
    // The built-in text is untouched: the registry layers, it does not mutate.
    assert.match(BUILTIN_CAPABILITY_CLASSES.find((e) => e.id === "read-project")!.definition, /Reading, listing, or searching/);
  });

  it("drops config classes the session deleted, and forgets session ones outright", () => {
    const session = createSessionLayer();
    editSessionAddClass(session, { id: "session-only", name: "Session only", definition: "Added.", default: "ask" });
    editSessionDeleteClass(session, "session-only");
    editSessionDeleteClass(session, "touches-customer-data");
    const ids = capabilityRegistry(withSessionLayer(customConfig([touchesData]), session)).map((entry) => entry.id);
    assert.equal(ids.includes("session-only"), false);
    assert.equal(ids.includes("touches-customer-data"), false);
    assert.deepEqual(session.edits, [{ op: "remove-class", id: "touches-customer-data" }], "only the persisted one needs removing on save");
  });

  it("is byte-stable while the registry is unchanged, and moves when it is not", () => {
    const config = customConfig([touchesData]);
    const a = JSON.stringify(capabilityDefinitionsForPrompt(capabilityRegistry(config)));
    const b = JSON.stringify(capabilityDefinitionsForPrompt(capabilityRegistry(withSessionLayer(config, createSessionLayer()))));
    assert.equal(a, b, "same registry, same bytes — the cacheable prefix holds");

    const edited = createSessionLayer();
    editSessionDefinition(edited, "read-project", "Changed.");
    assert.notEqual(a, JSON.stringify(capabilityDefinitionsForPrompt(capabilityRegistry(withSessionLayer(config, edited)))));
  });

  it("resolves a custom class to its own default, and a deleted one to ask", () => {
    const config = customConfig([{ ...touchesData, default: "deny" }]);
    const state = createCapabilityState();
    assert.equal(getEffectiveDisposition(config, state, "touches-customer-data").disposition, "deny");
    assert.equal(getEffectiveDisposition(config, state, "touches-customer-data").scope, "default");

    // A session edit still wins while the class exists.
    const session = createSessionLayer();
    editSessionDisposition(session, "touches-customer-data", "allow");
    assert.equal(getEffectiveDisposition(withSessionLayer(config, session), state, "touches-customer-data").disposition, "allow");

    // Once deleted, an in-flight label resolves to ask rather than the stale edit.
    editSessionDeleteClass(session, "touches-customer-data");
    const orphaned = getEffectiveDisposition(withSessionLayer(config, session), state, "touches-customer-data");
    assert.equal(orphaned.disposition, "ask");
    assert.equal(orphaned.scope, "default");
  });

  it("resolves an id no layer has ever heard of to ask", () => {
    assert.equal(getEffectiveDisposition(testConfig(), createCapabilityState(), "invented-by-the-model").disposition, "ask");
  });

  it("severity-maxes custom classes alongside built-ins", () => {
    const config = customConfig([{ ...touchesData, default: "deny" }]);
    const resolution = resolveCapabilities(config, createCapabilityState(), ["read-project", "touches-customer-data"]);
    assert.equal(resolution.disposition, "deny");
    assert.equal(resolution.decidedBy.id, "touches-customer-data");
  });

  it("keeps stats for classes that outlived their definition, at the end of the list", () => {
    const config = customConfig([touchesData]);
    const state = createCapabilityState();
    recordCapabilityHits(state, ["touches-customer-data", "read-project"]);
    const session = createSessionLayer();
    editSessionDeleteClass(session, "touches-customer-data");
    assert.deepEqual(
      usedCapabilityStats(state, capabilityRegistry(withSessionLayer(config, session))).map((entry) => entry.id),
      ["read-project", "touches-customer-data"],
      "the hits happened, so they stay visible after the class is gone",
    );
  });
});

describe("containment", () => {
  const state = createCapabilityState();
  const resolve = (config: ReturnType<typeof testConfig>, labels: CapabilityId[], containment?: "none" | "network") => resolveCapabilities(config, state, labels, containment);

  it("allows a sandboxed fetch when the network allowlist is enforced", () => {
    assert.equal(resolve(testConfig(), ["network-fetch"]).disposition, "judge");
    const fetched = resolve(testConfig(), ["network-fetch"], "network");
    assert.equal(fetched.disposition, "allow");
    assert.equal(fetched.decidedBy.source, "network allowlist enforced");
    assert.equal(resolve(testConfig(), ["network-fetch", "credentials"], "network").disposition, "judge", "credentials still go to the judge");
    assert.equal(resolve(testConfig(), ["network-fetch", "off-machine-effects"], "network").disposition, "ask");
  });

  it("keeps a network-fetch row the user wrote", () => {
    for (const disposition of ["judge", "ask", "deny"] as const) {
      const config = mergeConfig(testConfig(), { dispositions: { "network-fetch": disposition } }, "/repo/.pi/rail.json");
      assert.equal(resolve(config, ["network-fetch"], "network").disposition, disposition);
    }
  });

  it("judges writes and tool runs that nothing sandboxes, and leaves reads alone", () => {
    for (const id of ["run-dev-tools", "modify-project", "install-dependencies"] as const) assert.equal(resolve(testConfig(), [id], "none").disposition, "judge", id);
    assert.equal(resolve(testConfig(), ["read-project"], "none").disposition, "allow");
    assert.equal(resolve(testConfig(), ["off-machine-effects"], "none").disposition, "ask");
  });

  it("applies the network rule only while something enforces it", () => {
    assert.equal(containmentOf("bash", testConfig(), true), "network");
    assert.equal(containmentOf("bash", testConfig(), false), undefined);
    assert.equal(containmentOf("bash", testConfig((c) => { c.network.enabled = false; }), true), undefined);
    assert.equal(containmentOf("bash", testConfig((c) => { c.network.allowedDomains = ["*"]; }), true), undefined);
    assert.equal(containmentOf("bash", testConfig(), true, true), "none");
    assert.equal(containmentOf("write", testConfig(), true), undefined);
  });
});
