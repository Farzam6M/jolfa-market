/* Operator CLI. No mode or file contents can implicitly authorize a write. */
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');
const { inventory } = require('./lib/historical-plan');
const { postJournal } = require('../src/modules/ledger/ledger.service');
const { sellerFunds } = require('../src/modules/ledger/seller-funds');

const db = new PrismaClient();
function requireThat(ok, message) {
  if (!ok) throw new Error(message);
}
function sorted(value) {
  if (Array.isArray(value)) return value.map(sorted);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map((k) => [k, sorted(value[k])]));
}
const normalized = (o) => sorted(JSON.parse(JSON.stringify(o)));
const hash = (o) => createHash('sha256').update(JSON.stringify(normalized(o))).digest('hex');
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const valid = (s) => typeof s === 'string' && s.trim().length > 0;
const print = (o) => process.stdout.write(JSON.stringify(o, null, 2) + '\n');

async function plan(tx, request, database) {
  const snapshot = await inventory(tx);
  if (!request) return snapshot;
  const { batchId, accounts } = request;
  requireThat(valid(batchId) && Array.isArray(accounts) && accounts.length, 'Empty remediation request');
  const seen = new Set();
  const selected = [];
  for (const { userId, evidence, reason } of accounts) {
    requireThat(valid(userId) && valid(evidence) && valid(reason) && !seen.has(userId), 'Invalid or duplicate review');
    seen.add(userId);
    const record = snapshot.positions.find((p) => p.userId === userId);
    requireThat(record?.action === 'ELIGIBLE_FOR_REVIEW', 'Missing, changed or quarantined position: ' + userId);
    if (record.positionsBySide.some((p) => p.side === 'SELLER')) {
      const funds = await sellerFunds(tx, userId);
      requireThat(!funds.blocked, 'Seller obligations remain open');
    }
    selected.push({ ...record, action: 'RELEASE', evidence, reason });
  }
  return normalized({ version: 1, database, batchId, accounts: selected });
}

async function execute(tx, mode, input, expected) {
  const [identity] = await tx.$queryRaw`SELECT session_user::text AS login, current_database() AS database`;
  const { login, database } = identity;
  if (mode === 'dry-run') {
    const result = await plan(tx, input, database);
    return input ? { manifest: result, digest: hash(result) } : result;
  }
  const { manifest, digest } = input;
  requireThat(manifest?.version === 1 && manifest.database === database && valid(manifest.batchId)
    && digest === expected && hash(manifest) === digest, 'Manifest, database or digest mismatch');
  const id = manifest.batchId;
  const stored = await tx.remediationBatch.findUnique({
    where: { id }, include: { approvals: { orderBy: { reviewer: 'asc' } }, receipt: true },
  });
  if (stored) {
    requireThat(stored.digest === digest && hash(stored.manifest) === digest, 'Batch identity conflict');
    if (stored.receipt) return { id, digest, alreadyApplied: true, by: stored.receipt.appliedBy };
    if (mode === 'submit') return { id, digest, alreadySubmitted: true };
  } else requireThat(mode === 'submit', 'Submit this exact batch before approval');
  if (mode === 'approve') {
    requireThat(login !== stored.submittedBy, 'Submitter may not approve');
    if (!stored.approvals.some((a) => a.reviewer === login)) {
      await tx.remediationApproval.create({ data: { batchId: id, reviewer: login } });
    }
    return { id, digest, reviewer: login };
  }
  // Never trust a supplied amount, account, event ID or leg. Rebuild under
  // the same serializable snapshot that performs all postings and releases.
  const current = await plan(tx, manifest, database);
  requireThat(hash(current) === digest, 'Stale or modified plan. Generate a new batch.');
  if (mode === 'submit') {
    await tx.remediationBatch.create({ data: { id, manifest, digest, submittedBy: login } });
    return { id, digest, submittedBy: login };
  }
  requireThat(mode === 'apply' && stored.approvals.length >= 2
    && stored.approvals.every((a) => a.reviewer !== login && a.reviewer !== stored.submittedBy),
  'Two independent approvals required');
  const [first, second] = stored.approvals;
  const [{ xid }] = await tx.$queryRaw`SELECT txid_current()::text AS xid`;
  await tx.remediationReceipt.create({ data: { batchId: id, appliedBy: login, transactionId: xid } });
  for (const record of current.accounts) {
    for (const correction of record.corrections) {
      const result = await postJournal(tx, {
        eventType: 'BALANCE_CORRECTION', eventId: correction.eventId, currency: record.currency,
        actorId: null, legs: correction.legs,
      });
      requireThat(!result.idempotentReplay, 'Source already corrected by another operation');
    }
    const change = await tx.legacyWalletReview.updateMany({
      where: { userId: record.userId, releasedAt: null, walletId: record.walletId, snapshot: record.snapshot },
      data: { firstReviewer: first.reviewer, secondReviewer: second.reviewer, evidence: digest, releasedAt: new Date() },
    });
    requireThat(change.count === 1, 'Review changed during application');
  }
  return { id, digest, appliedBy: login, accounts: current.accounts.length };
}

async function main(args) {
  const [mode = 'dry-run', file, digest] = args;
  const dry = mode === 'dry-run';
  requireThat(dry ? args.length <= 2 : ['submit', 'approve', 'apply'].includes(mode)
    && args.length === 3 && /^[a-f0-9]{64}$/.test(digest), 'Invalid mode or missing explicit digest');
  const input = file ? read(file) : null;
  const result = await db.$transaction(async (tx) => {
    if (dry) await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    return execute(tx, mode, input, digest);
  }, { isolationLevel: dry ? 'RepeatableRead' : 'Serializable', timeout: 120000 });
  print(result);
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(error.message + '\n');
    process.exitCode = 1;
  }).finally(() => db.$disconnect());
}
