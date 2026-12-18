import crypto from "crypto";
import type { AnyBulkWriteOperation, Db, Filter } from "mongodb";
import { getMongo } from "./mongo";
import type { DB } from "./types";
/**
 * MongoDB backed data store.
 *
 * Every entity of the app lives in its own collection (users, issues, …).
 * Documents keep the exact shape of the TypeScript model, so the rest of the
 * code base keeps working with plain objects; two internal fields are added:
 *
 * - `_id`  – the natural key of the row (its `id` for most collections).
 * - `_ord` – a monotonically increasing sequence number that preserves the
 *            order of the in-memory arrays (a few collections are written
 *            newest-first).
 *
 * General writes go through `mutate()`: it takes the MongoDB write lease,
 * reloads a fresh snapshot, applies the callback and writes back only the rows
 * that actually changed. Independent single-collection operations use
 * targeted atomic writes. Reads are served from a short lived cache and are
 * re-validated against a version counter so a reader never observes a
 * half-written database.
 */

type Row = Record<string, unknown>;

interface CollectionSpec {
  /** MongoDB collection name. */
  name: string;
  /** Field used as the document `_id`. */
  key: string;
  /** True when the app prepends rows (unshift) — read newest first. */
  newestFirst: boolean;
}

const SPECS: Record<keyof DB, CollectionSpec> = {
  users: { name: "users", key: "id", newestFirst: false },
  password_credentials: { name: "password_credentials", key: "user_id", newestFirst: false },
  sessions: { name: "sessions", key: "token_hash", newestFirst: false },
  login_attempts: { name: "login_attempts", key: "key", newestFirst: false },
  workspaces: { name: "workspaces", key: "id", newestFirst: false },
  workspace_members: { name: "workspace_members", key: "id", newestFirst: false },
  teams: { name: "teams", key: "id", newestFirst: false },
  team_members: { name: "team_members", key: "id", newestFirst: false },
  projects: { name: "projects", key: "id", newestFirst: false },
  issues: { name: "issues", key: "id", newestFirst: false },
  issue_assignments: { name: "issue_assignments", key: "id", newestFirst: false },
  submission_attachments: { name: "submission_attachments", key: "id", newestFirst: false },
  comments: { name: "comments", key: "id", newestFirst: false },
  documents: { name: "documents", key: "id", newestFirst: false },
  calendar_events: { name: "calendar_events", key: "id", newestFirst: false },
  conversations: { name: "conversations", key: "id", newestFirst: false },
  messages: { name: "messages", key: "id", newestFirst: false },
  notifications: { name: "notifications", key: "id", newestFirst: true },
  activities: { name: "activities", key: "id", newestFirst: true },
};

const COLLECTION_ENTRIES = Object.entries(SPECS) as [keyof DB, CollectionSpec][];

/** Internal collections (prefixed so they never clash with app collections). */
const META_COLLECTION = "_melouz_meta";
const LOCK_COLLECTION = "_melouz_locks";
const STATE_ID = "state";
const LOCK_ID = "db-writer";

/** How long a write lease is valid before another instance may steal it. */
const LOCK_TTL_MS = 30_000;
/** How long a writer waits for the lease before giving up. */
const LOCK_WAIT_MS = 20_000;
const READ_CONSISTENCY_WAIT_MS = 5_000;

export class StoreConsistencyError extends Error {
  constructor() {
    super("Could not read a consistent database snapshot");
    this.name = "StoreConsistencyError";
  }
}

function cacheTtlMs(): number {
  const raw = Number.parseInt(process.env.MONGODB_CACHE_TTL_MS ?? "", 10);
  return Number.isFinite(raw) && raw >= 0 ? raw : 1000;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isDuplicateKeyError(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: number }).code === 11000;
}

// ---------------------------------------------------------------------------
// Document helpers
// ---------------------------------------------------------------------------

function entityKey(spec: CollectionSpec, row: Row): string {
  const value = row[spec.key];
  if (value === undefined || value === null || value === "") {
    throw new Error(`Cannot store a row without "${spec.key}" in ${spec.name}`);
  }
  return String(value);
}

/**
 * Shape of a stored document. `_id` is the natural key of the row (always a
 * string) and `_ord` keeps the order of the in-memory arrays.
 */
interface RowDoc {
  _id: string;
  _ord?: number;
  [key: string]: unknown;
}

/** A replacement document never carries the `_id` — MongoDB keeps it. */
type RowReplacement = Omit<RowDoc, "_id">;

