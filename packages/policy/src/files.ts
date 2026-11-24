import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

/** formica のリポジトリにある schema と、例のポリシー。instance では固定層のオブジェクトストアから読む。 */
export async function loadPolicyFiles(): Promise<{ schema: string; examplePolicies: string }> {
  const root = new URL("../../../fixed-layer/", import.meta.url);
  const [schema, examplePolicies] = await Promise.all([
    readFile(fileURLToPath(new URL("schema/formica.cedarschema", root)), "utf8"),
    readFile(fileURLToPath(new URL("examples/policy/trust.cedar", root)), "utf8"),
  ]);
  return { schema, examplePolicies };
}
