# Browser test fixtures

The frontend exposes deterministic, local-only fixture states through the
`e2e` query parameter:

- `?e2e=lyrics` opens the seeded lyrics drawer.
- `?e2e=queue` opens the seeded queue drawer.
- `?e2e=no-cover` selects media with no cover art and exposes the fallback.

These states must not attempt a Tauri invoke or require foobar2000. The normal
smoke suite runs with:

```powershell
pnpm exec playwright test --grep-invert "@visual"
```

Visual assertions intentionally require reviewed baselines. See
`docs/testing.md` for the baseline update workflow.
