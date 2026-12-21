# Audiobookshelf Listening Party

A small web app for listening to an Audiobookshelf audiobook together, in sync.
Everyone streams the book from **their own** Audiobookshelf account; the party
server keeps everyone's play/pause/seek/speed aligned (drift-corrected to
within about a second). Anyone can play/pause; the host picks the book and
controls seeking and speed.

No external dependencies — just Node.js built-ins. Realtime sync uses
Server-Sent Events + POST, so it works behind most reverse proxies.

## Requirements

- [Node.js](https://nodejs.org/en/download) 18+ (or [Docker](https://docs.docker.com/get-docker/))
- An [Audiobookshelf](https://www.audiobookshelf.org/) server reachable
  **from the party server** (it proxies all Audiobookshelf traffic, so
  listeners only need to reach the party server)
- Each listener needs an Audiobookshelf account on that server with access to
  the book being played (create users in Audiobookshelf → Settings → Users)

## Dependencies & links

The app itself has **zero npm dependencies** — it runs on Node.js built-ins
only, so there is nothing to `npm install`. Everything you might need:

| What | Link | Needed for |
|------|------|------------|
| Node.js (LTS) | https://nodejs.org/en/download | Running the party server directly (Windows/macOS/Linux installers) |
| Audiobookshelf | https://www.audiobookshelf.org/ | The audiobook server this connects to |
| Audiobookshelf install guide | https://www.audiobookshelf.org/guides/docker-install | Setting up Audiobookshelf with Docker |
| Audiobookshelf API docs | https://api.audiobookshelf.org/ | Reference for the API this app uses |
| Docker Desktop | https://www.docker.com/products/docker-desktop/ | Optional: running the party server in Docker on Windows/macOS |
| Docker Engine (Linux) | https://docs.docker.com/engine/install/ | Optional: running the party server in Docker on Linux |
| Docker Compose | https://docs.docker.com/compose/install/ | Optional: `docker compose up` (bundled with Docker Desktop) |
| Git | https://git-scm.com/downloads | Optional: cloning/updating this repo (or use GitHub's Download ZIP) |
| Caddy | https://caddyserver.com/docs/install | Optional: HTTPS reverse proxy for friends outside your network |
| Tailscale | https://tailscale.com/download | Optional: private access for friends without port-forwarding |

Listeners need nothing installed — just a modern web browser.

## Run with Node

```bash
cd audiobookshelf-listening-party
node server.js
# open http://localhost:8080
```

Optional environment variables:

| Variable  | Default | Meaning                                            |
|-----------|---------|----------------------------------------------------|
| `PORT`    | `8080`  | Port to listen on                                  |
| `ABS_URL` | *(none)*| Default Audiobookshelf URL pre-filled in the login form, e.g. `https://audiobooks.example.com` |

```bash
ABS_URL=https://audiobooks.example.com PORT=8080 node server.js
```

## Run with Docker

```bash
cd audiobookshelf-listening-party
docker compose up -d --build
# open http://<host>:8080
```

Edit `ABS_URL` in `docker-compose.yml` to pre-fill your Audiobookshelf URL.
Running it on the same Docker host/network as Audiobookshelf works well —
`ABS_URL` can then be an internal address (e.g. `http://audiobookshelf:13378`)
since only the party server talks to Audiobookshelf.

## Hosting for friends outside your network

Put it behind an HTTPS reverse proxy (Caddy, Nginx, Traefik…) the same way
you expose Audiobookshelf, e.g. `party.example.com` → `localhost:8080`.
Notes:

- **Use HTTPS.** Listeners type their Audiobookshelf password into the login
  form; it is sent to the party server, used once to log in to Audiobookshelf,
  and never stored or logged. Audiobookshelf tokens are kept **server-side in
  memory only**, keyed by an HttpOnly session cookie — they never reach the
  browser. Rooms and sessions are ephemeral and vanish on restart.
- Make sure your proxy doesn't buffer Server-Sent Events. The app sends
  `X-Accel-Buffering: no`; for Nginx also consider `proxy_buffering off;`
  on this location. Caddy and Traefik work out of the box.
- Only share the party URL with people you trust to log in — anyone who can
  reach it can attempt Audiobookshelf logins through it.

## How a party works

1. Host opens the party page, signs in with their Audiobookshelf account,
   and clicks **Create party**.
2. Host shares the invite link (or the 6-character room code).
3. Listeners open the link, sign in with **their own** Audiobookshelf
   account, and join.
4. Host searches the library and picks a book. Everyone taps
   **Join & listen** (browsers require a tap before audio can play), then
   anyone can press play/pause and everyone stays in sync.
5. Host can seek (bar, ±30s, chapter list) and change speed for everyone.
   If the host leaves, the next listener becomes host.
6. Each listener's Audiobookshelf progress is saved to their own account
   every 30 seconds and on pause.

## Limitations

- Everyone must be on the **same Audiobookshelf server** with access to the
  same book (each person streams their own copy; no audio is re-broadcast).
- Sync is tight (sub-second to ~1s) but not sample-perfect — fine for
  listening together, not for singing along in the same room (use one
  speaker for that).
- If someone's connection buffers, they may briefly fall behind; the player
  catches up automatically, and their status shows as "buffering".
- Rooms/sessions live in memory: restarting the server ends all parties.
