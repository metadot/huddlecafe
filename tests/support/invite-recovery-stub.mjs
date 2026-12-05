import { loader } from "./source-loader.mjs";

// A named context edge for control fixtures; exercise the actual session store.
export function inviteRecoveryStub(existingStore) {
  const { createInviteRecoveryStore } = loader({})("src/components/workspace/invite-recovery-provider.tsx");
  const store = existingStore ?? createInviteRecoveryStore();
  return { useInviteRecovery(workspaceId) { return {
    entry: store.get(workspaceId), begin: () => store.begin(workspaceId), endStart: () => store.endStart(workspaceId),
    remember: (request) => store.remember(workspaceId, request),
    settle: (id, result) => store.settle(workspaceId, id, result),
    forget: (id) => store.forget(workspaceId, id),
  }; } };
}
