# sha-app

The **sha** app: one private conversation with **sha, a self-hosted assistant**, which runs on your own computer
([sha-local-llm](https://github.com/axxlabs/sha-local-llm)). It's an installable web app (add it to your home
screen); store versions come later.

**Live at <https://app.sha.axxlabs.ai>**, on a server of its own (separate from the gateway's) that builds
this repo itself: `deploy/update.sh release` follows the newest `release-N` tag signed by a release key (and `main` until the first
release), `deploy/update.sh main <commit>` builds one commit of `main` for <https://staging.app.sha.axxlabs.ai> when
the developer asks. Each builds in a throwaway container after the tests pass, and switches atomically. The commit and the SHA-256 of every file served
are at <https://app.sha.axxlabs.ai/release.txt>, so you can check the live app against a build of this source.
`deploy/hetzner/create.sh` sets the server up.

- **End-to-end encrypted.** Pairing is a QR code from your computer (`sha pair <name>`): a hybrid post-quantum
  handshake (X25519 + ML-KEM-768) bound to a secret that only the QR code carries, then a Double Ratchet with
  ML-KEM steps: a fresh key for every message. The [gateway](https://github.com/axxlabs/sha-gateway) in the
  middle only sees ciphertext.
- **Your history stays yours.** Your computer keeps the conversation; this app keeps only a small cache of
  recent messages, encrypted at rest (30 days by default, down to none, in Settings).
- **It asks before it acts.** Forms and memories come as cards: Approve, Edit (in the card), Decline.
- **No third parties.** No analytics, fonts or scripts from anywhere else; a strict Content-Security-Policy.
  Notifications only ever say "New message from sha" unless your computer is set to send verified previews.

## Develop

```sh
npm install
npm run dev        # http://127.0.0.1:5173 (pair it with `sha pair <name>` from a computer whose config
                   # has app = "http://127.0.0.1:5173")
npm test           # crypto (incl. vectors shared with sha-local-llm), markdown safety, fuzzing
npm run build      # dist/: the app plus dist/sw.js (service worker)
```

`src/crypto.ts` mirrors `sha_local/e2e/crypto.py`. `test/vectors/from_python.json` comes from sha-local-llm
(`scripts/make_vectors.py`); `WRITE_VECTORS=1 npm test` writes `test/vectors/from_ts.json`, which
sha-local-llm's tests verify.

Serve `dist/` from a static origin of its own (not from the gateway) and list that origin in the gateway's
`SHA_GW_APP_ORIGINS`. Crypto needs a secure context: https, or localhost.

## Security

See `SECURITY.md`. The protocol code hasn't had an external review yet.

## Licence

Copyright (C) 2026 Axxlabs Limited. GNU Affero General Public License, version 3 or (at your option) any later
version: see `LICENSE`.
