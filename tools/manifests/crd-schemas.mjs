// CRD の YAML から kubeconform が読む JSON schema を書き出す。openapi2jsonschema と同じく、properties を持つ
// object には知らない欄を許さない印を付け、manifest の書き損じを kubeconform の -strict で見つけられるようにする。
// 使い方: node tools/manifests/crd-schemas.mjs <出力ディレクトリ> <CRD の YAML>...
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseAllDocuments } from "yaml";

const [out, ...files] = process.argv.slice(2);

// JSON Schema の format として知られていない OpenAPI の format は、検証器が schema ごと読めなくなるので外す。
const FORMATS = new Set(["date-time", "date", "time", "email", "hostname", "ipv4", "ipv6", "uri", "uri-reference", "uuid", "regex"]);

/**
 * schema を一つ書き換える。properties の値は欄の名前から schema への対応なので、そこは対応ごとに辿り、
 * 欄の一覧そのものを schema と取り違えない。properties という名前の欄を持つ CRD があるため。
 */
function strict(schema) {
  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) return schema;
  const copy = { ...schema };
  if (copy.properties !== undefined) {
    copy.properties = Object.fromEntries(Object.entries(copy.properties).map(([name, child]) => [name, strict(child)]));
  }
  if (copy.items !== undefined) copy.items = Array.isArray(copy.items) ? copy.items.map(strict) : strict(copy.items);
  if (typeof copy.additionalProperties === "object") copy.additionalProperties = strict(copy.additionalProperties);
  for (const key of ["allOf", "anyOf", "oneOf"]) if (Array.isArray(copy[key])) copy[key] = copy[key].map(strict);
  if (copy.not !== undefined) copy.not = strict(copy.not);
  if (typeof copy.format === "string" && !FORMATS.has(copy.format)) delete copy.format;
  if (copy["x-kubernetes-int-or-string"] === true) {
    delete copy.type;
    copy.oneOf = [{ type: "string" }, { type: "integer" }];
  }
  if (copy.properties !== undefined && copy.additionalProperties === undefined && copy["x-kubernetes-preserve-unknown-fields"] !== true) {
    copy.additionalProperties = false;
  }
  return copy;
}

let written = 0;
for (const file of files) {
  for (const document of parseAllDocuments(readFileSync(file, "utf8"))) {
    const crd = document.toJS();
    if (crd?.kind !== "CustomResourceDefinition") continue;
    const group = crd.spec.group;
    const kind = crd.spec.names.kind.toLowerCase();
    for (const version of crd.spec.versions) {
      const schema = strict(version.schema.openAPIV3Schema);
      // metadata は Kubernetes の ObjectMeta なので、CRD の schema の中では中身を決めない。
      if (schema.properties?.metadata !== undefined) schema.properties.metadata = { type: "object" };
      const dir = join(out, group);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${kind}_${version.name}.json`), `${JSON.stringify(schema, null, 2)}\n`);
      written++;
    }
  }
}
process.stdout.write(`${written} schemas\n`);
