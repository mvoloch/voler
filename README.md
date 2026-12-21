# Voler

**English** · [Português](README.pt-BR.md)

Save everything without guilt. Read only what matters.

Voler is a self-hosted reading inbox with an AI that judges every link you save: is it worth your time, and for which of your projects? You share links from your phone or right-click in your browser. Voler reads each one, sorts it by topic and date, and gives a verdict (**worth reading**, **maybe**, **skip**) with a one-line reason and a concrete next step.

> Status: early. It works end to end on a single machine. Set `UI_LANG` to `en` or `pt-BR` for the interface. Compose defaults to [English](DEPLOY.md#language-per-installation). Otherwise it follows `APP_LANG`, which sets default categories and AI output. Contributions are welcome.

## What it does

- **Capture from anywhere.** Android share menu (installable web app), iPhone/iPad Shortcut, a Chrome/Edge extension with right-click, a bookmarklet, any AI agent via MCP, or plain HTTP. Forward any email to your Voler address. On Windows, **Send to > Voler** in File Explorer and a clipboard shortcut (Ctrl+Alt+V) work from any app. Links, posts, screenshots and files: PDF, Word, PowerPoint and WhatsApp chat exports, up to 50 MB, kept on your server with an extract in the list.
- **Sort automatically.** Topic, sub-topic, format, reading time, publish date, tags and a one-line summary.
- **Judge against your projects.** You describe your projects in two lines each. Every item gets a score per project, a verdict and an action, for example "test this variable in project X".
- **Make it actionable.** An action plan per item: key takeaways, where it applies in each project, next steps, a ready task, and one-tap actions: share, ask Claude or ChatGPT, or hand it to one of your AI agents, who reports back on the item.
- **Read now.** Picks the best three items for the time you have: 5, 15 or 30 minutes.
- **Weekly curator.** An agent tidies topics, writes the descriptions the classifier reuses, and sends a short digest. Every change is logged and can be undone; items you moved by hand stay put.
- **Login-walled sites without sharing passwords.** The browser extension sends the text of the tab you are already logged into; on mobile, share a screenshot and Claude reads it. An optional reader container can open those links in its own logged-in browser (read [READER.md](READER.md) for the risks first).
- **Connect your assistants.** MCP server, OpenAPI spec for ChatGPT Actions, signed webhooks and per-assistant API keys. See [INTEGRATIONS.md](INTEGRATIONS.md).

## Quick start

Requirements: a Linux machine or VPS with Docker. An [Anthropic API key](https://console.anthropic.com) is optional; without it, sorting falls back to keywords and there are no verdicts.

```bash
git clone https://github.com/mvoloch/voler.git && cd voler
./setup.sh               # asks for the language, your public URL and API key; generates the keys
docker compose up -d     # http://127.0.0.1:8080
```

Then publish it over HTTPS (Cloudflare Tunnel, Tailscale Funnel or a reverse proxy) so phones can share to it. Sign in with the long key that `setup.sh` shows, then create a shorter password in the **More** tab. You can also paste the Claude API key there. Full guide: [DEPLOY.md](DEPLOY.md).

## Cost

Defaults are tuned to be cheap: Claude Haiku to sort, Claude Sonnet to judge and curate, curator once a week. Rough estimate for 40 links a month: US$ 3 to 5. This is an estimate, not a measurement. Models are configurable per task.

## How it is built

Node.js 22 with no web framework, one JSON data file (back it up by copying it), vanilla JS front end, Playwright for the optional reader. See `src/` and the tests in `test/` (`npm test`).

## Security

- One user. You sign in with the long key (`APP_TOKEN`) or with the password you set in the **More** tab. After 5 wrong attempts from the same IP address, that address is locked out for 15 minutes.
- The browser extension signs in with your password and gets its own credential, one per browser. It can only list and save links, and you can revoke it in the **More** tab. Each server serves its copy of the extension at `/extension.zip`.
- Each assistant has its own key in `CLIENT_TOKENS` and can't delete, export or run the agent.
- The password is stored only as a salted scrypt hash. The password hash, a Claude API key pasted in the app and the extension credentials are kept in `secrets.json`, apart from your data file.
- The server does not fetch addresses on your internal network (localhost, 10.x, 192.168.x, cloud metadata), even after redirects. Page text is treated as untrusted data.
- Known limit: any site can open `/share?url=...` in a browser where you are signed in and add a link to your list. It can't read or delete anything.

## Privacy

Everything runs on your machine. The text of the pages and screenshots you save is sent to the Anthropic API for sorting and judging. Nothing else leaves your server unless you configure webhooks or assistants.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). To report a security problem, follow [SECURITY.md](SECURITY.md) instead of opening an issue.

## License

[MIT](LICENSE)
