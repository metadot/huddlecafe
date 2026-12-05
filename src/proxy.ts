import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { LAST_WORKSPACE_COOKIE } from "@/lib/last-workspace";
import { isStaticFile } from "@/lib/static-files";

// Routes that don't require authentication
const publicRoutes = ["/login", "/auth/verify", "/join", "/gate"];

export async function proxy(request: NextRequest) {
  const { pathname, search } = request.nextUrl;

  // The icons, the manifest and the service worker: no session.
  if (isStaticFile(pathname)) return NextResponse.next();

  // Check if the route is public
  const isPublicRoute = publicRoutes.some(
    (route) => pathname === route || pathname.startsWith(`${route}/`)
  );

  // Get session cookie
  const sessionCookie = request.cookies.get("session");

  // If no session and trying to access protected route, redirect to login
  if (!sessionCookie && !isPublicRoute) {
    const loginUrl = new URL("/login", request.url);
    loginUrl.searchParams.set("redirect", pathname + search);
    return NextResponse.redirect(loginUrl);
  }

  // Note: We don't redirect from /login to / here because the proxy
  // can only check if a session cookie exists, not if it's valid in the database.
  // If we redirected based on cookie existence alone, we'd create an infinite
  // redirect loop when a user has an invalid/expired session cookie.
  // The login page handles this by checking session validity and redirecting
  // authenticated users appropriately.

  // The root layout renders <html> and so owns the theme attribute, but the workspace
  // that chooses the theme is only known from the path. Forward it as a header so the
  // layout can resolve the palette server-side; doing it on the client instead would
  // paint one theme and then swap.
  //
  // The header is set from the path on a workspace route and deleted everywhere else,
  // never merely left alone: a client can send any header it likes, and a request to
  // /login carrying x-workspace-slug would otherwise have its theme looked up and
  // returned in the HTML, which tells an unauthenticated visitor whether a guessed slug
  // exists. Slugs are guessable by design, so the answer must not be free.
  //
  // No decodeURIComponent: a canonical slug is [a-z0-9-] (lib/slug.ts), so decoding buys
  // nothing and a truncated escape like /workspace/%E0%A4%A throws URIError here, which
  // would 500 the request before any page could render a not-found.
  const headers = new Headers(request.headers);
  const workspaceSlug = pathname.match(/^\/workspace\/([^/]+)/)?.[1];
  if (workspaceSlug) headers.set("x-workspace-slug", workspaceSlug);
  else headers.delete("x-workspace-slug");

  const response = NextResponse.next({ request: { headers } });

  // Remember this workspace for the pages that live outside a workspace
  // route (a DM view above all): the root layout falls back to it for the
  // theme, so those pages wear the palette of the workspace the person
  // last looked at instead of flipping to the app default whenever they
  // re-render. A hint only — the layout's lookup stays membership-gated.
  //
  // Written when a page is requested, never on a server action. Next folds a
  // cookie set here into the request's own cookie store, and an action whose
  // store was written to counts as one that revalidated the page: its response
  // carries the whole page re-rendered and the browser swaps it in, <head>
  // included. The app polls with server actions, so writing this on each of
  // them re-rendered the page about once a second for as long as it stayed
  // open — and an installed app re-themes its window every time theme-color
  // leaves and re-enters the document, which is what was filling Chrome's
  // browser process until it died. Every action is a POST and every page
  // request a GET, so the method is the test: it does not lean on the name of
  // a header Next keeps to itself.
  //
  // A prefetch is a GET too, and Next strips the header that says so before
  // this runs, so a prefetched link to another workspace would be remembered
  // as a visit. The rail does not prefetch those (workspaces-sidebar.tsx).
  if (workspaceSlug && request.method === "GET") {
    response.cookies.set(LAST_WORKSPACE_COOKIE, workspaceSlug, {
      httpOnly: true,
      sameSite: "lax",
      path: "/",
      maxAge: 60 * 60 * 24 * 30,
    });
  }

  return response;
}

export const config = {
  matcher: [
    /*
     * Match all request paths except:
     * - _next/static (the bundles, and the noise-suppression model and wasm)
     * - _next/image (image optimization files)
     * - api routes (each authenticates itself)
     *
     * Not "anything with a dot": the dynamic routes match dotted paths too, so
     * that let a server action on /chat/x.y skip session routing. The files public/
     * serves are let through by name instead (isStaticFile, lib/static-files.ts).
     */
    "/((?!_next/static/|_next/image|api/|api$).*)",
  ],
};

