---
name: save-drive-asset
description: Save generated code, markdown reports, JSON specs, or media files into SK's jailed Google Drive folder ("Abby Reef — Assets") with automatic secret scanning and SurrealDB D-028 SHA-256 provenance.
---

# Save Asset to Google Drive (`Abby Reef — Assets`)

Whenever SK asks you to save, export, archive, or store code, notes, research, or media into Google Drive, invoke `/usr/local/bin/abby-save-drive`:

```bash
abby-save-drive <relative-path-under-Abby-Reef-Assets> <local-file-path-or-@stdin>
```

## Rules
- `relative-path` must be relative (1 to 6 clean path segments such as `codegen/solver.py`, `research/brief.md`, or `specs/feature.yaml`). Never use `..`, leading `/`, `.env`/`.key` filenames, or `.zip`/`.tar.gz` archives.
- Pipe stdin with `-`:
  ```bash
  cat <<'EOF' | abby-save-drive research/summary.md -
  # Research Summary
  ...
  EOF
  ```
- Report the returned `driveUri`, clickable `viewUrl`, and `sha256` back to SK plainly without tables or grids.
