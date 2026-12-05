# AGY Control Guardrails

- Never hand-edit `~/.gemini/config/config.json`; guide plugin toggles via `[<name>](customization://<dir>)` and automation activation via `[Open Automations Dashboard](sidecar://dashboard)`.
- Never expose secret values from `mcp_config.json` `env` or `headers` blocks in chat summaries.
- Always preserve existing entries when updating `hooks.json` or `mcp_config.json`.
