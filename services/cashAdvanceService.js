const { Account, Transaction } = require("../models");
const { CASH_ADVANCE_CATEGORY } = require("../constants/categories");
const { offsetCheckingHistory, getTodayString } = require("./accountBalanceService");
const { getBalanceAnchor, torontoDate } = require("./balanceAnchorService");
const { getPrimaryCheckingAccount } = require("./checkingService");
const { HttpError } = require("../middleware/errorHandler");

// A cash advance: money borrowed on a credit card and put into Checking. One cleared, one-time
// TRANSFER card -> Checking, so it raises both balances and is neither income nor spending.
const isCashAdvance = (trx) => trx.type === "TRANSFER" && trx.category === CASH_ADVANCE_CATEGORY;

const assertNotFuture = (date, todayStr) => {
  if (date > todayStr) throw new HttpError(400, "A cash advance can't be dated in the future.");
};

// True when the account's balance already includes an advance dated `date`: it was set or synced after
// that date, or on it for an advance added on a later day. Added the same day as the sync, it still counts.
const isIncluded = async (account, trx, date, dbTx) => {
  const anchor = await getBalanceAnchor(account, dbTx);
  if (!anchor || date > anchor) return false;
  return date < anchor || torontoDate(new Date(trx.createdAt)) !== date;
};

/**
 * Moves both balances from what the advance was (`before`) to what it is now (`after`), each
 * { amount, date } or null (not there: before adding or restoring, after deleting). A version that an
 * account's balance already includes counts for 0 on that side. Must run inside dbTx.
 * Returns { checking, card }: whether each balance already includes `after`.
 */
const moveCashAdvance = async (trx, before, after, dbTx) => {
  const round2 = (n) => Math.round(n * 100) / 100;
  const amountOf = (v) => (v ? parseFloat(v.amount) || 0 : 0);
  const sideChange = async (accountId) => {
    const account = accountId ? await Account.findByPk(accountId, { transaction: dbTx }) : null;
    if (!account) return { change: 0, included: false };
    const wasIncluded = before ? await isIncluded(account, trx, before.date, dbTx) : false;
    const included = after ? await isIncluded(account, trx, after.date, dbTx) : false;
    const change = round2((included ? 0 : amountOf(after)) - (wasIncluded ? 0 : amountOf(before)));
    return { change, included };
  };
  const card = await sideChange(trx.fromAccountId);
  const checking = await sideChange(trx.toAccountId);

  if (card.change) {
    await Account.increment("initialBalance", { by: card.change, where: { id: trx.fromAccountId }, transaction: dbTx });
  }
  // Checking is computed from its rows, so it already moved by the full amount: take off the rest
  const computed = round2(amountOf(after) - amountOf(before));
  if (trx.toAccountId) await offsetCheckingHistory(trx.toAccountId, round2(computed - checking.change), dbTx);

  trx.balanceApplied = Boolean(after);
  await trx.save({ fields: ["balanceApplied"], transaction: dbTx });
  return { checking: checking.included, card: card.included };
};

// What moveCashAdvance needs to know about the row as it is now
const advanceState = (trx) => ({ amount: trx.amount, date: trx.date });

/**
 * Records a cash advance. Each side is history when that account's balance was set or synced on or
 * after the date: the balance already includes it and doesn't change.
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
  const alreadyIncluded = await moveCashAdvance(transaction, null, advanceState(transaction), dbTx);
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

module.exports = {
  isCashAdvance,
  recordCashAdvance,
  assertCashAdvanceEdit,
  moveCashAdvance,
  advanceState,
};
