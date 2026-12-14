# Deploying Vibe Video

One Oracle Cloud **Always Free** ARM server running Docker Compose, reached only through a
**Cloudflare Tunnel** (no open ports). The database stays on **Neon**, videos on **R2**, email on
**Gmail**: nothing to back up on the server except its `.env` files.

```
Browser ──HTTPS──▶ Cloudflare (your domain) ──tunnel──▶ server: app (web + worker) ──▶ render containers
                                                          │
                                         Neon Postgres · R2 videos · Gmail SMTP
```

| File | What it is |
|---|---|
| `docker/app/Dockerfile` | The app image: Next.js web app + pipeline worker (Node 22, ffmpeg, Docker CLI) |
| `docker/render/Dockerfile` | The render image: every AI-written script runs in a fresh, locked-down container of it |
| `docker-compose.yml` | `app`, the tunnel (`tunnel` with a domain, `quick-tunnel` without), `janitor` (scratch clean-up) |
| `scripts/deploy.sh` | Pull, rebuild, restart, health check. The only command you need for updates |

Commands in grey boxes run **on the server** unless they say otherwise. Send me any error output.

---

## 1. Create the server (Oracle Cloud)

1. Sign up at **cloud.oracle.com** (a card is needed for verification; Always Free resources are not charged). Pick a home region close to your users (e.g. **India West (Mumbai)** or **India South (Hyderabad)**). The region can't be changed later.
2. **Compute → Instances → Create instance**:
   - **Image:** Canonical **Ubuntu 24.04** (the aarch64 one).
   - **Shape:** Change shape → **Ampere** → `VM.Standard.A1.Flex` → **4 OCPUs, 24 GB** memory.
   - **Networking:** keep the defaults (a public IP is only used for SSH).
   - **SSH keys:** upload your public key, or let Oracle generate a pair and **download the private key**.
   - **Boot volume:** set **100 GB** (up to 200 GB total is free).
3. If it says **"Out of capacity"**: try another availability domain, try again later (early morning works best), or upgrade the account to *Pay As You Go* (Always Free resources stay free, and capacity is much easier to get).
4. Note the instance's **public IP**.

From your PC (PowerShell), log in:
```
ssh -i path\to\private.key ubuntu@<public-ip>
```

## 2. Prepare the server

```bash
sudo apt-get update && sudo apt-get -y upgrade
sudo apt-get install -y git curl unattended-upgrades
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker ubuntu
exit
```
Log in again (so the `docker` group applies), then check: `docker run --rm hello-world`.

## 3. Get the code

```bash
sudo mkdir -p /srv/vibe-video && sudo chown ubuntu:ubuntu /srv/vibe-video
git clone -b feat/claude-pipeline-hardening https://github.com/sayan404/vibe_video.git /srv/vibe-video
```
If the repository is **private**, add a read-only deploy key first:
```bash
ssh-keygen -t ed25519 -f ~/.ssh/vibe_video -N "" && cat ~/.ssh/vibe_video.pub
```
GitHub → repo → Settings → Deploy keys → Add (read-only) → paste. Then clone with
`GIT_SSH_COMMAND="ssh -i ~/.ssh/vibe_video" git clone -b feat/claude-pipeline-hardening git@github.com:sayan404/vibe_video.git /srv/vibe-video`
and run `git -C /srv/vibe-video config core.sshCommand "ssh -i ~/.ssh/vibe_video"`.

The folder for run files is shared by the app and the render containers (both run as user 10001):
```bash
sudo mkdir -p /srv/vibe-video/runs && sudo chown 10001:10001 /srv/vibe-video/runs
```

## 4. Domain and Cloudflare Tunnel

Google sign-in needs a stable `https://` address, so the app needs a domain.

1. Buy a domain (any registrar; a `.in` or `.com` costs about ₹500-1,000 a year).
2. **dash.cloudflare.com → Add a domain** (Free plan). Cloudflare shows two nameservers: set them at your registrar. Wait until Cloudflare says the domain is **Active** (minutes to a few hours).
3. **Zero Trust → Networks → Tunnels → Create a tunnel → Cloudflared**, name it `vibe-video`. On the install page, copy the **token** (the long string after `--token`); don't run the install command.
4. **Public hostname:** subdomain empty (or `app`), your domain, **Service: HTTP, URL: `app:3000`**. Save.

