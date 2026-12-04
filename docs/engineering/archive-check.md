# Check an offline Symind SQLite backup

Use Node.js 24 and a detached SQLite backup made by Symind's backup command.
Choose a closed, ordinary file on a private local disk. Do not point this
check at your running archive, a network location, or a shared writable
folder, and do not change the backup while it is being checked. Do not
delete SQLite sidecar files to pass the check; make a fresh detached backup
instead.

```text
node scripts/study-archive.mjs verify-backup "/absolute/private/backup/symind-study.sqlite"
```

Use an absolute path, such as `C:\Private\Backup\symind-study.sqlite` on
Windows. This check accepts a single regular file without links or SQLite
journal, WAL or shared-memory sidecars. It accepts a backup file of up to 512 MiB and validates
up to 25,000 notes; a larger archive does not necessarily have a problem.
It opens the checked file read-only, creates no archive, copy, or temporary file, and prints only the recoverable note count after success.
An error does not print the input path, raw database diagnostics, or note
contents. Nothing is uploaded.

The check validates the supported Symind notes schema and readable note
records using the same checks as SQLite recovery. It is not a repair,
authentication/signature check, verification of the existing search index,
or a substitute for actually restoring into a new archive and testing search.
An idle live archive can look like a detached backup. This check cannot
protect against concurrent or hostile writers. Leave the backup in a private location; backup files themselves are not encrypted.
