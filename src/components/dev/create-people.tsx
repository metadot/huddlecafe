"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Loader2, UserPlus } from "lucide-react";
import { createFakePeople } from "@/actions/dev-tools";
import { Button } from "@/components/ui/button";
import { workspacePath } from "@/lib/slug";

export function CreatePeople() {
  const router = useRouter();
  const [working, setWorking] = useState(false);
  const [result, setResult] = useState<Awaited<ReturnType<typeof createFakePeople>> | null>(null);

  const create = async () => {
    setWorking(true);
    setResult(null);
    try {
      const created = await createFakePeople();
      setResult(created);
      // The rail's member count, and anything else already on screen.
      if (created.success) router.refresh();
    } catch {
      setResult({ success: false, error: "The server did not answer. Is the development server running?" });
    }
    setWorking(false);
  };

  return (
    <div>
      <Button type="button" className="h-11" disabled={working} onClick={() => void create()}>
        {working ? <Loader2 aria-hidden className="animate-spin" /> : <UserPlus aria-hidden />}
        {working ? "Creating…" : "Create 50 users"}
      </Button>
      {result?.success ? (
        <p role="status" className="mt-3 border-l-2 border-open pl-3 text-sm text-ink">
          Added {result.data.people} users and {result.data.messages} messages to{" "}
          <Link href={workspacePath(result.data.workspaceSlug)} className="text-accent-text underline underline-offset-4">
            {result.data.workspaceName}
          </Link>.
        </p>
      ) : null}
      {result && !result.success ? (
        <p role="alert" className="mt-3 border-l-2 border-shut pl-3 text-sm text-shut">{result.error}</p>
      ) : null}
    </div>
  );
}
