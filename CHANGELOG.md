# Changelog

## 0.24.0 - 2026-12-05

Adopt LUD-25 and LUD-26 as exercised by `lnurlcash-conformance` 0.19.0.
Swaps use POST and conserve value. Mint quotes give the exact note credit,
certificates include their signing time, and new verification URLs use
opaque tokens. Upgrade wallets before switching the mint wire format.

## 0.23.2 - 2026-11-16

- Use padded URL-safe Base64 for payment hashes in LND REST tracking paths.
  Hashes containing a slash previously returned 404 even for successful
  payments, leaving melt verification without a preimage and NWC callers
  waiting for proof until they timed out. Payment completion checks use the
  corrected encoding too; JSON request bodies retain ordinary Base64.

## 0.23.1 - 2026-11-13

- **The melt routing budget is floored at 1%**, up from 0.5%, still with
  the 5000 msat minimum and never below the mint fee. Custodial wallets
  reached through route hints can need more than 0.5%: a 2,096 sat melt
  to a Wallet of Satoshi address needed 0.55%, and lnd timed out without
  a single attempt. A mint operator pays the difference from its own
  channel balance; DEPLOY.md's fee figures are updated to match.

## 0.23.0 - 2026-11-05

Melts follow LUD-25's exact-value rule (luds `cc186e5`). A note that is not a whole sat no longer melts straight into a wallet that only invoices whole sats.

- **A note melts only for its exact value**, as LUD-25 (luds `cc186e5`)
  now requires: `minWithdrawable` and `maxWithdrawable` are both the
  note's value, and an invoice for any other amount is refused with
  `Invoice must be for exactly <value> msat.`, the whole-sat floor
  included. An amountless invoice is paid exactly the note's value, to the
  msat, where it used to get the whole-sat floor; a note worth less than a
  sat is no longer refused there. A note that is not a whole sat can no
  longer be redeemed straight into a wallet that only invoices whole sats:
  split it to a whole sat in a LNURLcash wallet first, or use an
  amountless invoice.

## 0.22.0 - 2026-11-04

Breaking. Follows luds `lnurlcash` through `92e430f` (LUD-26 as plain BIP-32,
registration at the address, address fee, internal transfer) and lnurl-mint
#77 and #78. Graded by lnurlcash-conformance 0.16.2, its registration and
address checks included. See DEPLOY.md before upgrading a live mint.

- **Certificates bind the domain** the note URL names:
  `LNURLcash:<domain>:<amount_msat>:<hex(Q)>`, on every `c`/`c2`, the
  bound-mint receipt and a zap's key wrap. `admin verify-note` still checks a
  certificate made before, and says so.
- **A burned note is `already in use`**, at the informational GET, a lookup
  by `p` and the callback, where it was `Note already spent.` or
  `Invalid or already spent k1.`
- **A name's `cx1` is a LUD-26 share**, `bech32m("cx", chaincode || P)`,
  65 bytes, its notes plain BIP-32 children. Registering one is proven by the
  share's own key over `LNURLcash:register:<domain>:<name>:<cx1>`. The
  64-byte whole-branch `cx1` and the proof that bound no `cx1` are refused
  for new registrations; the names that already hold one keep their old
  purpose-2 keys until moved.
- **Registration at the address**: `POST`, `PUT` and `DELETE
  /.well-known/lnurlp/<name>`, form-encoded, HTTP 200 with CORS and the
  preflight. A name registered there is owned by its share and no Nostr key;
  an unsigned `npub` is refused. `POST /names` takes the same shares and
  proofs. Neither overwrites a `cx1` on file (`already registered`), and no
  `x(P)` is accepted twice, ever (`cx1 already used`).
- **The address fee** is `MONEYER_NAME_PRICE_MSAT`: a registration is held on
  an hour-long invoice and published once it settles, and `mint@` advertises
  it as `Mint fees: <base>,<ppm>,<address fee>`. The hold outlives the
  invoice by ten minutes, and a melt of a note worth the fee into the
  invoice pays it without routing.
- **A name with a share is a LUD-26 Lightning Address**: its payRequest
  carries the mint's `withdrawLink` and mint fees and no `commentAllowed`.
  `text/cpub` and the `/z/cb/<name>/<index>` callback are gone (an old
  indexed callback is still answered, the index ignored). A payer holding a
  note here sends it to `/z/cb/<name>?amount=&k1=`, credited free to the
  share's next key.
- `mint@` always serves the mint payRequest, `<name>+<tag>` is `<name>`, and
  an unknown name answers `unknown user` with HTTP 200 rather than a 404.
- lnd and cln invoices take an optional expiry (`expirySecs`).
- `@lnurlcash/kit` 0.21.2 and lnurlcash-conformance 0.16.2.

- `scripts/verify-stats.mjs` ships in the package, so the README's snapshot
  check runs from an npm install, and the README says how to invoke it from
  one. The quickstart's melt step builds its invoice with `fakeBolt11`
  (imported, with a fresh random payment hash) instead of the `'lnbc...'`
  placeholder the mint refuses, and `fakeBolt11`'s entry in llms.txt now
  matches its signature.
