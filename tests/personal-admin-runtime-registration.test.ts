import { expect, test } from "bun:test";
import {
  MAX_HOST_CAPABILITY_GRANTS, MAX_HOST_CAPABILITY_OPERATIONS, RESERVED_HOST_CAPABILITY_NAMESPACES, registerHostCapabilityProviders,
} from "../node_modules/@aerie/agent-core/src/in-process/host-capabilities.ts";
import { CHAT_MAX_GRANTS, CHAT_NAMESPACE_MAX_OPERATIONS, CHAT_RESERVED_NAMESPACES } from "../src/control/catalog.ts";
import { adminBindingForDispatch, createAdminCapabilityProviders } from "../src/executor/admin-capability.ts";
import { agentArtifactBindingForDispatch, createAgentArtifactCapabilityProvider } from "../src/executor/agent-artifacts-capability.ts";
import { agentCallBindingForDispatch, createAgentCallCapabilityProvider } from "../src/executor/agent-call-capability.ts";
import { agentLoopBindingForDispatch, createAgentLoopCapabilityProvider } from "../src/executor/agent-loop-capability.ts";
import { createMachineCapabilityProvider, machineBindingForDispatch } from "../src/executor/machine-capability.ts";
import { createSelfCapabilityProvider, selfBindingForDispatch } from "../src/executor/self-capability.ts";

// The same registration the executor performs at start: a provider the Runtime refuses makes every run end with link_closed.
const stub = { runForClientRequestId: () => undefined, invoke: async () => ({}) } as never;
const binding = { enabled: true, operator: false, personal: {}, clientRequestId: "voxloom:registration", instructionRevision: 1 };

test("the Runtime accepts every provider the executor registers", () => {
  const providers = [
    createMachineCapabilityProvider(stub), createSelfCapabilityProvider(stub), ...createAdminCapabilityProviders(stub),
    createAgentCallCapabilityProvider(stub), createAgentArtifactCapabilityProvider(stub), createAgentLoopCapabilityProvider(stub),
  ];
  expect(() => registerHostCapabilityProviders(providers)).not.toThrow();
  for (const provider of providers) expect(Object.keys(provider.operations).length).toBeLessThanOrEqual(MAX_HOST_CAPABILITY_OPERATIONS);
});

test("the merged binding of a fully enabled run stays within the Runtime's grant limit: 8 grants for an operator run, 7 otherwise", () => {
  for (const [operator, expected] of [[false, 7], [true, 8]] as const) {
    const bindings = [machineBindingForDispatch, selfBindingForDispatch, adminBindingForDispatch, agentCallBindingForDispatch,
      agentArtifactBindingForDispatch, agentLoopBindingForDispatch].map(make => make({ ...binding, operator })!);
    const grants = bindings.flatMap(entry => entry.grants);
    expect(grants).toHaveLength(expected);
    expect(grants.length).toBeLessThanOrEqual(MAX_HOST_CAPABILITY_GRANTS);
    expect(new Set(grants.map(grant => grant.provider_id)).size).toBe(grants.length);
    expect(grants.some(grant => grant.provider_id === "voxloom.operator")).toBe(operator);
  }
});

test("the catalog's mirrored Runtime limits match the Runtime", () => {
  expect(CHAT_NAMESPACE_MAX_OPERATIONS).toBe(MAX_HOST_CAPABILITY_OPERATIONS);
  expect(CHAT_MAX_GRANTS).toBe(MAX_HOST_CAPABILITY_GRANTS);
  // A stale node_modules/@aerie/agent-core copy (pre 2026-11-04 Runtime) must fail loudly.
  expect(MAX_HOST_CAPABILITY_OPERATIONS).toBe(32);
  expect(MAX_HOST_CAPABILITY_GRANTS).toBe(12);
  expect([...CHAT_RESERVED_NAMESPACES].sort()).toEqual([...RESERVED_HOST_CAPABILITY_NAMESPACES].sort());
});
