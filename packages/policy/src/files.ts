import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

/** 信頼ポリシーの Cedar の schema。harness のイメージには schema だけが入るので、本番ではこれだけを読む。 */
export async function loadPolicySchema(): Promise<string> {
  return readFile(fileURLToPath(new URL("../../../fixed-layer/schema/formica.cedarschema", import.meta.url)), "utf8");
}

/** formica のリポジトリにある schema と、例のポリシー。試験で使う。instance ではポリシーを固定層のオブジェクトストアから読む。 */
export async function loadPolicyFiles(): Promise<{ schema: string; examplePolicies: string }> {
  const root = new URL("../../../fixed-layer/", import.meta.url);
  const [schema, examplePolicies] = await Promise.all([
    readFile(fileURLToPath(new URL("schema/formica.cedarschema", root)), "utf8"),
    readFile(fileURLToPath(new URL("examples/policy/trust.cedar", root)), "utf8"),
  ]);
  return { schema, examplePolicies };
}
