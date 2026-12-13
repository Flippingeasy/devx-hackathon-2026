# Demo data

The inputs behind the epochs posted on preprod, so anyone can recompute them.
Each epoch's published file (the leaves with their proofs) is in
`frontend/public/epochs/`, and the campaigns' terms are in `off-chain/terms/`.

| File | What it is |
|---|---|
| `snapshots-epoch-0.json` | Three snapshots of who held `DEMO-LP`. Between the first and the second, one holder's balance rose from 2,000 to 4,000. |
| `allocations-epoch-0.json` | 100 test ada split pro-rata to balance × time over those snapshots: epoch 0 of the showcase campaign. |
| `snapshots-epoch-1.json` | Two snapshots for the next period. |
| `allocations-epoch-1.json` | 80 test ada split over them: posted as epoch 2. |
| `allocations-epoch-1-wrong.json` | The same split with 5 test ada moved from one holder to the operator. It was posted as epoch 1 on purpose. |
| `epoch-1-vetoed.json` | The epoch file of that wrong epoch. The watcher flagged both altered rewards and vetoed it inside its challenge window. |
| `snapshots-epoch-3.json`, `allocations-epoch-3.json` | A later period, after a fourth holder joined: 90 test ada, posted as epoch 3. |
| `snapshots-epoch-4.json`, `allocations-epoch-4.json` | The next period, with a fifth holder: 100 test ada, posted as epoch 4. |
| `short/` | Snapshots and the split for the short-lived campaign's only epoch. |
| `keeper/` | Snapshots, the split and the epoch file (`epoch-0.json`) for the keeper campaign's only epoch: 30 test ada over five holders, all paid out by the keeper. |

To check an epoch against its snapshots and its campaign's terms, from the
repository root:

```bash
just -f off-chain/Justfile verify-epoch ../frontend/public/epochs/9b2383d1c356-epoch-0.json --snapshots ../demo/snapshots-epoch-0.json
just -f off-chain/Justfile verify-epoch ../frontend/public/epochs/9b2383d1c356-epoch-2.json --snapshots ../demo/snapshots-epoch-1.json
just -f off-chain/Justfile verify-epoch ../frontend/public/epochs/9b2383d1c356-epoch-3.json --snapshots ../demo/snapshots-epoch-3.json
just -f off-chain/Justfile verify-epoch ../frontend/public/epochs/9b2383d1c356-epoch-4.json --snapshots ../demo/snapshots-epoch-4.json
```

To see what the watcher saw in the wrong epoch (its shard is gone from the
chain, so only the amounts are checked):

```bash
just -f off-chain/Justfile verify-epoch ../demo/epoch-1-vetoed.json --snapshots ../demo/snapshots-epoch-1.json
```
