### synth-500 (vitest 5.1.2, vite 8.3.8, 5 reps)

| scenario | median | p90 | vs baseline | files run | hits | lookup phase | to "served" line | peak RSS MB |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| cas cold (empty store) | 6.76s | 6.83s | – | 500 | 0/500 | 25ms | 171ms | 285 |
| cas warm (all hits) | 0.36s | 0.36s | – | 0 | 500/500 | 229ms | 357ms | 141 |
| leaf edit | 0.50s | 0.50s | – | 2 | 498/500 | 229ms | 358ms | 149 |
| remote only (empty local) | 0.50s | 0.50s | – | 0 | 500/500 | 360ms | 490ms | 226 |

Local store after the main scenarios (`vitest-cas stats`): blobs: 1010, size: 573.6 KiB; on disk (du): 4 MB.

### synth-2000 (vitest 5.1.2, vite 8.3.8, 3 reps)

| scenario | median | p90 | vs baseline | files run | hits | lookup phase | to "served" line | peak RSS MB |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| cas cold (empty store) | 30.51s | 30.88s | – | 2000 | 0/2000 | 76ms | 279ms | 430 |
| cas warm (all hits) | 1.41s | 1.42s | – | 0 | 2000/2000 | 1267ms | 1403ms | 185 |
| leaf edit | 1.58s | 1.58s | – | 3 | 1997/2000 | 1266ms | 1404ms | 199 |
| remote only (empty local) | 1.86s | 1.88s | – | 0 | 2000/2000 | 1716ms | 1853ms | 314 |

Local store after the main scenarios (`vitest-cas stats`): blobs: 4009, size: 2.9 MiB; on disk (du): 16 MB.

### remeda (vitest 5.0.5, vite 7.3.7, 5 reps)

| scenario | median | p90 | vs baseline | files run | hits | lookup phase | to "served" line | peak RSS MB |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| cas cold (empty store) | 3.82s | 3.84s | – | 195 | 0/195 | 20ms | 173ms | 243 |
| cas warm (all hits) | 0.25s | 0.25s | – | 0 | 195/195 | 99ms | 244ms | 113 |
| leaf edit | 3.21s | 3.22s | – | 7 | 188/195 | 96ms | 238ms | 149 |
| remote only (empty local) | 0.31s | 0.31s | – | 0 | 195/195 | 162ms | 304ms | 163 |

Local store after the main scenarios (`vitest-cas stats`): blobs: 425, size: 123.3 KiB; on disk (du): 2 MB.
