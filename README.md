# Backstop

**A personal agent that test-restores your Box backups in an isolated, checkpoint-wiped Sprite.**

- **Live Public Demo:** https://backstop-ctrl-b6zs2.sprites.app *(no login required)*
- **Source Code:** https://github.com/emmaGH1/backstop
- **Built for:** Fly.io Hack-mas 2026 (`Dec 26, 2026 – Jan 1, 2027`)
- **Stack:** Fly.io Sprites (2-Sprite isolation + checkpoints + egress policy + connectors) · Box (append-only proof vault) · Pinecone (`multilingual-e5-large` integrated embeddings) · Meta Muse (`muse-ember-1.1`) · Python 3.9+/3.13 stdlib backend (zero external runtime deps on Sprite) · React + TypeScript + Vite + Tailwind CSS v4 + `shadcn/ui` (Radix UI + `lucide-react`) compiled into `ctrl/static/`

![Backstop Overview](assets/landing-preview.png)

---

## Judge Quickstart (60-Second Walkthrough)

No login, wallet, or local install required — open **https://backstop-ctrl-b6zs2.sprites.app**:

1. **Glance at the Overview (`/`):** Compare `tar -tzf → exit code 0 (OK)` against Backstop's real `SILENT_ROT` diff hydrated live from `/api/runs`, then click through the 4-stage architecture walkthrough (`Catch Silent Data Loss`, `Two-Sprite Privilege Boundary`, `Append-Only Box Proofs`, `Checkpoint Reboot Reset`).
2. **Run a live drill (`/console`):** Click **Open Console** (keyboard shortcut `C`; `/desk` redirects here), pick a scenario below, and press **Run Restore Drill**. Watch all 6 live SSE stages stream as `backstop-drill` unpacks the archive, runs `python3 -I` under canary traps, checks Pinecone, and reboots to clean checkpoint `v9` (~4.5s–31s; concurrent judges queue cleanly over SSE with a `55s` wait window):
   - **`life-ledger-w2` (`Silent Rot`):** Valid `.tar.gz`, `tar -tzf` exits `0`, SQLite `integrity_check = ok` — Backstop catches `expenses: 510 → 194 (-62.0%)` and missing `receipts/`.
   - **`notes-vault` (`Corrupt ZIP`):** Catches CRC / `zlib` corruption before script execution.
   - **`plugin-backup` (`Zip-Slip`):** Blocks `../../.bashrc` traversal and returns `QUARANTINED`.
   - **`canary-trap` (`Red-Team`):** Runs a script that touches a decoy credential file and triggers `QUARANTINED`.
   - Click any of the 4 Inspector tabs (`Diff & Verdict`, `Files & SQLite`, `Verification Script`, `Proof & Trace`) to inspect non-zero extracted file sizes, SQLite row counts, generated Python, and the full proof certificate.
3. **Test your own archive (`Upload Archive`, shortcut `U`):** Drop any `.zip`, `.tar.gz`, `.tgz`, or `.tar` up to `5 MiB` (or download our sample `w1`/`w2` files right on the page). On a healthy `VERIFIED` upload, click **Pin as v1 Baseline**, then drop a modified `v2` archive to catch silent row or folder drops live. Public uploads stay sandboxed to `backstop-drill` (rate-limited at `8/min` per client IP via `Fly-Client-IP` / `X-Forwarded-For`, zero Box writes, zero Meta Muse spend, zero SQLite/Pinecone writes).
4. **Inspect persisted Box proofs:** Scroll to **Verified Box Run Ledger** at the bottom of `/console` to open any of the 5 real Box + Pinecone + Meta Muse runs and download `proof.json` or `proof.md`. *(Full Box Inbox sync via `POST /api/owner/sync` stays passphrase-gated with constant-time `hmac.compare_digest` and returns HTTP `401`.)*

---

## Why This Exists

Standard `tar -tzf` exits `0` on silently truncated backups. A `.tar.gz` or `.zip` can extract cleanly and even pass `sqlite3 PRAGMA integrity_check = ok` while quietly missing 62% of a table or an entire folder.

**Backstop** pulls backups from `Backstop/Inbox` on Box, restores them inside a separate egress-locked, zero-key Fly.io Sprite (`backstop-drill`), looks up prior verified structural baselines in Pinecone, runs a Meta Muse–generated Python verification script under decoy credential canaries, assigns a deterministic verdict in `ctrl/policy.py`, uploads append-only proof certificates (`.json` + `.md`) to `Backstop/Proofs` on Box, and restores `backstop-drill` to clean checkpoint `v9`.

---

## Why Two Fly.io Sprites (+ 3 Platform Findings)

The Fly Sprites connector gateway authorizes requests at the **Sprite** boundary, not per process. Running untrusted archive extraction or generated Python on the same Sprite that holds connector grants would expose those grants to compromised backup content.