/** Internal bookkeeping documents. */
interface MetaDoc {
  _id: string;
  version?: number;
  writing?: boolean;
  writer?: string;
}

interface LockDoc {
  _id: string;
  owner?: string;
  expires_at?: Date;
}

function toDoc(spec: CollectionSpec, row: Row, ord: number): RowReplacement {
  const doc: RowReplacement = { _ord: ord };
  for (const [key, value] of Object.entries(row)) {
    if (key === "_id" || key === "_ord") continue;
    doc[key] = value;
  }
  return doc;
}

/**
 * Order number for a row at `index` of an array with `total` entries.
 *
 * Collections that are read newest-first keep their rows at the front of the
 * array, and are read with a *descending* sort — so the first row has to
 * carry the highest order number, otherwise the order would be reversed.
 */
function ordFor(spec: CollectionSpec, index: number, total: number): number {
  return spec.newestFirst ? total - index : index + 1;
}

function fromDoc(doc: RowDoc): Row {
  const row: Row = {};
  for (const [key, value] of Object.entries(doc)) {
    if (key === "_id" || key === "_ord") continue;
    row[key] = value;
  }
  return row;
}

function sameRow(a: Row, b: Row): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

interface Loaded {
  rows: DB;
  /** collection field -> row id -> order number. */
  ords: Map<string, Map<string, number>>;
}

function maxOrd(ords: Map<string, number>): number {
  let max = 0;
  for (const value of ords.values()) if (value > max) max = value;
  return max;
}

// ---------------------------------------------------------------------------
// Read / write
// ---------------------------------------------------------------------------

async function loadAll(mongo: Db): Promise<Loaded> {
  const rows: Record<string, Row[]> = {};
  const ords = new Map<string, Map<string, number>>();

  await Promise.all(
    COLLECTION_ENTRIES.map(async ([field, spec]) => {
      const docs = await mongo
        .collection<RowDoc>(spec.name)
        .find({})
        .sort({ _ord: spec.newestFirst ? -1 : 1 })
        .toArray();
      const list: Row[] = [];
      const map = new Map<string, number>();
      for (const doc of docs) {
        const id = String(doc._id);
        list.push(fromDoc(doc));
        map.set(id, typeof doc._ord === "number" ? doc._ord : 0);
      }
      rows[field] = list;
      ords.set(field, map);
    })
  );

  return { rows: rows as unknown as DB, ords };
}

/** Writes back only the rows that differ from the snapshot we started from. */
async function writeDiff(
  mongo: Db,
  before: Loaded,
  after: DB,
  assertLease: () => Promise<void>
): Promise<void> {
  for (const [field, spec] of COLLECTION_ENTRIES) {
    const prevRows = before.rows[field] as Row[];
    const nextRows = after[field] as Row[];
    const prevOrds = before.ords.get(field) ?? new Map<string, number>();
    const prevMap = new Map(prevRows.map((row) => [entityKey(spec, row), row]));
    const nextMap = new Map(nextRows.map((row) => [entityKey(spec, row), row]));

    let nextOrd = maxOrd(prevOrds) + 1;
    const ops: AnyBulkWriteOperation<RowDoc>[] = [];

    for (const row of nextRows) {
      const id = entityKey(spec, row);
      const prev = prevMap.get(id);
      if (!prev) {
        ops.push({
          replaceOne: { filter: { _id: id }, replacement: toDoc(spec, row, nextOrd), upsert: true },
        });
        nextOrd += 1;
      } else if (!sameRow(prev, row)) {
        const ord = prevOrds.get(id) ?? nextOrd++;
        ops.push({
          replaceOne: { filter: { _id: id }, replacement: toDoc(spec, row, ord), upsert: true },
        });
      }
    }

    for (const row of prevRows) {
      const id = entityKey(spec, row);
      if (!nextMap.has(id)) ops.push({ deleteOne: { filter: { _id: id } } });
    }

    if (ops.length) {
      await assertLease();
      await mongo.collection<RowDoc>(spec.name).bulkWrite(ops, { ordered: false });
    }
  }
}

// ---------------------------------------------------------------------------
// Write lease + read consistency
// ---------------------------------------------------------------------------

interface WriteState {
  version: number;
  writing: boolean;
  writer?: string;
}

async function readState(mongo: Db): Promise<WriteState> {
  const doc = await mongo.collection<MetaDoc>(META_COLLECTION).findOne({ _id: STATE_ID });
  return {
    version: Number(doc?.version ?? 0),
    writing: Boolean(doc?.writing),
    writer: doc?.writer,
  };
}

