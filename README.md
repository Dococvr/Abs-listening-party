# Audiobookshelf Listening Party

A small web app for listening to an Audiobookshelf audiobook together, in sync.
Everyone streams the book from **their own** Audiobookshelf account; the party
server keeps everyone's play/pause/seek/speed aligned (drift-corrected to
within about a second). Anyone can play/pause and set their own volume (volume is personal, never
synced); the host picks the book and controls seeking and speed. The
progress bar runs from exactly 0% to exactly 100% of the book.

No external dependencies — just Node.js built-ins. Realtime sync uses
Server-Sent Events + POST, with an automatic polling fallback for proxies
that don't support SSE (such as Cloudflare Quick Tunnels).

## Requirements

- [Node.js](https://nodejs.org/en/download) 18+ (or [Docker](https://docs.docker.com/get-docker/))
- Audiobookshelf **v2 or v3** — both the legacy v2 login token and the
  v2.26+/v3 JWT access + refresh token sign-in are supported (access
  tokens are refreshed automatically during a party)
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
| cloudflared | https://github.com/cloudflare/cloudflared/releases/latest | Optional: Cloudflare Tunnel, so friends outside your network can join over HTTPS |

Listeners need nothing installed — just a modern web browser.

## Setup from scratch (Windows, Audiobookshelf .exe already installed)

This assumes you have Audiobookshelf installed and running on a Windows PC
(you can open it in a browser at `http://localhost:13378` and see your
library), and nothing else. No Docker, no Git, no coding.

### 1. Install Node.js

1. Go to https://nodejs.org/en/download
2. Download the **Windows Installer (.msi)** for the **LTS** version
3. Run it and click **Next** through every screen (defaults are fine —
   leave "Add to PATH" ticked if you see it), then **Install** and **Finish**

That's the only software you need to install. The listening party has no
other dependencies.

### 2. Download the listening party

1. Go to https://github.com/Dococvr/Abs-listening-party
2. Click the green **Code** button → **Download ZIP**
3. Open your Downloads folder, right-click the ZIP → **Extract All** →
   **Extract**. You should get a folder containing `server.js`,
   `Start Listening Party.bat`, and a `public` folder

### 3. Make sure Audiobookshelf is running

Open http://localhost:13378 in your browser. If your library loads,
Audiobookshelf is running — leave it running whenever you host a party.
If it doesn't load, start Audiobookshelf first, then come back here.

### 4. Start the listening party

1. In the extracted folder, double-click **Start Listening Party.bat**
2. A black window opens saying it's listening on port 8080 — **leave this
   window open** while you host (closing it stops the party)
3. If Windows Firewall asks, click **Allow access** (tick **Private
   networks** at minimum) so other devices in your house can connect
4. Open http://localhost:8080 in your browser

### 5. Create accounts for your listeners

Everyone listens through **their own** Audiobookshelf account, so each
listener needs one:

1. In Audiobookshelf, go to **Settings → Users → Add User**
2. Give them a username and password, and make sure their account can
   access the library containing the book you'll play
3. Send each person their username and password

### 6. Host your first party

1. At http://localhost:8080, sign in with **your** Audiobookshelf
   username and password (the server address is already filled in as
   `http://localhost:13378`)
2. Click **Create party** — you get a 6-character room code and an invite link
3. Search your library, pick the book
4. Share the invite link/code with your listeners (see step 7 for which
   address to give them)
5. Everyone taps **Join & listen**, then anyone can press play/pause, set their own volume, and
   you'll all stay in sync. As host, you control seeking and speed

### 7. How listeners connect

**Same house (same Wi-Fi/network):** listeners use your PC's local address
instead of `localhost`:

1. On your PC, press **Windows key + R**, type `cmd`, press Enter
2. Type `ipconfig` and press Enter
3. Find **IPv4 Address** — something like `192.168.0.25`
4. Listeners open `http://192.168.0.25:8080` (your number will differ)
   and enter the room code

**Outside your house:** the party page needs a way in. Two options:

- **Tailscale (recommended, free):** install
  [Tailscale](https://tailscale.com/download) on your PC and each
  listener's device, sign in to the same tailnet, and listeners use your
  PC's Tailscale address (shown in the Tailscale app, e.g.
  `http://100.x.x.x:8080`). No router settings to change, and nothing is
  exposed to the public internet.
- **Port forwarding:** in your router settings, forward port **8080** to
  your PC's local IP, then listeners use
  `http://<your-public-IP>:8080`. Only do this if you understand the
  risk — anyone on the internet can then reach the login page. Never
  forward Audiobookshelf's own port (13378); only the party port (8080)
  needs to be reachable, because the party server talks to Audiobookshelf
  locally for everyone.

### Troubleshooting

- **"node is not recognised"** when starting: Node.js isn't installed, or
  the PC needs a restart after installing it. Redo step 1.
- **Login fails at localhost:8080:** check Audiobookshelf itself loads at
  http://localhost:13378 and that you're using an Audiobookshelf username
  and password (not your Windows or GitHub login).
- **Listeners in the house can't connect:** check the black party window
  is still open, you clicked **Allow access** on the firewall prompt, and
  they're using your PC's IPv4 address from `ipconfig`, not `localhost`.
- **A listener can't see the book:** their Audiobookshelf account doesn't
  have access to that library — check Settings → Users in Audiobookshelf.
- **Port 8080 already in use:** something else is using it. Edit
  `Start Listening Party.bat`, change `set PORT=8080` to e.g. `8090`, and
  use that port in the address instead.

## Run with Node (manual / macOS / Linux)

```bash
cd audiobookshelf-listening-party
node server.js
# open http://localhost:8080
```

Optional environment variables:

| Variable  | Default | Meaning                                            |
|-----------|---------|----------------------------------------------------|
| `PORT`    | `8080`  | Port to listen on                                  |
| `ABS_URL` | *(none)*| **Locks** the party to this Audiobookshelf (e.g. `http://localhost:13378`): the URL field disappears, visitors can't point the server at another address, and the address is never shown to them. Always set this when sharing the party beyond your own network. Without it, each visitor types their own server URL. |
| `PUBLIC_URL` | *(none)*| Public address friends use to reach the party (e.g. `https://party.example.com`). When set, **Share invite** / **Copy invite link** always use it, even if you're viewing the party at `localhost`. Without it, a running Cloudflare Quick Tunnel is auto-detected (see below); otherwise invite links use the address in your browser. |

```bash
ABS_URL=https://audiobooks.example.com PORT=8080 node server.js
```

## Run with Docker

```bash
cd audiobookshelf-listening-party
docker compose up -d --build
# open http://<host>:8080
```

Edit `ABS_URL` in `docker-compose.yml` to lock the party to your Audiobookshelf.
Running it on the same Docker host/network as Audiobookshelf works well —
`ABS_URL` can then be an internal address (e.g. `http://audiobookshelf:13378`)
since only the party server talks to Audiobookshelf.

## Run on a remote server (VPS / cloud)

Yes — it's a plain Node.js app with no dependencies, so it runs anywhere
Node 18+ or Docker runs: a VPS (Hetzner, DigitalOcean, Linode…), a home
server, a NAS, a Raspberry Pi. It can't run on static hosting like GitHub
Pages, because it needs a live server process to proxy Audiobookshelf and
hold the sync state.

The one requirement: **the party server must be able to reach
Audiobookshelf**, because it proxies all traffic and streams audio through
itself. So either:

- **Same server (recommended):** run Audiobookshelf and the party app on
  the same VPS, e.g. both in Docker. Set
  `ABS_URL=http://audiobookshelf:13378` (internal Docker address) — then
  Audiobookshelf itself never needs to be exposed publicly at all, only
  the party page does.
- **Different servers:** set `ABS_URL=https://audiobooks.example.com`
  pointing at your Audiobookshelf's public HTTPS address. Works fine, but
  every listener's audio streams through the party server, so mind its
  bandwidth.

Example on a Linux VPS with Docker:

```bash
git clone https://github.com/Dococvr/Abs-listening-party.git
cd Abs-listening-party
# edit docker-compose.yml: set ABS_URL to your Audiobookshelf address
docker compose up -d --build
```

Then put it behind an HTTPS reverse proxy (Caddy is the easiest — automatic
certificates) or a Cloudflare named tunnel, and point your domain at it,
e.g. `party.example.com`. Always set `ABS_URL` on a public server so
visitors can't point the party at a different address, and note the
built-in sign-in rate limit (10 failed attempts → 15-minute block per IP).

Book clubs persist in `rooms.json` beside `server.js`, so restarting
the container keeps them (playback restores paused; everyone signs in
again). In Docker, mount a volume over that file/folder or the clubs
go with the container.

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

## Friends outside your network with Cloudflare Tunnel

[Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/)
gives the party page a public HTTPS address without opening any ports on
your router, and your home IP stays hidden. Only the party port (8080) is
exposed — Audiobookshelf's own port (13378) stays closed, because the party
server talks to Audiobookshelf locally for everyone. Each friend still
needs an Audiobookshelf account you create (Settings → Users).

### Quick Tunnel (no account or domain needed)

1. Download **cloudflared** for Windows (the `.exe` or `.msi`) from
   https://github.com/cloudflare/cloudflared/releases/latest
   and install it (or just keep the `.exe` somewhere handy, e.g. Downloads).
2. Start Audiobookshelf as usual.
3. **Easiest (Windows):** put `cloudflared-windows-amd64.exe` in the same
   folder as the party app and double-click **Start Party + Tunnel.bat**.
   It starts the party server in its own window, then the tunnel in the
   main window where your `trycloudflare.com` address appears. Leave both
   windows open while you host. (If cloudflared isn't found, the .bat
   prints the download link and stops.)
4. **Or manually:** start the listening party, check http://localhost:8080
   loads, open a command prompt in the folder containing `cloudflared.exe`
   (on Windows 10, click the File Explorer address bar, type `cmd`, press
   Enter), then run:

   ```bat
   cloudflared tunnel --url http://localhost:8080
   ```

   If you installed the `.msi`, `cloudflared` should work from any command
   prompt.
5. After a few seconds it prints a public address like
   `https://random-words-here.trycloudflare.com`. **Leave that window open**
   while you host.
6. Create your party at http://localhost:8080 and click **Share invite**
   (or **Copy invite link**). The party server auto-detects the running
   Quick Tunnel — it asks cloudflared's local metrics server
   (`127.0.0.1:20241`–`20245`, `/quicktunnel`) for the current
   `trycloudflare.com` hostname — so the invite link already contains the
   tunnel address, no hand-editing needed. A small line under the room
   code confirms which address is being shared. Friends open the link,
   sign in with their own Audiobookshelf account, and join with the code.

   If detection doesn't work for your setup (e.g. cloudflared runs on a
   different machine, or you use a named tunnel / reverse proxy), set
   `PUBLIC_URL` to the public address instead — it always takes priority
   over auto-detection.

