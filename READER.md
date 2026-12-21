# Automatic reader

The server reads most sites on its own. It can't read pages that need a login, such as LinkedIn and Instagram posts, parts of Reddit, and paywalled sites. For those links there are three options, from the safest to the most automatic:

1. **Browser extension** (computer): sends the text of the page you are looking at, while you are signed in. Turn on **Allow auto-complete** in its settings and links saved from your phone without text get completed when you open them on the computer.
2. **Screenshot** (phone): share a screenshot of the page and Claude reads the image.
3. **Automatic reader** (this document): a browser in a container opens those links for you.

## How it works

The reader is the `reader` service in `docker-compose.yml`, under the `reader` profile. The code is in `reader/reader.js`.

- Every 10 minutes (`READER_INTERVAL_MINUTES`) it asks for the reader queue (`GET /api/links?readerQueue=1`). All pending owner rereads come first, including read and archived links, followed by up to 30 other unread links awaiting text.
- It opens each one in Chromium with its own profile, where you signed in once.
- It extracts the text. If the post points to an outside article, it reads the article too.
- It sends the text back to the server, which sorts and judges it. A carousel caption with at least 400 meaningful characters goes to `POST /api/links` with `captureStatus: "partial"` in one request. Shorter captions go to `POST /api/links/:id/reader` with `status: "partial"` and leave `needsContent` unchanged. Both ways of marking a capture require the owner or reader without a device credential (403 otherwise).
- Partial captures block automatic discard. In the item details, **Accept as is** sends `PATCH /api/links/:id` with `acceptCapture: true` to clear the warning and finish the capture. **Read again** sends `needsContent: true` to clear the warning and keep discard blocked while waiting for text. The same two buttons appear when a reread is still waiting and the item already has text, for example after the reread hit a login. Both controls require the owner. A reader submission of at least 400 characters finishes the wait even if the saved text is longer. The longer copy stays and a new partial flag still blocks discard.
- It closes the browser when the round ends.

Limits, so it looks like a person reading and not a bot:
- it only opens links you saved; it does not scroll feeds, like or click anything;
- no daily cap per site by default; set `READER_PER_SITE_PER_DAY` to a number to add one;
- a pause of 20 to 60 seconds between pages;
- at most 3 tries per link, at least 6 hours apart. If the owner's `rereadRequestedAt` in the link list is newer than the last attempt in `/state/reader.json`, the next round starts at try 1 without waiting. Later attempts follow the usual limits. The per-site cap still applies and the saved `count` and `last` fields keep their original format. The server clears `rereadRequestedAt` when the wait ends. Against a server that ignores `captureStatus` (older version), the reader sees no partial flag in the reply and sends `status: "partial"` the old way.
- if a site asks for a login or a security check, it stops on that link and the app shows why. The possible reasons are "the site asked for login", "the site asked for a security check" and "the page came back almost empty".

## Audio

Video posts (Instagram reels, LinkedIn and X videos) have little text, so the reader also listens to them. The `transcriber` service (same `reader` profile) downloads the audio and turns it into text on your own machine with faster-whisper; nothing is sent to an outside service. The text is added to the post as "Audio transcript:". If the audio can't be transcribed, the post says why (`[audio not transcribed: ...]`).

- The reader passes the site's cookies to the transcriber with each request, so private videos open. They are used for that one download and deleted with the audio.
- Only audio up to 20 minutes is read (`MAX_AUDIO_SECONDS` in the transcriber). The model is `WHISPER_MODEL` (default `large-v3-turbo`) and uses `WHISPER_THREADS` CPU threads (default 4). The first run downloads the model into the `whisper-models` volume.
- Carousels of images are not read.
- The transcriber has no published port. It requires a separate `TRANSCRIBER_TOKEN` shared with the reader. Generate it independently of `READER_TOKEN` and keep it out of `CLIENT_TOKENS`.
- The reader and transcriber use only the internal Compose network. Chromium, media downloads and model downloads use `http://egress:3128`. The proxy accepts public destinations on ports 80 and 443 and rejects a name if any address is internal. Chromium has no bypass: it never talks to `voler` or `transcriber` (the reader process does, with Node), so a link to an internal name is refused by the proxy too. Manual login (`reader-login`) and an existing Chrome (`READER_CDP_URL`) keep their own network settings.

The reader signs in to Voler with `READER_TOKEN`. That key must also be in `CLIENT_TOKENS` as `reader:<token>`. `setup.sh` does both for you.

## Risks (read before turning it on)

- **Terms of service.** LinkedIn, Instagram and X forbid automated access. Even at low volume, the account used can be restricted. Think about using a secondary account for the reader.
- **Your sessions are stored in the `reader-profile` volume.** Anyone with access to the machine has access to those accounts. Use a machine that is yours, not a shared one.
- **A home IP address is better than a server IP address.** Sites distrust traffic that comes from data centers.

## Sign in to the sites (once)

The login screen is the `reader-login` service, under the `login` profile.

```bash
docker compose stop reader
docker compose run --rm --service-ports reader-login
```

Open `http://127.0.0.1:6080/vnc.html` (or the address set in `LOGIN_BIND`), sign in to each site, and close the browser window. Then run `docker compose --profile reader up -d`.

To sign in from another computer without exposing the screen to the internet, set `LOGIN_BIND` to a private IP address (for example, the machine's Tailscale address) or use an SSH tunnel: `ssh -L 6080:127.0.0.1:6080 user@machine`.

## Use a Chrome you already have

If you already have a Chrome with your sessions, started with `--remote-debugging-port`, set `READER_CDP_URL` (for example `http://127.0.0.1:9223`) and the reader uses that browser instead of opening its own. In this mode, sign in to the sites directly in that Chrome; `reader-login` is not used. Anyone who can reach that port controls the whole browser, with every signed-in account. Use it only on your own machine or private network, and never point it at a browser that another automation is using.
