import type { Metadata, Viewport } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import { cookies, headers } from "next/headers";
import { db } from "@/lib/db";
import { workspaces } from "@/lib/db/schema";
import { activeMemberships } from "@/lib/access";
import { and, eq } from "drizzle-orm";
import { getCurrentUser } from "@/lib/auth";
import { DEFAULT_THEME, resolveTheme } from "@/lib/themes";
import { effectiveTheme } from "@/lib/effective-theme";
import { LAST_WORKSPACE_COOKIE, workspaceSlugForTheme } from "@/lib/last-workspace";
import { MotionProvider } from "@/components/motion/motion-provider";
import { InstallListener } from "@/components/install/install-listener";
import "./globals.css";

/**
 * The palette for this request.
 *
 * <html> carries the theme so `color-scheme` reaches the scrollbars and form controls,
 * and only the root layout renders <html>. The workspace that owns the choice is known
 * from the path, which proxy.ts forwards as a header; resolving it here rather than on
 * the client is what keeps the page from painting one palette and then swapping.
 *
 * Off a workspace route the path names no workspace, so the palette falls
 * back to the workspace the person last looked at (a cookie the proxy
 * keeps): pages out there (a DM view above all) used to resolve straight
 * to the app default and flip dark whenever this layout re-rendered —
 * after posting a message, or on reload.
 */
async function currentTheme(): Promise<string> {
  const slug = workspaceSlugForTheme(
    (await headers()).get("x-workspace-slug"),
    (await cookies()).get(LAST_WORKSPACE_COOKIE)?.value
  );
  if (!slug) return DEFAULT_THEME;
  try {
    // Members only. resolveWorkspace() deliberately fails the same way for
    // a non-member as for a workspace that does not exist, and slugs are guessable, so
    // painting a stranger's page in that workspace's palette would give the existence
    // away that the rest of the code is careful not to.
    const user = await getCurrentUser();
    if (!user) return DEFAULT_THEME;
    const m = activeMemberships(db);
    const [row] = await db
      .select({ theme: workspaces.theme, userTheme: m.theme })
      .from(workspaces)
      .innerJoin(m, eq(m.workspaceId, workspaces.id))
      .where(and(eq(workspaces.slug, slug), eq(m.userId, user.id)))
      .limit(1);
    // The member's own choice wins; the workspace theme is the default for
    // members who have not chosen (or whose choice has been retired).
    return resolveTheme(effectiveTheme(row?.userTheme, row?.theme));
  } catch (error) {
    // This runs in the root layout, which renders <html> for every route including
    // /login. A throw here (a build started before migration 0013 lands, a
    // locked or missing SQLite file) would 500 the very pages someone needs to get
    // back in, over a choice of palette. Fall back to the default and say so.
    console.error("Failed to resolve the workspace theme:", error);
    return DEFAULT_THEME;
  }
}

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "Huddle Cafe - Virtual Office for Remote Teams",
  description:
    "Remote but together: the office, minus the commute.",
  keywords: ["remote work", "virtual office", "video conferencing", "team presence"],
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  // Matches --canvas on the default theme; a workspace theme repaints the page itself.
  themeColor: "#16161e",
};

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const theme = await currentTheme();

  return (
    <html lang="en" data-theme={theme}>
      <body
        className={`${geistSans.variable} ${geistMono.variable} antialiased min-h-screen bg-canvas text-ink`}
      >
        {/* Catches the browser's install prompt on every page, signed in or not. */}
        <InstallListener />
        <MotionProvider>{children}</MotionProvider>
      </body>
    </html>
  );
}
