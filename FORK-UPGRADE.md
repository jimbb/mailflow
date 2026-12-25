# Upgrading the MailFlow fork

The `body-cache-v4.7.0` release branch incorporates upstream tag `v4.7.0`, commit `01d5bf62a9e75ddb09331b6e01f3e36b6f7d394e`, and the previous `body-cache-v4.5.1` branch. Keep feature PRs based on the current `body-cache-v*` branch. Keep the previous release branch and the two deployed image IDs available for rollback.

## v4.7.0 preservation matrix

| Feature | Upstream v4.7.0 | Behavior on the release branch |
| --- | --- | --- |
| Auto-expanding AI prompt | Single-line prompt | Shared textarea sizing for the full composer and the inline reply, including keyboard and mobile behavior |
| Recipient paste | Splits quoted comma-separated lists (`#806`, `#807`) | Unified parser keeps those splits and strips `mailto:` links and their metadata. Includes the later parser hardening in `c2f70741`. |
| Composer slash prompt | AI actions without an empty-line trigger | `/` opens the prompt above the send bar with the existing keyboard and editing-mode rules. |
| AI Write draft instructions | Write draft action | Instructions, current draft, subject and recipients are included. Other rewrite actions stay immediate. |
| AI model fallback | One model per configured connection | Ordered fallback for request failure, empty response and pre-output stream failure. Admin connection tests check each model. |
| Inline quick reply | Full composer reply | Thread-docked reply, Reply all, signature, keyboard send and pop-out, using the current undo timing setting. |
| Inline quick reply AI | No inline AI editor | Multi-line and slash prompt, rewrite actions and Undo for applying text. |
| Inline quick reply drafts | Full composer draft handling and autosave preference | Reuses and saves compatible Drafts, with attachment and recipient changes handed to the full composer. The autosave preference applies to both composers. |
| Open newly sent reply | Thread views can show Sent | Local sends open and scroll to their synced reply for both composers. |
| Sent conversations in Inbox | All Inboxes includes separate folder-role views (`#856`) | Optional Sent inclusion is scoped to threaded Inbox. Gmail archive dismissal keeps archived threads out. Separate Sent, Drafts and Archive views use their actual role folders. |
| Live Sent refresh | Existing sync events | Sent sync refreshes the Inbox and an open conversation in place. |
| Desktop conversation subject | Upstream `bb78dccc` | Upstream heading and tests. |
| Opening a thread reads all unread messages | Upstream `e52c5266` | Upstream handler cooperates with threading and search scope. |
| Duplicate conversation rows | Upstream `#823` and `a619a810` | Shared row identity and deduplication, with role-view Undo and fork threaded search. |
| New unread mail stays on top | Upstream reinserts the open row | A missing open row is placed by the active list sort, so newer mail stays above it in date-descending order. |
| Failed count confirmation | Upstream `3e52fece` | Upstream optimistic-count grace period and retries, with fork cache and Sent event handling. |
| iOS PWA attachments and view restore | Android download bridge (`#857`) | iOS uses the native share sheet and restores search and message view on reload. Browser and Android use upstream download handlers. |
| PWA instant boot | Service worker for push | Asset and app-shell cache plus bounded per-user IndexedDB mailbox cache. Sign-out, lock, user changes and 401 clear private cached data. |
| Web Push preview and stacking | Push size limits, mute, action buttons and clearing handled cards | Adds bounded body previews and per-message tags. A handled card can be cleared independently. |
| Search chips | Search grammar and Escape exits search | Existing quick filters and operator highlighting, with upstream Escape behavior. |
| Threaded search | Flat search results | Optional grouping and paging by thread, with existing deduplication and draft rules. |
| Unread filter in search | Upstream `2197d4d2` | Upstream query operator applies to both flat and threaded search. |
| CJK body search | English and simple FTS | Substring search for unspaced scripts, including valid single-character terms. |
| Indexed all-account search | Per-row body FTS | Scoped indexed body lookup and migration `0082_message_search_fts_index`. |
| Body caching | On-demand bodies and snippet index | Preserves scheduled newest-first Gmail backfill, persisted attempts and Gmail/Purelymail arrival prefetch. |
| Gmail without COMPRESS | Default compression | Gmail still skips COMPRESS to fit the connect deadline when throttled. |
| Outlook and Hotmail | Recognizes IMAP-off guidance and retires old pooled OAuth sessions | Keeps Microsoft mailbox cap, refusal backoff, foreground IDLE fallback, bulk flag refresh throttle and optional DNS routing under account-host TLS. |
| Gmail session cap | `#805` reduces pool and reuses it for probes | Keeps six total sessions per mailbox. |
| Threaded Inbox speed | Thread ordering and conversation stars | Index-ordered window for eligible views, exact fallback, bounded counting, pool JIT disabled and idle composer preload. |

## Release gate

1. Read `FORK.md` and compare the exact upstream release to the prior fork. Keep upstream history and the old fork migrations by filename. Review dependency updates required by the release audit. This branch uses the upstream `7ab7599a` parse5 update and upgrades htmlparser2 and sanitize-html to pick up patched parser dependencies while keeping MailFlow at v4.7.0.
2. On a dedicated remote dev host use Node 22 and PostgreSQL 16. For `backend`, run `npm ci`, `npm run lint`, `npm run lint:plugins`, `node --check src/index.js`, `MAILFLOW_TEST_DATABASE_URL=… npm test`, and `npm audit --omit=dev --audit-level=high`. For `frontend`, run `npm ci`, `npm run lint`, `npm test`, `npm run build`, and the same audit. Run `backend/scripts/verify-count-integrity.mjs` with a separate disposable `count_integrity_test` database. Use synthetic mail and test users.
3. Restore a synthetic dump made with the previous version's migrations and apply the new migrations. Confirm account IDs, preferences, cached rows and push subscriptions survive, and rerunning migrations is a no-op. On this upgrade expect `0082_notification_webhook_link`, `0083_email_accounts_notifications_enabled`, and `0084_email_accounts_sieve`. The fork's `0082_message_search_fts_index` keeps its original filename.
4. Exercise the release images against the disposable DB, including account/role lists, search, and PWA and AI regressions. Build both Dockerfiles from the gated commit with `BUILD_SHA` and `VITE_BUILD_SHA` set to that commit. `scripts/release.sh` cuts upstream version tags on `main`; the fork already gets its version from the merged release tag.

## Deploy and roll back

1. Record the running image IDs, the active Compose files and the existing data volumes. Take a PostgreSQL custom-format `pg_dump` on the live host before replacing any container. Keep it in a private directory. Check the dump size, `pg_restore --list`, and restore it into isolated PostgreSQL with no public listener. Record the backup timestamp and checksum privately.
2. Load the tested images and pin their tags in the existing fork image override. Use the same Compose project, volumes, environment, network and ingress. Compare the resolved image list and recreate backend and frontend only. Migrations run at backend startup. Keep the old override with the previous image tags.
3. Check both health states, the HTTPS route, `/api/version`, frontend asset stamp and migration ledger. Check account sync using read-only health signals and aggregate DB checks. Preserve the session, encryption and VAPID keys and compare the database-backed account, sync, configuration and push state without printing mail or credentials.
4. For an application rollback after these additive migrations, use the saved Compose override with the old images and recreate backend and frontend against the live volumes. Only restore the pre-upgrade dump into an isolated database. A production database restore requires reconciliation of changes since the snapshot, including newly received mail, before switching databases.
