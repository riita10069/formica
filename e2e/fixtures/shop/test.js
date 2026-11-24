const { execFileSync } = require("node:child_process");

const listed = execFileSync(process.execPath, ["cli.js", "list"], { encoding: "utf8" });
if (!listed.includes("rain jacket")) {
  console.error("list does not show every product");
  process.exit(1);
}
console.log("ok");
