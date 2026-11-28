// Pi Durable の SQLite storage (MIT, Copyright Earendil Works) の commit.ts を PostgreSQL 向けに移した。
// 一回の commit 呼び出しの batch を、何件あっても数回の文で検査して書く。検査に要る状態を最初にまとめて読み、
// batch ごとにメモリの上で確かめ、受け入れた batch を表ごとに unnest の一文で書く。
import type { PoolClient } from "pg";
import {
  addressColumnsKey,
  addressKey,
  addressParts,
  type AddressParts,
  encodeIndexedString,
  encodeJson,
  isCurrentOnly,
  parseJson,
} from "./rows.ts";
import type { DocumentContent, DocumentCreate, DocumentRecord, Seq, StorageWrite } from "./types.ts";
import type { Tables } from "./tables.ts";

type RecordType = "conversation" | "entry" | "task" | "submission" | "document";

export const claimOf = (write: StorageWrite): { id: number; table: RecordType } | undefined => {
  switch (write.type) {
    case "conversation":
    case "entry":
    case "task":
    case "submission":
      return { id: write.value.id, table: write.type };
    case "document.create":
    case "document.copy":
      return { id: write.record.id, table: "document" };
    case "document.change":
    case "document.retire":
      return undefined;
  }
};

export interface DocumentAction {
  create?: DocumentCreate;
  content?: DocumentContent;
  copy?: { readonly id: number; readonly at: Seq | "current" };
  retire: boolean;
}

/** batch の書き込みを document ごとにまとめる。一つの document に中身の命令が二つ、retire が二つあれば拒む。 */
export function prepareDocumentActions(writes: readonly StorageWrite[]): Map<number, DocumentAction> {
  const actions = new Map<number, DocumentAction>();
  for (const write of writes) {
    if (
      write.type !== "document.create" &&
      write.type !== "document.copy" &&
      write.type !== "document.change" &&
      write.type !== "document.retire"
    ) {
      continue;
    }
    const id = write.type === "document.create" || write.type === "document.copy" ? write.record.id : write.id;
    let action = actions.get(id);
    if (action === undefined) {
      action = { retire: false };
      actions.set(id, action);
    }
    switch (write.type) {
      case "document.create":
        if (action.create !== undefined || action.content !== undefined || action.copy !== undefined) {
          throw new Error(`Document ${id} has more than one content command`);
        }
        action.create = write.record;
        action.content = write.content;
        break;
      case "document.copy":
        if (action.create !== undefined || action.content !== undefined || action.copy !== undefined) {
          throw new Error(`Document ${id} has more than one content command`);
        }
        action.create = write.record;
        action.copy = write.source;
        break;
      case "document.change":
        if (action.content !== undefined || action.copy !== undefined) {
          throw new Error(`Document ${id} has more than one content command`);
        }
        action.content = write.content;
        break;
      case "document.retire":
        if (action.retire) throw new Error(`Document ${id} is retired more than once`);
        action.retire = true;
        break;
    }
  }
  return actions;
}

/** 検査に要る保存済みの状態。呼び出しの最初に読み、受け入れた batch ごとにメモリの上で進める。 */
export class CommitState {
  readonly #recordIds: Map<number, RecordType>;
  readonly #documents: Map<number, DocumentRecord>;
  readonly #versions: Map<number, number>;
  readonly #current: Map<string, number | undefined>;

  private constructor(
    recordIds: Map<number, RecordType>,
    documents: Map<number, DocumentRecord>,
    versions: Map<number, number>,
    current: Map<string, number | undefined>,
  ) {
    this.#recordIds = recordIds;
    this.#documents = documents;
    this.#versions = versions;
    this.#current = current;
  }

