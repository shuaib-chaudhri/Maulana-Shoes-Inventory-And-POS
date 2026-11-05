# Maulana POS data storage

All business data is in one SQLite database, `maulana_pos_store.sqlite`, in the app's data folder:
`%APPDATA%\maulana-shoes-inventory-pos\`. All access goes through `server/db.cjs` in the main process.

| File or folder | What it is | May it be edited or deleted? |
|---|---|---|
| `maulana_pos_store.sqlite` (with `-wal`, `-shm`) | The live database | No. Never copy or delete these while the app runs |
| `maulana_pos_data.json` | The original JSON store. Read once by the migration, never written again | Keep it. It is the recovery copy |
| `maulana_pos.sqlite` | Left over from old releases, unused | Ignored. Leave it |
| `backups\maulana_pos_data.pre-sqlite-*.json` | Byte-identical copy taken before the migration | Keep it |
| `backups\migration_report-*.json` | Counts and totals of the source and the import | Keep it |
| `backups\maulana_pos_store.daily-*.sqlite` | Automatic copy, one per day; the last 7 are kept | Rotated by the app |
| `backups\maulana_pos_store.manual-*.sqlite` | From "Save to PC Local Storage Now" | Yours to manage |
| `backups\maulana_pos_store.pre-restore-*.sqlite` | Taken automatically before a JSON backup is restored | Yours to manage |

## Migration

On first launch with no store file, the app copies the JSON file to `backups`, builds the database in a
temporary file, reads every record back and compares it with the source, and only then renames it into
place. If anything fails, no store file exists, the JSON file is unchanged, and the app shows the error
instead of opening. Fix the cause and start the app again; the migration simply runs again.

If `maulana_pos_store.sqlite` exists, the JSON file is never read again.

A record whose parent no longer exists (for example a stock piece of a deleted variant) cannot satisfy the
foreign keys. It goes to the `migration_quarantine` table with its full original content and is listed in
the migration report. The app shows a notice at startup when there are any.

## Restoring a backup

**From a SQLite backup (preferred):**

1. Close the app and check in Task Manager that `Maulana Shoes POS.exe` is not running.
2. Move `maulana_pos_store.sqlite`, `-wal` and `-shm` to a safe folder. Do not delete them yet.
3. Copy the chosen backup to the data folder and rename it `maulana_pos_store.sqlite`.
4. Start the app and check the bill count and stock.

Anything entered after that backup was taken is not in it.

**From a JSON backup file:** Settings > Import / Restore Backup. The current data is backed up first, and
the restore either completes and verifies or changes nothing.

**Redoing the migration from the original JSON:** this discards everything entered since. Move the three
`maulana_pos_store.sqlite*` files to a safe folder and start the app. Do this only if the store is
unusable and no SQLite backup exists.

## Going back to an older version of the app

Older versions read `maulana_pos_data.json`, which does not contain anything entered since the migration.
Installing one directly makes those sales and stock changes appear lost. To go back safely:

1. In the current version, use Settings > Export JSON Backup File.
2. Install the older version. It opens with the old data.
3. In the older version, use Settings > Import / Restore Backup with that file.

The export is in the same format the older versions use.

## Rules for developers

- Do not write business data anywhere else. `sqliteSchema.cjs` keeps unknown fields in `extra_json`, so a
  new field works without a schema change, but give it a column if it must be queried.
- Put every multi-step write in one `db.transaction`.
- The app needs a build of `better-sqlite3` matching Electron's ABI. `npm run native:electron` fetches it to
  `native/`, and packaging copies it to `resources/native`. `better-sqlite3` is pinned to 12.6.2 because
  version 13 requires Node 22 and crashes on Electron 31.
- To run the app against a copy of a store, set `MAULANA_POS_DATA_DIR` to that folder.
