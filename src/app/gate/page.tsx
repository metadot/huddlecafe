import { redirect } from "next/navigation";
import { safeRedirectPath } from "@/lib/redirect";

/** Keep old password-page bookmarks useful for one release. */
export default async function GatePage({ searchParams }: {
  searchParams: Promise<{ next?: string | string[] }>;
}) {
  const next = safeRedirectPath((await searchParams).next);
  // A destination back to this compatibility page or sign-in can loop after
  // authentication. All other local paths keep their query and fragment.
  const destination = next && !/^\/(?:gate|login)(?:[/?#]|$)/.test(next) ? next : null;
  redirect(destination ? `/login?${new URLSearchParams({ redirect: destination })}` : "/login");
}
