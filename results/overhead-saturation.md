Measured 2026-12-22T14:49:43.405Z on Apple M5 x10, 16 GiB, darwin 27.3.0, node v24.24.0; closed loop (saturation), 16 connections, 20s per run.

| Target | Requests | Req/s | p50 ms | p95 ms | p99 ms | non-200 |
|---|---:|---:|---:|---:|---:|---:|
| Upstream direct | 2440622 | 122030 | 0.13 | 0.16 | 0.22 | 0 |
| Through gateway | 487991 | 24399 | 0.59 | 0.81 | 3.29 | 0 |
| **Gateway overhead** | | | **0.47** | **0.65** | **3.07** | |
