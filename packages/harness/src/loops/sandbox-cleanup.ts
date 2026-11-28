import type { KubeObjects } from "@formica/sandbox";

const CLAIMS = ["extensions.agents.x-k8s.io", "sandboxclaims"] as const;

/**
 * 流す側の namespace の claim をすべて消す。評価は一つずつしか流さないので、そこに残る claim はどれも終わった評価か、いま
 * 片付ける評価のもの。label では絞らない。label を付けるかどうかは、候補を流すときは候補のソースが決めるので、label の無い
 * claim も残さず消す。採点する Job が始まる前と終わったあとに呼び、前の回の取り残しも次の回が掃除する。
 */
export async function releaseRunnerSandboxes(api: KubeObjects, log: (message: string, fields?: Record<string, unknown>) => void): Promise<number> {
  if (api.list === undefined) return 0;
  let claims: readonly { readonly metadata: { readonly name: string } }[];
  try {
    claims = await api.list(CLAIMS[0], CLAIMS[1], "");
  } catch (error) {
    log("could not list the runner's sandboxes", { error: String(error) });
    return 0;
  }
  let released = 0;
  for (const claim of claims) {
    try {
      await api.delete(CLAIMS[0], CLAIMS[1], claim.metadata.name);
      released++;
    } catch (error) {
      log("could not release a runner's sandbox", { name: claim.metadata.name, error: String(error) });
    }
  }
  return released;
}