Notes:

- The Quick Tunnel address is **different every time** you run the command,
  so send friends the fresh link each session.
- The tunnel **dies when you close the cloudflared window** (or shut the
  PC down) — that's your off switch.
- Quick Tunnels don't support Server-Sent Events, so sync automatically
  falls back to polling once a second (the party page shows "polling sync"
  instead of "live sync"). Play/pause/seek still stay in sync; changes may
  just take up to a second to reach everyone.
- Anyone with the link can reach the login page, so only share it with the
  friends you're inviting, and close the tunnel when the party's over.

### Permanent address (named tunnel)

If you have your own domain on Cloudflare, a **named tunnel** gives you a
fixed address like `party.yourdomain.com` that doesn't change between
sessions, and sync uses live Server-Sent Events through it. Set
`PUBLIC_URL=https://party.yourdomain.com` so invite links use it even
when you view the party at `localhost`. Setup is a
one-time `cloudflared tunnel login` / `create` / DNS route — see
Cloudflare's guide:
https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/

## How a party works

1. Host opens the party page, signs in with their Audiobookshelf account,
   and clicks **Create party**.
2. Host shares the invite link (or the 6-character room code).
3. Listeners open the link, sign in with **their own** Audiobookshelf
   account, and join.
4. Host searches the library and picks a book. Picker cards show the
   series and number prominently under the title (e.g. **Expeditionary
   Force #3**), plus author, narrator, year and duration when
   Audiobookshelf has them, and results are sorted by series then
   sequence so a series appears in order; standalones follow by title.
   The room header and Catch Up book line show the series number too.
   (If a book shows no series, its Audiobookshelf metadata has none —
   fix it there with Match/Edit and it will appear here.) Everyone taps
   **Join & listen** (browsers require a tap before audio can play), then
   anyone can press play/pause and everyone stays in sync.
5. Host can seek (bar, ±30s, chapter list) and change speed for everyone.
   Volume is per-listener: each person sets their own with the volume
   slider, and it's remembered on their device.
   If the host leaves, the next listener becomes host.
6. Each listener's Audiobookshelf progress is saved to their own account
   every 30 seconds and on pause.

## Catch Up mode (async book club)

Inside a room, the **Live Party / Catch Up** toggle switches your view.
The book is locked to the room in both modes: only the host sees the book
picker and can change the book (the server rejects book changes from
anyone else).

Catch Up is for listening in your own time. It lists every member's saved
Audiobookshelf position for the room's book (time, %, and a progress bar,
furthest first), read server-side from each member's own account — only
the position is shared with the room, never credentials, and passwords
are not stored. Each bar shows how far that listener has got in the main
colour, plus a striped segment in a different colour running from their
position up to the furthest listener's — so whoever is at the back can
see the gap at a glance (the leader's bar is plain, and a legend names
who is furthest). Other listeners also appear as labelled markers above
the player seek bar.

