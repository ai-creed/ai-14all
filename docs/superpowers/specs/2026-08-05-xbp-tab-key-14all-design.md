# XBP Tab key — ai-14all child: encode HT and advertise the decodable key set

**Date:** 2026-08-05 · **Status:** handoff, pre-implementation · **Runs as:** SDD in ai-14all (**master** — see the worktree note below)
**Parent:** `ai-xavier` → `docs/superpowers/plans/2026-08-03-phone-unified-redesign.md`, **Task 30** (Phase G)
**Siblings:** Task 29 (contract, ai-xavier) · Task 31 (phone, ai-xavier)

This is the host half of the Tab key. It exists because the phone-side plan could not deliver it: a
single-mounted ai-whisper workflow cannot produce commits in a second repository, so Task 30 was
written as a handoff contract rather than executed. **Nothing in this document has been implemented.**
Phase G of the phone plan is blocked until it is.

> **Worktree note.** `mem-2026-07-09-…-64385c` says to verify xbp/phone-bridge state against
> `.worktrees/dev-integration`, not master. **That is now inverted.** As of 2026-08-05 master
> (`eca1b0e2`) is **188 commits ahead** of `dev-integration` (`29cf938a`), which holds nothing master
> lacks. Every line anchor below was read from the **master** checkout. The two files this touches are
> byte-identical across both, so the distinction is currently moot — but the memory is stale and should
> not be trusted for the next cross-repo check.

---

## 1. Why the host goes first

Ordering here is a **safety property, not a preference**. `PtyInputKey` is a closed `z.enum`, and the
Peer validates args at dispatch. A phone that ships `tab` before the host can decode it sends a key a
strict-enum host rejects **wholesale** — so a user who typed a message and then pressed Tab loses the
message too, not just the Tab. `pty-input` is `risk: "high"` under `control:pty-write` and the enum
*is* the security boundary, which puts this in V6 security-review scope.

Hence: contract → host → phone. Task 31 does not begin until this lands and the host version is
deployable.

## 2. Prerequisite the parent plan does not state

The phone plan assumes the contract change (Task 29) is visible to the host. **It is not.** ai-14all
does not workspace-link the contract — it consumes a **vendored tarball**:

```
package.json:44   "@ai-creed/command-contract": "file:vendor/ai-creed-command-contract-0.1.0-alpha.7.tgz"
package.json:94   (repeated in the pnpm overrides block)
```

So until a **new tarball is packed from ai-xavier and vendored here**, `PtyInputKey` does not contain
`"tab"` in this repo and `KEY_BYTES` cannot be given a `tab` entry without a type error. The sequence is:

1. Land Task 29 in ai-xavier (`packages/command-contract`): `tab` in the enum, `supportedInputKeys` on
   `PtyRowsResult`.
2. Bump `packages/command-contract/package.json` version `0.1.0-alpha.7` → `0.1.0-alpha.8`.
3. Pack it and drop the tarball in `vendor/` here, then repoint **both** `package.json` sites (`:44`
   and the override at `:94` — they must not drift) and re-run `pnpm install`.

> ⚠️ **Unverified step.** Neither repo documents the packing command. The vendor filenames
> (`ai-creed-command-contract-0.1.0-alpha.N.tgz`) match `pnpm pack` output for a scoped package, and the
> contract's `publishConfig` rewrites `exports` to `./dist/*` — which implies `pnpm build && pnpm pack`
> in `packages/command-contract`. **Confirm this against how alpha.7 was produced** (2026-07-23) before
> relying on it; a tarball whose `exports` still points at `src/index.ts` will resolve to TypeScript
> sources the host cannot load.

## 3. The two changes, in one commit

Encoding without advertising is invisible to the phone. Advertising without encoding is worse than
either — the phone will enable a key that silently does nothing. **Ship both together.**

### 3.1 Encode `tab` → HT (`0x09`)

`services/xbp/pty-input-translate.ts:8-14` — the table is currently exhaustive over `PtyInputKey`
(`Record<PtyInputKey, string>`), so once the contract lands, `tsc` will *demand* this entry. That is
the intended pressure; do not widen the Record type to dodge it.

```ts
const KEY_BYTES: Record<PtyInputKey, string> = {
	enter: "\r", // CR, 0x0D
	up: "\x1b[A",
	down: "\x1b[B",
	esc: "\x1b", // 0x1B
	"ctrl-c": "\x03", // ETX → SIGINT via the pty line discipline
	tab: "\t", // HT, 0x09 — completion in the agent's readline
};
```

`"\t"` and `"\x09"` are the same byte; prefer whichever reads better beside its neighbours, but keep the
`0x09` in the comment — the parent plan specifies HT by code point.

