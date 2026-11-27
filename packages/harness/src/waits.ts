import { Client, Connection } from "@temporalio/client";
import { namespaceOf, settleWait, startWait, type Notice } from "@formica/orchestration";
import type { Role } from "@formica/core";
import type { OrchestrationOptions } from "./runtime.ts";

/** 役割が期限付きで人の答えや外の知らせを待つ道具の裏側。期限が来れば、役割の session の mailbox に知らせが届く。 */
export interface Waits {
  start(key: string, timeoutSeconds: number, notice: Notice): Promise<"started" | "already waiting">;
  settle(key: string, by: string): Promise<"settled" | "not waiting">;
}

/**
 * Temporal の期限付きの待ち。役割は自分の namespace の writer として、自分の control の task queue に、自分の session を宛先にして
 * 始める。接続は使うときに作り、projected の token は呼ぶたびに読み直して渡す。
 */
export function temporalWaits(orchestration: OrchestrationOptions, role: Role, sessionId: string): Waits {
  let connection: Promise<Connection> | undefined;
  const client = async () => {
    // つなげなかったときは覚えず、次に呼んだときにつなぎ直す。Temporal の frontend が入れ替わる間に一度だけ落ちても、
    // その Pod の待ちの道具がずっと使えなくならないようにする。
    connection ??= Connection.connect({ address: orchestration.address, ...(orchestration.token === undefined ? {} : { apiKey: orchestration.token(), tls: false }) }).catch((error: unknown) => {
      connection = undefined;
      throw error;
    });
    const ready = await connection;
    if (orchestration.token !== undefined) ready.setApiKey(orchestration.token());
    return new Client({ connection: ready, namespace: namespaceOf(role, orchestration.namespacePrefix) });
  };
  return {
    start: async (key, timeoutSeconds, notice) => startWait(await client(), role, { key, timeoutSeconds, sessionId, notice }),
    settle: async (key, by) => settleWait(await client(), key, by),
  };
}
