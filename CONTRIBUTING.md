# Contributing

Bug reports, fixes and translations are welcome. For a large change, open an issue first so we can agree on the approach.

## Run it locally

You need Node.js 22 or later. The Compose tests also need Python 3 with PyYAML (`pip install pyyaml`).

```bash
npm ci
npm test
APP_TOKEN=local-development-key npm start     # http://localhost:8080
```

Data goes to `data/`, which Git ignores. Without a Claude API key, Voler sorts by keywords and gives no verdicts.

## Before you open a pull request

- `npm test` passes. Tests start their own servers on free ports, so they can run while Voler is open.
- New behavior has a test.
- Interface text exists in English and Brazilian Portuguese (`public/i18n.js`, `src/i18n.js`). A test checks that no key is missing.
- Code and comments are in English.
- No personal data, keys or real saved links in code, tests or screenshots.

Voler has few dependencies on purpose. Explain in the pull request why a new one is needed.