/**
 * Marks the database as being written. The version is bumped once the write
 * is finished so readers can detect that they observed a stale snapshot.
 */
async function setWriteState(
  mongo: Db,
  writing: boolean,
  owner: string,
  changed = true
): Promise<void> {
  const result = await mongo
    .collection<MetaDoc>(META_COLLECTION)
    .updateOne(
      writing
        ? { _id: STATE_ID }
        : { _id: STATE_ID, writing: true, writer: owner },
      writing
        ? { $set: { writing: true, writer: owner } }
        : changed
          ? { $set: { writing: false }, $unset: { writer: "" }, $inc: { version: 1 } }
          : { $set: { writing: false }, $unset: { writer: "" } },
      { upsert: writing }
    );
  if (!writing && result.matchedCount !== 1) {
    throw new Error("Write state is no longer owned by this writer");
  }
}

async function recoverStaleWrite(mongo: Db): Promise<boolean> {
  const state = await readState(mongo);
  if (!state.writing) return false;
  const lock = await mongo.collection<LockDoc>(LOCK_COLLECTION).findOne({ _id: LOCK_ID });
  if (lock?.expires_at && lock.expires_at.getTime() > Date.now()) return false;

  const owner = await tryAcquireWriteLease(mongo);
  if (!owner) return false;
  try {
    await renewWriteLease(mongo, owner);
    const filter: Filter<MetaDoc> = { _id: STATE_ID, writing: true };
    if (state.writer) filter.writer = state.writer;
    else filter.writer = { $exists: false };
    const result = await mongo.collection<MetaDoc>(META_COLLECTION).updateOne(
      filter,
      { $set: { writing: false }, $unset: { writer: "" }, $inc: { version: 1 } }
    );
    if (result.modifiedCount === 1) {
      console.warn("[store] recovered stale write state");
      return true;
    }
    return false;
  } finally {
    await releaseWriteLease(mongo, owner).catch(() => undefined);
  }
}

async function waitForWritableState(mongo: Db, deadline: number): Promise<WriteState> {
  while (Date.now() < deadline) {
    const state = await readState(mongo);
    if (!state.writing) return state;
    if (await recoverStaleWrite(mongo)) continue;
    await sleep(Math.min(100, deadline - Date.now()));
  }
  throw new StoreConsistencyError();
}

/**
 * Acquires the exclusive write lease. It is a lease (not a lock) so a crashed
 * instance cannot block the app forever: the lease expires after
 * {@link LOCK_TTL_MS} and can then be taken over.
 */
async function tryAcquireWriteLease(mongo: Db): Promise<string | null> {
  const owner = crypto.randomUUID();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + LOCK_TTL_MS);
  const updated = await mongo
    .collection<LockDoc>(LOCK_COLLECTION)
    .findOneAndUpdate(
      {
        _id: LOCK_ID,
        $or: [
          { expires_at: { $lte: now } },
          { expires_at: { $exists: false } },
          { owner },
        ],
      },
      { $set: { owner, expires_at: expiresAt } },
      { returnDocument: "after" }
    );
  if (updated) return owner;

  try {
    await mongo
      .collection<LockDoc>(LOCK_COLLECTION)
      .insertOne({ _id: LOCK_ID, owner, expires_at: expiresAt });
    return owner;
  } catch (err) {
    if (!isDuplicateKeyError(err)) throw err;
    return null;
  }
}

async function acquireWriteLease(mongo: Db): Promise<string> {
  const deadline = Date.now() + LOCK_WAIT_MS;
  while (Date.now() < deadline) {
    const owner = await tryAcquireWriteLease(mongo);
    if (owner) return owner;
    await sleep(30 + Math.random() * 120);
  }
  throw new Error("Timed out waiting for the MongoDB write lease");
}

async function renewWriteLease(mongo: Db, owner: string): Promise<void> {
  const now = new Date();
  const result = await mongo.collection<LockDoc>(LOCK_COLLECTION).updateOne(
    { _id: LOCK_ID, owner, expires_at: { $gt: now } },
    { $set: { expires_at: new Date(now.getTime() + LOCK_TTL_MS) } }
  );
  if (result.matchedCount !== 1) throw new Error("MongoDB write lease was lost");
}

