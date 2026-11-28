// Pi Durable の SQLite storage (MIT, Copyright Earendil Works) の storage.ts を PostgreSQL 向けに移した。
// 一つの PostgresStorage は一つの session を受け持ち、lease を持つときだけ書き込める。
import type { Context } from "@earendil-works/chord/context";
import { apply, type Op } from "@earendil-works/chord/delta";
import { StorageRequestError } from "@earendil-works/pi-durable";
import type { Pool, PoolClient } from "pg";
import { CommitState, claimOf, PendingWrites, prepareDocumentActions, type DocumentAction } from "./commit.ts";
import type { Lease, LeaseManager } from "./lease.ts";
import { addressParts, encodeIndexedString, isCurrentOnly, parseJson, scopeColumns } from "./rows.ts";
import { tablesOf, type Tables } from "./tables.ts";
import {
  idFromNumber,
  seqFromNumber,
  type CommitResult,
  type ConversationId,
  type ConversationQuery,
  type ConversationRecord,
  type Cursor,
  type DocumentAddress,
  type DocumentId,
  type DocumentPoint,
  type DocumentQuery,
  type DocumentRecord,
  type EntryId,
  type EntryQuery,
  type EntryRecord,
  type Id,
  type JsonObject,
  type Page,
  type Seq,
  type Storage,
  type StorageWrite,
  type StoredDocument,
  type SubmissionId,
  type SubmissionQuery,
  type SubmissionRecord,
  type TaskId,
  type TaskQuery,
  type TaskRecord,
  type JsonValue,
} from "./types.ts";

type ScanOrder = "ascending" | "descending";

function scanStart(
  requested: ScanOrder | undefined,
  cursor: Cursor | undefined,
  fallback: ScanOrder,
): { order: ScanOrder; after: number | undefined } {
  if (requested !== undefined && requested !== "ascending" && requested !== "descending") {
    throw new StorageRequestError(`Invalid scan order: ${String(requested)}`);
  }
  if (cursor === undefined) return { order: requested ?? fallback, after: undefined };
  const { after, order: stored } = cursor;
  if (typeof after !== "number" || !Number.isSafeInteger(after)) throw new StorageRequestError("Invalid storage cursor");
  if (stored !== undefined && stored !== "ascending" && stored !== "descending") {
    throw new StorageRequestError("Invalid storage cursor");
  }
  const order = (stored) ?? fallback;
  if (requested !== undefined && requested !== order) {
    throw new StorageRequestError(`The cursor continues a ${order} scan; the query asks for ${requested}`);
  }
  return { order, after };
}

const page = <T extends { readonly id: number }>(
  values: readonly T[],
  limit: number,
  order: ScanOrder = "ascending",
): Page<T, Cursor> => {
  const items = values.slice(0, limit);
  if (values.length <= limit) return { items };
  return { items, next: { after: items.at(-1)!.id, order } };
};

const cursorId = (cursor: Cursor | undefined): number | undefined => {
  const after = cursor?.after;
  if (after === undefined) return undefined;
  if (typeof after !== "number" || !Number.isSafeInteger(after)) throw new StorageRequestError("Invalid storage cursor");
  return after;
};

const isAliveAt = (record: DocumentRecord, at: DocumentPoint): boolean => {
  if (at === "current") return record.retiredAt === undefined;
  return record.createdAt <= at && (record.retiredAt === undefined || at < record.retiredAt);
};

/** 検査が失敗したのが database の呼び出しか Durable の検査かを見分ける。前者は commit を拒否ではなく失敗にする。 */
function watchClient(client: PoolClient, calls: { failed: boolean }): PoolClient {
  return new Proxy(client, {
    get(target, property, receiver) {
      if (property !== "query") return Reflect.get(target, property, receiver) as unknown;
      return async (...args: Parameters<PoolClient["query"]>) => {
        try {
          return (await (target.query as (...a: unknown[]) => Promise<unknown>)(...args));
        } catch (error) {
          calls.failed = true;
          throw error;
        }
      };
    },
  });
}