  static async read(
    client: PoolClient,
    tables: Tables,
    sessionId: string,
    batches: readonly (readonly StorageWrite[])[],
  ): Promise<CommitState> {
    const ids = new Set<number>();
    const documentIds = new Set<number>();
    const deltaIds = new Set<number>();
    const addresses = new Map<string, AddressParts>();
    for (const writes of batches) {
      for (const write of writes) {
        const claim = claimOf(write);
        if (claim !== undefined) ids.add(claim.id);
        switch (write.type) {
          case "document.create":
          case "document.copy":
            documentIds.add(write.record.id);
            addresses.set(addressKey(write.record), addressParts(write.record));
            break;
          case "document.change":
            documentIds.add(write.id);
            if (write.content.kind === "delta") deltaIds.add(write.id);
            break;
          case "document.retire":
            documentIds.add(write.id);
            break;
          default:
            break;
        }
      }
    }
    const recordIds = new Map<number, RecordType>();
    if (ids.size > 0) {
      const rows = await client.query<{ id: number; record_type: RecordType }>(
        `SELECT id, record_type FROM ${tables.recordIds} WHERE session_id = $1 AND id = ANY($2::bigint[])`,
        [sessionId, [...ids]],
      );
      for (const row of rows.rows) recordIds.set(row.id, row.record_type);
    }
    const documents = new Map<number, DocumentRecord>();
    if (documentIds.size > 0) {
      const rows = await client.query<{ record: string }>(
        `SELECT record FROM ${tables.documents} WHERE session_id = $1 AND id = ANY($2::bigint[])`,
        [sessionId, [...documentIds]],
      );
      for (const row of rows.rows) {
        const record = parseJson<DocumentRecord>(row.record);
        documents.set(record.id, record);
      }
    }
    const versions = new Map<number, number>();
    if (deltaIds.size > 0) {
      const rows = await client.query<{ document_id: number; version: number | null }>(
        `SELECT requested.id AS document_id, (
           SELECT version FROM ${tables.documentRevisions}
           WHERE session_id = $1 AND document_id = requested.id ORDER BY seq DESC LIMIT 1
         ) AS version FROM unnest($2::bigint[]) AS requested(id)`,
        [sessionId, [...deltaIds]],
      );
      for (const row of rows.rows) if (row.version !== null) versions.set(row.document_id, row.version);
    }
    return new CommitState(recordIds, documents, versions, await readCurrent(client, tables, sessionId, addresses));
  }

  check(writes: readonly StorageWrite[], actions: Map<number, DocumentAction>): void {
    this.#checkIds(writes);
    this.#checkDocuments(actions);
  }

  apply(writes: readonly StorageWrite[], actions: Map<number, DocumentAction>, seq: Seq): void {
    for (const write of writes) {
      const claim = claimOf(write);
      if (claim !== undefined) this.#recordIds.set(claim.id, claim.table);
    }
    for (const [id, action] of actions) {
      if (action.create !== undefined) {
        const record = {
          ...action.create,
          createdAt: seq,
          ...(action.retire ? { retiredAt: seq } : {}),
        } as DocumentRecord;
        this.#documents.set(id, record);
        if (!action.retire) this.#current.set(addressKey(record), id);
      } else if (action.retire) {
        const record = { ...this.#documents.get(id)!, retiredAt: seq } as DocumentRecord;
        this.#documents.set(id, record);
        const key = addressKey(record);
        if (this.#current.get(key) === id) this.#current.set(key, undefined);
      }
      if (action.content !== undefined) this.#versions.set(id, action.content.version);
    }
  }

  document(id: number): DocumentRecord | undefined {
    return this.#documents.get(id);
  }

  #checkIds(writes: readonly StorageWrite[]): void {
    const claimed = new Map<number, RecordType>();
    for (const write of writes) {
      const claim = claimOf(write);
      if (claim === undefined) continue;
      const { id, table } = claim;
      const existing = this.#recordIds.get(id);
      const earlier = claimed.get(id);
      if (table === "conversation" || table === "entry" || table === "document") {
        if (existing !== undefined) throw new Error(`ID ${id} already belongs to ${existing}`);
        if (earlier !== undefined) throw new Error(`ID ${id} is written more than once`);
      } else {
        if (existing !== undefined && existing !== table) throw new Error(`ID ${id} already belongs to ${existing}`);
        if (earlier !== undefined && earlier !== table) throw new Error(`ID ${id} is written as two record types`);
      }
      claimed.set(id, table);
    }
  }

  #checkDocuments(actions: Map<number, DocumentAction>): void {
    const liveCounts = new Map<string, number>();
    for (const [id, action] of actions) {
      if (action.copy !== undefined && actions.has(action.copy.id)) {
        throw new Error(`Document copy ${id} source is changed in the copy batch`);
      }
      const existing = this.#documents.get(id);
      if (action.create === undefined && existing === undefined) throw new Error(`Unknown document: ${id}`);
      if (action.create !== undefined && existing !== undefined) throw new Error(`Document ${id} already exists`);
      if (existing?.retiredAt !== undefined) throw new Error(`Document ${id} is retired`);
      if (action.content?.kind === "delta") {
        const previous = this.#versions.get(id);
        if (previous === undefined) throw new Error(`Document ${id} delta has no base`);
        if (previous !== action.content.version) throw new Error(`Document ${id} version transition requires a base`);
      }
      if (action.create === undefined && !action.retire) continue;
      const key = addressKey((action.create ?? existing)!);
      let live = liveCounts.get(key);
      if (live === undefined) live = this.#current.get(key) === undefined ? 0 : 1;
      if (action.retire && existing !== undefined) live--;
      if (action.create !== undefined && !action.retire) live++;
      liveCounts.set(key, live);
    }
    for (const live of liveCounts.values()) {
      if (live > 1) throw new Error("Document address already has a current incarnation");
    }
  }
}

