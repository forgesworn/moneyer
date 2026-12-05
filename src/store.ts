import {DatabaseSync} from 'node:sqlite'
import {randomBytes} from 'node:crypto'
import {sha256} from '@noble/hashes/sha2.js'
import {bytesToHex, utf8ToBytes} from '@noble/hashes/utils.js'
import {minimumMeltMsat} from './melt.ts'
import {bearerNoteId} from './spend.ts'
import {shareOnFile} from './shares.ts'

// The store holds note ids and never a secret. Per LUD-25 a note is its
// taproot output key Q, and is stored under hex(Q): the cp1 a wallet named,
// or the Q of the bearer note whose h it named.
//
// Rows written before notes were keyed by Q are still here under their old
// ids: a bearer note under h = sha256(k1), a key note under its key (which
// is already its Q). Nothing on file tells those two apart - both are 32
// bytes of hex - so they are not renamed. Instead `legacy_ids` maps the Q
// every old id WOULD have as a bearer note back to that id, once, at the
// upgrade. A key note's entry there names a note nobody can ever open, so
// it costs nothing; a bearer note's entry is how it is found by Q.
//
// Everything here is synchronous on purpose: a mutation's validate-and-
// transition happens in one SQLite transaction with no await inside it, so
// two concurrent callbacks racing for the same note cannot both win.

export type NoteState = 'outstanding' | 'pending' | 'burned'
// `id` is the row's key: hex(Q), or an old id (see legacy_ids). `createdAt`
// is when this mint credited the note, in ms - a rotate, split or merge
// credits a fresh row - so it is where a relative timelock starts.
export type NoteRow = {id: string; amountMsat: number; state: NoteState; createdAt: number}
export type MintInvoiceRow = {
  paymentHash: string
  pr: string
  grossMsat: number
  netMsat: number
  settled: boolean
  // The note id this invoice will credit on settlement: hex(Q) of what the
  // payer's wallet named. Null means the old behaviour: the note is
  // credited at the invoice's own payment hash, so the payment preimage is
  // the spend secret.
  outputId: string | null
  // What the wallet actually named, as it named it: a bearer note's h, or
  // hex(Q) for a cp1. The receipt echoes this, since that is what the
  // wallet compares against. Null on rows from before notes were keyed by
  // Q, whose outputId is itself what was named.
  outputNamed: string | null
  createdAt: number
}
export type MeltRow = {
  paymentHash: string
  noteId: string
  pr: string
  amountMsat: number
  outcome: 'paid' | 'restored' | null
}
// A zap-to-note invoice (zap.ts). Unlike a mint invoice its payment hash
// is NOT a note id: the payer learns the preimage on settlement, so the
// note minted for the recipient gets a secret of its own. `noteId` is that
// note's id once minted. The wrap and receipt are kept only
// until published: the wrap is ciphertext only the recipient can open,
// and the receipt is public by design.
export type ZapInvoiceRow = {
  paymentHash: string
  name: string
  recipient: string
  pr: string
  grossMsat: number
  netMsat: number
  zapRequest: string | null
  settled: boolean
  noteId: string | null
  wrapJson: string | null
  receiptJson: string | null
  settledAt: number | null
  // The share the name held when the invoice was made, so a payment that
  // settles after the name moved or was unregistered still lands on the
  // share it was paid to. Null for a name without one, and for invoices
  // made before this was recorded.
  cx1: string | null
}

// What identifies one mutation request, so a retry of it can be answered
// with the same reply instead of "already spent". Everything the WALLET
// chose goes in: the notes it named (by id, never by secret - the store
// holds no secrets), the output ids it asked for, and the split amount.
// Anything else naming a burned input is a different request and is still
// refused, so no oracle appears. Input order is not part of it: a
// reordered retry is the same operation.
export const swapFingerprint = (args: {
  inputIds: string[]
  h: string
  h2?: string | undefined
  amountMsat?: number | undefined
}): string =>
  bytesToHex(
    sha256(
      utf8ToBytes(
        [[...args.inputIds].sort().join(','), args.h, args.h2 ?? '', args.amountMsat === undefined ? '' : String(args.amountMsat)].join(
          '|'
        )
      )
    )
  )

export const noteSwapFingerprint = (inputs: string[], outputs: string[], amounts: number[]): string =>
  bytesToHex(sha256(utf8ToBytes(JSON.stringify(['swap', [...inputs].sort(), outputs, amounts]))))

// What the mint owes, as /stats and the operator CLI report it.
export type Liabilities = {
  outstandingMsat: number
  outstandingNotes: number
  pendingMsat: number
  pendingMelts: number
  oldestPendingMeltAgeSecs: number
}

// A lightning address this mint pays out as a note. `source` is how it
// got here: 'env' for one the operator set, 'self' for one somebody
// registered and paid for.
// How long a connection waits for a lock before giving up. Long enough
// for a swap to commit, short enough that a wedged process is obvious.
const BUSY_TIMEOUT_MS = 5_000

export type ZapNameRow = {
  name: string
  // The Nostr key that owns the name (NIP-98), or null for a LUD-26
  // address registered by its share alone, which no Nostr key owns. Stored
  // as '' in that case, so the column keeps its NOT NULL.
  pubkey: string | null
  createdAt: number
  paidMsat: number
  source: 'env' | 'self'
  // LUD-26 auto-mint: the holder's watch-only branch. With one, a payment is
  // minted to the holder's next key rather than to a secret this mint draws.
  cx1: string | null
  nextIndex: number
}

export type NoteListRow = NoteRow & {createdAt: number; updatedAt: number}
export type MeltListRow = MeltRow & {createdAt: number; resolvedAt: number | null}
export type StoreTotals = {
  mints: number
  unsettledMintInvoices: number
  zaps: number
  melts: {paid: number; restored: number; pending: number}
}

// A note named by the request is reserved by an in-flight melt. The wire
// reply for this is the exact reason string "pending".
export class NotePendingError extends Error {}
// A note named by the request is burned or was never minted. The callback
// cannot say which without leaking, so the wire reply is the atomic
// "Invalid or already spent k1."
export class NoteUnavailableError extends Error {}
// A requested output id already names a note or a mint invoice. Refused
// before anything burns: minting "over" an existing id would let whoever
// can learn that id's preimage take the output.
export class OutputCollisionError extends Error {}
// An earlier melt into this invoice paid it, or has not yet resolved. Only
// one the funding source confirmed never paid may be melted into again.
export class InvoiceUsedError extends Error {}
// LUD-26's two registration refusals, with the reasons it fixes.
export class NameTakenError extends Error {
  constructor() {
    super('already registered')
  }
}
export class KeyUsedError extends Error {
  constructor() {
    super('cx1 already used')
  }
}
// An address fee invoice that is no longer payable: settled, expired, or
// never this mint's.
export class HoldUnavailableError extends Error {}

// How long a hold outlives its invoice. An invoice cannot be paid once it
// expires, but a payment made in its last seconds is only seen at the next
// settlement poll; until then nobody else may take the name, or the payer
// would lose the fee to them.
export const HOLD_GRACE_MS = 10 * 60_000

// A LUD-26 registration held for its address fee: the name is taken for
// everyone else until the invoice settles or expires.
export type AddressHoldRow = {
  paymentHash: string
  pr: string
  name: string
  cx1: string
  feeMsat: number
  expiresAt: number
  settled: boolean
}

export class NoteStore {
  private db: DatabaseSync
  readonly readOnly: boolean