export interface PostgresStorageOptions {
  readonly pool: Pool;
  readonly schema: string;
  readonly sessionId: string;
  /** 書き込む holder の lease。無ければ読み取り専用の storage になる。 */
  readonly lease?: { readonly manager: LeaseManager; readonly lease: Lease };
}

export class StorageReadOnly extends Error {
  constructor(sessionId: string) {
    super(`Storage of session ${sessionId} was opened without a lease and cannot commit`);
    this.name = "StorageReadOnly";
  }
}

export class PostgresStorage implements Storage {
  readonly #pool: Pool;
  readonly #tables: Tables;
  readonly #sessionId: string;
  readonly #lease: PostgresStorageOptions["lease"];
  #nextId: number;
  #closed = false;

  private constructor(options: PostgresStorageOptions, nextId: number) {
    this.#pool = options.pool;
    this.#tables = tablesOf(options.schema);
    this.#sessionId = options.sessionId;
    this.#lease = options.lease;
    this.#nextId = nextId;
  }

  /**
   * migration は先に済ませておく。lease を持って開くときは、session の metadata の行が無ければ作る。lease の無い読み取り専用で
   * 開くときは何も書かない。行が無いか、行の単位の決まりで見えない session は、空の session として読む。評価の流す Job の利用者は
   * 採点する Job の judge と QA の session を見られないので、そこで書こうとしたり投げたりすると、費用を数えるだけで落ちる。
   */
  static async open(options: PostgresStorageOptions): Promise<PostgresStorage> {
    const tables = tablesOf(options.schema);
    if (options.lease !== undefined) {
      await options.pool.query(
        `INSERT INTO ${tables.metadata} (session_id, next_id, next_seq) VALUES ($1, 2, 1) ON CONFLICT (session_id) DO NOTHING`,
        [options.sessionId],
      );
    }
    const result = await options.pool.query<{ next_id: number }>(
      `SELECT next_id FROM ${tables.metadata} WHERE session_id = $1`,
      [options.sessionId],
    );
    const row = result.rows[0];
    if (row === undefined && options.lease !== undefined) throw new Error(`Durable metadata of session ${options.sessionId} is missing`);
    return new PostgresStorage(options, row === undefined ? 2 : Number(row.next_id));
  }

  get sessionId(): string {
    return this.#sessionId;
  }

