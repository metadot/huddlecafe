import type { MetadataRoute } from "next";

// Safari on iPhone and iPad only offers notifications to a site added to the
// Home Screen, and only treats it as an app with a manifest like this one.
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "Huddle Cafe",
    short_name: "Huddle Cafe",
    description: "Remote but together: the office, minus the commute.",
    start_url: "/",
    display: "standalone",
    background_color: "#0d1220",
    // The same colour as the page's own theme-color (the viewport export in
    // layout.tsx), on purpose. An installed app falls back to this one in the
    // moment a re-render has taken the page's <meta name="theme-color"> out
    // and not yet put the new one in. When the two differ, Chrome sees its
    // window's colour change twice per re-render and keeps about a megabyte in
    // its browser process each time, for good; when they match it sees nothing.
    theme_color: "#16161e",
    // The maskable pair carries its own background and margin, so Android can crop it to
    // any shape without shrinking the cup onto a white disc.
    icons: [
      { src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
      { src: "/icon-maskable-192.png", sizes: "192x192", type: "image/png", purpose: "maskable" },
      { src: "/icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
  };
}