  // `readOnly` is for the operator CLI: a command that only reads should
  // not be able to write, and should not create a database file at a
  // mistyped path either. It skips the schema statements for the same
  // reason - there is nothing to migrate when nothing can be written.
  constructor(path: string, options: {readOnly?: boolean} = {}) {
    this.readOnly = options.readOnly === true
    if (this.readOnly) {
      this.db = new DatabaseSync(path, {readOnly: true})
      // A reader still meets a locked shared-memory index for a moment
      // during WAL recovery, so it waits too rather than throwing.
      this.db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`)
      return
    }
    this.db = new DatabaseSync(path)
    this.db.exec('PRAGMA journal_mode = WAL')
    // node:sqlite opens with no busy timeout at all, so a second writer
    // gets `database is locked` the instant it meets the first one. The
    // operator CLI is that second writer while the mint is running, and
    // the moments you reach for it are the busy ones. Wait, do not throw.
    this.db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`)
    this.db.exec('PRAGMA foreign_keys = ON')
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS notes (
        id TEXT PRIMARY KEY,
        amount_msat INTEGER NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('outstanding','pending','burned')),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mint_invoices (
        payment_hash TEXT PRIMARY KEY,
        pr TEXT NOT NULL,
        gross_msat INTEGER NOT NULL,
        net_msat INTEGER NOT NULL,
        settled INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        output_id TEXT
      );
      CREATE TABLE IF NOT EXISTS zap_invoices (
        payment_hash TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        recipient TEXT NOT NULL,
        pr TEXT NOT NULL,
        gross_msat INTEGER NOT NULL,
        net_msat INTEGER NOT NULL,
        zap_request TEXT,
        settled INTEGER NOT NULL DEFAULT 0,
        note_id TEXT,
        wrap_json TEXT,
        receipt_json TEXT,
        created_at INTEGER NOT NULL,
        settled_at INTEGER,
        published_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS zap_names (
        name TEXT PRIMARY KEY,
        pubkey TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        paid_msat INTEGER NOT NULL DEFAULT 0,
        source TEXT NOT NULL CHECK (source IN ('env','self'))
      );
      CREATE TABLE IF NOT EXISTS swaps (
        fingerprint TEXT PRIMARY KEY,
        outputs TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS verification_tokens (
        payment_hash TEXT PRIMARY KEY,
        token TEXT NOT NULL UNIQUE
      );
      CREATE TABLE IF NOT EXISTS melts (
        payment_hash TEXT PRIMARY KEY,
        note_id TEXT NOT NULL,
        pr TEXT NOT NULL,
        amount_msat INTEGER NOT NULL,
        outcome TEXT CHECK (outcome IN ('paid','restored')),
        created_at INTEGER NOT NULL,
        resolved_at INTEGER
      );
    `)
    // `CREATE TABLE IF NOT EXISTS` leaves a database an earlier version
    // made exactly as it found it, so a column added later is added here.
    const invoiceColumns = (this.db.prepare('PRAGMA table_info(mint_invoices)').all() as Array<{name: string}>).map(
      column => column.name
    )
    if (!invoiceColumns.includes('output_id')) {
      this.db.exec('ALTER TABLE mint_invoices ADD COLUMN output_id TEXT')
    }
    // Two invoices may not name the same note. SQLite counts NULLs as
    // distinct, so every unbound invoice still fits.
    this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS mint_invoices_output_id ON mint_invoices (output_id)')
    const nameColumns = (this.db.prepare('PRAGMA table_info(zap_names)').all() as Array<{name: string}>).map(
      column => column.name
    )
    if (!nameColumns.includes('cx1')) this.db.exec('ALTER TABLE zap_names ADD COLUMN cx1 TEXT')
    const zapInvoiceColumns = (this.db.prepare('PRAGMA table_info(zap_invoices)').all() as Array<{name: string}>).map(
      column => column.name
    )
    if (!zapInvoiceColumns.includes('cx1')) this.db.exec('ALTER TABLE zap_invoices ADD COLUMN cx1 TEXT')
    if (!nameColumns.includes('next_index')) {
      this.db.exec('ALTER TABLE zap_names ADD COLUMN next_index INTEGER NOT NULL DEFAULT 0')
    }
    if (!invoiceColumns.includes('output_named')) {
      this.db.exec('ALTER TABLE mint_invoices ADD COLUMN output_named TEXT')
    }
    // The Q of the bearer note the invoice's payment preimage would open.
    // That preimage reaches the funding source, every hop, and /verify, so
    // no note may ever be credited there. See outputIdInUse.
    if (!invoiceColumns.includes('payment_q')) {
      this.db.exec('ALTER TABLE mint_invoices ADD COLUMN payment_q TEXT')
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS mint_invoices_payment_q ON mint_invoices (payment_q)')

    this.db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);')
    // The moment this mint stopped publishing preimages for notes nobody
    // named. Written once, the first time a build carrying this code opens
    // the database, and never moved after.
    //
    // It has to be persisted rather than taken from process start, or a
    // restart would walk the line forward and strand a quote made minutes
    // earlier under the same build. Invoices older than it keep their
    // verify: a wallet polling one of those did not pay the invoice itself
    // - that is why it is polling - so the preimage this mint holds is its
    // only route to a note it already owns. Refusing those retroactively
    // would not close a hole, it would burn somebody's money. They drain.
    this.db
      .prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('unnamed_verify_cutover', ?)")
      .run(String(Date.now()))
    this.indexLegacyIds()
    // Lightning Address payments now land on their own purpose of a name's
    // branch, a counter that starts at 0. The indices on file counted the
    // old single ladder, so restart them once rather than open a gap a
    // wallet's scan could stop short of.
    this.tx(() => {
      const moved = this.db
        .prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('address_purpose_counter', ?)")
        .run(String(Date.now()))
      if (moved.changes > 0) this.db.exec('UPDATE zap_names SET next_index = 0')
    })
    // LUD-26: every share key this mint ever accepted, by x(P), so none is
    // registered twice and a captured proof never applies again. Kept when
    // a name is unregistered or moved. Backfilled from the cx1s on file,
    // whichever form, every start (it is idempotent).
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS accepted_keys (
        x_only TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS address_holds (
        payment_hash TEXT PRIMARY KEY,
        pr TEXT NOT NULL,
        name TEXT NOT NULL,
        cx1 TEXT NOT NULL,
        fee_msat INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        settled INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS address_holds_name ON address_holds (name);
      CREATE TABLE IF NOT EXISTS address_fee_preimages (
        payment_hash TEXT PRIMARY KEY REFERENCES address_holds(payment_hash) ON DELETE CASCADE,
        preimage TEXT NOT NULL
      );
    `)
    this.tx(() => {
      const insert = this.db.prepare('INSERT OR IGNORE INTO accepted_keys (x_only, created_at) VALUES (?, ?)')
      for (const row of this.db.prepare('SELECT cx1 FROM zap_names WHERE cx1 IS NOT NULL').all() as Array<{cx1: string}>) {
        const share = shareOnFile(row.cx1)
        if (share) insert.run(bytesToHex(share.xOnly), Date.now())
      }
    })
  }

  // Once per database: the Q each id written before notes were keyed by Q
  // would have as a bearer note (see the top of this file). Every note row,
  // every note an invoice was told to credit, and every payment hash that
  // is itself a note's id. Rows written after this run are keyed by Q
  // already, apart from notes still to land from invoices indexed here.
  private indexLegacyIds(): void {
    this.db.exec('CREATE TABLE IF NOT EXISTS legacy_ids (q TEXT PRIMARY KEY, id TEXT NOT NULL)')
    const done = this.db.prepare("SELECT 1 FROM meta WHERE key = 'legacy_ids_indexed'").get()
    if (done) return
    this.tx(() => {
      const ids = this.db
        .prepare(
          `SELECT id FROM notes
           UNION SELECT output_id FROM mint_invoices WHERE output_id IS NOT NULL
           UNION SELECT payment_hash FROM mint_invoices WHERE output_id IS NULL`
        )
        .all() as Array<{id: string}>
      const insert = this.db.prepare('INSERT OR IGNORE INTO legacy_ids (q, id) VALUES (?, ?)')
      for (const {id} of ids) {
        if (/^[0-9a-f]{64}$/.test(id)) insert.run(bearerNoteId(id), id)
      }
      const unmapped = this.db.prepare('SELECT payment_hash FROM mint_invoices WHERE payment_q IS NULL').all() as Array<{
        payment_hash: string
      }>
      const setQ = this.db.prepare('UPDATE mint_invoices SET payment_q = ? WHERE payment_hash = ?')
      for (const {payment_hash} of unmapped) setQ.run(bearerNoteId(payment_hash), payment_hash)
      this.db.prepare("INSERT INTO meta (key, value) VALUES ('legacy_ids_indexed', ?)").run(String(Date.now()))
    })
  }

  // The old id a note named by `q` is stored under, if it predates Q ids.
  // A read-only store opened on a database no upgraded mint has touched
  // has no index yet, and so no old ids to find.
  legacyIdOf(q: string): string | null {
    try {
      const row = this.db.prepare('SELECT id FROM legacy_ids WHERE q = ?').get(q) as {id: string} | undefined
      return row?.id ?? null
    } catch {
      return null
    }
  }

  // The note whose output key is `q`, wherever it is stored.
  noteByQ(q: string): NoteRow | null {
    const note = this.noteById(q)
    if (note) return note
    const legacy = this.legacyIdOf(q)
    return legacy ? this.noteById(legacy) : null
  }

  // Invoices quoted at or after this instant get no verify if they named no
  // output. See the migration above for why it is not simply "now".
  // Small operational values that must survive a restart, such as where
  // the funding source's invoice stream should resume.
  metaValue(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as {value: string} | undefined
    return row?.value ?? null
  }

  setMetaValue(key: string, value: string): void {
    this.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, value)
  }

