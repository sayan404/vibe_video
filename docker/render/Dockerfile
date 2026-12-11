# Vibe Video render sandbox image: Python + Manim + FFmpeg + LaTeX.
# Every AI-generated script runs in a fresh container from this image
# (see services/sandbox/runner.ts for the runtime limits).
#
# Build (from the repo root):
#   docker build -f docker/render/Dockerfile -t vibe-video-render:latest python/manim_renderer
# Multi-arch (x86 dev machine + ARM server):
#   docker buildx build --platform linux/amd64,linux/arm64 -f docker/render/Dockerfile \
#     -t <registry>/vibe-video-render:<tag> --push python/manim_renderer

FROM python:3.12-slim-bookworm

ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

# Runtime libraries (cairo/pango for Manim text, ffmpeg, LaTeX for MathTex) plus
# build tools that are removed again after the Python packages are installed.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ffmpeg \
      libcairo2 libpango-1.0-0 libpangocairo-1.0-0 \
      libcairo2-dev libpango1.0-dev pkg-config build-essential \
      texlive-latex-base texlive-latex-recommended texlive-latex-extra \
      texlive-fonts-recommended dvisvgm \
      fonts-dejavu-core fonts-noto-core fontconfig \
 && pip install manim==0.19.0 \
 && apt-get purge -y build-essential pkg-config \
 && apt-get autoremove -y \
 && rm -rf /var/lib/apt/lists/* /root/.cache

# Unprivileged user the sandbox runs as (--user 10001:10001).
RUN groupadd --gid 10001 sandbox \
 && useradd --uid 10001 --gid 10001 --no-create-home --home-dir /tmp --shell /usr/sbin/nologin sandbox

COPY render_entrypoint.py /opt/vv/render_entrypoint.py
COPY vv_components /opt/vv/vv_components

# Generated scenes import vv_components; LaTeX is installed, so MathTex is used as is.
ENV PYTHONPATH=/opt/vv \
    VV_LATEX=1

USER 10001:10001
WORKDIR /work
