---
name: hemmingway-writer
description: Route personal prose drafting, rewriting, humanising, and dialogue to the Hemmingway-1.5 writer on claw-vm. Hemmingway-1.5 is CC BY-NC 4.0 and is for non-commercial personal drafts only.
---

# Hemmingway-1.5 Writer

When SK asks for drafting, rewriting, humanising, or dialogue, call the loopback writer on claw-vm. The edge runs Hemmingway on `colab-qwen-g4`. Default layout is co-resident with Qwen. Exclusive layout keeps the older mutual-exclusion switch. Do not send those jobs to `comfy-render-1`, ComfyUI, Grok media, or a public model host.

```bash
curl -sS http://127.0.0.1:8790/v1/writer/hemmingway \
  -H "Authorization: Bearer ${ABBY_EDGE_TOKEN}" \
  -H "Content-Type: application/json" \
  -H "X-Correlation-Id: writer-$(date +%s)" \
  -d '{"mode":"draft","prompt":"...","thinkingLevel":"xhigh","temperature":1.0}'
```

## Modes
- `draft` writes new prose from the prompt.
- `rewrite` needs `sourceText` plus an optional direction in `prompt`.
- `humanize` needs `sourceText` and returns more natural British English.
- `dialogue` writes spoken lines.

## Licence boundary
- Hemmingway-1.5 is licensed **CC BY-NC 4.0**. Use it only for SK's personal, non-commercial drafts.
- If the work is commercial, set `modelTarget` to `gemma-4-31b` when that seam is configured. Never present Hemmingway output as commercially licensed.
- Temperature `1.0` is the recommended default for natural prose.

## Reply handling
- Return the `text` field as the prose.
- Keep `thinking` separate. Do not paste the thinking trace into the finished prose unless SK asks.
- If exclusive layout reports that `colab-qwen-g4` is switching models, tell SK calmly and retry after the card is ready. Co-resident layout does not switch models. ComfyUI on `comfy-render-1` is unrelated to Writer.

## Formatting
- British English throughout.
- D-051: zero HTML tables, zero CSS grids, zero Markdown pipe tables, and zero ASCII box art in replies.
