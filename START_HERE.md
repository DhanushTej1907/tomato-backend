# Start here

First finish Prompt 0, the setup prompt from the project chat. It installs Git, Node.js and Docker Desktop.

1. **Unzip** `tomato-live-kit.zip`: right-click it and choose Extract All.
2. **Copy the files into your repo folder.** Open `tomato-live-kit`, select everything inside it (Ctrl+A) and paste it into the folder you cloned from GitHub. `CLAUDE.md` must sit directly in the repo folder, not inside another folder. If Windows asks about replacing a file, such as `.gitignore`, choose replace.
3. **Open the repo folder** in VS Code (File > Open Folder), then Terminal > New Terminal.
4. **Start the databases.** Docker Desktop must be running:
   ```powershell
   Copy-Item .env.example .env
   docker compose up -d
   docker compose ps
   ```
   Both `postgres` and `redis` should become `healthy` after a few seconds.
5. **Make your first commit:**
   ```powershell
   git add .
   git status
   ```
   The list must not contain `.env` or `docs/BRIEF.md`. Then:
   ```powershell
   git commit -m "Add design, build plan and project setup"
   git push -u origin HEAD
   ```
6. **Start building.** Open `docs/BUILD_PLAN.md`, read "The routine for every prompt", and paste Prompt 1 into Claude Code in plan mode.

If Docker says port 5432 is already in use, change `"5432:5432"` to `"5433:5432"` in `docker-compose.yml`, and `5432` to `5433` in both database lines of `.env`.
