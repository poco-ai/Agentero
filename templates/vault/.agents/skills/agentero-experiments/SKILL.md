---
name: agentero-experiments
version: 1
description: 配置本地或 SSH 算力，创建、启动、监控或取消训练运行，记录指标。仅解读论文中的实验结果无需加载。
---

# Agentero experiments

Use the supplied executable and binding. For standalone use substitute agentero-cli.cmd on Windows. Verify machine, working directory, campaign and budget before launching a requested run. Substitute real returned IDs and never run the examples as a batch. Check status before retrying a start. Cancel only the requested run with `run cancel RUN_ID --json`. Never invent metrics or copy secrets into logs.

```sh
agentero machine list --json
agentero machine probe a100-prod --json
agentero machine exec --machine a100-prod "nvidia-smi"
agentero campaign list --json
agentero campaign create "ViT Scaling" --metric val_acc --direction higher --machine a100-prod --json
agentero run propose vit-scaling --title "Cosine LR" --hypothesis "Smooth decay" --command "python train.py" --json
agentero run start run-0001 --json
agentero run status run-0001 --refresh --json
agentero run logs run-0001 --lines 100
agentero run decide run-0001 --decision keep --summary "+1.2% val_acc" --json
agentero metric log run-0001 --step 10 --values '{"loss":0.25}' --json
```

`machine exec` and `run start` execute over SSH ControlMaster (or locally on `local`) without raw SSH prefixes, automatically entering the machine/campaign workdir and activating the configured environment. Training scripts can import `agentero_metrics; agentero_metrics.log(step, loss=...)` or append JSON lines to `$AGENTERO_METRICS_FILE` so metrics stream into `results.table.json` and the campaign charts. Pass `--request-id` on create/propose/start/metric calls for idempotency.
