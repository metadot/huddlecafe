import { nanoid } from "nanoid";
import { getCurrentUser } from "@/lib/auth";
import { memberWorkspaceState } from "@/lib/workspace-state";
import { problemResponse } from "@/lib/problem";

export async function GET(request: Request, { params }: { params: Promise<{ workspaceId: string }> }) {
  const requestId = nanoid(12);
  const instance = new URL(request.url).pathname;
  try {
  const user = await getCurrentUser();
  if (!user) return problemResponse({ requestId, status: 401, code: "UNAUTHENTICATED", title: "Sign in", detail: "Your sign-in ended.", fix: "Sign in again." }, instance);
    const { workspaceId } = await params;
    const state = memberWorkspaceState(user.id, workspaceId);
    if (!state) return problemResponse({ requestId, status: 404, code: "WORKSPACE_NOT_FOUND", title: "Workspace not found", detail: "This workspace is unavailable.", fix: "Choose one of your workspaces." }, instance);
    return Response.json({ state }, { headers: { "Cache-Control": "private, no-store" } });
  } catch {
    console.error(JSON.stringify({ service: "workspace_state", request_id: requestId, outcome: "WORKSPACE_STATE_UNAVAILABLE" }));
    return problemResponse({ requestId, status: 500, code: "WORKSPACE_STATE_UNAVAILABLE", title: "State unavailable", detail: "Couldn’t check this workspace.", fix: "Try again." }, instance);
  }
}
