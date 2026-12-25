# What this fork adds

This is a fork of [maathimself/mailflow](https://github.com/maathimself/mailflow). The branch
`body-cache-v4.7.0` is upstream **v4.7.0** plus the changes below, and is the branch this fork
runs. `main` is not used.

Each entry names the fork pull request (`#n`, in this repo) and, where one was opened, the
upstream pull request (`upstream #n`). Entries marked "in upstream vX" landed upstream and ship in
that release, so an upgrade to it drops the fork's copy; every other entry has to be carried over.

Keep this file current: a pull request that adds a feature to this fork adds its entry here.
See [the upgrade runbook](FORK-UPGRADE.md) for the v4.7.0 preservation matrix and release checks.

## Compose and AI

- **Multi-row auto-expanding AI prompt input** (#27, fork only). The composer's AI instruction
  box (`ComposeAiPanel`, used for Reply with AI and Write draft on desktop and mobile) is a
  multi-row `<textarea>` that auto-expands up to 144 px (scrolling vertically past that cap) and
  shrinks back when cleared or reopened, using the same border-box-aware auto-resize helper as
  the inline quick reply (`Enter` generates, `Shift+Enter` inserts a newline). Code:
  `frontend/src/utils/textareaResize.js`, `frontend/src/components/ComposeModal.jsx`,
  `frontend/src/components/InlineQuickReply.jsx`.
- **Pasting `mailto:` links strips the prefix automatically** (#24, upstream #925). Copying an
  email link and pasting or dropping it into To, Cc or Bcc strips the `mailto:` scheme (as well
  as percent-encoding and non-recipient query parameters like `?subject=`), extracts any `?to=`
  addresses, and splits multi-address pastes into individual chips while keeping commas inside
  quoted display names intact. Code: `frontend/src/utils/recipientInput.js`.
- **`/` opens the AI prompt, at the bottom of the composer** (#18, fork only). Typing `/` on an
  empty line of the rich editor opens the AI prompt instead of typing the character: Reply with
  AI in a reply, Write draft otherwise. The prompt now sits at the bottom of the composer, above
  the send bar (and at the bottom of the mobile sheet), not above the editor. Enter generates;
  Escape, or Backspace on an empty instruction, returns to the editor. The empty editor's
  placeholder reads "Type / to write with AI…". `/` anywhere else types normally; IME input,
  HTML-source and plain-text modes are left alone. Code: `frontend/src/utils/aiSlashPrompt.js`.
- **Write draft takes an instruction** (#4, #18, fork only). Write draft opens an instruction box
  like Reply with AI, and writes from the instruction, the subject, the recipients and whatever
  is already typed in the body, keeping every fact from it. Before, it read only the subject and
  recipients and Apply replaced the typed notes. Improve, Shorten and Fix grammar still run at
  once. Code: `frontend/src/utils/aiDraft.js`.
- **Fallback list of AI models** (#12, fork only). The admin API connection's model field takes
  a comma-separated list, tried in order: a request moves to the next model on an error status,
  a network error or timeout, or an empty completion (a stream only while nothing has been shown
  yet). The connection test checks every listed model and names the ones that fail.

## Inline quick reply

- **Quick reply inside the conversation** (upstream #809). A reply box docked at the bottom of
  the conversation pane: Reply / Reply all, pop-out to the full composer, Ctrl/Cmd+Enter to
  send, the signature toggle, undo send. Setting: Appearance → Layout → Threading → "Inline
  quick-reply in conversations" (on by default).
- **AI in the quick reply** (#8, fork only). The sparkle button writes the reply from the
  conversation and an instruction, building on what is already typed, with Undo; a menu adds
  Improve, Shorten and Fix grammar. The instruction is multi-line, sits below the reply box, and
  opens with `/` typed on an empty line of the reply (#22), as in the composer, whose hint the
  empty reply box shows.
- **Close button and drafts** (#8, fork only). The quick reply saves to and autosaves into the
  Drafts folder and loads a reply draft saved earlier. Drafts it cannot represent (with
  attachments or edited recipients) are left to the full composer.
- **A sent reply opens in the conversation when it lands** (#9). About 15 s after Send, when the
  Sent copy syncs, the pane opens that reply's card and scrolls to it, for both the quick reply
  and the full composer.

## Conversations and the message list

- **Sent conversations in Inbox** (upstream #809). With threading on, conversations you started
  and your own follow-ups are listed in Inbox. A conversation archived from Inbox in Gmail
  (All Mail archiving) stays archived instead of coming back through its Sent copy (migration
  `0078_sent_inbox_dismissed`). Setting: "Show sent conversations in
  Inbox" (on by default).
- **Live refresh on Sent replies** (upstream #809). A reply sent from another client refreshes
  the open conversation and the list in place.
- **Subject heading on the conversation pane** (#13, upstream #847, in upstream v4.5.3). On desktop the
  conversation's subject is pinned above the message cards.
- **Opening a conversation reads all of it** (#7, upstream #829, in upstream v4.5.2). Opening a conversation
  row marks every unread message in it read, so it no longer comes back unread when the Sent copy
  of a reply arrives.
- **One row per conversation** (#5 and #6, upstream #823 and #826, in upstream v4.5.2). A conversation listed
  twice, after an Undo or under the Unread filter, no longer leaves a ghost row at the top of
  every mailbox.
- **New mail stays on top of the Unread list while you read** (#10).
- **Unread badge holds after a failed count check** (in upstream v4.7.0). Mail you read no longer comes back on the
  unread badge when the server refuses the count check that should confirm it; the badge keeps
  the change and asks again every 15 s for up to 3 minutes.
- **Attachments and view state in iOS home-screen PWA** (#23, fork only). In an iOS standalone
  PWA, downloading an attachment, "Download all" ZIP, viewer file, or `.eml` shares the file
  through the native iOS sheet (`navigator.share`) instead of navigating the PWA WebView to a
  `blob:` URL whose close button reloads `/`. Active search queries and the open message are
  also kept across same-session reloads (with a 30-minute TTL, cleared on lock and sign-out), so
  returning from a fallback view or background eviction restores the open email and its search
  results. Code: `frontend/src/utils/fileDownload.js`, `frontend/src/utils/viewSession.js`.
- **Instant PWA boot and persistent local cache** (#25, fork only). The service worker caches
  immutable static assets cache-first and serves SPA navigations stale-while-revalidate on launch
  (network-first on explicit reload), bypassing `/api`, `/ws`, `/oauth`, `/auth`, `/carddav`, and
  non-GET requests. Accounts, folders, unread counts, up to 8 recent folder lists, 30 recent
  conversation threads, and 40 recent message bodies (15 MB cap) are persisted in IndexedDB
  (`mailflow-cache`) scoped by user ID, while a minimal boot-user marker lets unlocked returning
  launches render the cached mailbox on frame 1 and revalidate `/api/auth/me` and fresh lists in
  parallel (staying readable on transient offline/gateway errors and wiping immediately on lock,
  sign-out, `401`, or user switch). Code: `frontend/public/sw.js`,
  `frontend/src/utils/localCache.js`, `frontend/src/utils/bodyCache.js`.
- **Web Push body preview snippet and per-message stacking** (#26, fork only). Single-message
  Web Push alerts now include a 140-character body snippet below the subject (waiting up to 4 s
  for the newest arrival's body prefetch on envelope-only providers without stalling sync or
  dropping alerts) and use per-message notification tags (`mailflow-msg-<id>`) so consecutive
  emails stack instead of overwriting earlier cards. Upstream v4.7.0's per-account mute, push
  size limits and clearing of handled cards also apply. Code: `backend/src/services/inboxRules.js`,
  `backend/src/services/imapManager.js`, `frontend/public/sw.js`.

## Search

- **Filter chips** (#17, upstream #853). Unread, Starred, Attachment and Last 30 days chips under
  the search box toggle the matching operators (`is:unread`, `is:starred`, `has:attachment`,
  `after:`) in the query. The operator highlighting follows the server's search grammar.
- **Conversations in search results** (upstream #809). With threading on, results are grouped
  into conversations. Setting: "Group search results into conversations" (on by default).
- **The Unread filter narrows a search** (#11, upstream #837, in upstream v4.5.3).
- **Chinese, Japanese and Korean words inside bodies** (#14, upstream #848). Terms in scripts
  written without spaces match the body by substring, so 月結單 finds 銀行月結單, and a
  single character is a valid term.
- **Fast all-account search** (#15 and #16, upstream #848). Body matching goes through indexes,
  once per query and only over the searched accounts: about 29 s down to about 2 s on a
  600k-message mailbox, where threaded searches used to hit the 30 s statement timeout. Adds
  migration `0082_message_search_fts_index` (a GIN index on the first 100k characters of the
  body text).

## Sync, IMAP and speed

- **Body cache** (fork only). For Gmail, bodies of the last 90 days of mail are fetched in the
  background, newest first, and progress survives restarts (migration
  `0071_message_body_attempted_at`). New arrivals are prefetched as they come in (Gmail: up to 5
  at a time, Purelymail: the newest one), so opening recent mail does not wait on IMAP. Older
  bodies are still fetched when opened.
- **Gmail without COMPRESS** (fork only). A throttled Gmail account answers every command slowly
  for hours; without COMPRESS its login fits the 30 s connect deadline and it keeps syncing.
- **Outlook / Hotmail connections** (#1 and #2, parts proposed in upstream #796). The fork caps
  each Microsoft mailbox at three sessions, reads bare "User is authenticated but not connected."
  as a refusal and backs off, and can read an opened message over IDLE when the pool is busy or
  new logins are refused. The same response can come from a front end that cannot serve the
  mailbox or from IMAP being disabled. `IMAP_RESOLVE_VIA` can select a front end while TLS still
  checks the account hostname. The current upstream PR dropped its original session-cap proposal.
- **Gmail session cap** (#3, partially in upstream #805). Upstream v4.5.1 shrank the pool and
  reused sessions for probes. This fork also caps the whole mailbox at six sessions across IDLE,
  pooled and fresh background connections.
- **Faster threaded inbox**. Index-ordered queries for the default date-sorted threaded list,
  PostgreSQL JIT off on the app's connection pool (complex queries spent seconds compiling), no
  full recount on large mailboxes when more pages exist, and the composer's code loaded when the
  browser is idle.

## Migrations added by the fork

| File | What |
|---|---|
| `0071_message_body_attempted_at.sql` | Body cache checkpoint column and backfill index |
| `0078_sent_inbox_dismissed.sql` | Sent conversations archived from Inbox (Gmail) |
| `0082_message_search_fts_index.sql` | GIN index for body search |

Their numbers may match later upstream migrations with other names. That is fine: the runner
records migrations by file name, not by number.