function startWriteLeaseHeartbeat(mongo: Db, owner: string) {
  let lost: unknown;
  let renewal: Promise<void> | null = null;
  const renew = () => {
    if (lost) return Promise.reject(lost);
    if (renewal) return renewal;
    renewal = renewWriteLease(mongo, owner)
      .catch((err) => {
        lost = err;
        throw err;
      })
      .finally(() => {
        renewal = null;
      });
    return renewal;
  };
  const timer = setInterval(() => {
    void renew().catch(() => undefined);
  }, Math.floor(LOCK_TTL_MS / 3));

  return {
    assertHeld: async () => {
      await renew();
      if (lost) throw lost;
    },
    stop: async () => {
      clearInterval(timer);
      if (renewal) await renewal.catch(() => undefined);
      if (lost) throw lost;
    },
  };
}

async function releaseWriteLease(mongo: Db, owner: string): Promise<void> {
  await mongo.collection<LockDoc>(LOCK_COLLECTION).deleteOne({ _id: LOCK_ID, owner });
}

async function withWriteLease<T>(
  mongo: Db,
  write: (assertLease: () => Promise<void>) => Promise<{ value: T; changed?: boolean }>
): Promise<T> {
  const owner = await acquireWriteLease(mongo);
  const heartbeat = startWriteLeaseHeartbeat(mongo, owner);
  let stateStarted = false;
  let completed = false;
  let changed = true;
  try {
    await heartbeat.assertHeld();
    stateStarted = true;
    await setWriteState(mongo, true, owner);
    const outcome = await write(heartbeat.assertHeld);
    changed = outcome.changed ?? true;
    completed = true;
    return outcome.value;
  } finally {
    try {
      await heartbeat.stop();
      await heartbeat.assertHeld();
      if (stateStarted) {
        await setWriteState(mongo, false, owner, completed ? changed : true);
      }
    } finally {
      await releaseWriteLease(mongo, owner).catch(() => undefined);
      if (completed && changed) invalidateCache();
    }
  }
}

/**
 * Loads a consistent snapshot: if a write is in flight (or finished while we
 * were reading) the read is retried so no caller ever sees a half-written
 * database.
 */
async function loadConsistent(): Promise<DB> {
  const { db: mongo } = await getMongo();
  const deadline = Date.now() + READ_CONSISTENCY_WAIT_MS;
  while (Date.now() < deadline) {
    const before = await waitForWritableState(mongo, deadline);
    const loaded = await loadAll(mongo);
    const after = await readState(mongo);
    if (!after.writing && before.version === after.version) return loaded.rows;
    await sleep(Math.min(50, deadline - Date.now()));
  }
  throw new StoreConsistencyError();
}

type CollectionReader = <K extends keyof DB>(
  field: K,
  filter?: Filter<RowDoc>
) => Promise<DB[K]>;

