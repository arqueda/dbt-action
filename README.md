# Arqueda dbt import

A GitHub Action that sends dbt's `manifest.json` and `catalog.json` to [Arqueda](https://arqueda.com) after a production run, so your team's pages, lineage and drift checks stay in step with every dbt run. It goes through the same import as uploading the files in the app: Arqueda shows what changed, and Activity marks the import "from CI".

Arqueda reads metadata only. The Action sends the files dbt writes to `target/`, never rows from your tables.

## Set up

1. In Arqueda, open **Bring in your data → Send from CI** (or **Settings → Connections → CI tokens**) and create a CI token. It's shown once.
2. In your dbt repository, add it as the secret `ARQUEDA_TOKEN` (**Settings → Secrets and variables → Actions**).
3. Add these steps to the job that runs dbt in production, after `dbt build`:

```yaml
- run: dbt docs generate
- uses: arqueda/dbt-action@v1
  with:
    token: ${{ secrets.ARQUEDA_TOKEN }}
    workspace: halcyon
    target-path: target
```

The Action has to run in the same job as dbt: `target/` is written there and isn't committed, so a separate workflow wouldn't find it.

### Test results and freshness

`run_results.json` (from `dbt build`) and `sources.json` (from `dbt source freshness`) are sent too when they're in `target/`, so table pages show test results and freshness. `dbt docs generate` writes a `run_results.json` of its own over `dbt build`'s, so keep build's aside while the docs are generated:

```yaml
- run: dbt source freshness
  continue-on-error: true
- run: dbt build
- run: cp target/run_results.json build_run_results.json
- run: dbt docs generate
- run: mv build_run_results.json target/run_results.json
- uses: arqueda/dbt-action@v1
  with:
    token: ${{ secrets.ARQUEDA_TOKEN }}
    workspace: halcyon
```

### Fail the job when the import fails

By default the Action returns as soon as Arqueda has the files and is importing them. With `wait: true` it follows the import, prints what it brought in, and fails the step if the import fails:

```yaml
- uses: arqueda/dbt-action@v1
  with:
    token: ${{ secrets.ARQUEDA_TOKEN }}
    workspace: halcyon
    wait: true
```

## Inputs

| Input             | Required | Default                   | What it does                                                                                                                    |
| ----------------- | -------- | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `token`           | Yes      |                           | The CI token, starting `arq_live_`. Keep it in a secret.                                                                        |
| `workspace`       | No       |                           | The workspace's address, as in `app.arqueda.com/halcyon`. When set, the Action stops if the token belongs to another workspace. |
| `target-path`     | No       | `target`                  | Where dbt wrote its files.                                                                                                      |
| `url`             | No       | `https://app.arqueda.com` | Arqueda's address. Must be `https://`.                                                                                          |
| `wait`            | No       | `false`                   | Wait for the import, and fail the step if it fails.                                                                             |
| `timeout-minutes` | No       | `15`                      | How long to wait for another import in the workspace to finish, and, with `wait`, for this one.                                 |

## Outputs

| Output       | What it is                                                                                                                                     |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `workspace`  | The workspace the files went to.                                                                                                               |
| `upload-id`  | The upload's id.                                                                                                                               |
| `result`     | `queued` (Arqueda is importing), `imported` (with `wait`, it finished) or `unchanged` (the same files as the last import, so nothing changed). |
| `import-url` | The import's What changed page, when there is one.                                                                                             |

## What happens

- `manifest.json` and `catalog.json` are required; without them the step fails before anything is sent, saying which is missing. Each file can be up to 500 MB.
- One import runs at a time in a workspace. If another is running, the Action tries again every 15 seconds, for up to `timeout-minutes`.
- Network errors and Arqueda's 5xx answers are tried three more times.
- The same files as the last import change nothing, and the result is `unchanged`.
- The token is masked in the log and only ever sent to `url` over HTTPS.

Who can make CI tokens: editors and administrators. A token sends dbt files to its own workspace and nothing else; revoke it in **Settings → Connections**.

## Development

Node.js 24 and pnpm. `pnpm install`, then `pnpm verify`. `dist/` is what GitHub runs: `pnpm build` writes it, and it's committed with each change (CI checks it matches `src/`). See [CONTRIBUTING.md](CONTRIBUTING.md).

Docs: [Send from CI](https://docs.arqueda.com/send-from-ci).