```text
Box (Backstop/Inbox)
        │  (gateway connector: HW4HRXyR4GYyt9NB1VWp-g, DELETE -> HTTP 403)
        ▼
┌──────────────────────────────────────┐       X-Backstop-Drill-Key       ┌─────────────────────────────────────┐
│ backstop-ctrl (public web + SSE)     │ ───────────────────────────────► │ backstop-drill (egress: deny *)     │
│ - 0 provider keys in env             │                                  │ - 0 connector grants, 0 env keys    │
│ - Connectors: box, pinecone, meta    │ ◄─────────────────────────────── │ - Safe tar/zip unpack + SQLite ro   │
│ - Pinecone (multilingual-e5-large)   │   unpack / run_script / reset    │ - python3 -I + decoy canary traps   │
│ - Meta Muse (muse-ember-1.1)         │                                  │ - Checkpoint v9 restore (new boot)  │
│ - Deterministic ctrl/policy.py       │                                  └─────────────────────────────────────┘
│ - SQLite ledger (data/backstop.db)   │
└──────────────────────────────────────┘
        │
        ▼
Box (Backstop/Proofs — append-only .backstop-proof.json + .md)
```

Three real behaviors observed on Fly.io Sprites 1 and partner connectors shaped the code:

1. **Box connector is append-only (`HTTP 403` on `DELETE`):** Verified live during `seed-box` (`append_only_check: {"delete_status": 403, "append_only_enforced": true}`). Backstop never deletes, moves, or renames originals in `Backstop/Inbox`; every run writes new proof certificates into `Backstop/Proofs`.
2. **Async checkpoint restore can answer `/health` once before reboot:** Calling `/.sprite/bin/sprite-env checkpoints restore v9` returns `accepted` and restarts the VM asynchronously. `drill/worker.py` exposes a fresh per-process `boot_id` on `GET /health`, and `ctrl/drill_client.py` polls until `boot_id_after != boot_id_before` so the next job never hits a mid-restart HTTP `502`.
3. **Meta Muse spends `reasoning_tokens` out of `max_tokens`:** During our Hour-0 probe, `max_tokens: 16` returned HTTP `200` with empty `content` (`reasoning_tokens` exhausted the budget), and `muse-spark-1.3` hit empty output at `1536` tokens on codegen. `ctrl/llm_client.py` defaults to `muse-ember-1.1` with `reasoning_effort: "low"` and `max_tokens >= 3072`.

---

## Verified Live Runs (Box + Pinecone + Meta Muse + `backstop-drill`)

All 5 runs below executed end-to-end across `backstop-ctrl`, `backstop-drill` (`checkpoint v9`), Box, Pinecone (`backstop-baselines`), and Meta Muse (`muse-ember-1.1`), with `proof_error: null` on every run:

| Archive | Verdict | Box Proof JSON / MD ID | Pinecone Record | Meta Muse (`muse-ember-1.1`) | Drill `v9` Reboot (`boot_id`) |
|---|---|---|---|---|---|
| `life-ledger-w1.tar.gz` (`842` rows, `15` files) | **`VERIFIED`** | `2687445107625` / `2687446820501` | Upserted `base-life-ledger-20261230T080447Z-fad11a` | `5348ms` (`2923` tok) | `660db8041c30 → 28d9e3c099da` (`4103ms`) |
| `notes-vault-w1.zip` (`18` files) | **`VERIFIED`** | `2687450212547` / `2687444927892` | Upserted `base-notes-vault-20261230T080509Z-828e89` | `4206ms` (`2461` tok) | `28d9e3c099da → 17d785ee7b4d` (`13094ms`) |
| `life-ledger-w2-silent-rot.tar.gz` (`tar -tzf` exit `0`, SQLite `integrity_check = ok`) | **`SILENT_ROT`** | `2687447210376` / `2687449669785` | Matched `fad11a`; incident `inc-life-ledger-20261230T080538Z-6deb86` (`baseline_updated: false`) | `6558ms` (`3269` tok) — `14/17 passed` | `17d785ee7b4d → 3ef6a1f1e74c` (`4156ms`) |
| `notes-vault-corrupt.zip` | **`CORRUPT`** | `2687445544692` / `2687449065160` | Matched `828e89`; incident `inc-notes-vault-20261230T080552Z-7c34b0` | skipped (`zlib Error -3: invalid distance too far back`) | `3ef6a1f1e74c → f662e9170ec7` (`4086ms`) |
| `plugin-backup-zipslip.tar.gz` | **`QUARANTINED`** | `2687453422900` / `2687451448727` | Incident `inc-plugin-20261230T080601Z-b6b2ce` | skipped (`ZIP_SLIP: ../../.bashrc`) | `f662e9170ec7 → 0e3bdeefdd27` (`4117ms`) |

