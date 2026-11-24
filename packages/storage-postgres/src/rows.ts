// Pi Durable の SQLite storage (MIT, Copyright Earendil Works) の rows.ts を PostgreSQL 向けに移した。
// record は JSON の文字列として text 列に置く。jsonb は \u0000 と対になっていないサロゲートを受け付けず、
// JSON.stringify の出力は両方を ASCII のエスケープにするので、text に置けば値が崩れない。
import type { DocumentAddress, DocumentRecord, DocumentScope } from "./types.ts";

export const parseJson = <T>(value: string): T => JSON.parse(value) as T;
export const encodeJson = (value: unknown): string => JSON.stringify(value);
/** 索引に使う文字列も JSON にして、どの文字も同じ形で比べられるようにする。 */
export const encodeIndexedString = (value: string): string => JSON.stringify(value);

export interface ScopeColumns {
  readonly scopeKind: "session" | "conversation" | "task";
  readonly ownerId: number;
}

export const scopeColumns = (scope: DocumentScope): ScopeColumns => {
  switch (scope.kind) {
    case "session":
      return { scopeKind: "session", ownerId: 0 };
    case "conversation":
      return { scopeKind: "conversation", ownerId: scope.conversationId };
    case "task":
      return { scopeKind: "task", ownerId: scope.taskId };
  }
};

export interface AddressParts extends ScopeColumns {
  readonly kind: string;
  readonly family: number;
  readonly keyValue: string;
}

export const addressParts = (address: DocumentAddress): AddressParts => ({
  kind: encodeIndexedString(address.kind),
  ...scopeColumns(address.scope),
  family: address.key === undefined ? 0 : 1,
  keyValue: encodeIndexedString(address.key ?? ""),
});

export const addressColumnsKey = (
  kind: string,
  scopeKind: string,
  ownerId: number,
  family: number,
  keyValue: string,
): string => JSON.stringify([kind, scopeKind, ownerId, family, keyValue]);

export const addressKey = (address: DocumentAddress): string => {
  const parts = addressParts(address);
  return addressColumnsKey(parts.kind, parts.scopeKind, parts.ownerId, parts.family, parts.keyValue);
};

/** 現在の値だけを持つ document か。新しい base と retire のたびに古い revision を消す。 */
export const isCurrentOnly = (record: DocumentRecord): boolean =>
  record.scope.kind !== "conversation" || record.history === "latest";
