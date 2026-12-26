# ToDoList Web

A minimal web re-implementation of AbstractSpoon ToDoList using **Node + Express + EJS + SQLite** (better-sqlite3).
All users share the same task data. The app uses a sign-in page with session cookies and listens on
`127.0.0.1` by default.

    npm install
    npm start            # http://127.0.0.1:3000
    npm test

Env: `PORT`, `HOST` (set deliberately to expose it), `DB_PATH` (default `data/todolist.db`), `AUTH_SECRET`,
`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and optionally `GOOGLE_REDIRECT_URI`.
For compatibility, `OAUTH_CLIENT_ID` and `OAUTH_CLIENT_SECRET` are also accepted as aliases.
Task notes are stored in the configured notes service; set `NOTES_BASE_URL` to override its default
`http://ldnotes.lavanyadeepak.local` address. Each task links to one note by the note service's ID.

## Authentication

Unauthenticated page requests redirect to an in-page sign-in form; API requests return a JSON 401 response.
Credentials are checked against the `auth_users` table in SQLite; passwords must be bcrypt hashes in the format
produced by Apache `htpasswd -B`.
Create a hash with `htpasswd -B -C 12 -n alice`, then insert or update the row using the username and hash from
its output:

```sql
INSERT INTO auth_users (username, password_hash)
VALUES ('alice', '$2y$12$...replace-with-the-full-hash...')
ON CONFLICT(username) DO UPDATE SET password_hash = excluded.password_hash;
```

The table is created automatically at startup. To reset a password, generate a new hash and update that user's
`password_hash` row. There is no self-service recovery or account-management page. Sessions last seven days and
use signed, HttpOnly, SameSite cookies. Set a stable random `AUTH_SECRET` to keep sessions valid across server
restarts; without it, a new signing key is generated on each start. In production, cookies are marked Secure, so
use HTTPS (typically via a reverse proxy) before setting `HOST` to a non-local address.

## Google Drive backup

Create a Google OAuth web application client and add
`http://127.0.0.1:3000/backup/google-drive/callback` (or the value of `GOOGLE_REDIRECT_URI`)
to its authorized redirect URIs. Set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and a stable
random `AUTH_SECRET`, then restart the app. The **Backup to Google Drive** menu option signs
in once and uploads a ZIP backup to the user's Drive. Refresh tokens are stored
per signed-in user in SQLite in encrypted form; changing or removing `AUTH_SECRET` makes stored
tokens unusable and requires connecting Drive again.
Use **Restore from Google Drive** in the Export menu to choose a saved version. Restoring replaces
all task lists and tasks; the signed-in account and Drive connection are preserved.

If Google reports `redirect_uri_mismatch`, register the exact URI shown in the error details.
For local use, either open the app at `http://127.0.0.1:3000` and register
`http://127.0.0.1:3000/backup/google-drive/callback`, or open it at `http://localhost:3000`
and register the corresponding `http://localhost:3000/backup/google-drive/callback` URI.
The host and port must match exactly; adding `GOOGLE_REDIRECT_URI` explicitly is recommended.

## What's in
- Menu bar for creating, moving, deleting, exporting, and managing task lists; toolbar for list switching and notifications
- Multiple task lists (= one .tdl file / project), each with its own per-list task ID
- Unlimited nested subtasks; move up/down, indent/outdent, collapse/expand (state remembered)
- Fields: title, comments, priority, risk, % done (parents roll up from children), status, allocated to/by,
  category, tags, linked notes, colour, flag, lock, start/due/done dates, time estimate/spent (+units), cost,
  dependencies, file link, external id, version, icon, recurrence (daily/weekly/monthly/yearly; reuse or spawn copy)
- Filters (show, text, status, category, tag, allocated to), column sorting, JSON export
- Keyboard: Insert / Ctrl+Insert, Delete, F2, arrows, Alt+arrows

## Not yet (vs the original)
Custom attributes, import of existing `.tdl` XML, reminders, time tracking, other views (Gantt, calendar, kanban),
archiving, per-user data/permissions, undo, rich-text comments.