At login everyone can pick an audiobook-themed avatar (🎧 📚 🦉 🐉 …)
from a fixed list; it is shown beside their name in the listeners list,
on the Catch Up bars, and on the timeline markers, and can be changed
in the room at any time. Picking the letter option (or nothing) just
uses their initial. The choice is remembered on their device.

Checkpoints are **personal**: tap **Catch up** beside a listener ahead of
you to lock their current saved position as your own checkpoint. It stays
fixed — it does not drift as they keep listening — until you clear it or
lock a different point, and you can see how far you have to go to reach
it. Treat your checkpoint as your spoiler boundary. Changing the book
clears everyone's checkpoints.

Catch Up has **Player** and **Progress only** views. Player lets you
listen on your own, resuming from your own saved position (seek, speed
and chapters are personal and do not affect the live party); Progress
only hides the player and shows just the positions. Switching to Catch
Up pauses only your own audio; live playback for everyone else is
unaffected, and positions refresh on opening the view, every minute
while it is open, and with the Refresh button.

## Persistent book clubs

Rooms are book clubs, like a group chat: they stay open until the host
closes them fully or the last member leaves. The party screen lists
**Your book clubs** — cover, book and series, member avatars (green dot
= in now, faded = away but still a member), last activity, your
progress and checkpoint — with **Rejoin** to jump straight back in.
Stepping out (**← Book clubs**, closing the tab, switching screens)
keeps your membership, checkpoint and host role; positions refresh from
Audiobookshelf when you return, and playback restores paused.