async function readCurrent(
  client: PoolClient,
  tables: Tables,
  sessionId: string,
  addresses: Map<string, AddressParts>,
): Promise<Map<string, number | undefined>> {
  const current = new Map<string, number | undefined>();
  for (const key of addresses.keys()) current.set(key, undefined);
  if (addresses.size === 0) return current;
  const parts = [...addresses.values()];
  const rows = await client.query<{
    id: number;
    kind: string;
    scope_kind: string;
    owner_id: number;
    family: number;
    key_value: string;
  }>(
    `SELECT d.id, d.kind, d.scope_kind, d.owner_id, d.family, d.key_value
     FROM unnest($2::text[], $3::text[], $4::bigint[], $5::smallint[], $6::text[])
       AS a(kind, scope_kind, owner_id, family, key_value)
     JOIN ${tables.documents} AS d
       ON d.session_id = $1 AND d.kind = a.kind AND d.scope_kind = a.scope_kind AND d.owner_id = a.owner_id
       AND d.family = a.family AND d.key_value = a.key_value
     WHERE d.retired_at IS NULL`,
    [
      sessionId,
      parts.map((p) => p.kind),
      parts.map((p) => p.scopeKind),
      parts.map((p) => p.ownerId),
      parts.map((p) => p.family),
      parts.map((p) => p.keyValue),
    ],
  );
  for (const row of rows.rows) {
    current.set(addressColumnsKey(row.kind, row.scope_kind, row.owner_id, row.family, row.key_value), row.id);
  }
  return current;
}

type Cell = string | number | boolean | null;

/** 受け入れた batch のうち、まだ書いていない分。同じ task や submission を二度書けば最後の一回だけを書く。 */
export class PendingWrites {
  readonly #recordIds = new Map<number, RecordType>();
  readonly #conversations: Cell[][] = [];
  readonly #entries: Cell[][] = [];
  readonly #tasks = new Map<number, Cell[]>();
  readonly #submissions = new Map<number, Cell[]>();
  readonly #documents = new Map<number, DocumentRecord>();
  readonly #cleared = new Set<number>();
  readonly #revisions = new Map<number, Cell[][]>();

  add(writes: readonly StorageWrite[], actions: Map<number, DocumentAction>, seq: Seq, state: CommitState): void {
    for (const write of writes) this.#addWrite(write, seq);
    for (const [id, action] of actions) this.#addDocument(id, action, seq, state.document(id)!);
  }

