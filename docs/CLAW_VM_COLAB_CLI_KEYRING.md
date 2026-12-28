# claw-vm colab-cli headless keyring

`colab-cli` on `claw-vm` runs under systemd with `ProtectSystem=strict`, `ProtectHome=true`, and `StateDirectory=abby-edge`. Those settings stay unchanged.

The venv at `/opt/colab-cli-venv` already has `google_colab_cli` and `keyring`. Headless OAuth still fails until `keyrings.alt` is installed in that same venv, because the recommended OS keyring backend is unavailable.

## Install `keyrings.alt`

Run the idempotent installer on `claw-vm`:

```
sudo bash /opt/abby-reef/infra/claw-vm/install-colab-cli-keyring.sh
```

The script calls `/opt/colab-cli-venv/bin/pip install keyrings.alt` only when `keyrings.alt` is absent. It never installs into the system Python.

Equivalent one-shot command, still strictly inside the venv:

```
/opt/colab-cli-venv/bin/pip install keyrings.alt
```

## Spawn environment

Every `colab-cli` spawn from `abby-edge` goes through `abby-edge/colab_cli_env.js`. That helper sets:

- `HOME=/var/lib/abby-edge/colab-home`
- `XDG_CONFIG_HOME=/var/lib/abby-edge/colab-home/.config`
- `COLAB_CLI_HOME=/var/lib/abby-edge/colab-home`
- `PYTHON_KEYRING_BACKEND=keyrings.alt.file.PlaintextKeyring`

`PYTHON_KEYRING_BACKEND` may be overridden in `/etc/abby-edge.env` or `/etc/abby-reef/.env`. The plaintext file backend stores the OAuth token under the writable Colab home, not under `/root`.

## Network probes

`GET /api/network/status` now probes Caddy at `http://127.0.0.1:2019/config/` (`ABBY_CADDY_HEALTH_URL`) without following redirects, and probes SurrealDB at `http://127.0.0.1:8000/health` (`ABBY_SURREAL_HEALTH_URL`). The status-card keys `caddy`, `surrealkv_cache_8811`, and `surrealkv_history_8812` stay the same. When Cache and History still listen on separate ports, History `8812` is probed before Cache `8811`.

## Hemmingway

`hemmingwayConfigured` is true when the default Writer URL `http://colab-qwen-g4:8001/v1/chat/completions` is in effect, even if `HEMMINGWAY_VLLM_URL` is unset. The same URL is recorded in the claw-vm env examples so `/etc/abby-edge.env` can set it explicitly.

`comfy-render-1` stays ComfyUI-only.
