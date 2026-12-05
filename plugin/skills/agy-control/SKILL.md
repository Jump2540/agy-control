---
name: agy-control
description: >-
  Open and operate the AGY Control Center dashboard to manage Antigravity
  conversations, skills, rules, plugins, hooks, MCP servers, scheduled
  automations, prompt templates, projects, and external integrations (Discord,
  webhooks, REST/SSE/MCP gateway). Use when the user asks to open the
  Antigravity management UI, inspect system status, or connect external apps.
---

# AGY Control Center

This plugin bundles the `agy-control_manager` MCP App server (`open_manager`,
`get_system_overview`, `list_conversations`, `list_customizations`,
`get_orchestration_data`, and `get_projects_and_settings`) along with an
external integration gateway (`dist/gateway.mjs`) and client SDK.

## Workflow

1. **Open the interactive UI**: Call `open_manager` (optionally passing
   `tab`: `"overview" | "conversations" | "customizations" | "orchestration" | "projects" | "integrations"`
   and `workspaceDir` when relevant). The dashboard renders in the side panel
   (`aux_pane`) or full-page from **Plugins** in the sidebar (`global`).
2. **Respect config safety**: Never hand-edit `~/.gemini/config/config.json`.
   - When the user wants to enable, disable, or uninstall a plugin, run
     `GetAllPlugins` to resolve its install directory `<dir>` and present a
     `[<name>](customization://<dir>)` link.
   - When a scheduled automation or the `agy-control-gateway` sidecar has been
     created and needs to be turned on, present
     `[Open Automations Dashboard](sidecar://dashboard)`.
3. **Never expose secrets**: Do not echo Bearer tokens, Discord Bot tokens, or
   webhook URLs into chat summaries. Users can reveal and copy their gateway
   Bearer token inside the **연동·API** (`integrations`) tab of the dashboard.
