# Install Voler

Voler runs on any Linux machine with Docker: a computer at home that stays on, a mini PC, or a cheap VPS. It takes about 15 minutes.

## 1. Install and configure (5 min)

```bash
git clone https://github.com/mvoloch/voler.git
cd voler
./setup.sh                 # asks a few questions and generates all the keys
docker compose up -d       # starts the server at http://127.0.0.1:8080
```

Check it: `curl http://127.0.0.1:8080/healthz` should answer `{"ok":true}`.

The Claude API key is optional. Without it, links are sorted by keywords and nothing is judged against your projects. You can also skip it here and paste it later in the **More** tab.

### Language per installation

Compose defaults to English. `UI_LANG` selects the interface. `APP_LANG` controls built-in topics, new AI output and WhatsApp messages. Outside Compose the interface follows `APP_LANG` unless you set `UI_LANG`.

For Brazilian Portuguese with an English reader, choose `en` during setup. Keep the shared `APP_LANG` at `en` or unset, including in the shell. The reader uses it for the browser locale, which can change the page it captures. Create a local `docker-compose.override.yml` next to `docker-compose.yml` before starting Compose. Git ignores this file.

```yaml
services:
  voler:
    environment:
      APP_LANG: pt-BR
      UI_LANG: pt-BR
```

Back up the library before switching languages. On startup the server translates built-in topic names in links, the taxonomy and category changes used by undo. If both spellings exist, it combines subtopics and prefers the destination description. Custom topics, subtopic names and existing AI text stay as written. To switch back, start this version with both settings at `en` before rolling back to an older server. Keep the backup if you need to recover separate topics that were merged.

Other settings are listed in `.env.example`.

## 2. Publish over HTTPS (5 min)

HTTPS is required. Without it, Android does not show Voler in the Share menu, and the iPhone Shortcut does not work away from home. Pick one option:

**Cloudflare Tunnel** (needs a domain on Cloudflare; opens no port on your router)
```bash
cloudflared tunnel route dns <your-tunnel> voler.example.com
```
In the tunnel's config file, add this before the final rule:
```yaml
  - hostname: voler.example.com
    service: http://localhost:8080
```
Restart cloudflared.

**Tailscale Funnel** (no domain needed; the address looks like `machine.your-tailnet.ts.net`)
```bash
sudo tailscale funnel --bg 8080
```

**VPS with a reverse proxy** (Caddy, Traefik, Coolify): point the domain to port 8080 of the container.

Then put the final address in `PUBLIC_URL` in `.env`, set `COOKIE_SECURE=1`, and run `docker compose up -d` again.

## 3. First use (3 min)

1. Open the address and sign in with the long key that `setup.sh` showed (`APP_TOKEN` in `.env`).
2. In the **More** tab, create a sign-in password (8 characters or more). You will use it to sign in on your devices and in the browser extension. The long key keeps working, so you can't lock yourself out if you forget the password.
3. If you skipped the Claude API key, paste it in **More > Claude API key**. Voler tests it before saving.
4. In **More > Edit projects**, describe each project you want your reading judged against, in two lines each.
5. Tap **+** and paste a public link. Within 30 seconds it shows up with a topic and a verdict, such as "Worth reading".
6. Set up your devices: **More > Install on your devices**. Each server serves its own copy of the browser extension at `/extension.zip`.

Sign-in protection: the sign-in page accepts the password or the long key. After 5 wrong attempts from the same IP address, that address is locked out for 15 minutes.

## 4. Automatic reader (optional)

This fills in the text of links that need a login (LinkedIn, X, Instagram, Reddit, paywalled sites) without you doing anything. Read [READER.md](READER.md) first: it uses your accounts, and that has risks.

```bash
docker compose --profile reader --profile login build
docker compose stop reader 2>/dev/null
docker compose run --rm --service-ports reader-login     # open http://127.0.0.1:6080/vnc.html and sign in to the sites
docker compose --profile reader up -d                    # turns the reader on
docker compose logs -f reader                            # follow what it does
```

It needs about 1.5 GB of free memory while it reads. The browser is open only during a round.

## Backup

The server keeps everything in the Docker volume `voler_voler-data`. `docker compose down -v` deletes it. Back up the library daily.
```bash
docker compose cp voler:/data/links.json ./backup-$(date +%F).json
```
`links.json` holds your links, topics, projects, the agent's history and the digests. Files you sent (PDF, Word...) are in `/data/files`; copy that folder too: `docker compose cp voler:/data/files ./files-backup`. Your password hash, the Claude API key pasted in the More tab and the extension credentials are kept apart in `/data/secrets.json`. If you back that file up too, store the copy somewhere private.

You can also download a Markdown list of every link from the app: **More > Export everything**. `/export.json` gives the links, topics and digests as JSON.

## Update

```bash
git pull && docker compose up -d --build
```

## Common problems

| Symptom | Likely cause |
|---|---|
| `docker compose up` complains about `READER_TOKEN` | Run `./setup.sh` first |
| Compose complains about `TRANSCRIBER_TOKEN` | Your `.env` is from before that key existed. Add one: `printf 'TRANSCRIBER_TOKEN=%s\n' "$(openssl rand -hex 24)" >> .env` |
| The server stops right after starting and the log asks for `APP_TOKEN` | `APP_TOKEN` is missing or shorter than 16 characters: run `./setup.sh` |
| Everything goes to "Other" and there are no verdicts | The Claude API key is missing or wrong: check **More > Claude API key** and `docker compose logs voler` |
| Sign-in says to wait | 5 wrong attempts from your IP address (or 30 from all addresses together): wait 15 minutes |
| Android does not show Voler in the Share menu | The app was not installed from Chrome, or there is no HTTPS |
| The reader says "the site asked for login" | The session expired: run the login step again |
| Links disappear | Stop writes and check that `voler_voler-data` is mounted at `/data` |

## Deployment tests

The Compose check in `node --test test/*.test.js` uses Python 3 with PyYAML to read the configuration without loading secrets.
