# What connects where

The app sends no analytics and no telemetry. Pages, scripts, fonts and the
noise-suppression model all come from your own server. This table lists every other
outbound connection, read from the code and configuration in this repository.

| What | Who connects | To whom | When | How to turn it off |
| --- | --- | --- | --- | --- |
| **Your server** | | | | |
| Sign-in and invite email | The app | The SMTP server you set in `SMTP_HOST` | When someone asks for a sign-in link or is invited by email | Cannot be turned off: sign-in is by emailed link. You choose the SMTP server. |
| Notifications (web push) | The app | The push service of each browser that turned notifications on (Google, Mozilla, Microsoft or Apple). The message is encrypted for that browser; the push service sees when it is sent and the contact address in `VAPID_SUBJECT` (by default `SMTP_FROM`). | When a member with notifications on gets a direct message while away, or presses **Send test notification** | Each member turns notifications off for their own browser. There is no server-wide switch; setting only one of `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY` turns push off for everyone. |
| HTTPS certificates | Caddy | A public certificate authority (Caddy’s default, Let’s Encrypt). Certificates for both `APP_DOMAIN` and `LIVEKIT_DOMAIN` are then listed in public Certificate Transparency logs. | At first start, and before each certificate expires | Cannot be turned off in the stack as shipped. To avoid it, give Caddy certificates you already have, with a `tls` line in the `Caddyfile`. A name already in the logs stays there. |
| Finding the server’s public IP (STUN) | LiveKit | LiveKit’s default public STUN servers: `global.stun.twilio.com:3478`, `stun.l.google.com:19302` and `stun1.l.google.com:19302`, because `livekit.production.yaml` sets `use_external_ip: true` and no `rtc.stun_servers` | When LiveKit starts | Name your own servers under `rtc.stun_servers` in your own copy of the LiveKit config (`LIVEKIT_CONFIG` in `.env.production`), or set `rtc.node_ip` to the public address with `use_external_ip: false`. An empty list means the defaults. |
| **Your members’ browsers** | | | | |
| Profile pictures from Gravatar | Each member’s browser | `www.gravatar.com`, with a SHA-256 hash of the email address of each person on screen who has not uploaded a picture | Whenever such a face is drawn | `GRAVATAR_ENABLED=false` (on by default). Those people then show initials; uploaded pictures still show. |
| Calls (STUN) | Each member’s browser | The STUN servers LiveKit hands every browser that joins a call: the same three defaults, unless `rtc.stun_servers` names others | When joining a call | Cannot be turned off; you choose which servers with `rtc.stun_servers`. |
| Subscribing to notifications | Each member’s browser | Its own vendor’s push service | When a member turns notifications on | Leave notifications off; nothing is sent until a member turns them on. |
| **Build time only** | | | | |
| Geist fonts | `next build` (on your server, inside the Docker build) and `next dev` | Google Fonts (`fonts.googleapis.com`, `fonts.gstatic.com`), through `next/font/google` | When the app is built, and when `next dev` compiles | Cannot be turned off yet. The fonts are then served from your server, so browsers never ask Google. |
| Next.js telemetry | `next build` and `next dev` | `telemetry.nextjs.org` | On every build or dev run where it is on | Off for every `make` target (including `make dev`), the Docker build and CI, which set `NEXT_TELEMETRY_DISABLED=1`. A bare `pnpm dev` or `pnpm build` follows your own Next.js setting; `pnpm exec next telemetry disable` turns it off on your machine. |
| Next.js version check | `next dev` | `registry.npmjs.org` | When a browser opens the development server | Cannot be turned off; production never runs `next dev`. |
| Dependencies and images | `pnpm install`, the Docker build and Docker Compose | The npm registry, Docker Hub (the Node, LiveKit, Redis, Caddy and Mailpit images), Alpine’s package mirrors and, for a release’s prebuilt app image, GitHub’s container registry (`ghcr.io`) | When you install, build or first start the stack | Cannot be turned off; point pnpm and Docker at your own mirrors if you need to. |
