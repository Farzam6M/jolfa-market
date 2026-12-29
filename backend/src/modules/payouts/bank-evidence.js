const ApiError = require('../../utils/ApiError');
const { LEDGER_CURRENCY } = require('../ledger/ledger.constants');

// Provider boundary: read only independently imported FINAL records.
// No external I/O, callback payload, UI data or environment switch can
// manufacture a result. Absence, ambiguity and pending all remain reserved.
async function readFinalEvidence(tx, payout, proposal, evidenceId) {
  const proof = await tx.payoutBankEvidence.findUnique({ where: { payoutId: payout.id } });
  if (!proof || proof.id !== evidenceId || proof.outcome !== proposal.outcome
    || proof.bankReference !== proposal.bankReference || proof.evidence !== proposal.evidence
    || !proof.amount.eq(payout.amount) || proof.currency !== LEDGER_CURRENCY
    || proof.bankIban !== payout.bankIban || !proof.source || !proof.sourceEvent
    || !/^[0-9a-f]{64}$/.test(proof.artifactDigest)
    || proof.verifiedAt < (payout.dispatchAt || payout.approvedAt) || proof.verifiedAt > proof.importedAt) {
    throw ApiError.conflict('Independent final evidence missing or inconsistent. Reservation retained.');
  }
  const negative = await tx.payoutNonPayment.findUnique({ where: { payoutId: payout.id } });
  if (proof.outcome === 'FAILED') {
    if (!payout.investigationAt || !negative || negative.bankReference !== proof.bankReference
      || negative.evidence !== proof.evidence || negative.currency !== proof.currency
      || !negative.amount.eq(proof.amount) || negative.bankIban !== proof.bankIban
      || negative.verifiedAt < (payout.dispatchAt || payout.approvedAt) || negative.verifiedAt > new Date()) {
      throw ApiError.conflict('Final non-payment evidence required');
    }
  } else if (proof.outcome !== 'PROCESSED' || negative) throw ApiError.conflict('Conflicting bank outcomes');
  return proof;
}

module.exports = { readFinalEvidence };
