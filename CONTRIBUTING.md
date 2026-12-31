# Contributing

Thank you for your interest in Arqueda. Issues and pull requests are welcome: open an issue first, so we can agree on the change before you write it.

## Development

- Node.js 24 (`nvm use`) and pnpm (`corepack enable`).
- `pnpm install`, then `pnpm verify` runs formatting and lint checks, type checks, tests and the build.
- `pnpm build` writes `dist/`, which GitHub runs. Commit it with the change; CI fails when it doesn't match `src/`.

## Work and pull requests

- Every change starts as a GitHub issue with labels.
- One change per pull request, with tests; the pull request says `Closes #n`.
- `main` is protected: pull requests only, squash merges, and CI plus the security scans must pass.
- Report security issues privately, as described in [SECURITY.md](SECURITY.md).
