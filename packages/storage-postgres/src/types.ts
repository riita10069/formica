// Pi Durable の Storage が扱う型。Pi Durable は API を予告なく変えるので、formica が使う型はここに集めて、
// 版を上げたときに直す場所を一か所にする。
export type {
  CommitResult,
  ConversationId,
  ConversationQuery,
  ConversationRecord,
  Cursor,
  DocumentAddress,
  DocumentContent,
  DocumentCreate,
  DocumentId,
  DocumentPoint,
  DocumentQuery,
  DocumentRecord,
  EntryId,
  EntryQuery,
  EntryRecord,
  Id,
  JsonObject,
  Page,
  Seq,
  Storage,
  StorageWrite,
  StoredDocument,
  SubmissionId,
  SubmissionQuery,
  SubmissionRecord,
  TaskId,
  TaskQuery,
  TaskRecord,
} from "@earendil-works/pi-durable";
export type { JsonValue } from "@earendil-works/chord/json";
import type { DocumentRecord, Id, Seq } from "@earendil-works/pi-durable";

export type DocumentScope = DocumentRecord["scope"];

/** 数値に ID の型を付ける。値は storage が採番したか、自分で保存したものだけを渡す。 */
export const idFromNumber = <I extends Id<string>>(value: number): I => value as I;
export const seqFromNumber = (value: number): Seq => value as Seq;