  #addWrite(write: StorageWrite, seq: Seq): void {
    const claim = claimOf(write);
    if (claim !== undefined) this.#recordIds.set(claim.id, claim.table);
    switch (write.type) {
      case "conversation":
        this.#conversations.push([
          write.value.id,
          write.value.owner?.conversationId ?? null,
          write.value.owner?.taskId ?? null,
          encodeJson(write.value),
        ]);
        break;
      case "entry":
        this.#entries.push([
          write.value.id,
          write.value.conversationId,
          write.value.head ?? null,
          seq,
          encodeJson(write.value),
        ]);
        break;
      case "task":
        this.#tasks.set(write.value.id, [
          write.value.id,
          write.value.conversationId,
          encodeIndexedString(write.value.kind),
          write.value.state.status,
          write.value.abortRequested === true,
          write.value.background === true,
          encodeJson(write.value),
        ]);
        break;
      case "submission":
        this.#submissions.set(write.value.id, [
          write.value.id,
          write.value.conversationId,
          write.value.requestId === undefined ? null : encodeIndexedString(write.value.requestId),
          write.value.status,
          encodeJson(write.value),
        ]);
        break;
      default:
        break;
    }
  }

  #addDocument(id: number, action: DocumentAction, seq: Seq, record: DocumentRecord): void {
    if (action.create !== undefined || action.retire) this.#documents.set(id, record);
    const content = action.content;
    if (content !== undefined) {
      if (content.kind === "base" && isCurrentOnly(record)) this.#clear(id);
      const encoded = content.kind === "base" ? encodeJson(content.value) : encodeJson(content.ops);
      let revisions = this.#revisions.get(id);
      if (revisions === undefined) {
        revisions = [];
        this.#revisions.set(id, revisions);
      }
      revisions.push([id, seq, content.kind, content.version, encoded]);
    }
    if (action.retire && isCurrentOnly(record)) this.#clear(id);
  }

  #clear(id: number): void {
    this.#cleared.add(id);
    this.#revisions.delete(id);
  }

  async flush(client: PoolClient, tables: Tables, sessionId: string): Promise<void> {
    await insertRows(
      client,
      tables.recordIds,
      sessionId,
      [["id", "bigint"], ["record_type", "text"]],
      [...this.#recordIds].map(([id, table]) => [id, table]),
      "ON CONFLICT (session_id, id) DO NOTHING",
    );
    await insertRows(
      client,
      tables.conversations,
      sessionId,
      [["id", "bigint"], ["owner_conversation_id", "bigint"], ["owner_task_id", "bigint"], ["record", "text"]],
      this.#conversations,
    );
    await insertRows(
      client,
      tables.entries,
      sessionId,
      [["id", "bigint"], ["conversation_id", "bigint"], ["head", "bigint"], ["commit_seq", "bigint"], ["record", "text"]],
      this.#entries,
    );
    await insertRows(
      client,
      tables.tasks,
      sessionId,
      [
        ["id", "bigint"],
        ["conversation_id", "bigint"],
        ["kind", "text"],
        ["status", "text"],
        ["abort_requested", "boolean"],
        ["background", "boolean"],
        ["record", "text"],
      ],
      [...this.#tasks.values()],
      `ON CONFLICT (session_id, id) DO UPDATE SET conversation_id = excluded.conversation_id, kind = excluded.kind,
         status = excluded.status, abort_requested = excluded.abort_requested,
         background = excluded.background, record = excluded.record`,
    );
    await insertRows(
      client,
      tables.submissions,
      sessionId,
      [["id", "bigint"], ["conversation_id", "bigint"], ["request_id", "text"], ["status", "text"], ["record", "text"]],
      [...this.#submissions.values()],
      `ON CONFLICT (session_id, id) DO UPDATE SET conversation_id = excluded.conversation_id,
         request_id = excluded.request_id, status = excluded.status, record = excluded.record`,
    );
    await insertRows(
      client,
      tables.documents,
      sessionId,
      [
        ["id", "bigint"],
        ["kind", "text"],
        ["family", "smallint"],
        ["key_value", "text"],
        ["scope_kind", "text"],
        ["owner_id", "bigint"],
        ["created_at", "bigint"],
        ["retired_at", "bigint"],
        ["record", "text"],
      ],
      [...this.#documents.values()].map(documentRow),
      "ON CONFLICT (session_id, id) DO UPDATE SET retired_at = excluded.retired_at, record = excluded.record",
    );
    if (this.#cleared.size > 0) {
      // 表から直接消し、行の決まりに従わせる。縛られた利用者は表の DELETE を持たないので、断られたら、表の持ち主の名で動き、
      // その利用者の役割の session の行だけを消す関数で消す。関数は縛られていない利用者には何もしない。
      await client.query("SAVEPOINT delete_revisions");
      try {
        await client.query(`DELETE FROM ${tables.documentRevisions} WHERE session_id = $1 AND document_id = ANY($2::bigint[])`, [sessionId, [...this.#cleared]]);
        await client.query("RELEASE SAVEPOINT delete_revisions");
      } catch (error) {
        if ((error as { code?: string }).code !== "42501") throw error;
        await client.query("ROLLBACK TO SAVEPOINT delete_revisions");
        await client.query(`SELECT ${tables.deleteDocumentRevisions}($1, $2::bigint[])`, [sessionId, [...this.#cleared]]);
      }
    }
    await insertRows(
      client,
      tables.documentRevisions,
      sessionId,
      [["document_id", "bigint"], ["seq", "bigint"], ["kind", "text"], ["version", "integer"], ["content", "text"]],
      [...this.#revisions.values()].flat(),
    );
    this.#recordIds.clear();
    this.#conversations.length = 0;
    this.#entries.length = 0;
    this.#tasks.clear();
    this.#submissions.clear();
    this.#documents.clear();
    this.#cleared.clear();
    this.#revisions.clear();
  }
}

function documentRow(record: DocumentRecord): Cell[] {
  const parts = addressParts(record);
  return [
    record.id,
    parts.kind,
    parts.family,
    parts.keyValue,
    parts.scopeKind,
    parts.ownerId,
    record.createdAt,
    record.retiredAt ?? null,
    encodeJson(record),
  ];
}

/** 列ごとの配列を unnest で行に戻して一文で入れる。行の数が増えても文は一つで、bind の数の上限にも当たらない。 */
async function insertRows(
  client: PoolClient,
  table: string,
  sessionId: string,
  columns: readonly (readonly [string, string])[],
  rows: readonly Cell[][],
  conflict = "",
): Promise<void> {
  if (rows.length === 0) return;
  const names = columns.map(([name]) => name).join(", ");
  const arrays = columns.map((_, index) => rows.map((row) => row[index] ?? null));
  const unnest = columns.map(([, type], index) => `$${index + 2}::${type}[]`).join(", ");
  await client.query(
    `INSERT INTO ${table} (session_id, ${names}) SELECT $1::text, * FROM unnest(${unnest}) ${conflict}`,
    [sessionId, ...arrays],
  );
}
