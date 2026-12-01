# Contributing to PSAP Control Center

## Branch Protection

Target `development` for feature, fix, and documentation PRs. To promote to
`main`, the **Development promotion** check requires this repository's
`development` branch as the source, and one reviewer must approve. Repository
admins can bypass protection for an emergency. Merge any production hotfix
back into `development` before the next promotion.

GitHub runs **Backend tests**, **Frontend tests**, and **Frontend build** on the
proposed merge for every PR into `development`. Open the PR's **Checks** tab for live
logs. The Actions run summary shows test counts and failed test names. Its
**Artifacts** section provides the backend and frontend JUnit reports for 14 days.
If `development` advances, update the PR branch and let the checks run again.
Repository admins retain the emergency bypass.

## Workflow

1. **Create a branch** from the latest `development` commit.

   ```bash
   git fetch origin
   git switch --no-track -c your-branch-name origin/development
   ```

2. **Make your changes** and commit:

   ```bash
   git add -A
   git commit -m "feat: short description of the change"
   ```

3. **Push your branch**:

   ```bash
   git push -u origin your-branch-name
   ```

4. **Open a Pull Request** on GitHub:

   ```bash
   gh pr create --base development --title "Your PR title" --body "Description of changes"
   ```

   In the GitHub web form, select `development` as the base branch.

5. **Get a review.** Ask a team member to review and approve your changes.

6. **Merge the PR** into `development` and delete your feature branch.

## Prepare and promote a release

1. **Review the version PR on dev.** Release Please reads commits merged into
   `development`. A `fix:` proposes a patch, a `feat:` a minor version, and
   a breaking change such as `feat!:` a major version. Review the changelog
   and version files in the generated PR, merge it into `development`, and
   verify the release on dev.
2. **Open the production PR.** In GitHub, choose **base: main** and
   **compare: development**, or run `gh pr create --base main --head development`
   from the repository. Once the promotion check passes and a reviewer approves,
   select **Create a merge commit** so the release workflow can verify the
   promoted development revision.
3. **Verify publication.** On `main`, the **Release Please** workflow publishes
   the versioned backend and frontend images to Quay, then creates the GitHub
   Release with the reviewed changelog.

**To run Release Please manually**, open **Actions → Release Please → Run workflow**
and choose the branch. Select `development` to prepare or update a version PR,
or `main` to retry publication after promotion. The CLI equivalents are
`gh workflow run release-please.yml --ref development` and
`gh workflow run release-please.yml --ref main`. To request a specific next
version, include a commit footer such as `Release-As: 2.0.0` in a change merged
into `development` before merging the version PR. See the [release guide](RELEASING.md).

## Commit Messages

Use the conventional format:

```
<type>: <short description>
```

Types:

| Type       | When to use                                    |
| ---------- | ---------------------------------------------- |
| `feat`     | New feature or capability                      |
| `fix`      | Bug fix                                        |
| `docs`     | Documentation only                             |
| `refactor` | Code change that doesn't fix a bug or add a feature |
| `style`    | Formatting, whitespace, lint fixes             |
| `test`     | Adding or updating tests                       |
| `chore`    | Build process, dependencies, CI                |

Examples:

```
feat: add Hearth GPU discovery to dashboard
fix: resolve token expiration on cluster refresh
docs: update deployment guide for OCP 4.16
refactor: extract reservation conflict logic into utility
```

## Development Setup

### Backend

```bash
cd backend
python -m venv venv
source venv/bin/activate
pip install -r requirements.txt
ADMIN_USERNAME=admin ADMIN_PASSWORD=admin \
  uvicorn app.main:app --reload --port 8000
```

### Frontend

```bash
cd frontend
npm install
npm run dev
```

The frontend dev server runs on port 3000 and proxies `/api` requests to the backend on port 8000.

### Type Checking

```bash
# Backend (Python syntax)
cd backend
python -m py_compile app/main.py

# Frontend (TypeScript)
cd frontend
npx tsc --noEmit --skipLibCheck
```

## Code Standards

### Backend (Python)

- Follow PEP 8 (79 char line limit)
- Use the project's structured logger, not `print()` or `logging.getLogger()`:

  ```python
  from app.utils.logger import create_logger
  logger = create_logger("YourModule")
  logger.info("Something happened:", some_data)
  ```

- Use async/await for all database operations
- Add `Depends(require_auth)` to any new write endpoint

### Frontend (TypeScript)

- Use the project's logger, not `console.log()`:

  ```typescript
  import { createLogger } from '../utils/logger'
  const logger = createLogger('YourComponent')
  logger.info('Something happened:', data)
  ```

- Use TanStack Query hooks for data fetching (see `hooks/` directory for patterns)
- Use Tailwind CSS for styling — avoid inline styles or CSS modules

## Project Structure

```
backend/app/
├── api/           # Route handlers (thin — delegate to services)
├── core/          # Config, database, auth
├── models/        # SQLAlchemy ORM models
├── schemas/       # Pydantic request/response DTOs
├── services/      # Business logic
└── utils/         # Logger and shared utilities

frontend/src/
├── components/    # Reusable UI components
├── pages/         # Route-level page components
├── hooks/         # TanStack Query hooks (data fetching + mutations)
├── services/      # Axios API client
├── stores/        # State management (auth)
├── types/         # Shared TypeScript interfaces
└── utils/         # Logger and shared utilities
```

## Adding a New Feature

Typical flow for a new backend feature:

1. Add/update the **model** in `models/`
2. Add **schemas** in `schemas/`
3. Add **service logic** in `services/`
4. Add **API routes** in `api/` (with `require_auth` on write endpoints)
5. Register the router in `api/__init__.py`

Typical flow for the corresponding frontend work:

1. Add **types** in `types/index.ts`
2. Add **API functions** in `services/api.ts`
3. Add **hooks** in `hooks/`
4. Add/update **page or component** in `pages/` or `components/`

## Deploying Changes to OCP

Merges to `development` trigger **Dev Build & Push** (`:dev` images). Merges to
`main` trigger **Prod Build & Push** (`:latest` images). Each environment's
OpenShift image updater rolls out changed images. For rollout checks or a
manual rebuild, see the [deployment guide](../deploy/README.md).
