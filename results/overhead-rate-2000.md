Measured 2026-12-22T14:50:33.551Z on Apple M5 x10, 16 GiB, darwin 27.3.0, node v24.24.0; 2000 req/s offered, 16 connections, 20s per run.

| Target | Requests | Req/s | p50 ms | p95 ms | p99 ms | non-200 |
|---|---:|---:|---:|---:|---:|---:|
| Upstream direct | 40019 | 2000 | 0.14 | 0.31 | 0.40 | 0 |
| Through gateway | 40016 | 2000 | 0.41 | 0.73 | 1.06 | 0 |
| **Gateway overhead** | | | **0.28** | **0.42** | **0.66** | |