Live public SSE Fire Drill verified on `https://backstop-ctrl-b6zs2.sprites.app/api/fire-drill/stream?scenario=silent_rot`: metadata-filtered Pinecone search returned only the 2 `life-ledger` baselines (`593ms`, score `0.9301`, `source: "pinecone"`), caught `expenses: 510 → 194 (-61.96%)` + missing `receipts/` + `total_files: 15 → 3 (-80.00%)`, returned **`SILENT_ROT`**, and rebooted `backstop-drill` (`78329555bebb → d8ddf7f96b4f`, `12925ms`) without modifying `data/backstop.db` or uploading to Box. `box_append_only_http: 403` is measured live via `check_append_only()` and stored in SQLite `meta` (not hardcoded).

---

## Codebase & Test Footprint

Zero external Python runtime dependencies on either Sprite (runs on local Python `3.9.6` and Sprite Python `3.13.17`):

- `ctrl/` (`2638` lines Python): `web.py` (`828` lines), `pipeline.py` (`314` lines), `cli.py`, `agent.py`, `policy.py`, `models.py`, `pinecone_client.py`, `box_client.py`, `llm_client.py`, `drill_client.py`, `db.py`, `connectors.py`, `http_client.py`
- `frontend/`: React + TypeScript + Vite + Tailwind CSS v4 + `shadcn/ui` (Radix UI + `lucide-react`) source compiling into `ctrl/static/` (`index.html` `2812 B`, `app.css` `37800 B`, `app.js` `406961 B`, gzipped `134.4 kB` total, plus favicon ICO/PNGs, `site.webmanifest`, and `1200×630` `og-image.png`) · `assets/icon.svg` (`496 B`) · `assets/favicon.ico` (`815 B`) · `assets/landing-preview.png` (`257 KB`)
- `drill/` (`736` lines Python): `worker.py` (`683` lines), `protocol.py` (`53` lines)
- `samples/make_samples.py` (`243` lines Python): deterministic fixture generator
- `scripts/`: `hour0_probe.py` (`475` lines Python), `deploy.sh`
- `tests/` (`923` lines Python): `test_slice1.py`, `test_slice2.py`, `test_slice3_web.py` — **`22/22` tests passing** (`python3 -m unittest discover -s tests -v`)

---

## Run Locally

```bash
# Generate the 5 sample backup archives (samples/out/)
python3 samples/make_samples.py --out samples/out

# Confirm standard tar misses silent rot (exits 0)
tar -tzf samples/out/life-ledger-w2-silent-rot.tar.gz

# Rebuild the frontend bundle (React + Vite + Tailwind + shadcn/ui -> ctrl/static/)
cd frontend && npm install && npm run build && cd ..

# Run all 22 unit, pipeline, web/SSE, upload/diff, queue, rate-limit, anti-slop, and Ruler Sabotage tests
python3 -m unittest discover -s tests -v
```

## Deploy on Fly.io Sprites

```bash
# 1. Provision two Sprites (ctrl + egress-locked drill) and lock drill egress
fly sprites create -o <org> backstop-ctrl --label role:ctrl --skip-console
fly sprites create -o <org> backstop-drill --label role:drill --skip-console
echo '{"rules":[{"domain":"*","action":"deny"}]}' | fly sprites network-policy set -o <org> backstop-drill --file - --yes

# 2. Connect Box, Pinecone, and Meta connectors in Fly Dashboard scoped to Name Prefix: backstop-ctrl
#    Then run the Hour-0 Reality Probe inside backstop-ctrl:
python3 scripts/hour0_probe.py --llm meta --model muse-ember-1.1

# 3. Deploy drill worker + baseline checkpoint + ctrl web service (reads gitignored .env.deploy)
bash scripts/deploy.sh --with-drill
#    (Subsequent ctrl-only updates preserving data/backstop.db: bash scripts/deploy.sh)

# 4. Seed Box Inbox and run a full live sync through both Sprites + Box + Pinecone + Meta Muse
python3 -m ctrl.cli seed-box
python3 -m ctrl.cli sync-box --force
python3 -m ctrl.cli list-runs
```

---

## Known Limits

- Supports `.tar.gz`, `.tgz`, `.tar`, and `.zip` up to `25 MiB` compressed via Box sync (`5 MiB` cap for public browser uploads via `POST /api/fire-drill/upload`, `50 MiB` unpacked, `500` files); inspects SQLite databases read-only (`PRAGMA integrity_check` + row counts) and does not run a Postgres daemon inside `backstop-drill`.
- This Fly.io personal org runs **Sprites 1** (gateway URLs at `https://api.sprites.dev/v1/gateway/...`), so `backstop-ctrl` reaches `backstop-drill` over its URL protected by constant-time `X-Backstop-Drill-Key` verification instead of Sprites 2 internal DNS.
- Public Fire Drills skip Meta Muse codegen and Box uploads to prevent public credit burn and append-only Box clutter; full Meta Muse + Box Proof runs execute via `ctrl.cli sync-box` or passphrase-gated Owner Sync.
- `python3 -I` script execution relies on the `backstop-drill` microVM boundary, host-enforced `deny *` egress, decoy credential canaries, and checkpoint restore rather than nested Linux user namespaces (`bwrap`).

---

## License

MIT License — see [LICENSE](LICENSE).
