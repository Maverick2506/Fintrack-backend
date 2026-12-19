const { Transaction } = require("../models");
const { CASH_ADVANCE_CATEGORY } = require("../constants/categories");
const { applyImportedRow, getTodayString } = require("./accountBalanceService");
const { getBalanceAnchor } = require("./balanceAnchorService");
const { getPrimaryCheckingAccount } = require("./checkingService");
const { HttpError } = require("../middleware/errorHandler");

// A cash advance: money borrowed on a credit card and put into Checking. One cleared, one-time
// TRANSFER card -> Checking, so it raises both balances and is neither income nor spending.
const isCashAdvance = (trx) => trx.type === "TRANSFER" && trx.category === CASH_ADVANCE_CATEGORY;

const assertNotFuture = (date, todayStr) => {
  if (date > todayStr) throw new HttpError(400, "A cash advance can't be dated in the future.");
};

/**
 * Records a cash advance. Like a bank import, each side is history when that account's balance was
 * set or synced on or after the date: the balance already includes it and doesn't change.
 * Returns { transaction, alreadyIncluded: { checking, card } }. Must run inside dbTx.
 */
const recordCashAdvance = async (card, { amount, date, name, clientRef, notes, tags }, dbTx) => {
  if (card.isActive === false) {
    throw new HttpError(409, "This card is archived, so its balance can't change.");
  }
  const todayStr = getTodayString();
  const advanceDate = date || todayStr;
  assertNotFuture(advanceDate, todayStr);
  const checking = await getPrimaryCheckingAccount(dbTx);
  // Synced today, then an advance today: the sync came first, so today's advance still counts
  const includes = async (account) => {
    const anchor = advanceDate < todayStr ? await getBalanceAnchor(account, dbTx) : null;
    return Boolean(anchor && advanceDate <= anchor);
  };
  const alreadyIncluded = { checking: await includes(checking), card: await includes(card) };

  const transaction = await Transaction.create(
    {
      title: name || `Cash advance from ${card.name}`,
      amount,
      date: advanceDate,
      type: "TRANSFER",
      category: CASH_ADVANCE_CATEGORY,
      isCleared: true,
      recurrence: "none",
      fromAccountId: card.id,
      toAccountId: checking.id,
      clientRef: clientRef || null,
      notes: notes ?? null,
      tags: tags ?? null,
    },
    { transaction: dbTx }
  );
  await applyImportedRow(
    transaction,
    checking.id,
    { checkingHistory: alreadyIncluded.checking, storedHistory: alreadyIncluded.card },
    dbTx
  );
  return { transaction, alreadyIncluded };
};

/**
 * Checks an edit (PUT /expenses/:id). A cash advance keeps its card, category and paid state: only
 * its name, amount, date, notes and tags change. No other row can become one, since it would move
 * only one of the two balances.
 */
const assertCashAdvanceEdit = (trx, body) => {
  if (!isCashAdvance(trx)) {
    if (String(body.category || "").trim().toLowerCase() === CASH_ADVANCE_CATEGORY.toLowerCase()) {
      throw new HttpError(400, "Add a cash advance from its credit card instead of changing another transaction into one.");
    }
    return;
  }
  const target = body.targetAccountId !== undefined ? body.targetAccountId : body.toAccountId;
  const changes =
    (body.category !== undefined && body.category !== CASH_ADVANCE_CATEGORY) ||
    (body.creditCardId !== undefined && body.creditCardId !== trx.fromAccountId) ||
    (Boolean(target) && target !== trx.toAccountId) ||
    body.is_paid === false ||
    (body.recurrence !== undefined && body.recurrence !== "none") ||
    body.isTaxExclusive === true;
  if (changes) {
    throw new HttpError(
      400,
      "Only a cash advance's name, amount, date, notes and tags can change. Delete it and add it again for anything else."
    );
  }
  assertNotFuture(body.due_date || body.payment_date || trx.date, getTodayString());
  // Already checked against this row; left in, they'd be read as a card charge or a payment
  delete body.creditCardId;
  delete body.targetAccountId;
  delete body.toAccountId;
};

module.exports = { isCashAdvance, recordCashAdvance, assertCashAdvanceEdit };
