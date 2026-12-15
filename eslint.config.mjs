import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTypeScript from "eslint-config-next/typescript";
import eslintConfigPrettier from "eslint-config-prettier";

export default defineConfig([
  ...nextVitals,
  ...nextTypeScript,
  eslintConfigPrettier,
  globalIgnores([
    ".next/**",
    "out/**",
    "coverage/**",
    ".npm-cache/**",
    ".tooling/**",
    "test-results/**",
    "playwright-report/**",
    "next-env.d.ts",
  ]),
]);
