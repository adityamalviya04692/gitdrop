# GitDrop — Universal File Uploader & GitHub Bucket Vault

Two static web pages deployable directly to **GitHub Pages**, backed by your GitHub repository as a format-sorted file bucket:

- **Upload Portal (`index.html`)** — `https://<username>.github.io/<repo>/`
  - Accepts **any file format** (YAML, Dockerfile, ZIP, Python, JS/TS, Java, Go, SQL, TXT, JSON, Parquet, PDF, binaries, extensionless files, etc.)
  - Dedicated section for **optional codebase screenshots** (drag-and-drop or `Ctrl/Cmd+V` paste)
  - Zero login or personal details required
- **File Vault (`vault.html`)** — `https://<username>.github.io/<repo>/vault.html`
  - Dedicated second URL to browse all uploaded files sorted automatically into format folders (`uploads/docker/`, `uploads/yaml/`, `uploads/code/python/`, `uploads/archives/`, `uploads/images/screenshots/`, `uploads/other/<ext>/`, etc.)
  - Inline preview for images & code/text files + one-click download

---

## Why a Tiny Worker Is Included (`worker/index.js`)

GitHub Pages is static-only, and GitHub automatically revokes any Personal Access Token committed to frontend JS. `worker/index.js` is a ~120-line Cloudflare Worker (free tier) that holds your `GITHUB_TOKEN` securely as an encrypted secret and commits uploaded files straight into your GitHub repo.

---

## Test Locally Right Now (Zero Dependencies)

```bash
node server.js
```

Open:
- Upload Portal: `http://localhost:3000/`
- File Vault: `http://localhost:3000/vault.html`

Uploaded files are saved into `./uploads/<format-folder>/`.

---

## Deploy Live in 3 Minutes

### 1. Create a GitHub Repo & Push This Folder
1. Create a GitHub repository (e.g. `file-drop-bucket`).
2. Push this folder to `main`.
3. In GitHub: **Settings → Pages → Build and deployment → Source: GitHub Actions**.
4. Your two live URLs are immediately ready:
   - Upload URL: `https://<YOUR_USERNAME>.github.io/<YOUR_REPO>/`
   - Vault URL: `https://<YOUR_USERNAME>.github.io/<YOUR_REPO>/vault.html`

### 2. Deploy the Free Cloudflare Worker (Enables Anonymous Uploads)
1. Create a GitHub **Fine-grained Personal Access Token** scoped **only** to your new repo with **Contents: Read and write**.
2. Edit `worker/wrangler.toml` with your `GITHUB_OWNER` and `GITHUB_REPO`.
3. Deploy:
   ```bash
   cd worker
   npx wrangler login
   npx wrangler secret put GITHUB_TOKEN   # paste your fine-grained PAT
   npx wrangler deploy
   ```
4. Copy the deployed Worker URL printed by Wrangler.

### 3. Connect Frontend Config
Edit `js/config.js`:
```js
window.GITDROP_CONFIG = {
  GITHUB_OWNER: "your-username",
  GITHUB_REPO: "file-drop-bucket",
  GITHUB_BRANCH: "main",
  UPLOAD_ROOT: "uploads",
  WORKER_URL: "https://gitdrop-worker.<your-subdomain>.workers.dev",
  MAX_FILE_SIZE_MB: 25
};
```
Commit and push `js/config.js` — GitHub Actions automatically redeploys your live site.
