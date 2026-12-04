# Rose of Sharon Management System (ROSMS)

A web-based church management platform for handling members, guests, follow-ups, communication (SMS/email), events, training, and reports. It features role-based access and a public website for sermons and registrations, improving efficiency and engagement.

## Project Structure

```
Rose-of-Sharon-Management-System/
├── frontend/       Next.js frontend application (TypeScript, Tailwind CSS)
├── backend/        Java/Spring Boot backend services
├── database/       Database schemas, migrations, seed data
└── docs/           Project documentation, API specs, design assets
```

## Modules

- **Dashboard** — KPI overview and activity feed
- **User Management** — Members, E-Members, First Timers, Second Timers, New Converts
- **Communication** — SMS/Email messages and templates
- **Workflows** — Guest follow-up pipelines and templates
- **Requests** — Prayer, Counseling, Complaints, Suggestions, Testimonies
- **Celebrations** — Birthdays, Wedding Anniversaries, Thanksgiving
- **Trainings** — Courses (Water Baptism, etc.) and Schedules
- **Media** — Sermons, Podcasts, Videos
- **Event Management** — Church events and registrations
- **Reports** — Attendance, follow-up, member growth reports
- **Calendar** — Events and role assignments
- **Directory** — Searchable church member directory
- **Notifications** — System and user notifications
- **Settings** — General, Roles & Permissions, Groups

## Tech Stack

**Frontend**
- Next.js 16 (App Router) with TypeScript
- Tailwind CSS v4
- Lucide React icons
- Static export for deployment

**Backend** (planned)
- Java / Spring Boot
- REST API

**Database** (planned)
- Centralized relational database (PostgreSQL or MySQL)

**Infrastructure**
- Three virtual servers (frontend, backend, website)
- SMS gateway integration
- Email service integration
- YouTube media links

## Getting Started

### Frontend

```bash
cd frontend
npm install
npm run dev
```

