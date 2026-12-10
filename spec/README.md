# Protocol specification

This folder holds the **specification** of rugproof: what the protocol
does and why it is safe, written as plain text (Markdown) for people to read.
Nothing in it is executed or built.

Use it to design a change before writing validators, and to review changes
against: if the code and the spec disagree, one of them is wrong.

## Conventions

- One document per protocol or feature (e.g. `launch.md`). Add new ones next
  to it and list them below.
- Each document describes **actors**, **assets**, **validators** (parameters,
  datum, redeemer, and the rules they enforce), **transactions** (inputs,
  outputs, mint), and the **invariants** the protocol must keep.
- Keep the spec in step with the code: a pull request that changes a validator
  updates its spec in the same change.
- Formal, machine-checked specifications belong to the formal-methods
  component, not here. This folder is the human-readable source of intent.

## Documents

- [`launch.md`](launch.md): the launch protocol: a token can only be minted if
  the team's share is locked in the linear vesting contract in the same
  transaction, and the rest of the supply goes to one public sale. It also
  lists the deployment floors every guarantee depends on.
- [`sale.md`](sale.md): the public sale: buyers pay a fixed price, after a
  public opening delay, as the sale is released linearly over a ramp, in
  capped purchases, and the ada each purchase pays is locked in the linear
  vesting contract for the team, from that purchase.
