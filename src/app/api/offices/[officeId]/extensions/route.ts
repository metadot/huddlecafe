import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth";
import {
  readRoomExtensions,
  unexpectedFailure,
} from "@/lib/room-extensions/server";
import { failure, type ExtensionResult } from "@/lib/room-extensions/types";
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ officeId: string }> },
) {
  const { officeId } = await params;
  const user = await getCurrentUser();
  let result: ExtensionResult;
  try {
    result = !user
      ? failure("unauthenticated", "Sign in to view this room.")
      : !officeId || officeId.length > 64
        ? failure("not_found", "This room is unavailable.")
        : db.transaction((tx) => readRoomExtensions(tx, user.id, officeId));
  } catch (cause) {
    result = unexpectedFailure("read", officeId, cause);
  }
  const status = result.success
    ? 200
    : result.code === "unauthenticated"
      ? 401
      : result.code === "not_found"
        ? 404
        : 500;
  return Response.json(
    result.success
      ? result
      : { ...result, type: "about:blank", title: result.error, status },
    {
      status,
      headers: {
        "Cache-Control": "private, no-store",
        "Content-Type": result.success
          ? "application/json"
          : "application/problem+json",
      },
    },
  );
}
