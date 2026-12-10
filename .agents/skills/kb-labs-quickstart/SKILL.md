---
name: kb-labs-quickstart
description: Help a new KB Labs user understand the platform and verify a fresh installation. Use kb-labs-explore for a detailed inventory of an existing installation.
user-invocable: true
---

# KB Labs quickstart

Start with the user's goal and environment. For an installed platform, inspect its status and diagnose an apparent installation problem:

```bash
kb-create status
kb-create doctor
kb --help
```

Report what the commands actually show and suggest a relevant next action. For a detailed inventory use `kb-labs-explore`; for failures use `kb-labs-troubleshoot` or, if available, `kb-labs-service-diagnostics`. A development checkout may use `pnpm kb`; follow its local instructions rather than assuming it is an installed platform. Do not print secrets from configuration or logs.