**Leave book club** removes just you (your checkpoint goes with you;
if the host leaves, the longest-standing remaining member becomes
host). **Close book club** is host-only and deletes the club for
everyone, with a confirmation first. Clubs are saved to `rooms.json`
beside `server.js` (override the path with the `ROOMS_FILE`
environment variable), written atomically, and restored on restart.
The file holds room, book, member and checkpoint data only — never
passwords or Audiobookshelf tokens — and it is gitignored and left out
of release zips, so keep your own copy with your deployment. Deleting
`rooms.json` while the server is stopped deletes all book clubs.

## Server listening dashboard

The app has two screens, switched with the **🎧 Party / 👥 Server
listening** tabs at the top: the party screen is just the party
(start/join, or your room), and the listening list has its own screen
(also at `/server`). Switching screens never leaves a room — it stays
joined in the background.

**👥 Server listening** shows what people on the Audiobookshelf server
are part-way through: each person's books in progress with cover,
series number, progress bar, % and time left, most recently listened
first. Finished books are not shown. The **By person / By book** toggle
regroups the same data — by book, each title lists its listeners
furthest-first. It loads when the screen is shown, refreshes every
minute while shown, and has a Refresh button.

Every book on the list has three ways in:

- **▶ Listen** — your personal player (below), from your saved position.
- **🎧 Listen as Party** — creates a party room with that book already
  locked in and you as host, ready to share the invite.
- **📚 Catch Up to \<person\>** — creates a Catch Up room with that book
  locked in and that person's saved position locked as your personal
  checkpoint (they don't need to be in the room), so you can catch up
  to them. If they aren't ahead of you, the room is still created and
  the app tells you no checkpoint was needed.

Seeing *everyone* needs an **admin** Audiobookshelf account (the app
reads the user list and their saved progress from Audiobookshelf with
your sign-in; only usernames and progress are shown, never passwords or
tokens). With a normal account the dashboard says so and shows just your
own books in progress. People currently signed in to the party show the
avatar they picked; everyone else shows their initial.

### Personal player (separate from party rooms)

Tap a book's **cover**, its title, or **▶ Listen** in the dashboard to
open your own personal player. It is completely separate from Listening
Party rooms: no room is created or joined, nobody is synced or moved,
and any party you are in carries on untouched in the background. The
book starts from **your own** saved Audiobookshelf position — even if
you tapped a book someone else is listening to — with large cover art,
series number, seek bar, play/pause, ±30s, speed, volume and chapters.
Progress saves back to your Audiobookshelf account as you listen (every
15 seconds, on pause/seek, and when you go back). **← Back** returns to
the dashboard. You can also open it directly at
`/listen?book=<itemId>` once signed in.

## Skins

The **Skin** swatches (top right) switch the look: Cosy book-club, Sleek
dark player, Clean minimal, and Dungeon Crawler (gritty dark dungeon with
neon green/purple/orange loot glow and distressed chunky display headings;
uses Kabel if installed on your device, otherwise a heavy condensed system
font — no font files are bundled). A manual pick is remembered on your
device; until you pick one, the skin follows your browser/OS light or dark
setting (Dungeon is manual-only).

## Limitations

- Everyone must be on the **same Audiobookshelf server** with access to the
  same book (each person streams their own copy; no audio is re-broadcast).
- Sync is tight (sub-second to ~1s) but not sample-perfect — fine for
  listening together, not for singing along in the same room (use one
  speaker for that).
- If someone's connection buffers, they may briefly fall behind; the player
  catches up automatically, and their status shows as "buffering".
- Sessions live in memory: restarting the server signs everyone out,
  but book clubs (membership, book, checkpoints) persist in `rooms.json`.
