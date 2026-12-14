# Figma Make setup blocker

`figma make verify-bootstrap` passes preflight and toolchain setup, then fails
during `.figma/make/install`.

The repository's `package.json` requests `undici@^7.31.0`, but that version is
not available from the configured npm registry. The existing
`package-lock.json` instead records `undici@7.29.0`, and its root dependency
list differs materially from `package.json`.

No application dependency files were changed because this import was requested
to remain setup-only. Reconcile `package.json` and `package-lock.json`, then run:

```sh
figma make verify-bootstrap
```

Deployment verification must wait until bootstrap can install dependencies and
start the supervised preview.
