import { quoteIdent } from "./migrations.ts";

export interface Tables {
  readonly sessions: string;
  readonly metadata: string;
  readonly recordIds: string;
  readonly conversations: string;
  readonly entries: string;
  readonly tasks: string;
  readonly submissions: string;
  readonly documents: string;
  readonly documentRevisions: string;
  /** document の版を消す関数。縛られた利用者は表の DELETE を持たないので、これで消す。 */
  readonly deleteDocumentRevisions: string;
}

/** search_path に頼らず、schema で修飾した表の名前を SQL に埋め込む。接続ごとの設定の取り違えで別の表に書かないため。 */
export function tablesOf(schema: string): Tables {
  const s = quoteIdent(schema);
  return {
    sessions: `${s}.sessions`,
    metadata: `${s}.metadata`,
    recordIds: `${s}.record_ids`,
    conversations: `${s}.conversations`,
    entries: `${s}.entries`,
    tasks: `${s}.tasks`,
    submissions: `${s}.submissions`,
    documents: `${s}.documents`,
    documentRevisions: `${s}.document_revisions`,
    deleteDocumentRevisions: `${s}.delete_document_revisions`,
  };
}