**Do not add sanitizing or re-encoding.** The existing header comment states the invariant that makes
`⌃C` reachable only through the confirmed path: `PtyText` rejects C0/DEL/C1, validated at dispatch, so
named keys are the *only* route to a control byte. Tab joins that set; it does not change the rule.

### 3.2 Advertise the decodable set

`services/pty-inspect/pty-subscription-registry.ts:639`, the single return in `pullRows` (declared at
`:608`) that produces a rows response:

```ts
return { ok: true, ...page };
```

becomes a response that also carries `supportedInputKeys`, populated with **the full list this host can
decode** — i.e. derived from `KEY_BYTES`, not hand-written. A hand-written list is the failure mode
worth engineering against: it is the one that can disagree with the encoder, and the phone believes it.

`Object.keys(KEY_BYTES)` is the obvious source. Note the layering — `pty-subscription-registry` is
`pty-inspect`, and `pty-input-translate` is `xbp`. If importing across that boundary is unacceptable
here, export the key list from the translate module and pass it in at construction rather than
duplicating the literal. **Do not** inline a second copy of the list.

`serializePage` (`services/pty-inspect/pty-serializer.ts:133`) builds `PtyRowsPage` from mirror state.
`supportedInputKeys` is **host capability, not mirror state** — it belongs at the `pullRows` return
site, not in the serializer.

### 3.3 Why the field is typed loosely on the wire

Task 29 types it `z.array(z.string()).optional()`, deliberately **not** `z.array(PtyInputKey)`:

- **Absent** must stay parseable — an older host's response cannot become a parse error the day the
  field is added.
- An **unknown future key** must stay parseable — with a closed enum, a newer host advertising a key an
  older phone has never heard of would fail the *entire* response, taking `rows`, `cursor` and the
  backfill fields down with it.

The asymmetry is the point: **strict where a value becomes authority** (inbound to the host, where the
enum is the boundary), **tolerant where it is information** (outbound advertisement).

## 4. Required host-side assertions

Task 31 does not start until these land. Existing home for the first:
`tests/unit/xbp/pty-input-translate.test.ts` (29 lines).

1. **`tab` encodes to `0x09`.** Assert the byte, not the escape spelling.
2. **The advertisement lists exactly the keys the encoder handles.** Not "contains tab" — *exactly*, so
   the two cannot drift. This is the assertion that makes §3.2's derive-don't-duplicate rule enforceable
   rather than aspirational; write it so that hand-writing the list in a second place fails the suite.
3. **A pre-change session still parses.** A rows response constructed without `supportedInputKeys` must
   satisfy the current contract — the backward case from Task 29, asserted host-side against a real
   `pullRows` result rather than a fixture.

Also worth covering, though the parent plan does not require it: a rows response carrying an
**unknown** key in the advertisement still parses (the forward case). The host is the natural place to
prove the tolerant schema actually tolerates, since the host is what will one day emit it.

Existing integration coverage lives at `tests/integration/xbp/pty-input-lifecycle.test.ts` — extend it
if the write path needs an end-to-end Tab case.

## 5. What this unblocks

Phone Task 31 (`ai-xavier`): read the advertisement in `apps/phone/src/use-terminal-watch.ts:317` and
gate every key in the `InputDock` key bar on it — absent field ⇒ the legacy set (`enter`, `up`, `down`,
`esc`, `ctrl-c`), so an un-upgraded host renders exactly today's bar.

The phone's **second** gate is a design question this document does not answer and does not need to:
whether an unsupported Tab renders **visibly disabled or hidden** (spec §9's open question). That is an
ai-xavier decision about phone rendering; it does not constrain the host, and host work should not wait
on it.

## 6. Verification

Run the host's own suite — `pnpm typecheck`, `pnpm test` — after the vendored contract is refreshed.
The typecheck is the meaningful gate on §3.1: with `Record<PtyInputKey, string>` exhaustive, a missing
`tab` entry fails compilation, and a `tab` entry *without* the refreshed tarball fails it too. If both
pass, the enum and the table agree.

Deployability, per the parent plan, means the host version is shippable — not merely that the branch is
green. Task 31 keys off the deployed host, not off this commit.

---

## Provenance

Every path, line number and version string above was read from `/Users/vuphan/Dev/ai-14all` on
master (`eca1b0e2`) on 2026-08-05, except where §2 explicitly flags an inference. The parent contract
(Task 30's text) is quoted from ai-xavier `docs/superpowers/plans/2026-08-03-phone-unified-redesign.md`
at `:4971-4990`, on master at `cdfec87`.