  unnamedVerifyCutover(): number {
    const row = this.db
      .prepare("SELECT value FROM meta WHERE key = 'unnamed_verify_cutover'")
      .get() as {value: string} | undefined
    return row ? Number(row.value) : 0
  }

  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
  }

  // By the row's own key. A request names notes by Q: see noteByQ.
  noteById(id: string): NoteRow | null {
    const row = this.db
      .prepare('SELECT id, amount_msat, state, created_at FROM notes WHERE id = ?')
      .get(id) as {id: string; amount_msat: number; state: NoteState; created_at: number} | undefined
    return row ? {id: row.id, amountMsat: row.amount_msat, state: row.state, createdAt: row.created_at} : null
  }

  private insertNote(id: string, amountMsat: number): void {
    const now = Date.now()
    this.db
      .prepare('INSERT INTO notes (id, amount_msat, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, amountMsat, 'outstanding', now, now)
  }

  private setNoteState(id: string, state: NoteState): void {
    this.db.prepare('UPDATE notes SET state = ?, updated_at = ? WHERE id = ?').run(state, Date.now(), id)
  }

  // An output id may not collide with any existing note, any mint
  // invoice's payment hash, settled or not, or any note an unsettled
  // invoice has already been told to credit. The invoice cases are the
  // subtle ones: /verify hands out a settled mint invoice's preimage, and
  // that preimage is the k1 of whatever note carries the invoice's payment
  // hash as its id - so letting a mutation claim such an id would point a
  // future payer's money at a stranger's note. A bound invoice's `h` is
  // the same hazard one step earlier: the note does not exist yet, but it
  // is already spoken for.
  //
  // Public because the pay callback has to answer this before it asks the
  // funding source for an invoice: a wallet must never pay for a quote the
  // mint was always going to refuse.
  //
  // A Q that an old id maps to is in use too, burned or not: crediting a
  // new note there would give one secret two notes.
  outputIdInUse(id: string): boolean {
    const asNote = this.db.prepare('SELECT 1 FROM notes WHERE id = ?').get(id)
    const asInvoice = this.db.prepare('SELECT 1 FROM mint_invoices WHERE payment_hash = ?').get(id)
    const asBoundOutput = this.db.prepare('SELECT 1 FROM mint_invoices WHERE output_id = ?').get(id)
    const asLegacy = this.db.prepare('SELECT 1 FROM legacy_ids WHERE q = ?').get(id)
    const asPreimageNote = this.db.prepare('SELECT 1 FROM mint_invoices WHERE payment_q = ?').get(id)
    return Boolean(asNote || asInvoice || asBoundOutput || asLegacy || asPreimageNote)
  }

  private assertOutputIdFree(id: string): void {
    if (this.outputIdInUse(id)) throw new OutputCollisionError(`output id ${id} is already in use`)
  }

  private assertOutstanding(id: string): NoteRow {
    const note = this.noteById(id)
    if (!note) throw new NoteUnavailableError(`no note ${id}`)
    if (note.state === 'pending') throw new NotePendingError(`note ${id} has a melt in flight`)
    if (note.state !== 'outstanding') throw new NoteUnavailableError(`note ${id} is ${note.state}`)
    return note
  }

  // The atomic mutation behind rotate, split and merge: burn every input,
  // mint every output, or do nothing at all.
  //
  // `fingerprint`, when given, records which request minted these outputs
  // from those inputs. A GET is retried by transports that have no idea a
  // rotate spends anything - Go's net/http retries one on a reused idle
  // connection, the JDK's HttpClient retries idempotent methods with no
  // switch to stop it - and the retry arrives byte-identical after the
  // inputs are already burned. Without provenance the mint can only say
  // "already spent", and a wallet that believes it drops the only copy of
  // a secret the mint really did mint a note against.
  swap(inputIds: string[], outputs: Array<{id: string; amountMsat: number}>, fingerprint?: string, createdAt = Date.now()): void {
    this.tx(() => {
      // Every input is checked before any is burned, so a note named twice
      // would pass both checks and be counted twice by the caller.
      if (new Set(inputIds).size !== inputIds.length) {
        throw new NoteUnavailableError('a note is named twice among the inputs')
      }
      for (const id of inputIds) this.assertOutstanding(id)
      for (const output of outputs) this.assertOutputIdFree(output.id)
      for (const id of inputIds) this.setNoteState(id, 'burned')
      for (const output of outputs) this.insertNote(output.id, output.amountMsat)
      if (fingerprint !== undefined) {
        this.db
          .prepare('INSERT OR REPLACE INTO swaps (fingerprint, outputs, created_at) VALUES (?, ?, ?)')
          .run(fingerprint, JSON.stringify(outputs.map(output => [output.id, output.amountMsat])), createdAt)
      }
    })
  }

  // What a previous request with this exact fingerprint minted, if any.
  // Provenance is recorded rather than inferred on purpose: matching on
  // "a note exists at h" alone would let anyone holding a burned k1 and
  // any outstanding note id draw a success out of the mint.
  swapByFingerprint(fingerprint: string): {outputs: Array<{id: string; amountMsat: number}>; createdAt: number} | null {
    const row = this.db.prepare('SELECT outputs, created_at FROM swaps WHERE fingerprint = ?').get(fingerprint) as
      | {outputs: string; created_at: number}
      | undefined
    if (!row) return null
    const parsed = JSON.parse(row.outputs) as Array<[string, number]>
    return {outputs: parsed.map(([id, amountMsat]) => ({id, amountMsat})), createdAt: row.created_at}
  }

  verificationToken(paymentHash: string): string {
    this.db.prepare('INSERT INTO verification_tokens (payment_hash, token) VALUES (?, ?) ON CONFLICT(payment_hash) DO NOTHING')
      .run(paymentHash, randomBytes(32).toString('hex'))
    return this.verificationTokenFor(paymentHash)!
  }

  verificationTokenFor(paymentHash: string): string | null {
    const row = this.db.prepare('SELECT token FROM verification_tokens WHERE payment_hash = ?').get(paymentHash) as
      | {token: string}
      | undefined
    return row?.token ?? null
  }

  verifiedPaymentHash(token: string): string | null {
    const row = this.db.prepare('SELECT payment_hash FROM verification_tokens WHERE token = ?').get(token) as
      | {payment_hash: string}
      | undefined
    return row?.payment_hash ?? null
  }

  // Reserves a note for a melt and records the melt, atomically. The melts
  // row is keyed by the invoice's payment hash. An earlier melt into the
  // same invoice may be retried only once it was restored - the funding
  // source confirmed nothing went out - and the retry takes over its row.
  // One that paid, or is still unresolved, refuses the reservation.
  markPending(noteId: string, paymentHash: string, pr: string, amountMsat: number, issueVerify = false): void {
    this.tx(() => {
      this.assertOutstanding(noteId)
      const written = this.db
        .prepare(
          `INSERT INTO melts (payment_hash, note_id, pr, amount_msat, outcome, created_at) VALUES (?, ?, ?, ?, NULL, ?)
           ON CONFLICT (payment_hash) DO UPDATE SET
             note_id = excluded.note_id, pr = excluded.pr, amount_msat = excluded.amount_msat,
             outcome = NULL, created_at = excluded.created_at, resolved_at = NULL
           WHERE melts.outcome = 'restored'`
        )
        .run(paymentHash, noteId, pr, amountMsat, Date.now())
      if (written.changes !== 1) throw new InvoiceUsedError('an earlier melt already used this invoice')
      if (issueVerify) {
        this.db.prepare('DELETE FROM verification_tokens WHERE payment_hash = ?').run(paymentHash)
        this.verificationToken(paymentHash)
      }
      this.setNoteState(noteId, 'pending')
    })
  }

  finalizeMelt(paymentHash: string): void {
    this.tx(() => {
      const melt = this.meltByHash(paymentHash)
      if (!melt || melt.outcome !== null) return
      this.db
        .prepare('UPDATE melts SET outcome = ?, resolved_at = ? WHERE payment_hash = ?')
        .run('paid', Date.now(), paymentHash)
      this.setNoteState(melt.noteId, 'burned')
    })
  }

  restoreMelt(paymentHash: string): void {
    this.tx(() => {
      const melt = this.meltByHash(paymentHash)
      if (!melt || melt.outcome !== null) return
      this.db
        .prepare('UPDATE melts SET outcome = ?, resolved_at = ? WHERE payment_hash = ?')
        .run('restored', Date.now(), paymentHash)
      const note = this.noteById(melt.noteId)
      if (note?.state === 'pending') this.setNoteState(melt.noteId, 'outstanding')
    })
  }

  meltByHash(paymentHash: string): MeltRow | null {
    const row = this.db
      .prepare('SELECT payment_hash, note_id, pr, amount_msat, outcome FROM melts WHERE payment_hash = ?')
      .get(paymentHash) as
      | {payment_hash: string; note_id: string; pr: string; amount_msat: number; outcome: 'paid' | 'restored' | null}
      | undefined
    if (!row) return null
    return {
      paymentHash: row.payment_hash,
      noteId: row.note_id,
      pr: row.pr,
      amountMsat: row.amount_msat,
      outcome: row.outcome
    }
  }

  pendingMelts(): MeltRow[] {
    const rows = this.db
      .prepare('SELECT payment_hash, note_id, pr, amount_msat, outcome FROM melts WHERE outcome IS NULL')
      .all() as Array<{payment_hash: string; note_id: string; pr: string; amount_msat: number; outcome: null}>
    return rows.map(row => ({
      paymentHash: row.payment_hash,
      noteId: row.note_id,
      pr: row.pr,
      amountMsat: row.amount_msat,
      outcome: row.outcome
    }))
  }

  // `outputId` is hex(Q) of the note the payer's wallet named, and
  // `outputNamed` the value it named it by. Both ids are checked in the
  // same transaction that inserts the row, so two requests racing for one
  // id cannot both be told yes.
  recordMintInvoice(
    paymentHash: string,
    pr: string,
    grossMsat: number,
    netMsat: number,
    outputId: string | null = null,
    outputNamed: string | null = outputId,
    issueVerify = false
  ): void {
    this.tx(() => {
      this.assertOutputIdFree(paymentHash)
      if (outputId !== null) this.assertOutputIdFree(outputId)
      if (issueVerify && outputId !== null && this.reservedMintOutput(outputId)) {
        throw new OutputCollisionError('The output belongs to a registered share.')
      }
      if (issueVerify) this.verificationToken(paymentHash)
      this.db
        .prepare(
          'INSERT INTO mint_invoices (payment_hash, pr, gross_msat, net_msat, settled, created_at, output_id, output_named, payment_q) VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?)'
        )
        .run(paymentHash, pr, grossMsat, netMsat, Date.now(), outputId, outputNamed, bearerNoteId(paymentHash))
    })
  }

  mintInvoiceByHash(paymentHash: string): MintInvoiceRow | null {
    const row = this.db
      .prepare(
        'SELECT payment_hash, pr, gross_msat, net_msat, settled, output_id, output_named, created_at FROM mint_invoices WHERE payment_hash = ?'
      )
      .get(paymentHash) as
      | {
          payment_hash: string
          pr: string
          gross_msat: number
          net_msat: number
          settled: number
          output_id: string | null
          output_named: string | null
          created_at: number
        }
      | undefined
    if (!row) return null
    return {
      paymentHash: row.payment_hash,
      pr: row.pr,
      grossMsat: row.gross_msat,
      netMsat: row.net_msat,
      settled: row.settled === 1,
      outputId: row.output_id,
      outputNamed: row.output_named,
      createdAt: row.created_at
    }
  }

  // The invoice a payer bound to this note id, if any. The lookup a claim
  // makes when the wallet named the note it was buying: the note does not
  // exist until the invoice settles, and the wallet knows nothing but the
  // secret it chose.
  mintInvoiceByOutputId(outputId: string): MintInvoiceRow | null {
    const row = this.db.prepare('SELECT payment_hash FROM mint_invoices WHERE output_id = ?').get(outputId) as
      | {payment_hash: string}
      | undefined
    return row ? this.mintInvoiceByHash(row.payment_hash) : null
  }

  // Every unsettled mint invoice, for the expiry sweep. An unsettled row
  // past its bolt11 expiry can never settle - the funding source refuses
  // expired invoices - so it is dead weight, and every /p/cb call adds one.
  unsettledMintInvoices(): MintInvoiceRow[] {
    const rows = this.db
      .prepare(
        'SELECT payment_hash, pr, gross_msat, net_msat, settled, output_id, output_named, created_at FROM mint_invoices WHERE settled = 0'
      )
      .all() as Array<{
      payment_hash: string
      pr: string
      gross_msat: number
      net_msat: number
      settled: number
      output_id: string | null
      output_named: string | null
      created_at: number
    }>
    return rows.map(row => ({
      paymentHash: row.payment_hash,
      pr: row.pr,
      grossMsat: row.gross_msat,
      netMsat: row.net_msat,
      settled: false,
      outputId: row.output_id,
      outputNamed: row.output_named,
      createdAt: row.created_at
    }))
  }

  // Conditional on STILL unsettled: a settle landing between the sweep's
  // check and this delete must win, always.
  deleteUnsettledMintInvoice(paymentHash: string): void {
    this.tx(() => {
      const invoice = this.mintInvoiceByHash(paymentHash)
      if (!invoice || invoice.settled) return
      if (invoice.outputId !== null && !this.noteById(invoice.outputId)) {
        this.insertNote(invoice.outputId, 0)
        this.setNoteState(invoice.outputId, 'burned')
      }
      this.db.prepare('DELETE FROM verification_tokens WHERE payment_hash = ?').run(paymentHash)
      this.db.prepare('DELETE FROM mint_invoices WHERE payment_hash = ? AND settled = 0').run(paymentHash)
    })
  }

  // Paying a mint invoice is what brings its note into existence. Safe to
  // call twice: the second settle finds the note already minted.
  //
  // The note lands at the id the payer's wallet named, when it named one.
  // Otherwise it lands at the invoice's payment hash, which is the older
  // arrangement where the payment preimage is the spend secret.
  settleMintInvoice(paymentHash: string): void {
    this.tx(() => {
      const invoice = this.mintInvoiceByHash(paymentHash)
      if (!invoice) return
      this.db.prepare('UPDATE mint_invoices SET settled = 1 WHERE payment_hash = ?').run(paymentHash)
      const noteId = invoice.outputId ?? paymentHash
      if (!this.noteById(noteId)) this.insertNote(noteId, invoice.netMsat)
    })
  }

  // ---- zap-to-note ----

  recordZapInvoice(row: {
    paymentHash: string
    name: string
    recipient: string
    pr: string
    grossMsat: number
    netMsat: number
    zapRequest: string | null
    cx1?: string | null
  }): void {
    this.tx(() => {
      this.verificationToken(row.paymentHash)
      this.db
        .prepare(
          'INSERT INTO zap_invoices (payment_hash, name, recipient, pr, gross_msat, net_msat, zap_request, settled, created_at, cx1) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)'
        )
        .run(row.paymentHash, row.name, row.recipient, row.pr, row.grossMsat, row.netMsat, row.zapRequest, Date.now(), row.cx1 ?? null)
    })
  }

  private zapRow(row: Record<string, unknown>): ZapInvoiceRow {
    return {
      paymentHash: row.payment_hash as string,
      name: row.name as string,
      recipient: row.recipient as string,
      pr: row.pr as string,
      grossMsat: row.gross_msat as number,
      netMsat: row.net_msat as number,
      zapRequest: (row.zap_request as string | null) ?? null,
      settled: row.settled === 1,
      noteId: (row.note_id as string | null) ?? null,
      wrapJson: (row.wrap_json as string | null) ?? null,
      receiptJson: (row.receipt_json as string | null) ?? null,
      settledAt: (row.settled_at as number | null) ?? null,
      cx1: (row.cx1 as string | null) ?? null
    }
  }

  private static readonly ZAP_COLUMNS =
    'payment_hash, name, recipient, pr, gross_msat, net_msat, zap_request, settled, note_id, wrap_json, receipt_json, settled_at, cx1'

  zapInvoiceByHash(paymentHash: string): ZapInvoiceRow | null {
    const row = this.db
      .prepare(`SELECT ${NoteStore.ZAP_COLUMNS} FROM zap_invoices WHERE payment_hash = ?`)
      .get(paymentHash) as Record<string, unknown> | undefined
    return row ? this.zapRow(row) : null
  }

  unsettledZapInvoices(): ZapInvoiceRow[] {
    const rows = this.db
      .prepare(`SELECT ${NoteStore.ZAP_COLUMNS} FROM zap_invoices WHERE settled = 0`)
      .all() as Record<string, unknown>[]
    return rows.map(row => this.zapRow(row))
  }

  deleteUnsettledZapInvoice(paymentHash: string): void {
    this.tx(() => {
      const deleted = this.db.prepare('DELETE FROM zap_invoices WHERE payment_hash = ? AND settled = 0').run(paymentHash)
      if (deleted.changes !== 0) this.db.prepare('DELETE FROM verification_tokens WHERE payment_hash = ?').run(paymentHash)
    })
  }

  // The note comes into being and the events that announce it are parked
  // for publishing, in one transaction: a crash between the two would
  // otherwise leave a liability nobody was ever told about. Returns false
  // if the row was already settled (a racing poll), in which case nothing
  // was minted.
  settleZapInvoice(paymentHash: string, noteId: string, wrapJson: string, receiptJson: string | null): boolean {
    return this.tx(() => {
      const row = this.zapInvoiceByHash(paymentHash)
      if (!row || row.settled) return false
      this.assertOutputIdFree(noteId)
      this.insertNote(noteId, row.netMsat)
      this.db
        .prepare(
          'UPDATE zap_invoices SET settled = 1, note_id = ?, wrap_json = ?, receipt_json = ?, settled_at = ? WHERE payment_hash = ?'
        )
        .run(noteId, wrapJson, receiptJson, Date.now(), paymentHash)
      return true
    })
  }

  // Settled zaps whose wrap has not yet reached a relay.
  // A zap to a name with a cx1, minted to the next unused key on its
  // branch. The index is taken here, at settlement, never when the invoice
  // is made, so an invoice nobody pays leaves no gap in the holder's scan.
  // A key that already names a note is skipped, as LUD-25 requires.
  // `keyAt` answers null for an index that yields no usable key.
  settleZapInvoiceToKey(
    paymentHash: string,
    share: {cx1: string; noteAt: (index: number) => string | null},
    build: (noteId: string, index: number) => {wrapJson: string | null; receiptJson: string | null}
  ): {noteId: string; index: number} | null {
    return this.tx(() => {
      const row = this.zapInvoiceByHash(paymentHash)
      if (!row || row.settled) return null
      // The name's own counter while it still holds this share; otherwise
      // (it moved on, or was unregistered) the share is scanned from 0,
      // every key in use skipped, so nothing lands twice.
      const name = this.zapName(row.name)
      const current = name?.cx1 === share.cx1
      let index = current ? name!.nextIndex : 0
      let noteId: string | null = null
      for (let tries = 0; tries < 10_000 && noteId === null; tries++) {
        const candidate = share.noteAt(index)
        if (candidate !== null && !this.outputIdInUse(candidate)) noteId = candidate
        else index += 1
      }
      if (noteId === null) throw new Error(`no free key on the share of ${row.name}`)
      this.insertNote(noteId, row.netMsat)
      if (current) this.db.prepare('UPDATE zap_names SET next_index = ? WHERE name = ?').run(index + 1, row.name)
      const {wrapJson, receiptJson} = build(noteId, index)
      this.db
        .prepare(
          'UPDATE zap_invoices SET settled = 1, note_id = ?, wrap_json = ?, receipt_json = ?, settled_at = ? WHERE payment_hash = ?'
        )
        .run(noteId, wrapJson, receiptJson, Date.now(), paymentHash)
      return {noteId, index}
    })
  }

  unpublishedZaps(): ZapInvoiceRow[] {
    const rows = this.db
      .prepare(`SELECT ${NoteStore.ZAP_COLUMNS} FROM zap_invoices WHERE settled = 1 AND published_at IS NULL`)
      .all() as Record<string, unknown>[]
    return rows.map(row => this.zapRow(row))
  }

  // The wrap is on a relay: drop our copy. The receipt is dropped with it
  // whether or not every relay took it - it is public and best-effort.
  markZapPublished(paymentHash: string): void {
    this.db
      .prepare('UPDATE zap_invoices SET wrap_json = NULL, receipt_json = NULL, published_at = ? WHERE payment_hash = ?')
      .run(Date.now(), paymentHash)
  }

  // ---- lightning addresses ----
  //
  // One table for both kinds: names the operator set in the environment
  // and names people registered themselves. The lookup path that serves a
  // zap does not care which is which, so there is one of it.

  private static readonly NAME_COLUMNS = 'name, pubkey, created_at, paid_msat, source, cx1, next_index'

  private nameRow(row: Record<string, unknown>): ZapNameRow {
    return {
      name: row.name as string,
      pubkey: (row.pubkey as string) || null,
      createdAt: row.created_at as number,
      paidMsat: row.paid_msat as number,
      source: row.source as 'env' | 'self',
      cx1: (row.cx1 as string | null) ?? null,
      nextIndex: row.next_index as number
    }
  }

  zapName(name: string): ZapNameRow | null {
    const row = this.db
      .prepare(`SELECT ${NoteStore.NAME_COLUMNS} FROM zap_names WHERE name = ?`)
      .get(name.toLowerCase()) as Record<string, unknown> | undefined
    return row ? this.nameRow(row) : null
  }

  zapNames(): ZapNameRow[] {
    const rows = this.db
      .prepare(`SELECT ${NoteStore.NAME_COLUMNS} FROM zap_names ORDER BY name`)
      .all() as Record<string, unknown>[]
    return rows.map(row => this.nameRow(row))
  }

  // A new branch starts at index 0; the same branch sent again keeps its
  // place, so re-registering cannot walk the holder's keys backwards.
  //
  // Setting a cx1 accepts its key, refusing one accepted before
  // (KeyUsedError), unless it is the very cx1 already on file.
  setZapNameCx1(name: string, cx1: string | null): void {
    this.tx(() => {
      const current = this.zapName(name)
      if (cx1 !== null && current?.cx1 !== cx1) this.acceptKey(cx1)
      this.db
        .prepare('UPDATE zap_names SET next_index = CASE WHEN cx1 IS ? THEN next_index ELSE 0 END, cx1 = ? WHERE name = ?')
        .run(cx1, cx1, name.toLowerCase())
    })
  }

  usernameForShare(cx1: string): string | null {
    const now = Date.now()
    const row = this.db.prepare(`
      SELECT name FROM zap_names WHERE cx1 = ?
      UNION ALL
      SELECT name FROM address_holds WHERE cx1 = ? AND settled = 0 AND expires_at > ?
      LIMIT 1
    `).get(cx1, cx1, now) as {name: string} | undefined
    return row?.name ?? null
  }

  private reservedShareKeys = new Map<string, {index: number; keys: Set<string>}>()

  reservedMintOutput(outputId: string): boolean {
    const next = new Map<string, {index: number; keys: Set<string>}>()
    let reserved = false
    for (const name of this.zapNames()) {
      if (!name.cx1) continue
      let reservation = this.reservedShareKeys.get(name.cx1)
      if (!reservation || reservation.index !== name.nextIndex) {
        const share = shareOnFile(name.cx1)
        if (!share) continue
        const keys = new Set<string>()
        for (let offset = 0; offset < 20; offset++) {
          const key = share.noteAt(name.nextIndex + offset)
          if (key) keys.add(key)
        }
        reservation = {index: name.nextIndex, keys}
      }
      next.set(name.cx1, reservation)
      if (reservation.keys.has(outputId)) reserved = true
    }
    this.reservedShareKeys = next
    return reserved
  }

  // ---- LUD-26 registration ----

  // Has this share's x(P) ever been accepted here?
  keyAccepted(cx1: string): boolean {
    const share = shareOnFile(cx1)
    return share !== null && this.db.prepare('SELECT 1 FROM accepted_keys WHERE x_only = ?').get(bytesToHex(share.xOnly)) !== undefined
  }

  // Inside a transaction: record the key, or refuse one seen before.
  private acceptKey(cx1: string): void {
    const share = shareOnFile(cx1)
    if (!share) throw new Error('not a cx1')
    const inserted = this.db
      .prepare('INSERT OR IGNORE INTO accepted_keys (x_only, created_at) VALUES (?, ?)')
      .run(bytesToHex(share.xOnly), Date.now())
    if (inserted.changes !== 1) throw new KeyUsedError()
  }

  // A hold that still keeps the name from everyone else.
  private liveHold(name: string, nowMs: number): AddressHoldRow | null {
    const row = this.db
      .prepare(
        'SELECT payment_hash, pr, name, cx1, fee_msat, expires_at, settled FROM address_holds WHERE name = ? AND settled = 0 AND expires_at > ? ORDER BY created_at DESC LIMIT 1'
      )
      .get(name.toLowerCase(), nowMs - HOLD_GRACE_MS) as Record<string, unknown> | undefined
    return row ? this.holdRow(row) : null
  }

  private holdRow(row: Record<string, unknown>): AddressHoldRow {
    return {
      paymentHash: row.payment_hash as string,
      pr: row.pr as string,
      name: row.name as string,
      cx1: row.cx1 as string,
      feeMsat: row.fee_msat as number,
      expiresAt: row.expires_at as number,
      settled: row.settled === 1
    }
  }

  // Registered, or held for an unpaid address fee: LUD-26's "already
  // registered" either way.
  nameTaken(name: string, nowMs: number = Date.now()): boolean {
    return this.zapName(name) !== null || this.liveHold(name, nowMs) !== null
  }

  heldAddress(name: string, nowMs: number = Date.now()): AddressHoldRow | null {
    return this.liveHold(name, nowMs)
  }

  // A free registration by a share alone: no Nostr key owns the name.
  registerShareName(args: {name: string; cx1: string; nowMs?: number}): void {
    this.tx(() => {
      if (this.nameTaken(args.name, args.nowMs ?? Date.now())) throw new NameTakenError()
      this.acceptKey(args.cx1)
      this.db
        .prepare("INSERT INTO zap_names (name, pubkey, created_at, paid_msat, source, cx1) VALUES (?, '', ?, 0, 'self', ?)")
        .run(args.name.toLowerCase(), Date.now(), args.cx1)
    })
  }

  // A registration that waits on its address fee. The key is accepted now:
  // the proof has been seen, so it must never apply again.
  holdAddress(args: {
    paymentHash: string; pr: string; name: string; cx1: string; feeMsat: number; expiresAt: number;
    nowMs?: number; preimageHex?: string
  }): void {
    this.tx(() => {
      if (this.nameTaken(args.name, args.nowMs ?? Date.now())) throw new NameTakenError()
      this.acceptKey(args.cx1)
      this.db
        .prepare(
          'INSERT INTO address_holds (payment_hash, pr, name, cx1, fee_msat, expires_at, settled, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?)'
        )
        .run(args.paymentHash, args.pr, args.name.toLowerCase(), args.cx1, args.feeMsat, args.expiresAt, Date.now())
      if (args.preimageHex) {
        this.db.prepare('INSERT INTO address_fee_preimages (payment_hash, preimage) VALUES (?, ?)')
          .run(args.paymentHash, args.preimageHex)
      }
    })
  }

  holdByHash(paymentHash: string): AddressHoldRow | null {
    const row = this.db
      .prepare('SELECT payment_hash, pr, name, cx1, fee_msat, expires_at, settled FROM address_holds WHERE payment_hash = ?')
      .get(paymentHash) as Record<string, unknown> | undefined
    return row ? this.holdRow(row) : null
  }

  // What the settlement poll looks at, bounded: holds cost nothing to ask
  // for, so the poll must not grow with them. The newest live ones (a
  // lookup of any other settles it on demand), and the oldest lapsed ones,
  // each checked once more and then tidied away.
  unsettledHolds(nowMs: number = Date.now(), limit = 100): {live: AddressHoldRow[]; lapsed: AddressHoldRow[]} {
    const columns = 'payment_hash, pr, name, cx1, fee_msat, expires_at, settled'
    const live = this.db
      .prepare(`SELECT ${columns} FROM address_holds WHERE settled = 0 AND expires_at > ? ORDER BY created_at DESC LIMIT ?`)
      .all(nowMs - HOLD_GRACE_MS, limit) as Record<string, unknown>[]
    const lapsed = this.db
      .prepare(`SELECT ${columns} FROM address_holds WHERE settled = 0 AND expires_at <= ? ORDER BY created_at ASC LIMIT ?`)
      .all(nowMs - HOLD_GRACE_MS, limit) as Record<string, unknown>[]
    return {live: live.map(row => this.holdRow(row)), lapsed: lapsed.map(row => this.holdRow(row))}
  }

  // Inside a transaction: mark the hold paid and register its name, unless
  // somebody else has it now (registered, or held live by another
  // registration), in which case the fee is kept and nothing registered.
  private completeHold(hold: AddressHoldRow, nowMs: number): {name: string; registered: boolean} {
    this.db.prepare('UPDATE address_holds SET settled = 1 WHERE payment_hash = ?').run(hold.paymentHash)
    const rival = this.liveHold(hold.name, nowMs)
    if (this.zapName(hold.name) || (rival && rival.paymentHash !== hold.paymentHash)) {
      return {name: hold.name, registered: false}
    }
    this.db
      .prepare("INSERT INTO zap_names (name, pubkey, created_at, paid_msat, source, cx1) VALUES (?, '', ?, ?, 'self', ?)")
      .run(hold.name, Date.now(), hold.feeMsat, hold.cx1)
    return {name: hold.name, registered: true}
  }

  // The fee is paid: register the name, or keep the fee if the hold lapsed
  // and somebody else has the name now. Null if the hold was already
  // settled (a racing poll) or never existed.
  settleHold(paymentHash: string, nowMs: number = Date.now()): {name: string; registered: boolean} | null {
    return this.tx(() => {
      const hold = this.holdByHash(paymentHash)
      if (!hold || hold.settled) return null
      this.db.prepare('DELETE FROM address_fee_preimages WHERE payment_hash = ?').run(paymentHash)
      return this.completeHold(hold, nowMs)
    })
  }

  // LUD-26 lets a wallet pay the address fee by melting a note at this
  // mint. The invoice is this mint's own, so it is settled here rather than
  // routed: the note burned and the name registered, or neither.
  payHoldWithNote(paymentHash: string, noteId: string, nowMs: number = Date.now()): {name: string; registered: boolean} {
    return this.tx(() => {
      const hold = this.holdByHash(paymentHash)
      if (!hold || hold.settled || hold.expiresAt <= nowMs) throw new HoldUnavailableError('that address fee invoice is no longer payable')
      if (!this.addressFeePreimage(paymentHash)) throw new HoldUnavailableError('pay this invoice from a Lightning wallet')
      const note = this.assertOutstanding(noteId)
      if (hold.feeMsat < minimumMeltMsat(note.amountMsat) || hold.feeMsat > note.amountMsat) {
        throw new HoldUnavailableError(`the note is worth ${note.amountMsat} msat and the address fee is ${hold.feeMsat} msat`)
      }
      this.setNoteState(noteId, 'burned')
      this.db.prepare(`INSERT INTO melts (payment_hash, note_id, pr, amount_msat, outcome, created_at, resolved_at)
        VALUES (?, ?, ?, ?, 'paid', ?, ?)`).run(paymentHash, noteId, hold.pr, note.amountMsat, nowMs, nowMs)
      this.verificationToken(paymentHash)
      return this.completeHold(hold, nowMs)
    })
  }

  addressFeePreimage(paymentHash: string): string | null {
    const row = this.db.prepare('SELECT preimage FROM address_fee_preimages WHERE payment_hash = ?')
      .get(paymentHash) as {preimage: string} | undefined
    return row?.preimage ?? null
  }

  deleteUnsettledHold(paymentHash: string): void {
    this.db.prepare('DELETE FROM address_holds WHERE payment_hash = ? AND settled = 0').run(paymentHash)
  }

  // LUD-26's internal transfer: burn the inputs and credit their value to
  // the share's next unused key, in one transaction, recording the request
  // under `fingerprint` so a retry is answered as the first. The key is
  // picked here, as at a zap's settlement, skipping any that names a note.
  transferToShare(args: {
    inputIds: string[]
    name: string
    amountMsat: number
    fingerprint: string
  }): {noteId: string; index: number} {
    return this.tx(() => {
      const row = this.zapName(args.name)
      const share = shareOnFile(row?.cx1)
      if (!row || !share) throw new NoteUnavailableError(`${args.name} has no share`)
      if (new Set(args.inputIds).size !== args.inputIds.length) {
        throw new NoteUnavailableError('a note is named twice among the inputs')
      }
      for (const id of args.inputIds) this.assertOutstanding(id)
      let index = row.nextIndex
      let noteId: string | null = null
      for (let tries = 0; tries < 1000 && noteId === null; tries++) {
        const candidate = share.noteAt(index)
        if (candidate !== null && !this.outputIdInUse(candidate)) noteId = candidate
        else index += 1
      }
      if (noteId === null) throw new Error(`no free key on the share of ${args.name}`)
      for (const id of args.inputIds) this.setNoteState(id, 'burned')
      this.insertNote(noteId, args.amountMsat)
      this.db.prepare('UPDATE zap_names SET next_index = ? WHERE name = ?').run(index + 1, row.name)
      this.db
        .prepare('INSERT OR REPLACE INTO swaps (fingerprint, outputs, created_at) VALUES (?, ?, ?)')
        .run(args.fingerprint, JSON.stringify([[noteId, args.amountMsat]]), Date.now())
      return {noteId, index}
    })
  }

  // The operator's own names, re-applied at every startup. Idempotent, and
  // the environment wins: it is the operator's mint, and a name they put
  // in the environment is one they mean to have.
  //
  // A branch the owner set survives a restart, but not a change of owner:
  // it is the previous owner's keys, and keeping it would go on paying the
  // name to someone the operator just took it from.
  putOperatorZapName(name: string, pubkey: string): void {
    this.db
      .prepare(
        `INSERT INTO zap_names (name, pubkey, created_at, paid_msat, source) VALUES (?, ?, ?, 0, 'env')
         ON CONFLICT(name) DO UPDATE SET
           cx1 = CASE WHEN zap_names.pubkey = excluded.pubkey THEN zap_names.cx1 ELSE NULL END,
           next_index = CASE WHEN zap_names.pubkey = excluded.pubkey THEN zap_names.next_index ELSE 0 END,
           pubkey = excluded.pubkey,
           source = 'env'`
      )
      .run(name.toLowerCase(), pubkey, Date.now())
  }

  // A self-service registration: burn the note that paid for the name and
  // record the name, or do neither. One transaction, because the two
  // failure modes either side of it are both bad - a name nobody paid
  // for, or a note burned for a name somebody else got first. The INSERT
  // is also the race check: two requests for one name cannot both win.
  buyZapName(args: {
    name: string
    pubkey: string
    noteId?: string
    paidMsat: number
    cx1?: string | null
    nowMs?: number
  }): void {
    this.tx(() => {
      if (this.liveHold(args.name, args.nowMs ?? Date.now())) throw new NameTakenError()
      if (args.cx1) this.acceptKey(args.cx1)
      if (args.noteId !== undefined) {
        this.assertOutstanding(args.noteId)
        this.setNoteState(args.noteId, 'burned')
      }
      this.db
        .prepare("INSERT INTO zap_names (name, pubkey, created_at, paid_msat, source, cx1) VALUES (?, ?, ?, ?, 'self', ?)")
        .run(args.name.toLowerCase(), args.pubkey, Date.now(), args.paidMsat, args.cx1 ?? null)
    })
  }

  removeZapName(name: string): boolean {
    return this.db.prepare('DELETE FROM zap_names WHERE name = ?').run(name.toLowerCase()).changes > 0
  }

  zapNameCountFor(pubkey: string): number {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM zap_names WHERE pubkey = ?').get(pubkey) as {n: number}
    return row.n
  }

  // Operator/dev funding path: mint a note directly, bypassing Lightning.
  // The fake backend's world only - the CLI never exposes it on a real one.
  creditNote(id: string, amountMsat: number): void {
    this.tx(() => {
      this.assertOutputIdFree(id)
      this.insertNote(id, amountMsat)
    })
  }

  // Everything the mint owes and everything it is in the middle of
  // paying, in one read. Public numbers only: this is what /stats
  // publishes, and no per-note detail belongs anywhere near it.
  liabilities(nowMs: number = Date.now()): Liabilities {
    const notes = this.db
      .prepare(
        "SELECT COUNT(*) AS count, COALESCE(SUM(amount_msat), 0) AS total FROM notes WHERE state IN ('outstanding','pending')"
      )
      .get() as {count: number; total: number}
    const melts = this.db
      .prepare(
        'SELECT COUNT(*) AS count, COALESCE(SUM(amount_msat), 0) AS total, MIN(created_at) AS oldest FROM melts WHERE outcome IS NULL'
      )
      .get() as {count: number; total: number; oldest: number | null}
    return {
      outstandingMsat: notes.total,
      outstandingNotes: notes.count,
      pendingMsat: melts.total,
      pendingMelts: melts.count,
      // Whole seconds, and never negative however the clock has moved.
      oldestPendingMeltAgeSecs: melts.oldest === null ? 0 : Math.max(0, Math.floor((nowMs - melts.oldest) / 1000))
    }
  }

  // Note rows for the operator CLI. Newest first, capped by the caller:
  // this is the operator's own database, not anything a request reaches.
  notes(filter: {state?: NoteState; limit?: number} = {}): NoteListRow[] {
    const limit = Math.max(1, Math.min(filter.limit ?? 20, 1000))
    const rows = (
      filter.state === undefined
        ? this.db
            .prepare('SELECT id, amount_msat, state, created_at, updated_at FROM notes ORDER BY created_at DESC LIMIT ?')
            .all(limit)
        : this.db
            .prepare(
              'SELECT id, amount_msat, state, created_at, updated_at FROM notes WHERE state = ? ORDER BY created_at DESC LIMIT ?'
            )
            .all(filter.state, limit)
    ) as Array<{id: string; amount_msat: number; state: NoteState; created_at: number; updated_at: number}>
    return rows.map(row => ({
      id: row.id,
      amountMsat: row.amount_msat,
      state: row.state,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }))
  }

  melts(filter: {pendingOnly?: boolean; limit?: number} = {}): MeltListRow[] {
    const limit = Math.max(1, Math.min(filter.limit ?? 20, 1000))
    const where = filter.pendingOnly === true ? 'WHERE outcome IS NULL' : ''
    const rows = this.db
      .prepare(
        `SELECT payment_hash, note_id, pr, amount_msat, outcome, created_at, resolved_at FROM melts ${where} ORDER BY created_at DESC LIMIT ?`
      )
      .all(limit) as Array<{
      payment_hash: string
      note_id: string
      pr: string
      amount_msat: number
      outcome: 'paid' | 'restored' | null
      created_at: number
      resolved_at: number | null
    }>
    return rows.map(row => ({
      paymentHash: row.payment_hash,
      noteId: row.note_id,
      pr: row.pr,
      amountMsat: row.amount_msat,
      outcome: row.outcome,
      createdAt: row.created_at,
      resolvedAt: row.resolved_at
    }))
  }

  // Lifetime totals, read from the tables rather than counted in memory,
  // so a restart does not reset them.
  totals(): StoreTotals {
    const mints = this.db.prepare('SELECT COUNT(*) AS n FROM mint_invoices WHERE settled = 1').get() as {n: number}
    const unsettled = this.db.prepare('SELECT COUNT(*) AS n FROM mint_invoices WHERE settled = 0').get() as {n: number}
    const zaps = this.db.prepare('SELECT COUNT(*) AS n FROM zap_invoices WHERE settled = 1').get() as {n: number}
    const melts = this.db
      .prepare("SELECT COALESCE(outcome, 'pending') AS outcome, COUNT(*) AS n FROM melts GROUP BY 1")
      .all() as Array<{outcome: 'paid' | 'restored' | 'pending'; n: number}>
    const byOutcome = {paid: 0, restored: 0, pending: 0}
    for (const row of melts) byOutcome[row.outcome] = row.n
    return {mints: mints.n, unsettledMintInvoices: unsettled.n, zaps: zaps.n, melts: byOutcome}
  }

  // VACUUM INTO: a consistent copy of the whole database, taken while the
  // mint is running, without needing a sqlite3 binary on the box. SQLite
  // refuses an existing target itself; the caller checks first so the
  // operator gets a sentence rather than a driver error.
  snapshot(path: string): void {
    this.db.exec(`VACUUM INTO '${path.replace(/'/g, "''")}'`)
  }

  outstandingLiabilityMsat(): number {
    const row = this.db
      .prepare("SELECT COALESCE(SUM(amount_msat), 0) AS total FROM notes WHERE state IN ('outstanding','pending')")
      .get() as {total: number}
    return row.total
  }

  // What this connection will wait for a lock, so the guarantee is
  // testable rather than assumed.
  busyTimeoutMs(): number {
    const row = this.db.prepare('PRAGMA busy_timeout').get() as {timeout?: number} | undefined
    return row?.timeout ?? 0
  }

  close(): void {
    this.db.close()
  }
}
