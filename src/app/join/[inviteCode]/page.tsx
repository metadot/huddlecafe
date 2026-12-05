import { getCurrentUser } from "@/lib/auth";
import { redirect } from "next/navigation";
import { db } from "@/lib/db";
import { readInviteEntry } from "@/lib/invite-entry";
import { JoinWorkspaceForm } from "./join-form";
import { ExpiredInvite } from "@/components/auth-shell";

interface JoinPageProps {
  params: Promise<{ inviteCode: string }>;
}

export default async function JoinPage({ params }: JoinPageProps) {
  const { inviteCode } = await params;

  const user = await getCurrentUser();

  // If not logged in, redirect to login with return URL
  if (!user) {
    redirect(`/login?redirect=/join/${inviteCode}`);
  }

  const entry = readInviteEntry(db, user.id, inviteCode);
  if (entry.kind === "invalid") {
    return <ExpiredInvite />;
  }

  if (entry.kind === "member") redirect(entry.destination);

  // Show join confirmation form
  return (
    <JoinWorkspaceForm
      workspaceName={entry.workspaceName}
      memberCount={entry.memberCount}
      ownerName={entry.ownerName}
      full={entry.full}
      inviteCode={inviteCode}
    />
  );
}
