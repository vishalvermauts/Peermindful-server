// Writes docs/legal/*.md from src/legal.ts. Run after `pnpm --filter @peermindful/contracts build`.
import { mkdirSync, writeFileSync } from "node:fs";
import { LEGAL_DOC_FILES, LEGAL_DOC_IDS, LEGAL_DOCS, legalMarkdown } from "../dist/legal.js";

const dir = new URL("../../../docs/legal/", import.meta.url);
mkdirSync(dir, { recursive: true });
for (const id of LEGAL_DOC_IDS) writeFileSync(new URL(LEGAL_DOC_FILES[id], dir), legalMarkdown(LEGAL_DOCS[id]));
console.log(`wrote ${LEGAL_DOC_IDS.length} documents`);
