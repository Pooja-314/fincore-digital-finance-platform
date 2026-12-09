# FinCore — Environment & Dependency Verification Report

**Verified On:** 2026-12-09 (Windows Workstation, PowerShell)

## 1. Local Toolchain Verification

| Tool                 | Command Executed                        | Verified Result                                            | Status                                    |
| -------------------- | --------------------------------------- | ---------------------------------------------------------- | ----------------------------------------- |
| **Node.js**          | `node -v`                               | `v22.13.0`                                                 | Verified                                  |
| **npm**              | `npm -v`                                | `10.9.2`                                                   | Verified                                  |
| **Python**           | `python --version`                      | `Python 3.13.1`                                            | Verified                                  |
| **pip**              | `pip --version`                         | `pip 26.1.2 (python 3.13)`                                 | Verified                                  |
| **uv**               | `uv --version`                          | `uv 0.11.13 (4512a3931 2026-05-10 x86_64-pc-windows-msvc)` | Verified                                  |
| **Git**              | `git --version`                         | `git version 2.52.0.windows.1`                             | Verified                                  |
| **Docker**           | `docker --version`                      | `Docker version 29.10.1, build c48360f`                    | Verified                                  |
| **Docker Compose**   | `docker-compose --version`              | `Docker Compose version v5.8.1`                            | Verified                                  |
| **psql / redis-cli** | `psql --version`, `redis-cli --version` | Not installed natively on host                             | Expected (provisioned via Docker Compose) |

> **Note on Docker CLI:** `docker-compose` (`v5.8.1`) is available directly on PATH and validated `docker-compose.yml` cleanly (`docker-compose config --quiet` exited with code `0`). Docker daemon execution (starting containers) is deferred to Milestone 1 when database migrations begin.

## 2. Installed Milestone 0 Dependencies

### Root JS/TS Workspace (`npm workspaces`)

Installed via `npm install` (`113` packages added, `0` vulnerabilities):

- `typescript@5.9.3`
- `eslint@9.39.5`
- `@eslint/js@9.39.5`
- `typescript-eslint@8.75.0`
- `eslint-config-prettier@10.2.0`
- `prettier@3.10.2`
- Linked workspaces: `@fincore/frontend@0.1.0`, `@fincore/backend@0.1.0`

### Python Analytics Service (`apps/analytics-service` via `uv`)

Synced via `uv sync --dev --directory apps/analytics-service` (`21` packages installed into `apps/analytics-service/.venv`, lockfile `uv.lock` generated):

- `fastapi==0.166.0`
- `pydantic==2.14.4`
- `pytest==8.4.2`
- `httpx==0.29.0`

## 3. Milestone 0 Verification Checks

- `npm install`: Passed (`0` vulnerabilities).
- `npm run typecheck`: Passed for `@fincore/frontend` and `@fincore/backend` (`tsc --noEmit`).
- `npm run lint`: Passed (`eslint .` with strict type-checked rules).
- `npm run format:check`: Passed (`prettier --check .`).
- `uv sync --dev --directory apps/analytics-service`: Passed (`21` packages installed).
- Python syntax & runtime import check (`compileall` + importing `fastapi`, `pydantic`, `pytest`, `httpx` in `.venv`): Passed.
- `docker-compose config --quiet`: Passed (exit code `0`).
- Secret & `.env` exclusion check: Only `.env.example` (placeholders only) is present; `.env` and `.env.*` are ignored in `.gitignore`.