- `DEPLOY.md` ships in the package. The README and llms.txt now state secret
  ownership as it is (zap-to-note without a `cx1` is the one case where the
  mint creates the secret), describe `--dev` as it behaves, and add a wallet
  quickstart, the `/w/cb` parameters by operation and a library reference
  checked against the source (#75).
- `docs/LDK-SIDECAR.md`: a design, nothing built, for an ldk-node sidecar as
  a funding source. It recommends keeping lnd on moneyer.dev. Of the three
  payment-store failure modes it found in ldk-node 0.7.0, 0.7.1 fixed two
  (#1065, #1157); the crash window between send and the store insert
  remains (#76).

## 0.21.0 - 2026-10-16

- **Certificates go out as `c` and `c2` only.** The `sig`/`sig2` that had
  carried the same value alongside them since 0.17.0 are dropped, as dni
  asked. The draft never named them, the reference mint emits only `c`/`c2`,
  and every wallet that verifies a moneyer certificate reads `c` first:
  notecase since 0.25.0, heartwood since 0.18.0-beta.24, lnurl-wallet,
  lnurlcash-core and its Python and Go ports. The bound-mint receipt on
  `/verify` is a different field and keeps its name.

## 0.20.1 - 2026-10-13

- **A name with a cx1 issues invoices its payer's wallet will accept.** Its
  payRequest metadata carries `text/cpub` with the next free index, but the
  invoice's description hash was taken over the metadata without it, so it
  never matched `sha256(metadata)` as LUD-06 requires. A wallet that checks
  refused to pay the name by Lightning. The callback is now
  `/z/cb/<name>/<index>`, the index the payRequest advertised, and the
  invoice commits to exactly the metadata the payer read, even when a
  settled payment has moved the next free index on in between. The index
  feeds only the metadata: the note still lands on the next free key at
  settlement. An index that is not a non-hardened one is refused. Zaps were
  unaffected (their hash is over the zap request), and so is a name without
  a cx1, whose callback stays `/z/cb/<name>`; that form still answers for
  every name.
- The derivation, address proof and auto-mint text moved from LUD-25 to
  LUD-26 in the draft (lnurl/luds 2f17578, editorial); the README and
  comments now point there.

## 0.20.0 - 2026-10-07

- **A zap paid while the mint was down is no longer lost.** The expiry
  sweep deleted any unsettled zap invoice an hour past expiry without
  asking the funding source, so a zap paid while moneyer was down that long
  stayed in the node and never became a note. It now asks first, as the
  mint-invoice sweep has since 0.17.1: an unpaid one goes, a paid one stays
  for the settle pass to mint, and no answer deletes nothing.
- **A paid mint invoice is credited the moment it settles.** moneyer now
  watches the funding source's settled invoices (lnd's
  `/v1/invoices/subscribe`, cln's `waitanyinvoice`) and mints the note as
  soon as the payment lands, instead of when the wallet comes back to claim
  or poll `verify`, or when the expiry sweep finds it. Liabilities and
  coverage are therefore right straight away. A report is only a hint: the
  invoice is checked against the node and credited through the same call
  `verify` and the sweep make, and those remain the fallback while the
  stream is down. The stream reconnects with backoff and resumes from the
  node's settle index, kept in the database, so settles during a restart
  are caught up. A settled zap invoice brings the next zap pass forward.
  The existing lnd macaroon (`invoices:read`) already covers the
  subscription. lnd sends no headers on it until the first event, so on a
  quiet node Node's fetch ends it after five minutes; that counts as a
  normal end and the stream reconnects without logging. The cln side is untested against a live node, like the
  rest of that backend.

## 0.19.0 - 2026-10-07

- **A failed melt's invoice can be tried again.** Once the funding source
  confirms a melt never paid, the note is restored as before, and now the
  invoice is free again too: the payee is still waiting on it, so a wallet
  can melt into it a second time, from the same note or a different one,
  instead of asking for a fresh invoice. lnd sends a hash whose payment
  failed again; a backend that refuses it restores the note, as for any
  payment the node already holds. An invoice that paid, or whose melt is
  still unresolved, is refused as before. The retry reuses the melt's row, so
  `moneyer admin melts` and the restored count in the lifetime totals show
  the latest attempt only.
- lnd's "invoice is already paid" refusal, sent when a shared node paid the
  hash between the mint's pre-check and its send, is now read as a payment
  the node already holds, like its other two refusals. It used to fall
  through as an ambiguous failure, which the payment tracker would then
  have confirmed as paid against somebody else's payment, burning the note.

## 0.18.1 - 2026-10-07

- **Bound mint receipts verify in current wallets again.** Since
  `@lnurlcash/kit` moved to taproot notes, a wallet checks a settled
  `/verify` receipt's `mint.sig` as a `cs1` over the note's Q. moneyer still
  sent a bare hex signature over the bearer `h`, which the kit drops as
  unreadable, so a sealed signer could not confirm a note minted here. The
  receipt now carries the note's ordinary certificate, and a quote or
  receipt for a note named by its `cp1` repeats that `cp1` rather than the
  hex of its Q, which a wallet would read as a bearer `h`.
- `@lnurlcash/kit` 0.20.2. `moneyer admin verify-note` checks a certificate
  over the note's Q, or over `sha256(k1)` for a bearer note certified before
  that, and still reads a pre-`cs1` signature from a note URL's `sig`. The
  mint page and the live bound-mint check name a quote by its bare `h`.

## 0.18.0 - 2026-10-07

- **A melt that cannot leave is answered with its reason.** The callback
  used to reply `OK` the moment the note was reserved, so a melt with no
  route looked like success until the wallet checked again. It now waits up
  to two seconds for the payment: if the funding source confirms nothing
  went out, the note is restored first and the answer is `ERROR` with the
  reason (for lnd, "Could not find a route to pay this invoice."). A
  payment still in flight, or one that settles, is `OK` as before. The
  hodl-invoice rule stands: a failure report is acted on only once the
  funding source confirms it. The invoice itself is still refused if tried
  again, as it was after a background restore.

## 0.17.1 - 2026-10-06

- **The expiry sweep no longer deletes paid mint invoices.** A mint invoice
  was recorded as paid only when a wallet came back to `/verify` or to
  claim its note, and the sweep deleted every unrecorded one an hour past
  its expiry. A payer whose wallet never came back lost the payment: the
  funding source kept the money and the note's id went with the row. The
  sweep, and `moneyer admin sweep`, now ask the funding source first. Paid,
  the invoice is settled and its note minted; unpaid, the row goes; no
  answer, the row stays.
- **lnd: a refused invoice lookup is no longer read as unpaid.** Only a 404
  (an invoice lnd does not hold) now means unpaid; any other non-2xx throws.
  A transient lnd error on `/verify` now returns an error instead of "not
  paid yet".

## 0.17.0 - 2026-09-26

LUD-25's unified taproot model (lnurl/luds 6e865b1). Every note is now a
BIP-341 taproot output key Q, and that is what the mint stores, burns and
certifies.

Also LUD-25's derivation purposes and renames (lnurl/luds 1286380..50d740a),
which change every key a `cx1` derives:

- **Lightning Address payments land on purpose 2.** A name's zaps are
  credited at `tagged_hash("LNURLcash/derive", P || chaincode || ser32(2) ||
  ser32(i))`, a counter of their own, and every name's counter restarts at 0
  once on upgrade. The internal-transfer hint counts the same purpose.
- **The address proof is by the purpose-0 index-0 key.** A `sig` made with
  the old unpurposed index-0 key no longer verifies, so a wallet must be
  upgraded before it can set or clear a name's `cx1`.
- **`c` and `c2`.** Certificates go out as `c`/`c2`, with the older
  `sig`/`sig2` alongside carrying the same value for now. A key wrap's
  lookup URL carries `&c=`.
- **`text/cpub`, not `text/xpub`.** The payRequest's internal-transfer hint
  is renamed, and the old name is dropped rather than doubled: a wallet
  reading `text/xpub` derives without a purpose and would transfer to a key
  the payee never scans. It pays by Lightning instead.
- The older `ck1` shapes are still accepted although the reference mint has
  dropped them: Heartwood firmware still signs the 65-byte one.

- **Notes are keyed by Q.** A comment, `p`, `p1` or `p2` of 64 hex is a
  bearer note's h, credited at the Q of its `OP_SHA256 <h> OP_EQUAL` leaf
  under the NUMS key; a `cp1` is Q itself, and is refused unless Q is on the
  curve. A 64-hex value there never names a key note any more: that is how
  the spec reads it now.
- **`ck1` is bound to this mint.** Its signature is over the key-path
  sighash of the canonical spend transaction, whose prevout commits to the
  domain, so a `ck1` seen by one mint cannot be spent at another. Any of the
  mint's own hosts counts: `MONEYER_PUBLIC_ORIGIN`'s and
  `MONEYER_ONION_URL`'s. The older `ck1`s (Schnorr over `sha256("LNURLcash")`
  or the raw string, and the 65-byte recoverable shape) are still accepted,
  as the reference mint accepts them, so notes already handed out stay
  redeemable.
- **`cw1` script-path spends.** A bearer note's full `cw1` is the same note
  as its preimage. Leaf versions other than `0xc0` and `OP_SUCCESSx` leaves
  are refused, and time claims are checked against the mint's clock: Unix
  times only, relative locks counted from when the note was credited.
  Bearer hashlock leaves are evaluated here. Any other leaf goes to Bitcoin
  Core's interpreter when `MONEYER_SCRIPT_VERIFIER` runs
  `scripts/kernel-verifier.py` (lnurlcash-kernel, the reference mint's
  verifier) or a `scriptVerifier` is passed to `createMoneyer`; without one
  it is refused with a reason and the note left outstanding. A verifier
  that crashes, errors or stalls refuses, never accepts.
- **Every note is certified.** The callback's `c`/`c2` and the
  informational GET's `c` are a `cs1` over hex(Q) for bearer notes as well
  as key notes, reversing 0.14.0's "a plain note is unsigned". The LUD-21
  bound receipt still signs exactly the `h` it repeats.
- **The informational GET verifies the spend in full.** A `ck1` whose
  signature does not open its note gets `Unknown note.`, and a `cw1`'s own
  failure reason is passed on. The `k1` is echoed exactly as sent.
- **`already in use`.** An output, or a mint comment, naming a note that is
  outstanding, burned, or awaited by an invoice gets LUD-25's exact reason.
- **Retries match on Q.** A completed rotate, split or merge retried with a
  different spelling of the same spend (a preimage for its `cw1`, say) is
  answered as the replay it is. Mutations completed before the upgrade
  still match under their old fingerprint.
- **Setting a name's `cx1` needs the address proof.** `POST /names` now
  requires `sig`, a BIP-340 signature by the branch's index-0 key over
  `sha256("LNURLcash:register:<domain>:<name>")`, whenever a `cx1` is set,
  or `:unregister:` whenever one is cleared. The branch on file proves any
  change to it. NIP-98 still decides who owns the name.
- A payment hash whose preimage would open a note, this quote's own or any
  other, is refused before an invoice is handed out, now that notes are
  keyed by Q rather than by h.
- **Upgrading.** Rows written before this release keep their old ids.
  On first start the store records, once, the Q each old id would have as a
  bearer note (`legacy_ids`), so an old bearer note is found by its
  preimage, `cw1`, h or `cp1`, and no new note can be credited over it.
  Nothing is rewritten, and key notes were keyed by Q already.

## 0.16.2 - 2026-09-24

Documentation only; no code changes.

- `llms.txt` notes that `verifyStatsSnapshot` returns `stats: null` when the
  content is not JSON or carries no signature, and returns the parsed stats
  with `valid: false` for a bad signature, so check `valid` first.

## 0.16.1 - 2026-09-24

Documentation only; no code changes.

- `llms.txt` gives the real signatures of `buildStats`,
  `statsSnapshotContent`, `verifyStatsSnapshot`, `signStats`, `runMelt` and
  `reconcilePendingMelts`, with the melt job and deps shapes, and notes that
  the `url` `createMoneyer` returns is the full origin, port included.
- The README carries the npm install command.
- package.json gains search keywords.

## 0.16.0 - 2026-09-16

- Bump `@lnurlcash/kit` from 0.14.2 to 0.18.1: the previous pin predated the
  entire Schnorr `ck1` migration, so any note produced by a current wallet
  was already unverifiable here. Brings the `ck1`/address-proof sha256
  digest fix (signing `sha256(message)` instead of the raw string, matching
  most conforming Schnorr signers) and a legacy-read fallback for notes
  minted under the intermediate raw-message scheme.
- `spentRef` follows `recoverNoteOwnershipPubkey`'s new signature: it now
  takes the `ck1` string directly and returns `{pubkeyXOnly, legacy}` rather
  than raw recovered bytes.
- `claimMintedNote` now classifies a melt-in-flight note by catching the
  kit's own `PendingNoteError`, replacing a `ServiceError{reason:'pending'}`
  check the kit stopped throwing. The bump had silently broken this: an
  unhandled `PendingNoteError` would have surfaced to a bound-mint quote's
  poller as an unreachable-mint error rather than "pending" - untested
  before this bump, now covered.

## 0.15.0 - 2026-09-15

- Use `@lnurlcash/kit` 0.14 as the protocol implementation. Removed kit
  convenience APIs that are Moneyer policy remain local rather than becoming
  changes to the reference wallet package.
- Match the current reference mint's mutation proof formats: legacy hash
  outputs receive the raw 65-byte Part 1 signature when signing is available;
  `cp1` outputs receive an amount-bearing `cs1` certificate. Informational
  lookup still publishes a certificate only for `cp1` notes.
- Grade against `lnurlcash-conformance` 0.11, including amount-bearing
  certificates, Part 2 address ownership and internal transfers.
- Publish a key-backed name's `cx1:<next-free-index>` as `text/xpub` metadata
  so a wallet already holding Moneyer notes can pay it by an ordinary
  rotate/split/merge without Lightning. The hint is derived from current
  ledger occupancy and public-key output collisions receive the reference
  retry signal.

## 0.14.0 - 2026-09-11

- **A plain note is unsigned.** LUD-25 Part 2 certifies `cp1` notes only:
  a hash has nothing to attest to without disclosing the secret. A rotate,
  split or merge to a hash output now answers a bare `{"status":"OK"}`,
  where it used to carry the old Part 1 signature over the hash. `cp1`
  outputs are certified as before, with `cs1`, on the callback and on the
  informational GET by `ck1` or `cp1`. The web client no longer attaches
  the settlement receipt's signature to the note it mints; the receipt
  still authenticates settlement, and `/verify` still carries it.
- Graded by lnurlcash-conformance 0.10.0, whose new Part 2 check rotates
  a note into a `cp1` key, verifies its certificate, and rotates it home.

## 0.13.2 - 2026-09-11

- An operator name that changes owner drops the branch the previous owner
  set. `MONEYER_ZAP_NAMES` re-points a name at every startup, and until now
  the old owner's `cx1` survived it, so the name went on paying the previous
  owner's keys. The same owner keeps their branch and its index across a
  restart, as before.

## 0.13.1 - 2026-09-11

- A name's owner can set or clear its `cx1` while self-service registration
  is closed. Closing registration stops new names; it no longer stops the
  owner of an existing one, an operator name included, from choosing where
  it pays. A request for a new name still gets the same 404.

## 0.13.0 - 2026-09-11

- **Names that pay to the holder's own keys.** `POST /names` takes a `cx1`,
  a watch-only branch, and the key that owns a name can set or clear one
  later. A zap to such a name is credited to the holder's next key on the
  branch, and the gift wrap carries only where to look and the index:
  `/w?p=<cp1>&amount=&sig=<cs1>&i=`, plus an `i` tag. The mint never holds
  a secret for it.
- The index is taken when the zap settles, never when the invoice is made,
  so an unpaid invoice leaves no gap in the holder's scan. A key that
  already holds a note is skipped.
- Names gain two columns, `cx1` and `next_index`, added in place on first
  start.

## 0.12.0 - 2026-09-11

- LUD-25's renamed parameters are accepted: `p` for the informational
  GET's hash lookup, `p1`/`p2` for the callback's outputs. The old names
  `h` and `h`/`h2` keep working, and a wallet may mix them in one request.
  Sending both spellings of one value with different contents is refused.
  A retry is matched on the outputs, not the spelling, so a split first
  sent as `h`/`h2` and retried as `p1`/`p2` is answered as a replay.
- The callback's missing-output reasons are now `missing p1` and
  `missing p2` (were `missing h`/`missing h2`), and `p1 and p2 must
  differ.` The pay callback's `missing h` is unchanged.
- **LUD-25 Part 2 notes.** A note can be keyed by a public key and spent
  with a recoverable signature, so the mint never holds anything that could
  spend it. `comment=cp1…` mints one; `k1=ck1…` looks it up or spends it;
  `p`, `p1` and `p2` take `cp1` keys; and a Part 2 note's certificate comes
  back as `cs1`, on the lookup and on every rotate, split and merge. The two
  kinds mix freely in one merge.
- A note named twice in one request is now caught by the note each `k1`
  spends rather than by the `k1` string, since one Part 2 note has many
  valid `ck1` strings. The store refuses a repeated input as well.
- Takes lnurlcash-kit 0.10.0.

## 0.11.1 - 2026-09-07

- Hash lookups report `Note already spent.` for retained burned notes,
  `Unknown note.` for unregistered hashes, and `pending` for unresolved
  melts. This follows the proposed LUD-25 status revision and lets wallets
  recognise a redeemed note without sending its bearer secret. Existing
  burned rows are retained already; no database migration is required.
- Test tooling uses an immutable conformance commit matching this response
  contract. It is a development dependency, not a runtime dependency.
  Since 2026-09-09 that contract is released as `lnurlcash-conformance`
  0.8.0 and the pin is the version rather than the commit; the graded bytes
  are the same ones 0.11.1 shipped against.

## 0.11.0 - 2026-09-06

**Three fields the reference mint publishes and moneyer did not.** Each
answers a question a wallet had no way to ask.

- `nodeUris` - every address the funding node announces, not just the first.
  A node reachable over Tor as well as clearnet announces both, and `nodeUri`
  alone told a peer about a door it may not be able to open. `nodeUri` is
  unchanged and stays the first of the list. lnd already fetched all of them;
  cln now builds the list the same way instead of taking `address[0]`.
- `sunsetDate` - `MONEYER_SUNSET_DATE`, an ISO-8601 day, published so a wallet
  can warn its holder while spending is still possible. Deliberately separate
  from `MONEYER_SUNSET`, which stops minting: by the time that flag goes on,
  a holder who was going to be told has already not been told. The value is
  validated at boot, so a typo fails loudly rather than putting a wrong date
  in front of a holder. It also shows on the mint's own landing page.
- `outstandingNotesMsat` - what the mint owes, in msat. A fact about its own
  database, so it survives an unreachable funding source, but it is the same
  disclosure `/stats` makes and answers to the same two switches:
  `MONEYER_STATS=false` or `MONEYER_STATS_RATIO_ONLY=true` leaves it off.

- Graded against `lnurlcash-conformance` 0.7.0. Its one addition is
  `cash-derivation.json`, LUD-25's own seed-recoverable note secrets, which is
  a wallet-side vector - a mint never sees a derivation, only `sha256(k1)`. So
  nothing here changes; the pin moves so the grade names the current suite.

## 0.10.0 - 2026-09-04

Two changes here are breaking for an existing deployment, and both are
deliberate.

**An operator upgrading must set `MONEYER_SIGNING_KEY` before the mint will
start.** LUD-25 makes offline-verifiable note signatures mandatory for a
SERVICE, so issuing unsigned notes is no longer an allowed operating mode and
failing loudly at boot beats doing it quietly. `moneyer admin keys rotate`
bootstraps a persistent key; `--dev` still generates an ephemeral one for a
valueless mint.

**A custom `LightningBackend` must declare `acceptsInvoicePreimage`.** The
bundled cln, lnd and fake backends declare `true` and behave exactly as
before.

**Graded against conformance 0.6.0, and the stale-probe exception is gone.**
The suite now enforces the LUD-25 MUSTs moneyer already implements: every
rotate, split and merge must return a signature, a retried mutation must be
answered as a replay of its original success, and a hash lookup must not
distinguish a burned note id from an unknown one. Moneyer passes all of them
unchanged - the work landed in 0.9.1 and this is the first suite that checks
it.

`test/conformance-compat.ts` carried an allowlist for two probes that
conformance 0.4.0 sent without the then-new mandatory comment, so a correct
refusal looked like a failure. 0.6.0 sends the comment on both, so the
allowlist is deleted and the test asserts no failures at all.

**`lnurlcash-kit` moves to 0.7.0**, which refuses a mint publishing no
`mintPubkey`, raises `UnverifiableNoteError` for a mutation it confirms
without signing, and re-sends a mutation whose answer the transport lost.
Moneyer is on the SERVICE side of all three, so nothing here changes - but
the kit is also what its own tests drive the mint with, and they pass against
the stricter client.

**A caller-supplied invoice preimage is no longer required of a funding
source.** It was, and the README said so: "the capability a LUD-25 mint
cannot exist without". That was true of the draft that keyed a bearer note by
the payment preimage, and stopped being true in 0.9.0, when comment-bound
minting became unconditional. A note is bound to the buyer's commitment,
which the funding source never sees, so a node that mints its own preimages
can back a mint.

`LightningBackend` gains `acceptsInvoicePreimage`, and `createInvoice`'s
`preimageHex` is optional. cln, lnd and fake declare `true` and are unchanged:
knowing the payment hash before the invoice exists lets the mint refuse an
invoice that does not commit to it, which is still the stronger position. A
backend declaring `false` gets the hash off the returned invoice and the same
collision checks after the fact, plus two the pre-chosen path never needed - a
payment hash this mint has already issued or melted, and an invoice the node
had already settled, are both refused rather than quoted.

No phoenixd or NIP-47 backend ships yet; what changed is that one is now
possible. An operator writing one should know that phoenixd invoices are
denominated in whole sats and that `payinvoice` takes no fee limit, so a mint
on it cannot cap the routing cost of a melt the way cln and lnd can.

- Moneyer now refuses to start without `MONEYER_SIGNING_KEY`. LUD-25 makes
  offline-verifiable note signatures mandatory for a SERVICE; silently
  issuing unsigned notes is no longer an allowed operating mode. `--dev`
  still creates an ephemeral key, and `moneyer admin keys rotate` can
  bootstrap a persistent one.
- A hash-only informational lookup now treats a burned note id exactly like
  an unknown one and refuses requests carrying both `k1` and `h`, matching
  LUD-25's non-disclosing `h` lookup. Secret-bearing `k1` lookups retain the
  useful `already spent` answer.

## 0.9.1 - 2026-09-01

**Fix: the LUD-25 informational GET now accepts `h=sha256(k1)`.** A
receipt-aware wallet can verify that a bound mint payment created its note
without disclosing the bearer secret. The hash-only reply deliberately omits
`k1`; lazy settlement works on this path as it does on the secret-bearing
path, and conflicting `k1` and `h` parameters are refused.

## 0.9.0 - 2026-08-31

**LUD-25 comment-bound minting is now unconditional.** Every mint quote must
carry `comment=hex(sha256(secret))`; missing or malformed comments are
rejected before invoice creation. The additive `h` field is accepted only
alongside an identical comment. `MONEYER_REQUIRE_COMMENT` and the
preimage-backed creation fallback have been removed. Existing notes and
pre-upgrade database rows remain redeemable.

## 0.8.1 - 2026-08-30

**Fix: `requireComment` is optional on `MoneyerConfig`.** 0.8.0 added it as a
required field, which is a breaking change for any consumer constructing a
config by hand - their `tsc` fails on a flag they never asked for. Absent now
means off, which is also what LUD-25 still asks for. Caught by notecase's
typecheck; moneyer's own tests could not see it, since nothing here omits the
field.

## 0.8.0 - 2026-08-30

**`MONEYER_REQUIRE_COMMENT` (default off).** Refuses a mint quote that names
no output, rather than falling back to a note keyed by the payment preimage.
Off by default because LUD-25 line 80 still asks for that fallback; on, the
refusal happens before any invoice is issued, so a wallet never pays for a
quote the mint was always going to reject. A quote naming its output by
either spelling (`comment` or `h`) is unaffected.

Worth knowing: `lnurlcash-conformance` now grades the mandate as required, so
moneyer fails that suite in its default configuration and passes with the
flag on. See that repo's `docs/COMMENT-IS-MANDATORY.md`.

## [0.7.0] - 2026-08-26

- **The published node capacity is the announced one.** `nodeCapacity` in
  the discovery document was summed from lnd's `/v1/channels`, which is an
  authenticated view of the node and counts private channels. That figure is
  served to every visitor and goes out in the mint's announcement, so a
  channel the operator chose not to announce was being sized in public
  anyway. It now comes from this node's own entry in the public graph -
  `total_capacity`, the same number any stranger on the network already
  reads, converted from sats. A node with nothing announced reports zero
  rather than omitting the field, because zero is the true answer there;
  only a node that cannot be asked leaves it off. cln never reported
  capacity and is unaffected.

  Operators should expect the number to fall, and to fall to zero on a mint
  running entirely on private channels. It was never the figure it claimed
  to be.

- The web wallet prints a note to a PNG you can send. The plate existed only
  as HTML over the artwork, which is no use in a message; the same portrait
  plate composites onto a canvas and comes back as a file - the share sheet
  where the browser offers one, a download everywhere else. The travelling
  plate carries the bech32 LNURL rather than the claim link, because a note
  that leaves in a message is scanned by whatever the recipient already has,
  and that is usually a Lightning wallet.

- The bundled web wallet names its note on the plain path too, not only when
  a signed receipt is on offer. It previously fell back to an unnamed mint
  and then required `verify` to read the preimage - which, with the rule
  above, a signer-less mint no longer answers. Naming needs no receipt, and
  the page then claims the secret it chose rather than one the mint
  publishes.

- **No LUD-21 `verify` on a mint payment that named no output.** LUD-25
  forbids it, and the reason is concrete: on that path the note's `k1` IS the
  payment preimage, and `verify` publishes the preimage at a URL anyone who
  has seen the invoice can build from its payment hash. The note was only as
  private as the QR it was paid from.

  Both halves are needed. New unnamed invoices get no `verify` field, and
  `/verify/<hash>` refuses them outright - not advertising a URL does not
  stop anyone constructing it. A payer on this path still learns the preimage
  the way any Lightning wallet does, by paying.

  **Invoices quoted before this mint adopted the rule keep their `verify`.**
  A wallet polling one of those did not pay the invoice itself - that is why
  it is polling - so the preimage this mint holds is its only route to a note
  it already owns. Refusing them would not close a hole, it would burn
  somebody's money. The cutover is written to a new `meta` table the first
  time a build carrying this code opens the database, and never moves after;
  persisted rather than taken from process start, or a restart would walk the
  line forward and strand a quote made minutes earlier under the same build.
  Old rows drain and the hole closes for everything new.

- The mint accepts a LUD-12 `comment` carrying `hex(h)` as the name of the
  note being bought, and advertises `commentAllowed: 64` on the payRequest.
  This is how LUD-25 specifies it; `h` was this mint's own earlier spelling
  and both are now honoured, so wallets on either keep working. A wallet
  sending both must agree with itself - minting under one when the other is
  being watched for would lose the note.

  The two are deliberately not validated alike. Per LUD-25, a `comment` that
  is not a bare 32-byte hex hash falls back to keying the note by the payment
  preimage, exactly as no comment does, because a comment is free text in
  LUD-12 and failing on every stray one would break ordinary payers. A
  malformed `h` still fails loudly: that is a wallet that meant to name an
  output and got it wrong.

  This matters beyond conformance. A note minted with no named output has the
  payment preimage as its spend secret, and until this release the mint
  served that preimage on its LUD-21 `verify` URL, which anyone holding the
  invoice can construct. Naming the output is what makes `verify` safe to
  offer, and the entry above now gates it on exactly that.

## [0.6.1] - 2026-08-24

- The bundled web wallet now accepts a bound mint quote anywhere inside
  the mint's advertised fee band, then uses the committed amount for the
  signed receipt and note. A mint that rounds its fee up to a whole sat -
  including moneyer's production default - no longer makes the page
  silently abandon the sealed-signer receipt path for a legacy invoice.
  Browser coverage uses the production `5000 msat + 1000 ppm`, sat-rounded
  policy and proves the staged quote survives through settlement.
- A resumable real-node bound-mint release check persists its bearer secret
  with mode `0600` before requesting a quote, treats payer command output as
  opaque, validates the settlement preimage and signed receipt, then melts
  the whole test note to a fresh amountless refund invoice. Interrupted runs
  resume from the same state file; successful runs scrub the secret and leave
  no test-note liability behind.

## [0.6.0] - 2026-08-24

- **Bound mint settlement receipts.** A pay callback asked to mint at a
  wallet-chosen `h` now commits the quote to `mint: {h, amount}` whenever
  signing and LUD-21 verification are available. Before settlement the
  response is unsigned; after settlement `/verify` repeats the commitment
  and adds the ordinary LUD-25 note `sig`. This lets a sealed signer promote
  a staged output without exporting its secret. No-`h`, unsigned and
  verify-disabled deployments retain their previous response shapes.
- The payRequest publishes `mintPubkey` when note signing is enabled, so a
  receipt-aware wallet can establish the verification key before paying.
- The bundled web client stages a wallet-chosen secret before requesting the
  invoice, validates the quote and settled receipt, and falls back before
  payment to the existing preimage-import-and-rotate flow when the optional
  receipt is unavailable.

- **A standing proof-of-concept disclaimer.** moneyer is an evaluation
  implementation of a draft spec, its funding backends are beta, and a
  note is bearer value with no recovery - so the site now says so at the
  top, before anyone pays, rather than leaving it to a threat model
  nobody opens. A prominent banner on the home page and the mint flow,
  and on the fallback landing page: "Proof of concept · for developers …
  assume you can lose anything you put in", with a link to the operator's
  terms when `tosUrl` is set. Always on, because it is true of every
  moneyer deployment as the spec stands. The per-step `warn` notes and
  the operator MOTD are unchanged and sit alongside it.
- **The fee says its own units.** `Mint fees: 5000,1000` is the shape
  LUD-25 wallets parse - lnurlcash-kit matches it anchored and
  digits-only, so it cannot carry units - and testers were reading both
  numbers as satoshis. On a 10k sat mint that reads as a 5000 sat fee,
  which is alarming and false. The prose beside it now spells the pair
  out: `fee 5 sat + 0.1% (5000 msat + 1000 ppm), rounded up to the sat`.
  The wire format is untouched.
- The fee prose moves to `src/fee-words.ts`, the way `privacy.ts` already
  holds the privacy statement, so the payRequest metadata and the
  landing page cannot drift apart on it. The landing page had grown its
  own second version reading `5000 msat flat + 0.1%`; it now uses the
  shared one. `describeFee` is still exported from `server.ts`.
- **Operator guidance on the custodial position.** `DEPLOY.md` gains a
  "Before you run this" section: the regulatory perimeter follows the
  operator rather than the code, how to configure an evaluation mint so
  it reads as one, why **not** to zero the fee to make that point (a
  fee-free mint pays the melt routing floor out of its own balance and is
  griefable by mint-and-melt cycling - see `THREAT-MODEL.md`), and the
  no-fiat invariant. moneyer is millisatoshis throughout, and that is
  load-bearing rather than incidental.
- `TERMS-TEMPLATE.md`, a starting point for `MONEYER_TOS_URL`. It defers
  to the mint's own "what the mint knows" statement rather than restating
  it, for the same no-drift reason.
- **The regulatory guidance grows its missing teeth.** `DEPLOY.md`'s
  "Before you run this" covered the payments perimeter and stopped there;
  it now walks the UK regimes that actually bear on a custodial mint:
  FCA registration under the Money Laundering Regulations 2017 (custody
  is the live limb, and the travel rule the structural one - an anonymous
  bearer instrument cannot carry originator and beneficiary information),
  the financial promotion rules that gate marketing for an unregistered
  operator (`MONEYER_ANNOUNCE` and the site copy both), sanctions, which
  bind regardless of classification, and the cryptoasset custody regime
  the 2025 draft legislation is bringing. `TERMS-TEMPLATE.md` gains the
  liability floor consumer law insists on, a sanctions prohibited-use
  clause, and a privacy notice in outline.

## [0.5.0] - 2026-08-23

- **Both doors, named.** With `MONEYER_ONION_URL` and
  `MONEYER_PUBLIC_ORIGIN` both set, `/w` and the mint address now carry
  `mirrors`: this mint's other origin. Both serve the same notes - a note
  is keyed by `sha256(k1)` and not by host - but a note travels as a URL,
  and a URL names one host, so an onion note handed to somebody without
  Tor is unspendable to them. Naming the other door is what lets a wallet
  offer the holder a way across.
- Absent rather than empty when there is only one door, because a wallet
  reading `[]` would think it had been told something. The hourly Nostr
  announcement carries it too.
- Documented, because it is a real limit rather than a missing feature: a
  wallet must **not** fail over to a mirror on its own. Every request that
  identifies a note carries the k1, and nothing in LUD-25 lets a host
  prove it is the same mint before receiving that secret - a hostile
  discovery document can name any host and claim any `mintPubkey`, since
  claiming is not proving. Closing it needs a signed challenge the spec
  does not have.

## [0.4.0] - 2026-08-23

- **Reaching the mint over Tor.** `MONEYER_ONION_URL` names this mint's
  hidden service, and a request arriving on that host gets every URL built
  from it: the callback, the `withdrawLink`, the `payLink`, the lightning
  address in the metadata. Without it a Tor visitor was answered with the
  clearnet origin, so their wallet was told to leave Tor to finish the job
  - the callback fetch going out over clearnet, from their address, naming
  the mint they bank with. That is worse than not working, because it looks
  like it worked.
- The Host header **chooses** between origins here and never builds one.
  `MONEYER_PUBLIC_ORIGIN` exists because that header is attacker
  controlled, and the property is unchanged: the worst a forged Host can do
  is get back the onion URL instead of the clearnet one, and the operator
  configured both.

## [0.3.3] - 2026-08-22

- **Refusals are logged, so an operator can see why a wallet is failing.**
  A holder reported "notes already spent" on every melt and the journal for
  that whole day carried startup banners and one invoice sweep - nothing to
  compare the report against. Refusals now log the method, the path and the
  reason. Never the query string, because a note URL carries the k1 and log
  files travel; and never the informational GET, which a single restore
  walks twenty-odd unknown indexes of by design.

## [0.3.2] - 2026-08-22

- **A note with a melt in flight is no longer advertised as withdrawable.**
  The mutating callback already refused a pending note; the informational
  GET did not, so the check LUD-25 points a careful holder at was the one
  that lied. That is the exact gap a sell-during-melt needs: start a melt,
  show the buyer a healthy GET, take payment out of band, let the melt
  settle. `fetchNoteInfo` on a pending note now fails the same way the
  callback does, and lnurlcash-kit classifies it as `PendingNoteError`, so
  a wallet parks the note rather than writing it off as unknown. Found by
  re-reading LUD-25 against dni's lnurl-mint, which has had this guard.
- A flake in the melt suite: `leaves an unconfirmable outcome pending`
  slept a fixed 100 ms, which was waiting for an in-flight melt to finish
  exhausting its confirmations rather than for any state, and reconcile
  deliberately skips a melt this process still has in flight. It now
  retries reconcile until it can act.

## [0.3.1] - 2026-08-22

- **Rounding the fee to a whole sat now really is the default.** 0.3.0
  documented `roundFeeToSat` as on unless turned off, and made it so for a
  mint started from the CLI, where the environment reader fills the
  default in. A mint built by calling `createMoneyer` with a config object
  passes the field through as absent, and the server read absent as off -
  so an embedder got a mint that kept fractions of a sat while the same
  mint from the binary rounded them away. Absent now means on in both,
  and only an explicit `false` opts out.

  It hid because every test that cared about rounding set the flag
  explicitly, so nothing exercised the default through the library at all.
  Found from the other side: notecase's cross-implementation suite began
  asserting what a wallet is actually credited, and the mint it builds in
  process disagreed with the mint on the wire.

## [0.3.0] - 2026-08-22

- **The mint fee is now ceilinged to a whole sat by default.**
  `MONEYER_ROUND_FEE_TO_SAT` defaults to `true`, matching dni's
  lnurl-mint, the reference. **An operator upgrading into this withholds
  slightly more per mint than before** - up to one sat, whatever the ppm
  cut worked out to - so it is called out here rather than changed
  quietly. `MONEYER_ROUND_FEE_TO_SAT=false` restores the old behaviour.

  Why: a mint that deals in fractions of a sat issues notes nothing
  downstream can spend. An msat-exact fee makes notes like 94.9 sat, and
  most Lightning wallets can only invoice whole sats, so such a note
  cannot be withdrawn by them at all. The mint already covered that by
  advertising `minWithdrawable` as the whole-sat floor and keeping the
  remainder as dust; rounding at mint time means it never arises. Every
  note this mint issues for a whole-sat payment is now worth a whole
  number of sats, on both the pay callback and the zap path, which share
  one fee function.

  LUD-25 says nothing about rounding and `lnurlcash-kit`'s `mintFeeBand`
  accepts either, so this is a posture change and not a compliance one.
  The conformance grader passed both before and passes this now.

## [0.2.1] - 2026-08-22

- `moneyer --dev` settles its invoices a moment after issuing them rather
  than at the instant of issuance. Settling immediately made the mint
  report an invoice nobody had paid as already settled, which on the wire
  is indistinguishable from a mint handing out a note before it has been
  paid for - the conformance grader failed it on exactly that, and was
  right to. A dev mint should behave like a fast payer, not one that pays
  before being asked. `autoSettleAfterMs` sets the delay; it defaults to
  1.5 seconds, which nobody developing against a local mint notices.
  A freshly started `--dev` mint now grades 24 passed, 0 failed.

## [0.2.0] - 2026-08-22

While LUD-25 is a draft, a `0.x` minor bump may be breaking; this one is
additive on the wire apart from the node-capacity rename below.

- The test suite has a 30 second timeout rather than vitest's 5 second
  default. Nearly every test here starts an HTTP server, opens a database
  and does real curve and KDF work; 5 seconds is a unit test's budget, and
  on a loaded machine the slower cases crossed it while passing perfectly
  well. A gate that fails at random teaches people to bypass it.
- **`moneyer --dev` is a mint a wallet can actually use.** The fake
  funding source settled nothing on its own: settlement was reachable only
  through an in-process handle a test holds, so a wallet pointed at a
  standalone `MONEYER_BACKEND=fake` mint asked for an invoice, nothing ever
  paid it, no note was ever minted, and every flow needing a note - split,
  merge, melt, send - dead-ended behind an empty wallet while the mint
  looked healthy throughout. `--dev` now treats every invoice it issues as
  paid the moment it is issued, so minting, splitting and melting all work
  locally against a wallet. It can only be set on the fake backend, which
  moves no money, and the startup banner says plainly that the notes are
  worth nothing. `MONEYER_FAKE_AUTOSETTLE=true` sets it explicitly for a
  compose file that cannot pass a flag.
- The mint can announce itself. With `MONEYER_ANNOUNCE=true` and the Nostr
  identity zap-to-note already uses, it publishes its own discovery
  document hourly as a parameterised replaceable event (kind 30078, `d`
  tag `lnurlcash-mint`), alongside the liabilities snapshot. Until now a
  wallet could only learn of a mint by being told its address; this is the
  half that has to exist before finding one means anything. The content is
  the document exactly as the discovery endpoint serves it, so there is one
  description of a mint and not two, plus a `sig` over the canonicalised
  body made with the note signing key, so a holder can check the
  announcement against the same key their notes verify against.
  `verifyAnnouncement` is exported for that. Off unless the operator turns
  it on: a mint that does not want to be listed says nothing. No new event
  kind, and no recommendations or reviews; both are protocol decisions that
  belong with the NIPs.
- A note melts to an invoice that states no amount. Such an invoice used
  to be refused outright, which is a papercut for anyone paying one: for a
  bearer note the amount was never in question, since the note's value is
  the amount. The mint sends the whole-sat floor of the note's value, the
  same figure it already accepts from a wallet that fills the amount in
  itself, and keeps the sub-sat remainder as the same dust. A note worth
  less than a single satoshi has nothing left once the floor applies and
  is refused with `insufficient value`; it can still be melted by a wallet
  that invoices its exact value. Everything else about the melt path is
  untouched, including the pending and restore discipline.
- A wallet can name the note it is buying. It chooses the note's spend
  secret itself, keeps it, and sends `h`, the sha256 of that secret, on
  the pay callback; the mint credits the note at `h` when the invoice
  settles. The invoice's payment preimage then buys nothing and is only a
  payment proof, which is what it always should have been: a preimage is
  known to the funding source, to every node that forwarded the payment,
  and to anyone who polls LUD-21 `verify` with the payment hash written
  inside the invoice. Naming the note leaves the buyer as the only party
  who ever held the secret, and replaces "claim and rotate faster than
  anybody else" with nothing to race for. A malformed `h` is refused
  before an invoice is issued, so a wallet never pays for a quote the
  mint would reject; an `h` that already names a note or an invoice is
  refused with `Invalid or already spent k1.`, the same oracle-free
  sentence a colliding output gets on the withdraw callback. The reply
  carries `mintToHash: true` when the binding was made, and the payRequest
  and the discovery document advertise `mintToHash: true` so a wallet
  knows before it asks. Claiming needs no `verify` poll: the wallet asks
  `/w?k1=<its own secret>` directly. Entirely optional and additive: a
  wallet that sends no `h` gets exactly today's behaviour, and no existing
  wallet or service breaks. The draft itself does need one additive
  amendment, because it says a `SERVICE` MUST accept `k1=P` and a bound
  mint deliberately does not; that is proposed separately. Wallets are urged to persist the secret before
  requesting the invoice, which is the one thing that could make this
  worse than what it replaces.
- A live note's informational GET now carries `payLink`, pointing at this
  mint's payRequest, which is the counterpart of the `withdrawLink` a
  payRequest already advertises. It is the route home for a holder who has
  nothing but a note: from it a wallet reaches the discovery document, and
  so the mint's terms and its retired signing keys. Without it a wallet
  that only ever received notes cannot tell an announced key rotation from
  a substituted key. Optional and additive; unknown and spent notes still
  say nothing about the mint beyond the refusal.
- Both database connections now wait up to five seconds for a lock instead
  of giving up at once. `node:sqlite` opens with no busy timeout, so a
  second writer met `database is locked` the moment the first one held it.
  The operator CLI is that second writer while the mint is running, and the
  times you reach for `moneyer admin reconcile` are the busy ones. Nothing
  was ever at risk of corruption; the command simply failed when it was
  least convenient.
- The discovery endpoint carries the human layer: `name`, `description`,
  `contact` (`nostr` as an npub, `email`, `url`), `tosUrl`, `motd`,
  `fees`, `version` and `previousPubkeys`. Every one is optional and an
  unset one is absent rather than empty. New environment variables:
  `MONEYER_NAME`, `MONEYER_CONTACT_NOSTR`, `MONEYER_CONTACT_EMAIL`,
  `MONEYER_CONTACT_URL`, `MONEYER_TOS_URL`, `MONEYER_MOTD`.
- **Wire-name change**: node capacity now goes out as `nodeCapacity`, the
  name the reference mint, the conformance mock and `lnurlcash-kit` all
  use. `nodeCapacityMsat`, which was moneyer's alone, is emitted alongside
  it for this one release and then removed. Both are milli-satoshis.
- The mint's own site and the fallback landing page show the message of
  the day, the operator's contact and the terms link, and read capacity
  under either name.
- `GET /stats` states what the mint owes and what its funding node holds:
  outstanding liabilities and note count, melts in flight and the age of
  the oldest, the node's local balance, and the coverage ratio between
  the two to four decimal places. Cached 30 seconds, never per-note,
  public by design. `MONEYER_STATS=false` switches it off and
  `MONEYER_STATS_RATIO_ONLY=true` publishes the ratio alone. Both the
  mint's site and the fallback landing page carry a coverage row.
- `MONEYER_STATS_PUBLISH=true` publishes an hourly signed snapshot of
  those figures to Nostr (kind 30078, `d` tag `lnurlcash-liabilities`),
  signed with the note signing key so anyone can check the history
  against the mint's advertised pubkey. `scripts/verify-stats.mjs` does
  exactly that, and `verifyStatsSnapshot` is exported for wallets.
- The lnd and cln backends report the node's local channel balance;
  the fake one reports a configurable balance, one bitcoin by default.
- **Self-service lightning addresses.** With `MONEYER_NAME_PRICE_MSAT`
  set, anyone with an npub can claim `name@<host>` by posting to
  `/names` with a NIP-98 Authorization and a note of this mint. The key
  that signs the request owns the name; no other identity is accepted.
  The note is burned and the name recorded in one transaction, so
  nothing is ever paid for a name somebody else got first. Unset means
  registration is closed; `0` means free, three names per pubkey.
  Registered and operator-configured names live in one table and are
  served by one lookup, and `GET /.well-known/nostr.json?name=` resolves
  them over NIP-05 as well, one name at a time. Discovery advertises
  `namePriceMsat` while registration is open.
- The kind 2525 rumor for a zap-funded note carries the zap request in a
  `description` tag - the same content the kind 9735 receipt carries - so
  a wallet can show who zapped and what they wrote without fetching the
  receipt. Readers take tags by name, so an older one does not notice.
- `MONEYER_ZAP_NAMES` is now optional: a mint that opens registration can
  start with no names of its own. `MONEYER_NOSTR_KEY` and
  `MONEYER_NOSTR_RELAYS` still go together.
- `moneyer admin names` gains `add <name> <npub>` and `rm <name>`, and
  `list` shows configured names the running mint has not loaded yet.
- **A retried rotate, split or merge is answered instead of refused.**
  These are GETs, and transports retry GETs on their own: the retry
  arrives byte-identical after the inputs are burned, and the old answer
  - `Invalid or already spent k1.` - told the wallet to drop the only
  copy of a secret the mint really had minted a note against. The mint
  now records which request minted which outputs, and replays the same
  reply: same signatures, nothing burned, nothing minted, no balance
  moved. A request counts as the same request when it names the same
  input notes and asks for the same `h`, `h2` and `amount`; input order
  does not matter. Anything else naming a burned note is still refused
  with the same reason string, so no oracle appears, and the melt path is
  untouched. moneyer's own behaviour: the draft says nothing about
  retries yet.
- `moneyer admin <command>`: the operator surface. `status`, `notes`,
  `note`, `melts`, `reconcile`, `sweep`, `snapshot`, `names list`,
  `keys rotate` and `verify-note`, all reading the same `MONEYER_*`
  environment the mint does, and all opening the database read-only
  unless the command mutates. `snapshot` uses `VACUUM INTO`, so it needs
  no sqlite3 binary and is safe against a live mint; `keys rotate`
  generates a key and prints the two environment lines without touching
  anything.
- `MONEYER_METRICS=true` serves `GET /metrics` in the OpenMetrics text
  format. Off by default and never authenticated by the app: restrict the
  path at the reverse proxy. The README's Operating section names the
  three alerts worth having.
- A "What the mint knows" section in the README, on the mint's own site
  and on the fallback landing page, in the same words: what a LUD-25 mint
  can see, what it cannot, why the wallet-side mitigations are weak, and
  why the design was chosen anyway. Blindness is the one ecash property
  this cannot offer, and a reader should not have to infer that.
- `MONEYER_PREVIOUS_SIGNING_PUBKEYS` lists the compressed pubkeys this
  mint signed notes under before, published as `previousPubkeys` on
  discovery. Rotating the signing key no longer invalidates every
  outstanding note's signature or trips a pinned wallet's mismatch
  check. Pubkeys only, validated as points on the curve at startup: the
  old private keys are not needed to verify and should not stay on the
  server. The runbook is in the README.

## [0.1.2] - 2026-08-21

- `MONEYER_ROUND_FEE_TO_SAT` ceilings the mint fee to a whole sat, as
  dni's lnurl-mint does on purpose so the mint is "never short a sat".
  LUD-25 says nothing about rounding and `lnurlcash-kit`'s `mintFeeBand`
  accepts both readings, so this is a posture choice rather than a
  compliance one. **Off by default**: turning it on raises what the mint
  withholds, which is not a change to make on a redeploy.
- The mint path called `applyMintFee` directly rather than the fee helper,
  so it would have ignored that setting entirely - advertising one fee and
  withholding another. Every fee site now goes through one
  `netAfterMintFee`.
- `roundFeeToSat` is optional on `MoneyerConfig`: that type is public API,
  and an embedder constructing a config should not have to name a field it
  does not care about.

## [0.1.1] - 2026-08-21

- `withdrawLink` is now the plain URL (`https://host/w`), the form
  lnurl-mint emits and the LUD-25 diagram shows, instead of
  `lnurlw://host/w`. Both are legal readings of the draft; the reference
  stack's is the intended one, and a wallet that only fetches the field
  without LUD-17 translation now works. Raised on the spec as
  lnurl/luds#301.

## [0.1.0] - 2026-08-20

Initial implementation.

- The six LUD-25 endpoints: payRequest, mint address discovery, pay
  callback, LUD-21 verify (mint and melt sides), informational GET, and
  the mutating callback (melt, rotate, split, merge).
- Funding sources: cln (clnrest) and lnd (REST), both with
  caller-supplied invoice preimages; a fake backend for development and
  tests, refused outside `--dev`.
- SQLite store keyed by note id (sha256 of the secret) - secrets are never
  persisted. Synchronous atomic mutations.
- In-process note signing with a dedicated mint key, agreeing byte for
  byte with lnurlcash-kit's verifier.
- The melt discipline: respond-then-pay, confirm-before-restore,
  pending-not-guessed, reconciliation at startup and on demand.
- Passes the lnurlcash-conformance grader, read-only and spending runs;
  the grader executes inside the test suite.
- The LUD-25 fee algebra on mutations: base_fee_msat deducted from every
  split's change (never the requested amount), (n-1) base fees refunded
  into a merge of n notes, 'insufficient value' when change cannot cover
  the fee or would land at zero.
- The mint's own website at GET /: mint a note in the browser (invoice
  QR, LUD-21 countdown polling, claim-and-immediately-rotate so the
  verify-exposed preimage dies before the note is shown, offline
  signature verification in front of the user, scratch-off silver over the QR), check
  a note (live/spent/unknown/pending in plain words), the terms and the
  funding node. vite + anime.js + lnurlcash-kit, served from memory by
  the mint process; falls back to a self-contained zero-script landing
  page when no web build exists. `MONEYER_WALLET_URL` links minted notes
  into a companion wallet's claim route.
- Node statistics (capacity, channels, peers) on the discovery endpoint,
  best-effort from the funding source.
- Shared funding sources are a supported deployment: the melt path
  pre-checks the node's payment history and surfaces the node's
  "payment already exists" refusal as a distinct, note-restoring
  outcome, closing the cross-mint melt replay a shared node otherwise
  allows.
