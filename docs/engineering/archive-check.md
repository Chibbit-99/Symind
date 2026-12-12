# Check local Symind archive copies

## Check an offline Symind SQLite backup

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

## Check a portable notes JSON export

Use Node.js 24 and the absolute path to a stable, private file from Symind's
notes export. Use a local disk, not a shared or mapped network location.

```text
node scripts/study-archive.mjs verify-json "/absolute/private/notes.json"
```

This uses the same bounded validation as desktop restore preflight. It checks
UTF-8, the supported export format, and its note records (up to 16 MiB).
The command takes no destination, opens no archive, and reports only whether
the check passed. It does not print note contents, paths, or the file digest,
and does not upload anything.

A pass means the selected file has a supported format. It does not certify
who produced it, perform a restore, or test search. Restoring into a new
archive is a separate command. The JSON export is not encrypted.

## Compare two portable notes exports before choosing a restore

```text
node scripts/study-archive.mjs compare-json "/absolute/private/older.json" "/absolute/private/newer.json"
```

Both inputs must be stable, ordinary Symind JSON exports on a private local
disk. The order matters: “added” means present only in the second file and
“removed” means present only in the first. A missing note does not prove it
was intentionally deleted. Matching note IDs are compared without regard to
UUID letter case. A note is changed if its title, text, identifier spelling,
revision or timestamps differ. Export order and export time do not matter.

Both files must pass the existing 16 MiB portable recovery validation before
any counts are shown. The command reports only added, removed, changed and
unchanged counts. It does not show individual notes, open an SQLite archive,
write files, authenticate either export, perform a restore, or upload data.

## Check a trial recovery against its original export

After restoring a portable JSON export into a **new** archive, export that
archive's notes to a separate JSON file. Then compare the two closed exports:

```text
node scripts/study-archive.mjs verify-recovery-json "/absolute/private/original.json" "/absolute/private/recovered.json"
```

This uses the same private, read-only comparison as `compare-json`. Exit
status `0` means all note records match, even if the export time or note
order changed. Status `2` means both files are valid but the records differ.
Status `1` means an input was rejected or could not be read. Only a match
prints a verified count. The check never opens an SQLite archive or changes
either file. It does not authenticate the files or verify search; test search
separately in the trial archive before relying on it.

## Check a large SQLite recovery directly

For archives too large for portable JSON, compare the original detached
backup to a detached backup made from the separate SQLite recovery:

```text
node scripts/study-archive.mjs verify-recovery-sqlite "/absolute/private/backup.sqlite" "/absolute/private/recovered-backup.sqlite"
```

Use the existing \`backup\` command to make the recovered copy. Never point
this check at either running archive. Both inputs must pass the detached
backup check above (up to 512 MiB and 25,000 notes each, no links or sidecars).
The command rejects using the same file twice and never restores, repairs,
or writes either input. Neither file should change while being checked.

Exit status `0` means the recoverable note records match, including each exact
ID, title, text, timestamp and revision. The result does not depend on physical
row order or layout. Status `2` means both inputs were valid but their note
records differ. Status `1` means an input was rejected or could not be read.
Only a match prints a verified note count. No note text, digest or input path
is printed. This is not an authenticity check or proof of search; reopen the
trial recovery separately and test search before relying on it.
