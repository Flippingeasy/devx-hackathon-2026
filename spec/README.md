# Protocol specification

This folder holds the **specification** of devx-hackathon-2026: what the protocol
does and why it is safe, written as plain text (Markdown) for people to read.
Nothing in it is executed or built.

Use it to design a change before writing validators, and to review changes
against: if the code and the spec disagree, one of them is wrong.

## Conventions

- One document per protocol or feature. Add new ones next to the existing one
  and list them below.
- Each document describes **actors**, **assets**, **validators** (parameters,
  datum, redeemer, and the rules they enforce), **transactions** (inputs,
  outputs, mint), and the **invariants** the protocol must keep.
- Keep the spec in step with the code: a pull request that changes a validator
  updates its spec in the same change.
- Formal, machine-checked specifications belong to the formal-methods
  component, not here. This folder is the human-readable source of intent.

## Documents

- [`campaign-engine.md`](campaign-engine.md): Sluice, the incentive campaign engine.
  Its actors, assets, datums, redeemers and byte formats, each transaction's
  rules, the invariants, and the limits of what it guarantees.
- [`operator-bounty.md`](operator-bounty.md): the bounty that pays whoever
  submits claims. Its rule, what it costs, how to size it and the minimum
  reward, and what splitting a position can gain.
- [`campaign-impact.md`](campaign-impact.md): how deposits moved around a
  campaign, what the extra ones cost, how much stayed, and what that can show.
- [`fluid-adapter.md`](fluid-adapter.md): how Whirlpool's fAssets count as
  holdings, including those locked in loans.
