# Shared prompt fragments

Compile-time assets, NOT part of the agent-kit runtime bundle (`files: ["dist"]` in
`package.json` — this directory never ships in dist). They are read by the shared prompt compiler
(`@fretchen/agent-kit/compile-prompt`, see `src/compile-prompt.ts`), which the consuming
packages' thin `scripts/compile-prompt.mts` runners invoke; the runners resolve line-based
includes of the form:

```
{{> fragment-name}}
```

Resolution order: the package's own `prompts/fragments/` first, then this shared directory.
Includes are recursive; a cycle or a missing fragment fails the compile loudly. Placeholders
(`${KNOWN}`, `${VENDOR}`, …) inside fragments are left untouched — the packages' `fillPrompt`
runs on the compiled string after include resolution.

One fragment per shared contract paragraph. Keep fragments domain-neutral; domain-specific
tails (examples, field schemas) stay in the consuming `prompts/*.md`.