  async commit(
    batches: readonly (readonly StorageWrite[])[],
    receive: (index: number, seq: Seq) => void,
    _context: Context,
  ): Promise<CommitResult> {
    this.#assertOpen();
    if (this.#lease === undefined) throw new StorageReadOnly(this.#sessionId);
    const { manager, lease } = this.#lease;
    const seqs: Seq[] = [];
    let refused: { error: unknown } | undefined;
    let candidateNextId = this.#nextId;
    await this.#transaction("READ COMMITTED", async (client) => {
      await manager.fence(client, lease);
      const metadata = await this.#readMetadata(client);
      let next = metadata.nextSeq;
      const state = await CommitState.read(client, this.#tables, this.#sessionId, batches);
      const pending = new PendingWrites();
      for (const writes of batches) {
        const checked = await this.#checkBatch(client, state, pending, writes);
        if ("refused" in checked) {
          refused = { error: checked.refused };
          break;
        }
        const seq = seqFromNumber(next++);
        state.apply(writes, checked.actions, seq);
        pending.add(writes, checked.actions, seq, state);
        seqs.push(seq);
        candidateNextId = Math.max(candidateNextId, this.#candidateNextId(writes));
      }
      await pending.flush(client, this.#tables, this.#sessionId);
      if (seqs.length > 0) {
        await client.query(`UPDATE ${this.#tables.metadata} SET next_id = $2, next_seq = $3 WHERE session_id = $1`, [
          this.#sessionId,
          Math.max(metadata.nextId, candidateNextId),
          next,
        ]);
      }
    });
    this.#nextId = Math.max(this.#nextId, candidateNextId);
    for (const [index, seq] of seqs.entries()) receive(index, seq);
    return refused === undefined
      ? { stored: seqs.length }
      : ({ stored: seqs.length, refused: refused.error });
  }

  async #readMetadata(client: PoolClient): Promise<{ nextId: number; nextSeq: number }> {
    const result = await client.query<{ next_id: number; next_seq: number }>(
      `SELECT next_id, next_seq FROM ${this.#tables.metadata} WHERE session_id = $1 FOR UPDATE`,
      [this.#sessionId],
    );
    const row = result.rows[0];
    if (row === undefined) throw new Error(`Durable metadata of session ${this.#sessionId} is missing`);
    return { nextId: Number(row.next_id), nextSeq: Number(row.next_seq) };
  }

  async #checkBatch(
    client: PoolClient,
    state: CommitState,
    pending: PendingWrites,
    writes: readonly StorageWrite[],
  ): Promise<{ actions: Map<number, DocumentAction> } | { refused: unknown }> {
    let actions: Map<number, DocumentAction>;
    try {
      actions = prepareDocumentActions(writes);
      state.check(writes, actions);
    } catch (error) {
      return { refused: error };
    }
    if (![...actions.values()].some((action) => action.copy !== undefined)) return { actions };
    await pending.flush(client, this.#tables, this.#sessionId);
    const calls = { failed: false };
    try {
      await this.#resolveCopies(watchClient(client, calls), actions);
    } catch (error) {
      if (calls.failed) throw error;
      return { refused: error };
    }
    return { actions };
  }

  // close のあとの呼び出しは同期の throw ではなく reject で返す。Session は Promise の失敗として受け取るため。
  async mintId<I extends Id<string>>(): Promise<I> {
    this.#assertOpen();
    if (!Number.isSafeInteger(this.#nextId)) throw new Error("ID space is exhausted");
    return Promise.resolve(idFromNumber<I>(this.#nextId++));
  }

  async conversation(id: ConversationId, _context: Context): Promise<ConversationRecord | undefined> {
    this.#assertOpen();
    return this.#readConversation(this.#pool, id);
  }

  async scanConversations(
    query: ConversationQuery,
    limit: number,
    cursor: Cursor | undefined,
    _context: Context,
  ): Promise<Page<ConversationRecord, Cursor>> {
    this.#assertOpen();
    const start = scanStart(query.order, cursor, "ascending");
    const where = new Where(this.#sessionId);
    where.scan(start);
    if (query.ownerConversationId !== undefined) where.eq("owner_conversation_id", query.ownerConversationId);
    if (query.ownerTaskId !== undefined) where.eq("owner_task_id", query.ownerTaskId);
    const rows = await this.#pool.query<{ record: string }>(
      `SELECT record FROM ${this.#tables.conversations} WHERE ${where.sql()} ORDER BY id ${direction(start.order)} LIMIT ${where.param(limit + 1)}`,
      where.params,
    );
    return page(rows.rows.map((row) => parseJson<ConversationRecord>(row.record)), limit, start.order);
  }

  entry(id: EntryId, context: Context): Promise<{ readonly entry: EntryRecord; readonly commitSeq: Seq } | undefined>;
  entry(
    conversationId: ConversationId,
    id: EntryId,
    context: Context,
  ): Promise<{ readonly entry: EntryRecord; readonly commitSeq: Seq } | undefined>;
  async entry(
    idOrConversationId: number,
    idOrContext: unknown,
    context?: Context,
  ): Promise<{ readonly entry: EntryRecord; readonly commitSeq: Seq } | undefined> {
    this.#assertOpen();
    const id = context === undefined ? idOrConversationId : typeof idOrContext === "number" ? idOrContext : undefined;
    if (id === undefined) throw new StorageRequestError("Storage.entry() requires an entry ID");
    let conversation: ConversationRecord | undefined;
    if (context !== undefined) {
      const conversationId = idFromNumber<ConversationId>(idOrConversationId);
      conversation = await this.#readConversation(this.#pool, conversationId);
      if (conversation === undefined) throw new StorageRequestError(`Unknown conversation: ${conversationId}`);
    }
    const result = await this.#pool.query<{ record: string; commit_seq: number }>(
      `SELECT record, commit_seq FROM ${this.#tables.entries} WHERE session_id = $1 AND id = $2`,
      [this.#sessionId, id],
    );
    const row = result.rows[0];
    if (row === undefined) return undefined;
    const entry = parseJson<EntryRecord>(row.record);
    if (conversation !== undefined) {
      let upperEntryId = Number.POSITIVE_INFINITY;
      while (conversation.id !== entry.conversationId) {
        if (conversation.parent === undefined) return undefined;
        upperEntryId = Math.min(upperEntryId, conversation.parent.at);
        conversation = (await this.#readConversation(this.#pool, conversation.parent.conversationId))!;
      }
      if (entry.id > upperEntryId) return undefined;
    }
    return { entry, commitSeq: seqFromNumber(Number(row.commit_seq)) };
  }

  async findLatestHeadMarker(
    conversationId: ConversationId,
    atOrBeforeEntryId: EntryId | undefined,
    _context: Context,
  ): Promise<(EntryRecord & { readonly head: EntryId }) | undefined> {
    this.#assertOpen();
    let conversation = await this.#readConversation(this.#pool, conversationId);
    if (conversation === undefined) throw new StorageRequestError(`Unknown conversation: ${conversationId}`);
    let upper: number | undefined = atOrBeforeEntryId;
    while (true) {
      const result = await this.#pool.query<{ record: string }>(
        `SELECT record FROM ${this.#tables.entries}
         WHERE session_id = $1 AND conversation_id = $2 AND head IS NOT NULL AND ($3::bigint IS NULL OR id <= $3)
         ORDER BY id DESC LIMIT 1`,
        [this.#sessionId, conversation.id, upper ?? null],
      );
      const row = result.rows[0];
      if (row !== undefined) return parseJson<EntryRecord & { readonly head: EntryId }>(row.record);
      if (conversation.parent === undefined) return undefined;
      upper = upper === undefined ? conversation.parent.at : Math.min(upper, conversation.parent.at);
      conversation = (await this.#readConversation(this.#pool, conversation.parent.conversationId))!;
    }
  }

  async scanEntries(
    query: EntryQuery,
    limit: number,
    cursor: Cursor | undefined,
    _context: Context,
  ): Promise<Page<EntryRecord, Cursor>> {
    this.#assertOpen();
    const { order, after } = scanStart(query.order, cursor, "descending");
    if (order === "ascending") return this.#readEntriesAscending(query, limit, after);
    let conversation = await this.#readConversation(this.#pool, query.conversationId);
    if (conversation === undefined) throw new StorageRequestError(`Unknown conversation: ${query.conversationId}`);
    let upper: number | undefined = query.maxEntryId;
    if (after !== undefined) upper = Math.min(upper ?? Number.MAX_SAFE_INTEGER, after - 1);
    const values: EntryRecord[] = [];
    while (true) {
      const rows = await this.#entrySegment(conversation.id, query.minEntryId, upper, "DESC", limit + 1 - values.length);
      values.push(...rows);
      if (values.length > limit || conversation.parent === undefined) break;
      upper = upper === undefined ? conversation.parent.at : Math.min(upper, conversation.parent.at);
      if (query.minEntryId !== undefined && upper < query.minEntryId) break;
      conversation = (await this.#readConversation(this.#pool, conversation.parent.conversationId))!;
    }
    return page(values, limit, "descending");
  }

  async #readEntriesAscending(
    query: EntryQuery,
    limit: number,
    after: number | undefined,
  ): Promise<Page<EntryRecord, Cursor>> {
    const segments: { conversationId: number; upper: number | undefined }[] = [];
    let conversation = await this.#readConversation(this.#pool, query.conversationId);
    if (conversation === undefined) throw new StorageRequestError(`Unknown conversation: ${query.conversationId}`);
    let upper: number | undefined = query.maxEntryId;
    while (true) {
      segments.push({ conversationId: conversation.id, upper });
      if (conversation.parent === undefined) break;
      upper = upper === undefined ? conversation.parent.at : Math.min(upper, conversation.parent.at);
      if (query.minEntryId !== undefined && upper < query.minEntryId) break;
      conversation = (await this.#readConversation(this.#pool, conversation.parent.conversationId))!;
    }
    let lower: number | undefined = query.minEntryId;
    if (after !== undefined) lower = Math.max(lower ?? after + 1, after + 1);
    const values: EntryRecord[] = [];
    for (const segment of segments.reverse()) {
      values.push(
        ...(await this.#entrySegment(segment.conversationId, lower, segment.upper, "ASC", limit + 1 - values.length)),
      );
      if (values.length > limit) break;
    }
    return page(values, limit, "ascending");
  }

  async #entrySegment(
    conversationId: number,
    lower: number | undefined,
    upper: number | undefined,
    dir: "ASC" | "DESC",
    limit: number,
  ): Promise<EntryRecord[]> {
    const result = await this.#pool.query<{ record: string }>(
      `SELECT record FROM ${this.#tables.entries}
       WHERE session_id = $1 AND conversation_id = $2 AND ($3::bigint IS NULL OR id >= $3) AND ($4::bigint IS NULL OR id <= $4)
       ORDER BY id ${dir} LIMIT $5`,
      [this.#sessionId, conversationId, lower ?? null, upper ?? null, limit],
    );
    return result.rows.map((row) => parseJson<EntryRecord>(row.record));
  }

  async task(id: TaskId, _context: Context): Promise<TaskRecord<JsonValue, JsonValue, JsonValue> | undefined> {
    this.#assertOpen();
    const result = await this.#pool.query<{ record: string }>(
      `SELECT record FROM ${this.#tables.tasks} WHERE session_id = $1 AND id = $2`,
      [this.#sessionId, id],
    );
    const row = result.rows[0];
    return row === undefined ? undefined : parseJson(row.record);
  }

  async scanTasks(
    query: TaskQuery,
    limit: number,
    cursor: Cursor | undefined,
    _context: Context,
  ): Promise<Page<TaskRecord<JsonValue, JsonValue, JsonValue>, Cursor>> {
    this.#assertOpen();
    const start = scanStart(query.order, cursor, "ascending");
    const where = new Where(this.#sessionId);
    where.scan(start);
    if (query.conversationId !== undefined) where.eq("conversation_id", query.conversationId);
    if (query.kind !== undefined) where.eq("kind", encodeIndexedString(query.kind));
    if (query.status !== undefined) where.eq("status", query.status);
    if (query.abortRequested !== undefined) where.eq("abort_requested", query.abortRequested);
    if (query.background !== undefined) where.eq("background", query.background);
    const rows = await this.#pool.query<{ record: string }>(
      `SELECT record FROM ${this.#tables.tasks} WHERE ${where.sql()} ORDER BY id ${direction(start.order)} LIMIT ${where.param(limit + 1)}`,
      where.params,
    );
    return page(
      rows.rows.map((row) => parseJson<TaskRecord<JsonValue, JsonValue, JsonValue>>(row.record)),
      limit,
      start.order,
    );
  }

  async submission(id: SubmissionId, _context: Context): Promise<SubmissionRecord | undefined> {
    this.#assertOpen();
    const result = await this.#pool.query<{ record: string }>(
      `SELECT record FROM ${this.#tables.submissions} WHERE session_id = $1 AND id = $2`,
      [this.#sessionId, id],
    );
    const row = result.rows[0];
    return row === undefined ? undefined : parseJson(row.record);
  }

  async scanSubmissions(
    query: SubmissionQuery,
    limit: number,
    cursor: Cursor | undefined,
    _context: Context,
  ): Promise<Page<SubmissionRecord, Cursor>> {
    this.#assertOpen();
    const start = scanStart(query.order, cursor, "ascending");
    const where = new Where(this.#sessionId);
    where.scan(start);
    if (query.conversationId !== undefined) where.eq("conversation_id", query.conversationId);
    if (query.status !== undefined) where.eq("status", query.status);
    const rows = await this.#pool.query<{ record: string }>(
      `SELECT record FROM ${this.#tables.submissions} WHERE ${where.sql()} ORDER BY id ${direction(start.order)} LIMIT ${where.param(limit + 1)}`,
      where.params,
    );
    return page(rows.rows.map((row) => parseJson<SubmissionRecord>(row.record)), limit, start.order);
  }

  async submissionByRequest(
    conversationId: ConversationId,
    requestId: string,
    _context: Context,
  ): Promise<SubmissionRecord | undefined> {
    this.#assertOpen();
    const result = await this.#pool.query<{ record: string }>(
      `SELECT record FROM ${this.#tables.submissions} WHERE session_id = $1 AND conversation_id = $2 AND request_id = $3`,
      [this.#sessionId, conversationId, encodeIndexedString(requestId)],
    );
    const row = result.rows[0];
    return row === undefined ? undefined : parseJson(row.record);
  }

  async findDocument(address: DocumentAddress, at: DocumentPoint, _context: Context): Promise<DocumentRecord | undefined> {
    this.#assertOpen();
    const parts = addressParts(address);
    const result = await this.#pool.query<{ record: string }>(
      `SELECT record FROM ${this.#tables.documents}
       WHERE session_id = $1 AND kind = $2 AND scope_kind = $3 AND owner_id = $4 AND family = $5 AND key_value = $6
       AND ${at === "current" ? "retired_at IS NULL" : "created_at <= $7 AND (retired_at IS NULL OR retired_at > $7)"}
       ORDER BY created_at DESC LIMIT 1`,
      [
        this.#sessionId,
        parts.kind,
        parts.scopeKind,
        parts.ownerId,
        parts.family,
        parts.keyValue,
        ...(at === "current" ? [] : [at]),
      ],
    );
    const row = result.rows[0];
    return row === undefined ? undefined : parseJson(row.record);
  }

  async document(id: DocumentId, at: DocumentPoint, _context: Context): Promise<StoredDocument | undefined> {
    this.#assertOpen();
    // record と revision は同じ時点の状態から読む。間に commit が入ると base が入れ替わるため。
    return this.#transaction("REPEATABLE READ", (client) => this.#materializeDocument(client, id, at), true);
  }

  async scanDocuments(
    query: DocumentQuery,
    limit: number,
    cursor: Cursor | undefined,
    _context: Context,
  ): Promise<Page<DocumentRecord, Cursor>> {
    this.#assertOpen();
    const scope = scopeColumns(query.scope);
    const where = new Where(this.#sessionId);
    where.eq("scope_kind", scope.scopeKind);
    where.eq("owner_id", scope.ownerId);
    where.raw(`id > ${where.param(cursorId(cursor) ?? -1)}`);
    if (query.kind !== undefined) where.eq("kind", encodeIndexedString(query.kind));
    if (query.at === "current") {
      where.raw("retired_at IS NULL");
    } else {
      const at = where.param(query.at);
      where.raw(`created_at <= ${at} AND (retired_at IS NULL OR retired_at > ${at})`);
    }
    const rows = await this.#pool.query<{ record: string }>(
      `SELECT record FROM ${this.#tables.documents} WHERE ${where.sql()} ORDER BY id LIMIT ${where.param(limit + 1)}`,
      where.params,
    );
    return page(rows.rows.map((row) => parseJson<DocumentRecord>(row.record)), limit);
  }

  /** pool は worker が持つものを session の間で共有するので、ここでは閉じない。 */
  close(_context: Context): Promise<void> {
    this.#closed = true;
    return Promise.resolve();
  }

  async #transaction<T>(
    isolation: "READ COMMITTED" | "REPEATABLE READ",
    body: (client: PoolClient) => Promise<T>,
    readOnly = false,
  ): Promise<T> {
    const client = await this.#pool.connect();
    try {
      await client.query(`BEGIN ISOLATION LEVEL ${isolation}${readOnly ? " READ ONLY" : ""}`);
      const value = await body(client);
      await client.query("COMMIT");
      return value;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async #readConversation(
    executor: Pool | PoolClient,
    id: ConversationId | number,
  ): Promise<ConversationRecord | undefined> {
    const result = await executor.query<{ record: string }>(
      `SELECT record FROM ${this.#tables.conversations} WHERE session_id = $1 AND id = $2`,
      [this.#sessionId, id],
    );
    const row = result.rows[0];
    return row === undefined ? undefined : parseJson(row.record);
  }

  async #materializeDocument(client: PoolClient, id: number, at: DocumentPoint): Promise<StoredDocument | undefined> {
    const recordResult = await client.query<{ record: string }>(
      `SELECT record FROM ${this.#tables.documents} WHERE session_id = $1 AND id = $2`,
      [this.#sessionId, id],
    );
    const row = recordResult.rows[0];
    if (row === undefined) return undefined;
    const record = parseJson<DocumentRecord>(row.record);
    if (at !== "current" && isCurrentOnly(record)) {
      throw new StorageRequestError(`Document ${id} does not retain historical content`);
    }
    if (!isAliveAt(record, at)) return undefined;
    const upper = at === "current" ? Number.MAX_SAFE_INTEGER : at;
    const baseResult = await client.query<{ seq: number; version: number; content: string }>(
      `SELECT seq, version, content FROM ${this.#tables.documentRevisions}
       WHERE session_id = $1 AND document_id = $2 AND kind = 'base' AND seq <= $3 ORDER BY seq DESC LIMIT 1`,
      [this.#sessionId, id, upper],
    );
    const base = baseResult.rows[0];
    if (base === undefined) throw new Error(`Document ${id} is missing a required base`);
    let value = parseJson<JsonObject>(base.content);
    const tail = await client.query<{ kind: string; version: number; content: string }>(
      `SELECT kind, version, content FROM ${this.#tables.documentRevisions}
       WHERE session_id = $1 AND document_id = $2 AND seq > $3 AND seq <= $4 ORDER BY seq`,
      [this.#sessionId, id, base.seq, upper],
    );
    for (const revision of tail.rows) {
      if (revision.kind !== "delta" || revision.version !== base.version) {
        throw new Error(`Document ${id} crosses a stored version boundary without a base`);
      }
      value = apply<JsonObject>(value, parseJson<readonly Op[]>(revision.content));
    }
    return { record, version: base.version, value, deltasSinceBase: tail.rows.length };
  }

  #candidateNextId(writes: readonly StorageWrite[]): number {
    let nextId = this.#nextId;
    for (const write of writes) {
      const id = claimOf(write)?.id;
      if (id !== undefined) nextId = Math.max(nextId, id + 1);
    }
    return nextId;
  }

  async #resolveCopies(client: PoolClient, actions: Map<number, DocumentAction>): Promise<void> {
    for (const [id, action] of actions) {
      if (action.copy === undefined) continue;
      try {
        const stored = await this.#materializeDocument(client, action.copy.id, action.copy.at);
        if (stored === undefined) throw new Error(`Fork source document ${action.copy.id} cannot be read`);
        const create = action.create!;
        if (
          stored.record.scope.kind !== "conversation" ||
          create.scope.kind !== "conversation" ||
          stored.record.kind !== create.kind ||
          stored.record.key !== create.key ||
          stored.record.history !== create.history ||
          stored.record.fork !== create.fork
        ) {
          throw new Error(`Fork source document ${action.copy.id} does not match the copied record`);
        }
        action.content = { kind: "base", version: stored.version, value: stored.value };
      } catch (error) {
        throw new Error(`Document copy ${id} was rejected`, { cause: error });
      }
    }
  }

  #assertOpen(): void {
    if (this.#closed) throw new Error("PostgresStorage is closed");
  }
}

const direction = (order: ScanOrder): "ASC" | "DESC" => (order === "ascending" ? "ASC" : "DESC");

/** 番号付きの bind を数えながら WHERE 句を組み立てる。 */
class Where {
  readonly params: unknown[] = [];
  readonly #clauses: string[] = [];

  constructor(sessionId: string) {
    this.#clauses.push(`session_id = ${this.param(sessionId)}`);
  }

  param(value: unknown): string {
    this.params.push(value);
    return `$${this.params.length}`;
  }

  eq(column: string, value: unknown): void {
    this.#clauses.push(`${column} = ${this.param(value)}`);
  }

  raw(clause: string): void {
    this.#clauses.push(clause);
  }

  scan(start: { order: ScanOrder; after: number | undefined }): void {
    if (start.order === "ascending") this.raw(`id > ${this.param(start.after ?? -1)}`);
    else this.raw(`id < ${this.param(start.after ?? Number.MAX_SAFE_INTEGER)}`);
  }

  sql(): string {
    return this.#clauses.join(" AND ");
  }
}
