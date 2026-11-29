import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  // e2e/fixtures は formica が育てる製品の雛形で、formica のコードではないので lint しない。
  { ignores: ["**/node_modules/**", ".claude/**", "**/dist/**", "operator/**", "terraform/**", "e2e/fixtures/**", "fixed-layer/examples/benchmark/repos/**"] },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: { parserOptions: { projectService: { allowDefaultProject: ["eslint.config.js"] } } },
    rules: {
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
    },
  },
  // 素の JavaScript で書いた fixture と道具。型の情報が無いので、型を使う規則は外す。
  {
    files: ["**/*.mjs"],
    ...tseslint.configs.disableTypeChecked,
    languageOptions: {
      parserOptions: { projectService: false, project: false },
      globals: { process: "readonly", Buffer: "readonly", console: "readonly", URL: "readonly" },
    },
  },
);
