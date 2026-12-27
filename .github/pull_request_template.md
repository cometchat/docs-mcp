## Ticket

ENG-x — or, for a community PR, the issue this closes (`Closes #123`).

## What changed

What does this change and why?

## Type of change

- [ ] New implementation bundle
- [ ] Bundle page list change (`src/bundles/manifest.ts`)
- [ ] Tool / server change (within the read-only contract)
- [ ] Search / indexing change
- [ ] Docs
- [ ] Other

## How it was tested

Commands run, plus anything checked by hand — the client/agent used and the
tool calls made.

## Checklist

- [ ] `npm run check` passes (`lint`, `test`, `verify:refresh`)
- [ ] Docs index unaffected — or rebuilt and scored with `npm run build:index && npm run eval:search`, bumping `.github/eval-docs-commit` alongside any eval cases it grounds
- [ ] `claude plugin validate . --strict` passes (if manifests changed)
- [ ] Docs tools remain read-only; every account tool has a `title` and a `readOnlyHint` or `destructiveHint`, and writes that change existing data use `confirm`; no behavioral instructions in tool descriptions
- [ ] Changed bundle pages: updated `BUNDLES_REVIEWED` in `src/bundles/manifest.ts` and ran `npm run verify:bundles`