No domain yet? You can still try the server with a temporary `*.trycloudflare.com` address (step 8), but it changes on every restart, so Google sign-in has to be updated each time.

## 5. Neon: give the server its own database branch

Your PC's dev server also runs a worker. If both use the **same** database, your PC would pick up the server's jobs. In the **Neon console → Branches**:
- keep `main` for **production** (the server), and
- create a branch `dev` and put **its** connection string in your PC's `apps/web/.env`.

Do this before the first deploy.

## 6. Settings

Copy your PC's settings to the server (run **on your PC**, PowerShell):
```
scp -i path\to\private.key E:\Codes\vv\apps\web\.env ubuntu@<public-ip>:/srv/vibe-video/apps/web/.env
```
Then on the server edit them: `nano /srv/vibe-video/apps/web/.env`. Change or add:
```
BETTER_AUTH_URL=https://your-domain
VV_APP_URL=https://your-domain
DATABASE_URL=<Neon main branch connection string>
VV_SANDBOX_MODE=docker
VV_SANDBOX_SLOTS=2
VV_UPI_ID=yourname@okhdfcbank
VV_UPI_NAME=Your Name
```
Keep everything else (API keys, R2, SMTP, Google, `R2_JURISDICTION=us`, `VV_ADMIN_EMAILS`).

Then the Compose settings file next to `docker-compose.yml`:
```bash
cd /srv/vibe-video
echo "DOCKER_GID=$(getent group docker | cut -d: -f3)" > .env
echo "CLOUDFLARE_TUNNEL_TOKEN=<token from step 4>" >> .env
chmod 600 .env apps/web/.env
```

## 7. Google sign-in

Google Cloud console → APIs & Services → Credentials → your OAuth client → add:
- Authorized JavaScript origin: `https://your-domain`
- Authorized redirect URI: `https://your-domain/api/auth/callback/google`

While the consent screen is in *Testing*, only listed test users can sign in. **Publish app** when you're ready for everyone (email/profile scopes need no review).

## 8. Deploy

```bash
/srv/vibe-video/scripts/deploy.sh
```
The first run builds the render image (Manim + LaTeX on ARM): **20-40 minutes**. Later deploys take a few minutes. It ends with the health check, e.g. `{"ok":true,"db":true,"workers":1,...}`.

Without a domain (no `CLOUDFLARE_TUNNEL_TOKEN` in `.env`), the script starts the temporary tunnel and prints a `https://….trycloudflare.com` address. To sign in there, put that address in `BETTER_AUTH_URL` / `VV_APP_URL` and in Google (step 7), then `docker compose --profile quick up -d app`.

## 9. Check it

1. Open `https://your-domain`, sign in, make a short video.
2. **Uptime alerts:** create a free monitor at **uptimerobot.com** → HTTP(s) → `https://your-domain/api/health`, every 5 minutes, email alerts.

## Everyday operations

| Task | Command (on the server, in `/srv/vibe-video`) |
|---|---|
| Update to the latest pushed code | `./scripts/deploy.sh` |
| Logs | `docker compose logs -f --tail 100 app` |
| Restart the app | `docker compose restart app` |
| Status / health | `docker compose ps` and `curl -s localhost:3000/api/health` |
| Render containers running now | `docker ps --filter label=vv.sandbox` |
| Disk space | `df -h /` and `du -sh /srv/vibe-video/runs` |
| Stop everything | `docker compose --profile domain --profile quick down` |

- **Secrets** live only in `apps/web/.env` and `.env` on the server (mode 600). Change one → `docker compose up -d app`.
- **Clean-up:** the `janitor` container deletes render scratch files after 14 days; final videos are in R2 and scene clips stay for later changes.
- **Database:** Neon keeps its own history; restore from the Neon console if ever needed.
- **SSH:** the server needs no open ports besides SSH (22). In Oracle's security list you can limit port 22 to your own IP.