/** Reads only requested rows; the loader may be retried if a concurrent write is detected. */
export async function readConsistent<T>(
  load: (read: CollectionReader) => Promise<T>
): Promise<T> {
  const { db: mongo } = await getMongo();
  const deadline = Date.now() + READ_CONSISTENCY_WAIT_MS;
  while (Date.now() < deadline) {
    const before = await waitForWritableState(mongo, deadline);

    const read: CollectionReader = async (field, filter = {}) => {
      const spec = SPECS[field];
      const docs = await mongo
        .collection<RowDoc>(spec.name)
        .find(filter)
        .sort({ _ord: spec.newestFirst ? -1 : 1 })
        .toArray();
      return docs.map(fromDoc) as DB[typeof field];
    };
    const result = await load(read);
    const after = await readState(mongo);
    if (!after.writing && before.version === after.version) return result;
    await sleep(Math.min(50, deadline - Date.now()));
  }
  throw new StoreConsistencyError();
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

interface CacheEntry {
  rows: DB;
  loadedAt: number;
}

let cache: CacheEntry | null = null;

function invalidateCache(): void {
  cache = null;
}

/** Serializes mutations inside this process (skipped in Workers to avoid cross-request promises). */
let queue: Promise<unknown> = Promise.resolve();

function enqueue<T>(fn: () => Promise<T>): Promise<T> {
  if (typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers") {
    return fn();
  }
  const run = queue.then(fn, fn);
  queue = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

/** Returns the whole database. The result is a copy — mutating it is a no-op. */
export async function readDB(): Promise<DB> {
  const current = cache;
  if (current && Date.now() - current.loadedAt < cacheTtlMs()) {
    return structuredClone(current.rows);
  }
  const rows = await loadConsistent();
  cache = { rows, loadedAt: Date.now() };
  return structuredClone(rows);
}

/** Marks unread messages directly so repeated polling avoids a full-store mutation. */
export async function markMessagesRead(conversationId: string, userId: string): Promise<void> {
  const { db: mongo } = await getMongo();
  const filter: Filter<RowDoc> = {
    conversation_id: conversationId,
    read_by: { $ne: userId },
  };
  const result = await mongo
    .collection<RowDoc>("messages")
    .updateMany(filter, [
      {
        $set: {
          read_by: { $concatArrays: [{ $ifNull: ["$read_by", []] }, [userId]] },
        },
      },
    ]);
  if (result.modifiedCount > 0) invalidateCache();
}

export async function markNotificationsRead(userId: string, ids?: string[]): Promise<void> {
  const filter: Filter<RowDoc> = { user_id: userId, read: { $ne: true } };
  if (ids) filter._id = { $in: ids };
  const { db: mongo } = await getMongo();
  const result = await mongo.collection<RowDoc>("notifications").updateMany(filter, {
    $set: { read: true },
  });
  if (result.modifiedCount > 0) invalidateCache();
}

export async function insertSession(session: DB["sessions"][number]): Promise<void> {
  const { db: mongo } = await getMongo();
  await mongo.collection<RowDoc>("sessions").deleteMany({
    expires_at: { $lte: session.created_at },
  });
  await mongo.collection<RowDoc>("sessions").insertOne({
    _id: session.token_hash,
    _ord: Date.now(),
    ...session,
  });
  invalidateCache();
}

export async function deleteSession(tokenHash: string): Promise<void> {
  const { db: mongo } = await getMongo();
  const result = await mongo.collection<RowDoc>("sessions").deleteOne({ _id: tokenHash });
  if (result.deletedCount > 0) invalidateCache();
}

/** Replaces the whole database with the given content. */
export async function writeDB(db: DB): Promise<void> {
  await enqueue(async () => {
    const { db: mongo } = await getMongo();
    await withWriteLease(mongo, async (assertLease) => {
      for (const [, spec] of COLLECTION_ENTRIES) {
        await assertLease();
        await mongo.collection<RowDoc>(spec.name).deleteMany({});
      }
      for (const [field, spec] of COLLECTION_ENTRIES) {
        const rows = db[field] as Row[];
        if (!rows.length) continue;
        const docs = rows.map((row, index) => ({
          _id: entityKey(spec, row),
          ...toDoc(spec, row, ordFor(spec, index, rows.length)),
        }));
        await assertLease();
        await mongo.collection<RowDoc>(spec.name).insertMany(docs, { ordered: false });
      }
      return { value: undefined };
    });
  });
}

/**
 * Applies `fn` to the database and persists the result. The callback receives
 * a mutable snapshot; only the rows it changed are written back.
 */
export async function mutate<T>(fn: (db: DB) => T): Promise<T> {
  return enqueue(async () => {
    const { db: mongo } = await getMongo();
    return withWriteLease(mongo, async (assertLease) => {
      const before = await loadAll(mongo);
      await assertLease();
      const draft = structuredClone(before.rows) as DB;
      const result = fn(draft);
      await writeDiff(mongo, before, draft, assertLease);
      return { value: result };
    });
  });
}

/** Approximate size of the database in bytes. */
export async function dbRawSizeBytes(): Promise<number> {
  try {
    const { db: mongo } = await getMongo();
    const stats = await mongo.command({ dbStats: 1 });
    const size = Number(stats?.storageSize ?? stats?.dataSize ?? 0);
    if (Number.isFinite(size) && size > 0) return size;
  } catch {
    // Fall back to the in-memory size below.
  }
  const db = await readDB();
  return Buffer.byteLength(JSON.stringify(db));
}

/** Per collection statistics used by the storage admin screen. */
export async function collectionStats(): Promise<
  { name: string; count: number; bytes: number }[]
> {
  const { db: mongo } = await getMongo();
  const entries = await Promise.all(
    COLLECTION_ENTRIES.map(async ([, spec]) => {
      const collection = mongo.collection<RowDoc>(spec.name);
      const count = await collection.estimatedDocumentCount();
      let bytes = 0;
      try {
        const stats = await mongo.command({ collStats: spec.name });
        bytes = Number(stats?.size ?? 0);
      } catch {
        bytes = 0;
      }
      return { name: spec.name, count, bytes };
    })
  );
  entries.sort((a, b) => b.bytes - a.bytes);
  return entries;
}

export function newId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID()}`;
}

export function nowISO(): string {
  return new Date().toISOString();
}
