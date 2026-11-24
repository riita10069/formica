const products = require("./products.json");

const [command] = process.argv.slice(2);
if (command === "list") {
  for (const product of products) console.log(product.name);
  process.exit(0);
}
console.error(`unknown command: ${command}`);
process.exit(1);
