// SQLite tuning for the headless CLI's long write-heavy runs (cli/lsr.ts).
//
// By default every write the pipeline makes outside a batch (an item's
// link, its fingerprint, a detection) is its own commit in rollback-journal
// mode with synchronous=FULL: several fsyncs per commit, and better-sqlite3
// runs them on the main thread, so each one pauses every worker. On the LSR
// server's HDD a synced write measured 40 ms. WAL + synchronous=NORMAL turns
// a commit into an append to the -wal file, fsynced only at checkpoints;
// a power loss can drop the last commits, never corrupt the file, and the
// pipeline redoes anything not recorded on the next run.
//
// leaveBulkWriteMode (every CLI exit path) folds the WAL back and returns to
// the rollback journal, so index.db is again one self-contained file for the
// GUI and the Remote download, which copy only index.db.
import * as HashStore from "../compareImg/HashStore";

type Connection = ReturnType<typeof HashStore.getDb>;

let bulkDb: Connection | null = null;

// 256 MB page cache (negative = KiB).
const CACHE_KIB = 262144;

// Returns the journal mode SQLite actually switched to ("wal", or the old
// mode on a filesystem that cannot do WAL - the run still works, slower).
export const enterBulkWriteMode = (): string => {
    const db = HashStore.getDb();
    const mode = String(db.pragma("journal_mode = WAL", { simple: true }));
    db.pragma("synchronous = NORMAL");
    db.pragma(`cache_size = -${CACHE_KIB}`);
    db.pragma("temp_store = MEMORY");
    bulkDb = db;
    return mode;
};

// Idempotent; a no-op when not entered or the connection is already closed.
export const leaveBulkWriteMode = (): void => {
    const db = bulkDb;
    bulkDb = null;
    if (!db || !db.open) return;
    db.pragma("wal_checkpoint(TRUNCATE)");
    db.pragma("journal_mode = DELETE");
    db.pragma("synchronous = FULL");
};
