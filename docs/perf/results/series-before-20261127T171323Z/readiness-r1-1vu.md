| Check | Expected | Actual | Status |
|---|---|---|---|
| Required ports | 3000/5173/9464 free; 3100 bench API only | 3000/5173/9464 free; 3100 bench API pid 15556 (live 200) | PASS |
| Background processes | no nodemon/worker/Vite/installers | 0 found | PASS |
| CPU | < 25 % for 10 consecutive 1 s samples | attempt 2/6: 6.9, 0, 15.5, 6.3, 7.9, 15.7, 3.4, 2.6, 7.3, 0 | PASS |
| Available RAM | >= 600 MB | 782 MB | PASS |
| Docker containers | all 5 healthy | 5/5 healthy | PASS |
| PostgreSQL | healthy, cluster 7710504457115926562 | cluster 7710504457115926562, in recovery false | PASS |
| Benchmark database | documind_test accessible, 14 migrations, idle | documind_test, 14 migrations (014_worker_fn_execute_worker_only.sql), other active sessions 0 | PASS |
| Benchmark fixtures | org + 10 users + document + conversation | org 1, users 10, document 1, conversation 1 | PASS |
| Redis DB | 15 | db=15, keys=0 | PASS |
READINESS PASS