Open [http://localhost:3000](http://localhost:3000) to view the app.

### Production Build

```bash
cd frontend
npm run build
```

## Docker Deployment

Five production images are configured. The ROSMS image serves both desktop and mobile viewports; the four CCI sites are separate standalone Next.js containers.

| Service | Dockerfile | Image | Container Port | Default Host Port | Health Route |
|---------|------------|-------|----------------|-------------------|-------------|
| `rosms` | `frontend/Dockerfile` | `techeverywhere/rosms:latest` | `8080` | `3000` | `/login/` |
| `cci-main` | `cci-web/apps/main/Dockerfile` | `techeverywhere/cci-main:latest` | `3000` | `3002` | `/` |
| `cci-youth` | `cci-web/apps/youth/Dockerfile` | `techeverywhere/cci-youth:latest` | `3000` | `3003` | `/` |
| `cci-training` | `cci-web/apps/training/Dockerfile` | `techeverywhere/cci-training:latest` | `3000` | `3004` | `/` |
| `cci-media` | `cci-web/apps/media/Dockerfile` | `techeverywhere/cci-media:latest` | `3000` | `3005` | `/` |

Deploy each image behind its own hostname, for example `rosms.rccgros.org`, `rccgros.org`, `youth.rccgros.org`, `training.rccgros.org`, and `media.rccgros.org`. DNS, TLS certificates, and reverse-proxy routing are deployment-specific and are not managed by this Compose file.

### Build and run

Run these commands from the repository root. Copy `.env.docker.example` to `.env`, set the runtime credentials and any deployment-specific values, then build and start all five containers:

```bash
cp .env.docker.example .env
docker compose --env-file .env up -d --build
docker compose ps
```

To build an individual image, use the matching context. CCI builds must use `cci-web/` as the context because all four apps import `packages/shared`:

```bash
# ROSMS (desktop + mobile)
docker build -t techeverywhere/rosms:latest ./frontend

# CCI public sites
docker build -f cci-web/apps/main/Dockerfile -t techeverywhere/cci-main:latest ./cci-web
docker build -f cci-web/apps/youth/Dockerfile -t techeverywhere/cci-youth:latest ./cci-web
docker build -f cci-web/apps/training/Dockerfile -t techeverywhere/cci-training:latest ./cci-web
docker build -f cci-web/apps/media/Dockerfile -t techeverywhere/cci-media:latest ./cci-web
```

Pass deployment-specific build values with `--build-arg NAME=value` when building an image directly, or set them in `.env` when using Compose.

### Build-time configuration

| Variable | Image | Purpose |
|----------|-------|---------|
| `NEXT_PUBLIC_API_BASE_URL` | ROSMS | Leave empty to use the same-origin `/api/` nginx proxy. |
| `NEXT_PUBLIC_IDLE_LOGOUT_MINUTES` | ROSMS | Idle-session timeout; blank or invalid values use 5 minutes. |
| `NEXT_PUBLIC_URL_MAIN` | All CCI | Main site URL used in shared navigation and redirects. |
| `NEXT_PUBLIC_URL_YOUTH` | All CCI | Youth site URL used in shared navigation. |
| `NEXT_PUBLIC_URL_TRAINING` | All CCI | Training site URL used in shared navigation and redirects. |
| `NEXT_PUBLIC_URL_MEDIA` | All CCI | Media site URL used in shared navigation. |
| `CCI_API_ORIGIN` | All CCI | Compose input mapped to the `ROS_API_ORIGIN` build argument and runtime variable. |

`NEXT_PUBLIC_*` values are embedded in browser bundles. CCI also embeds `ROS_API_ORIGIN` in its `/ros-api/*` rewrite destinations, so changing any of these values requires rebuilding the affected images.

### Runtime configuration

| Variable | Service | Purpose |
|----------|---------|---------|
| `ROSMS_API_ORIGIN` | ROSMS | Compose input mapped to `ROS_API_ORIGIN`; nginx proxies `/api/` to this external API. |
| `ROS_API_ORIGIN` | All CCI | External API origin used by server routes. Compose sets it from `CCI_API_ORIGIN`. |
| `ROS_API_EMAIL`, `ROS_API_PASSWORD` | CCI | Runtime-only read-only service account used by Main, Training, and Media server routes. |
| `IMAGE_PROXY_ALLOWED_HOSTS` | ROSMS | Optional comma-separated hostname allowlist for the export image proxy; blank uses the built-in defaults. |
| `DOCKER_NAMESPACE`, `IMAGE_TAG` | Compose | Image namespace and tag. |
| `ROSMS_PORT`, `CCI_MAIN_PORT`, `CCI_YOUTH_PORT`, `CCI_TRAINING_PORT`, `CCI_MEDIA_PORT` | Compose | Published host ports. |

The backend is external and is not included in these images. Dynamic CCI features require a reachable ROS API; Main, Training, and Media also require the runtime service-account credentials where server-side authentication is used. Image builds do not require those credentials.

Keep real credentials only in the deployment environment or an ignored local `.env` file. Do not pass `ROS_API_EMAIL` or `ROS_API_PASSWORD` as Docker build arguments, commit `.env` files, or paste credentials into image layers; both Docker build contexts exclude `.env*` files.


## Team Workflow

This project uses a branch-based workflow. See [docs/CONTRIBUTING.md](docs/CONTRIBUTING.md) for full guidelines.

**Quick reference:**

1. Pull latest: `git checkout develop && git pull origin develop`
2. Create branch: `git checkout -b feature/<your-feature>`
3. Commit your work: `git add . && git commit -m "Clear message"`
4. Push branch: `git push origin feature/<your-feature>`
5. Open a Pull Request on GitHub (base: `develop`, compare: your branch)
6. Request review, merge after approval

**Rules:**
- Never push directly to `main` or `develop`
- Always pull latest `develop` before starting new work
- Never commit `.env` files or credentials
- Never commit `node_modules/` or build output

## Branch Strategy

- `main` — Production. Only merged from `develop` after review.
- `develop` — Active integration branch.
- `feature/*` — New features, branched from `develop`.
- `fix/*` — Bug fixes, branched from `develop`.

## License

Proprietary — RCCG Rose of Sharon.
