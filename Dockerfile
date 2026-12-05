FROM node:22-bookworm-slim

# Runtimes for /api/execute: python3 (matplotlib via pip, see below),
# JDK 17 (javac/java). The `graphviz` apt package is the `dot` binary
# the graphviz Python package shells out to (the micrograd notebook's
# draw_dot needs it; the Python package itself comes from the runtime
# installer, recorded in data/python-packages.json).
# Bookworm ships OpenJDK 17 only — openjdk-21 does not exist in bookworm
# (it is a trixie package); 17 is enough for notebook Java cells.
# LibreOffice (impress) converts PPTX slide decks to PDF for the reader —
# the seed script uses `soffice --headless --convert-to pdf`, and the
# container needs it too for any future in-app conversion. Cost: roughly
# +500MB on the image (LibreOffice + its dependencies); the v1 image was
# small deliberately, this trades size for renderable slides.
# PyTorch (CPU) + torchvision + scipy, installed with pip: the UDL labs
# import torch, torchvision and scipy, and the container python3 only had
# matplotlib (+numpy). CPU wheel only — small learning models, no GPU
# needed. Cost: roughly +800MB–1GB on the image; rebuild takes longer.
# Bookworm's python3 is externally managed (PEP 668), so a system-wide pip
# install needs --break-system-packages (the executor runs plain `python3`,
# so no venv). scipy comes from PyPI, not the torch index.
# matplotlib comes from PyPI, NOT apt: Debian's python3-matplotlib is
# compiled against NumPy 1.x, and pip's torch pulls NumPy 2.x, under
# which the apt matplotlib's C extensions refuse to import
# (`_ARRAY_API not found`, `numpy.core.multiarray failed to import` —
# hit 2026-11-23 on the micrograd notebook). The apt package must be
# ABSENT, not just shadowed: pip skips a requirement it finds already
# satisfied, so with python3-matplotlib installed `pip install
# matplotlib` is a silent no-op and the broken apt build stays the
# only matplotlib (the 7be47fa rebuild proved it — the container
# rebuilt and recreated fine, the import still came from
# /usr/lib/python3/dist-packages). The PyPI wheel is built for
# NumPy 2 and is the only matplotlib in the image.
# The torch install needs PyPI as an extra index: torch 2.15 needs
# typing-extensions>=4.13, whose wheel the torch index serves with
# inconsistent metadata, so pip falls back to building it from source —
# and that build needs flit_core, which the torch index does not carry
# (build failed 2026-11-13: "No matching distribution found for
# flit_core"). Versions are pinned to the +cpu builds so the extra index
# can never swap in PyPI's CUDA-flavoured torch/torchvision.
# jedi rides the same install: it is the /api/complete engine (static
# analysis for Python code completion in notebook cells — it never
# executes the code). A build-time install like torch/scipy, not a
# runtime-recorded package, so completion works on a fresh container
# without a first-run install. Pyright (the Admin-selectable second
# completion engine) rides `npm ci --omit=dev` instead: it is a runtime
# npm dependency in package.json, and the server spawns its bundled
# `pyright-langserver --stdio` from node_modules.
RUN apt-get update && apt-get install -y --no-install-recommends \
      python3 \
      python3-pip \
      graphviz \
      openjdk-17-jdk-headless \
      libreoffice-impress \
    && rm -rf /var/lib/apt/lists/* \
    && python3 -m pip install --no-cache-dir --break-system-packages \
         'torch==2.15.0+cpu' 'torchvision==0.29.2+cpu' \
         --index-url https://download.pytorch.org/whl/cpu \
         --extra-index-url https://pypi.org/simple \
    && python3 -m pip install --no-cache-dir --break-system-packages scipy matplotlib jedi

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

COPY . .

EXPOSE 9300
CMD ["node", "src/server.js"]
