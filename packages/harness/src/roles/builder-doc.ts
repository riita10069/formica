import { defineDoc } from "@earendil-works/pi-durable";

/**
 * builder が受け持つ Issue と、その Issue に使った回数とお金。上限は、同じ試みの作業を合わせて数える。人が PR を閉じ、改善された
 * harness でやり直す Issue は新しい試みになり、attempt が増え、since から後の task だけを数える。Outer と Meta が読むので、
 * Meta が自動で merge できる builder.ts の外に置く。builder.ts をほかの process が読み込むと、builder のコードがそこでも動いてしまう。
 */
export const BuilderDoc = defineDoc<{ current?: { key: string; task: number }; issues: Record<string, { builds: number; tasks: number[]; attempt?: number; since?: number }> }>({
  kind: "formica.builder",
  version: 1,
  scope: "session",
  initial: () => ({ issues: {} }),
  checkpointWhen: () => false,
});

