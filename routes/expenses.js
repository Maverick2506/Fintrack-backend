const express = require("express");
const crypto = require("crypto");
const { sequelize, Transaction, Account } = require("../models");
const { Op } = require("sequelize");
const { toZonedTime, format } = require("date-fns-tz");
const authMiddleware = require("../middleware/authMiddleware");
const { validateBody, validateQuery, validateIdParam, schemas } = require("../middleware/validate");
const { asyncHandler, HttpError } = require("../middleware/errorHandler");
const {
  createRecurringExpenses,
  markSeriesRestart,
  markSeriesRowMoved,
  ACTIVE_RECURRENCES,
} = require("./recurring");
const { endSeries, findSeriesRows, findCurrentOccurrence, seriesOf } = require("../services/seriesService");
const { isClientRefConflict } = require("../services/clientRefService");
const {
  payLinkedBill,
  settleCardFundBills,
  reverseFundPayment,
  reverseCardFundPayments,
} = require("../services/sinkingFundService");
const { loadRules, applyRules } = require("../services/ruleService");
const { tagsOf } = require("../utils/transactionTags");
const { buildPayeeList, PAYEE_HISTORY_MONTHS } = require("../services/payeeListService");
const { filterLedgerRows, ledgerCsv, ledgerWindow } = require("../utils/ledgerExport");
const {
  snapshotArchivedBalances,
  assertArchivedBalancesUnchanged,
} = require("../services/accountArchiveService");
const {
  adjustAccountForTransaction,
  getTodayString,
  TIMEZONE,
} = require("../services/accountBalanceService");
const {
  softDeleteTransactions,
  restoreTransactions,
  listTrash,
} = require("../services/trashService");

const {
  isCashAdvance,
  advanceState,
  moveCashAdvance,
  assertCashAdvanceEdit,
} = require("../services/cashAdvanceService");

// Categories POST /expenses takes only with an account: "target" = a card or debt being paid
// (targetAccountId/toAccountId); "card" = charged to a credit card (creditCardId) with no target,
// since a target would make it a payment that lowers the card or debt instead of raising it.
// Interest and adjustments on a debt come from the daily sweep and Sync with statement.
const ACCOUNT_ONLY_CATEGORIES = {
  "Credit Card Payment": "target",
  "Debt Payment": "target",
  Interest: "card",
  Adjustment: "card",
};
const router = express.Router();
router.param("id", validateIdParam);

router.use("/expenses", authMiddleware);

// Response for a create whose clientRef was already saved (an idempotent retry)
const duplicateExpenseResponse = (existing) => ({
  ...existing.toJSON(),
  id: existing.id,
  name: existing.title,
  amount: parseFloat(existing.amount),
  date: existing.date,
  due_date: existing.date,
  category: existing.category,
  is_paid: existing.isCleared,
  isDuplicate: true,
});

// Helper to format YYYY-MM-DD month boundaries cleanly
const getMonthDateRange = (year, month) => {
  const y = parseInt(year);
  const m = parseInt(month);
  const startDate = `${y}-${String(m).padStart(2, "0")}-01`;
  const lastDay = new Date(y, m, 0).getDate();
  const endDate = `${y}-${String(m).padStart(2, "0")}-${String(lastDay).padStart(2, "0")}`;
  return { startDate, endDate };
};

// Generates upcoming rows once the save has committed (N5). Running it inside the save's transaction
// meant a failure could abort that transaction on Postgres, and the commit then rolled back silently.
// The row is already saved here, so a failure is logged and the nightly job fills the gap.
const generateAfterSave = async () => {
  try {
    await createRecurringExpenses();
  } catch (err) {
    console.error("Recurring generation after save failed:", err);
  }
};

// Resolve target Debt or Credit Card account when a transaction is categorized as Debt
const resolvePaydownTargetId = async (
  explicitTargetId,
  category,
  title,
  dbTx = null
) => {
  if (explicitTargetId) {
    const acc = await Account.findByPk(explicitTargetId, {
      transaction: dbTx,
    });
    if (acc) return acc.id;
  }

  if (category === "Debt" && title) {
    const candidates = await Account.findAll({
      where: {
        type: { [Op.in]: ["DEBT", "CREDIT_CARD"] },
        isActive: { [Op.ne]: false },
      },
      transaction: dbTx,
    });
    const normalizedTitle = title.toLowerCase().trim();
    // Prefer exact match first
    const exactMatch = candidates.find(
      (acc) => (acc.name || "").toLowerCase().trim() === normalizedTitle
    );
    if (exactMatch) return exactMatch.id;

    // Second: check if title is formatted as "Payment for <AccountName>" or "Auto-Pay for <AccountName>"
    const prefixMatch = candidates.find((acc) => {
      const accName = (acc.name || "").toLowerCase().trim();
      return (
        accName &&
        (normalizedTitle === `payment for ${accName}` ||
          normalizedTitle === `auto-pay for ${accName}`)
      );
    });
    if (prefixMatch) return prefixMatch.id;
  }

  return null;
};

// Map old "monthly expenses" API shape
router.get(
  "/expenses/monthly",
  validateQuery(schemas.monthQuery),
  asyncHandler(async (req, res) => {
    const { year, month, sortBy = "date", sortOrder = "ASC" } = req.validatedQuery;
    const { startDate, endDate } = getMonthDateRange(year, month);

    const allowedSortBy = ["date", "title", "amount"];
    const sortField =
      sortBy === "due_date" || sortBy === "payment_date"
        ? "date"
        : sortBy === "name"
        ? "title"
        : sortBy;

    if (!allowedSortBy.includes(sortField)) {
      return res.status(400).json({ error: "Invalid sort parameter." });
    }

    const expenses = await Transaction.findAll({
      where: {
        type: "EXPENSE",
        date: { [Op.between]: [startDate, endDate] },
      },
      order: [[sortField, sortOrder.toUpperCase() === "DESC" ? "DESC" : "ASC"]],
    });

    const formatted = expenses.map((e) => ({
      ...e.toJSON(),
      due_date: e.date,
      name: e.title,
      is_paid: e.isCleared,
      targetAccountId: e.toAccountId || null,
    }));
    res.json(formatted);
  })
);

// Category drill-down endpoint for ReportsPage pie chart
router.get(
  "/expenses/category",
  asyncHandler(async (req, res) => {
    const { year, month, category } = req.query;
    if (!year || !month || !category) {
      return res
        .status(400)
        .json({ error: "year, month, and category are required." });
    }

    const { startDate, endDate } = getMonthDateRange(year, month);

    const transactions = await Transaction.findAll({
      where: {
        type: "EXPENSE",
        category,
        date: { [Op.between]: [startDate, endDate] },
      },
      order: [["date", "DESC"]],
      include: [
        { model: Account, as: "fromAccount" },
        { model: Account, as: "toAccount" },
      ],
    });

    const formatted = transactions.map((t) => ({
      id: t.id,
      name: t.title,
      amount: parseFloat(t.amount),
      date: t.date,
      category: t.category,
      is_paid: t.isCleared,
      fromAccount: t.fromAccount ? t.fromAccount.name : null,
      toAccount: t.toAccount ? t.toAccount.name : null,
    }));

    res.json(formatted);
  })
);

// Rows as the Ledger shows them (GET /expenses/all), newest first; where narrows them (e.g. by date)
const loadLedgerRows = async (where = {}) => {
  const found = await Transaction.findAll({
    where,
    order: [
      ["date", "DESC"],
      ["createdAt", "DESC"],
    ],
    include: [
      { model: Account, as: "fromAccount" },
      { model: Account, as: "toAccount" },
    ],
  });
  return found.map((t) => ({
    id: t.id,
    type: t.type.toLowerCase(),
    name: t.title,
    amount: parseFloat(t.amount),
    date: t.date,
    due_date: t.date,
    payment_date: t.type === "INCOME" ? t.date : undefined,
    category: t.category,
    is_paid: t.isCleared,
    balanceApplied: Boolean(t.balanceApplied),
    recurrence: t.recurrence || "none",
    recurringGroupId: t.recurringGroupId || null,
    // Tax fields so editing from the Ledger keeps the tax setting and pre-tax amount (B2)
    isTaxExclusive: Boolean(t.isTaxExclusive),
    taxRate: t.taxRate !== null && t.taxRate !== undefined ? parseFloat(t.taxRate) : null,
    baseAmount:
      t.baseAmount !== null && t.baseAmount !== undefined ? parseFloat(t.baseAmount) : null,
    taxApplied: Boolean(t.taxApplied),
    // Imported from a bank CSV and not yet confirmed in the "Review new" inbox
    needsReview: Boolean(t.needsReview),
    // The id an app gave the row when it saved it, so an app with that save still queued sees it already arrived
    clientRef: t.clientRef || null,
    notes: t.notes || null,
    tags: tagsOf(t),
    fromAccountId: t.fromAccountId || null,
    creditCardId:
      t.fromAccount && t.fromAccount.type === "CREDIT_CARD"
        ? t.fromAccount.id
        : null,
    targetAccountId: t.toAccountId || null,
    fromAccount: t.fromAccount ? t.fromAccount.name : null,
    toAccount: t.toAccount ? t.toAccount.name : null,
    fromAccountType: t.fromAccount ? t.fromAccount.type : null,
    toAccountType: t.toAccount ? t.toAccount.type : null,
    // Archived accounts keep their name in the history
    fromAccountArchived: t.fromAccount ? t.fromAccount.isActive === false : false,
    toAccountArchived: t.toAccount ? t.toAccount.isActive === false : false,
  }));
};

// SQL date range for the Ledger's from/to (inclusive; either may be null)
const dateRangeWhere = (from, to) => {
  if (!from && !to) return {};
  const date = {};
  if (from) date[Op.gte] = from;
  if (to) date[Op.lte] = to;
  return { date };
};

// Whether "Load older" would find anything: a row before from that passes the same filters
const hasRowsBefore = async (from, filters) => {
  const older = { date: { [Op.lt]: from } };
  const { type, category, accountId, tag, needsReview, search } = filters;
  if (!type && !category && !accountId && !tag && !needsReview && !String(search || "").trim()) {
    return (await Transaction.count({ where: older })) > 0;
  }
  return filterLedgerRows(await loadLedgerRows(older), { ...filters, from: null, to: null }).length > 0;
};

// Payees you've used in the last 12 months, for Quick Add: your spelling and usual category per payee
router.get(
  "/expenses/payees",
  asyncHandler(async (req, res) => {
    const today = getTodayString();
    const [y, m, d] = today.split("-").map(Number);
    const since = new Date(Date.UTC(y, m - 1 - PAYEE_HISTORY_MONTHS, d)).toISOString().slice(0, 10);
    const rows = await Transaction.findAll({
      // Up to today: generated upcoming rows of a series aren't uses yet
      where: { type: { [Op.in]: ["EXPENSE", "INCOME"] }, date: { [Op.gte]: since, [Op.lte]: today } },
      attributes: ["title", "type", "category", "date", "createdAt"],
      order: [["date", "DESC"], ["createdAt", "DESC"]],
      raw: true,
    });
    res.json(buildPayeeList(rows));
  })
);

// The Ledger, a page at a time: { rows, hasMore, from, to, reviewCount }. Without from= it is the last
// 3 months plus every upcoming row; "Load older" asks again with an earlier from=. A search (or
// needsReview=true, the Review inbox) reads all history. The other filters (type, category, accountId,
// tag, search, sort) run here too, because JSON columns (tags) can't be filtered the same way on
// SQLite and Postgres. hasMore says rows older than from pass the same filters.
router.get(
  "/expenses/all",
  validateQuery(schemas.ledgerQuery),
  asyncHandler(async (req, res) => {
    const { from, to } = ledgerWindow(req.validatedQuery, getTodayString());
    const filters = { ...req.validatedQuery, from, to };
    const [rows, hasMore, reviewCount] = await Promise.all([
      loadLedgerRows(dateRangeWhere(from, to)).then((found) => filterLedgerRows(found, filters)),
      from ? hasRowsBefore(from, filters) : false,
      // Rows still waiting in Review new, across all history (the Ledger header's "N to review")
      Transaction.count({ where: { needsReview: true } }),
    ]);
    res.json({ rows, hasMore, from, to, reviewCount });
  })
);

// The Ledger's rows as a CSV download, with the same filters as GET /expenses/all. It has no default
// window: without from= it holds all history (the Ledger sends the from= of the rows it has loaded).
router.get(
  "/expenses/export.csv",
  validateQuery(schemas.ledgerQuery),
  asyncHandler(async (req, res) => {
    const { from, to } = req.validatedQuery;
    const rows = filterLedgerRows(await loadLedgerRows(dateRangeWhere(from, to)), req.validatedQuery);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="fintrack-ledger-${getTodayString()}.csv"`);
    res.setHeader("Cache-Control", "no-store");
    // The BOM makes Excel read the file as UTF-8 (arrows, accents)
    res.send(`\uFEFF${ledgerCsv(rows)}`);
  })
);

router.post(
  "/expenses",
  validateBody(schemas.createExpense),
  asyncHandler(async (req, res) => {
    const dbTx = await sequelize.transaction();
    let newExp;
    try {
      const {
        name,
        amount,
        due_date,
        category,
        is_paid,
        creditCardId,
        targetAccountId,
        toAccountId,
        recurrence,
      } = req.body;

      const todayStr = getTodayString();
      const expenseDate = due_date || todayStr;

      // Rules fill in what the client left out: the category, and the card when no account was sent
      const accountSent =
        creditCardId !== undefined || targetAccountId !== undefined || toAccountId !== undefined;
      const ruled = !category || !accountSent ? applyRules(await loadRules(dbTx), name) : {};
      const finalCategory = category || ruled.category || "Other";
      let ruleCardId = null;
      if (!accountSent && ruled.accountId) {
        const ruleAccount = await Account.findByPk(ruled.accountId, { transaction: dbTx });
        if (ruleAccount && ruleAccount.type === "CREDIT_CARD" && ruleAccount.isActive !== false) {
          ruleCardId = ruleAccount.id;
        }
      }

      let [fromAccount] = await Account.findOrCreate({
        where: { name: "Primary Checking" },
        defaults: { type: "CHECKING", initialBalance: 0.0 },
        transaction: dbTx,
      });

      // Resolve whether this expense pays down a specific Debt or Credit Card.
      // Name matching only runs when the client sent no target field at all (e.g. quick add);
      // an explicit null means the user chose "General Debt Expense" (B6).
      const targetFieldSent =
        targetAccountId !== undefined || toAccountId !== undefined;
      const explicitTargetId = targetAccountId || toAccountId || null;
      const resolvedToAccountId =
        targetFieldSent && !explicitTargetId
          ? null
          : await resolvePaydownTargetId(
              explicitTargetId,
              finalCategory,
              name,
              dbTx
            );

      let targetAccount = null;
      if (resolvedToAccountId) {
        targetAccount = await Account.findByPk(resolvedToAccountId, {
          transaction: dbTx,
        });
      }

      const cardId = creditCardId || ruleCardId;
      if (cardId && !resolvedToAccountId) {
        const cardAccount = await Account.findByPk(cardId, {
          transaction: dbTx,
        });
        if (cardAccount) fromAccount = cardAccount;
      }

      // The app's payment, interest and adjustment categories describe money moving on a card or
      // debt. On a plain Checking expense they'd count as everyday spending, so they need one.
      const needsAccount = ACCOUNT_ONLY_CATEGORIES[finalCategory];
      if (needsAccount === "target" && !resolvedToAccountId) {
        await dbTx.rollback();
        return res.status(400).json({
          error: `A ${finalCategory} needs the card or debt it pays.`,
          details: [{ field: "category", message: `${finalCategory} needs targetAccountId or toAccountId` }],
        });
      }
      if (needsAccount === "card" && (resolvedToAccountId || fromAccount.type !== "CREDIT_CARD")) {
        await dbTx.rollback();
        return res.status(400).json({
          error: `${finalCategory} is charged to a credit card. Send the card as creditCardId, with no target account.`,
          details: [{ field: "category", message: `${finalCategory} needs creditCardId and no targetAccountId/toAccountId` }],
        });
      }

      // Default to cleared (paid) if expense date is today or in the past, unless explicitly specified
      const isCleared =
        is_paid !== undefined ? Boolean(is_paid) : expenseDate <= todayStr;

      const rawAmount = parseFloat(amount);
      const taxRateNum =
        req.body.taxRate !== undefined && req.body.taxRate !== null
          ? parseFloat(req.body.taxRate)
          : null;
      const isTaxExclusive = Boolean(
        req.body.isTaxExclusive && taxRateNum && taxRateNum > 0
      );

      let effectiveAmount = rawAmount;
      let taxApplied = false;

      // If marked paid/cleared immediately and isTaxExclusive is true, apply tax immediately
      if (isCleared && isTaxExclusive) {
        effectiveAmount =
          Math.round(rawAmount * (1 + taxRateNum / 100) * 100) / 100;
        taxApplied = true;
      }

      // Payments toward a credit card or debt are TRANSFERs: they move money to an account you owe,
      // so they are not spending (C5). Card purchases are already counted when charged.
      const isCreditCardPayment =
        targetAccount && targetAccount.type === "CREDIT_CARD";
      const isDebtPayment = targetAccount && targetAccount.type === "DEBT";
      const trxType =
        isCreditCardPayment || isDebtPayment ? "TRANSFER" : "EXPENSE";
      const trxCategory =
        isCreditCardPayment && finalCategory === "Debt"
          ? "Credit Card Payment"
          : finalCategory;

      // Phase L: Idempotent clientRef check
      if (req.body.clientRef) {
        // A deleted row still holds its clientRef in the unique index, so look in the Trash too
        const existing = await Transaction.findOne({
          where: { clientRef: req.body.clientRef },
          paranoid: false,
          transaction: dbTx,
        });
        if (existing) {
          await dbTx.rollback();
          return res.status(200).json(duplicateExpenseResponse(existing));
        }
      }

      const isRecurring = recurrence && recurrence !== "none";
      const finalRecurringGroupId =
        req.body.recurringGroupId || (isRecurring ? crypto.randomUUID() : null);

      newExp = await Transaction.create(
        {
          title: name,
          amount: effectiveAmount,
          baseAmount: rawAmount,
          isTaxExclusive,
          taxRate: taxRateNum,
          taxApplied,
          date: expenseDate,
          type: trxType,
          category: trxCategory,
          isCleared,
          recurrence: recurrence || "none",
          recurringGroupId: finalRecurringGroupId,
          fromAccountId: fromAccount.id,
          toAccountId: resolvedToAccountId,
          clientRef: req.body.clientRef || null,
          notes: req.body.notes ?? null,
          tags: req.body.tags ?? null,
        },
        { transaction: dbTx }
      );

      // Apply balance change on Credit Card (charge) or Debt/Credit Card (paydown) if cleared
      await adjustAccountForTransaction(newExp, 1, dbTx, req.body.applyToBalance === true);

      await dbTx.commit();
    } catch (error) {
      await dbTx.rollback();
      // Two requests with the same clientRef raced past the check above and this one
      // lost on the unique index: the other request saved it, so return that row.
      if (req.body.clientRef && isClientRefConflict(error)) {
        const existing = await Transaction.findOne({
          where: { clientRef: req.body.clientRef },
          paranoid: false,
        });
        if (existing) {
          return res.status(200).json(duplicateExpenseResponse(existing));
        }
      }
      throw error;
    }

    if (newExp.recurrence && newExp.recurrence !== "none") {
      await generateAfterSave();
    }
    res.status(201).json(newExp);
  })
);

router.put(
  "/expenses/:id",
  validateQuery(schemas.dryRunQuery),
  validateBody(schemas.updateExpense),
  asyncHandler(async (req, res) => {
    // dryRun runs the whole update, reports what it would do (seriesEnded, removedUpcomingCount,
    // removedUpcomingTotal) and rolls back, so the client can confirm with exact numbers (R4)
    const dryRun = ["1", "true"].includes(req.validatedQuery.dryRun);
    const dbTx = await sequelize.transaction();
    let updated;
    try {
      const trx = await Transaction.findByPk(req.params.id, {
        transaction: dbTx,
      });
      if (!trx) {
        await dbTx.rollback();
        return res.status(404).json({ error: "Transaction not found" });
      }

      assertCashAdvanceEdit(trx, req.body);

      const archivedBefore = await snapshotArchivedBalances(dbTx);
      const wasCleared = Boolean(trx.isCleared);
      const wasBalanceApplied = Boolean(trx.balanceApplied);
      // A cash advance moves two balances, each by its own last sync (moveCashAdvance, below)
      const advanceBefore = isCashAdvance(trx) ? advanceState(trx) : null;
      // Reverse old transaction's effect on any linked credit card / debt / savings account
      if (!advanceBefore) await adjustAccountForTransaction(trx, -1, dbTx);

      let fromAccountId = trx.fromAccountId;
      // Interest and statement-sync rows are charged to a debt. The edit form only knows cards, so an
      // empty card keeps the debt instead of moving the charge to Checking.
      const fromDebt =
        trx.fromAccountId &&
        (await Account.findByPk(trx.fromAccountId, { transaction: dbTx }))?.type === "DEBT";
      // A row with no from-account (a card payment or refund from a card statement import, a statement-sync
      // Adjustment) keeps none too: an empty card in the form means "not a card", not "from Checking".
      const keepFrom = fromDebt || !trx.fromAccountId;
      if (req.body.creditCardId !== undefined && !(keepFrom && !req.body.creditCardId)) {
        if (req.body.creditCardId) {
          fromAccountId = req.body.creditCardId;
        } else {
          const [checking] = await Account.findOrCreate({
            where: { name: "Primary Checking" },
            defaults: { type: "CHECKING", initialBalance: 0.0 },
            transaction: dbTx,
          });
          fromAccountId = checking.id;
        }
      }

      const nextTitle = req.body.name || trx.title;
      const nextCategory = req.body.category || trx.category;

      let nextToAccountId = trx.toAccountId;
      const hasExplicitTarget =
        req.body.targetAccountId !== undefined ||
        req.body.toAccountId !== undefined;
      const explicitTarget =
        req.body.targetAccountId !== undefined
          ? req.body.targetAccountId
          : req.body.toAccountId;

      if (hasExplicitTarget && explicitTarget) {
        nextToAccountId = await resolvePaydownTargetId(
          explicitTarget,
          nextCategory,
          nextTitle,
          dbTx
        );
      } else if (hasExplicitTarget && !explicitTarget) {
        if (nextCategory === "Debt") {
          // User explicitly chose "General Debt Expense": do not re-link by name (B6)
          nextToAccountId = null;
        } else if (
          ["Credit Card Payment", "Savings Transfer", "Savings"].includes(
            nextCategory
          ) ||
          (trx.type === "TRANSFER" && nextCategory === trx.category)
        ) {
          // Preserve existing toAccountId for savings/card payments, and for transfers whose category is unchanged, when target is unset
          nextToAccountId = trx.toAccountId;
        } else {
          nextToAccountId = null;
        }
      } else if (nextCategory === "Debt" && !nextToAccountId) {
        nextToAccountId = await resolvePaydownTargetId(
          null,
          nextCategory,
          nextTitle,
          dbTx
        );
      }

      let targetAccount = null;
      if (nextToAccountId) {
        targetAccount = await Account.findByPk(nextToAccountId, {
          transaction: dbTx,
        });
      }

      const isCreditCardPayment =
        targetAccount && targetAccount.type === "CREDIT_CARD";
      const isDebtPayment =
        targetAccount && targetAccount.type === "DEBT";

      // A former card/debt payment that no longer targets any account becomes ordinary spending.
      // Other transfers (e.g. savings contributions) keep their type (C4).
      let wasPaydown = false;
      if (trx.type === "TRANSFER" && trx.toAccountId && !nextToAccountId) {
        const prevTarget = await Account.findByPk(trx.toAccountId, {
          transaction: dbTx,
        });
        wasPaydown = Boolean(
          prevTarget && ["CREDIT_CARD", "DEBT"].includes(prevTarget.type)
        );
      }

      const nextType =
        isCreditCardPayment || isDebtPayment
          ? "TRANSFER"
          : req.body.type
          ? String(req.body.type).toUpperCase()
          : wasPaydown
          ? "EXPENSE"
          : trx.type;

      const nextIsCleared =
        req.body.is_paid !== undefined
          ? Boolean(req.body.is_paid)
          : trx.isCleared;

      const nextIsTaxExclusive =
        req.body.isTaxExclusive !== undefined
          ? Boolean(req.body.isTaxExclusive)
          : Boolean(trx.isTaxExclusive);

      const nextTaxRate =
        req.body.taxRate !== undefined
          ? req.body.taxRate !== null
            ? parseFloat(req.body.taxRate)
            : null
          : trx.taxRate !== null && trx.taxRate !== undefined
          ? parseFloat(trx.taxRate)
          : null;

      let nextBaseAmount;
      if (req.body.baseAmount !== undefined && req.body.baseAmount !== null) {
        nextBaseAmount = parseFloat(req.body.baseAmount);
      } else if (req.body.amount !== undefined && req.body.amount !== null) {
        if (
          trx.isTaxExclusive &&
          trx.taxApplied &&
          parseFloat(req.body.amount) === parseFloat(trx.amount) &&
          trx.baseAmount !== null &&
          trx.baseAmount !== undefined
        ) {
          // Caller passed the existing tax-inclusive total amount without intending to compound tax
          nextBaseAmount = parseFloat(trx.baseAmount);
        } else {
          // Caller explicitly supplied a new amount for this tax-exclusive expense; treat it as the new pre-tax baseAmount
          nextBaseAmount = parseFloat(req.body.amount);
        }
      } else if (trx.baseAmount !== null && trx.baseAmount !== undefined) {
        nextBaseAmount = parseFloat(trx.baseAmount);
      } else {
        nextBaseAmount = parseFloat(trx.amount);
      }

      let nextTaxApplied = false;
      let nextAmount = nextBaseAmount;

      if (nextIsTaxExclusive && nextTaxRate && nextTaxRate > 0) {
        if (nextIsCleared) {
          nextAmount =
            Math.round(nextBaseAmount * (1 + nextTaxRate / 100) * 100) / 100;
          nextTaxApplied = true;
        } else {
          nextAmount = nextBaseAmount;
          nextTaxApplied = false;
        }
      } else {
        nextAmount =
          req.body.amount !== undefined && req.body.amount !== null
            ? parseFloat(req.body.amount)
            : parseFloat(trx.amount);
        nextBaseAmount = null;
        nextTaxApplied = false;
      }

      // A refund is negative spending (bank import): the form edits its size, and it stays negative
      // while it is still an expense
      if (parseFloat(trx.amount) < 0) {
        nextAmount = nextType === "EXPENSE" ? -Math.abs(nextAmount) : Math.abs(nextAmount);
      }

      const nextRecurrence =
        req.body.recurrence !== undefined ? req.body.recurrence : trx.recurrence;
      let nextRecurringGroupId = trx.recurringGroupId;
      if (req.body.recurringGroupId !== undefined) {
        nextRecurringGroupId = req.body.recurringGroupId;
      }
      // A recurring row always belongs to a series id: a row without one is a single row, not a series
      if (nextRecurrence && nextRecurrence !== "none" && !nextRecurringGroupId) {
        nextRecurringGroupId = crypto.randomUUID();
      }

      // A trashed occurrence still holds its date in the series' unique index; say so instead of the
      // generic "another occurrence" 409, since nothing shows on that date
      const nextDate = req.body.due_date || req.body.payment_date || trx.date;
      if (nextRecurringGroupId && nextDate !== trx.date) {
        const trashedOnDate = await Transaction.findOne({
          where: {
            recurringGroupId: nextRecurringGroupId,
            date: nextDate,
            id: { [Op.ne]: trx.id },
            deletedAt: { [Op.ne]: null },
          },
          paranoid: false,
          transaction: dbTx,
        });
        if (trashedOnDate) {
          throw new HttpError(
            409,
            `A deleted occurrence of this series in the Trash holds ${nextDate}. Restore it, or pick another date.`,
            { trashedId: trashedOnDate.id }
          );
        }
      }

      const prevRecurrence = trx.recurrence;
      const prevDate = trx.date;
      const prevGroupId = trx.recurringGroupId;
      await trx.update(
        {
          title: nextTitle,
          amount: nextAmount,
          baseAmount: nextBaseAmount,
          isTaxExclusive: nextIsTaxExclusive,
          taxRate: nextTaxRate,
          taxApplied: nextTaxApplied,
          date: req.body.due_date || req.body.payment_date || trx.date,
          type: nextType,
          category:
            isCreditCardPayment && nextCategory === "Debt"
              ? "Credit Card Payment"
              : nextCategory,
          isCleared: nextIsCleared,
          recurrence: nextRecurrence,
          recurringGroupId: nextRecurringGroupId,
          fromAccountId,
          toAccountId: nextToAccountId,
          // Left out of the body: unchanged. null clears them.
          ...(req.body.notes !== undefined ? { notes: req.body.notes } : {}),
          ...(req.body.tags !== undefined ? { tags: req.body.tags } : {}),
        },
        { transaction: dbTx }
      );

      // One-time on a series row changes only that row (B3), except on the series' *current*
      // occurrence (the newest row dated today or earlier, or the first row if none has come due)
      // when that row was recurring: then the series ends through the shared path (endSeries), which
      // removes its unpaid rows after today and stops every row, Trash included. A row that is
      // already One-time can't end the series this way; POST /recurring/:id/end does.
      let seriesEnded = false;
      let removedUpcomingCount = 0;
      let removedUpcomingTotal = 0;
      const wasRecurring = prevRecurrence && prevRecurrence !== "none";
      if (wasRecurring && nextRecurrence === "none") {
        const series = seriesOf(trx);
        const todayStr = getTodayString();
        const currentOccurrence = findCurrentOccurrence(
          await findSeriesRows(series, dbTx),
          todayStr
        );
        if (currentOccurrence && currentOccurrence.id === trx.id) {
          const ended = await endSeries(series, {
            keepIds: [trx.id],
            todayStr,
            requireRecurring: false,
            dbTx,
          });
          seriesEnded = true;
          removedUpcomingCount = ended.removedUpcomingCount;
          removedUpcomingTotal = ended.removedUpcomingTotal;
        }
      }

      // A series row moved off its date keeps the slot it first held, so the generator does not fill
      // it (the newest row moved earlier and set to One-time would be charged twice). Moving it back
      // clears the slot (markSeriesRowMoved).
      if (prevGroupId && prevDate !== trx.date) {
        await markSeriesRowMoved(prevGroupId, trx.id, prevDate, trx.date, dbTx);
      }

      // Restarting an ended series (a row set back to recurring when no other row of its series still
      // recurs): it generates from today on, with no backfill of the occurrences it missed
      const isRecurringNow = nextRecurrence && nextRecurrence !== "none";
      if (!wasRecurring && isRecurringNow && nextRecurringGroupId) {
        const stillRecurring = await Transaction.count({
          where: {
            recurringGroupId: nextRecurringGroupId,
            id: { [Op.ne]: trx.id },
            recurrence: { [Op.in]: ACTIVE_RECURRENCES },
          },
          transaction: dbTx,
        });
        if (stillRecurring === 0) {
          await markSeriesRestart(nextRecurringGroupId, getTodayString(), dbTx);
        }
      }

      // Apply updated transaction's effect on linked account, preserving applied status if it had already been applied
      // or if transitioning from unpaid to paid (e.g. overdue bill paid manually)
      if (advanceBefore) {
        await moveCashAdvance(trx, advanceBefore, advanceState(trx), dbTx);
      } else {
        await adjustAccountForTransaction(
          trx,
          1,
          dbTx,
          wasBalanceApplied || (!wasCleared && nextIsCleared)
        );
      }

      // A bill a savings goal saves for, just marked paid: pay it from the goal when asked
      // ("Pay from <fund>"), then roll recurring funds on to the next charge
      let sinkingFund = null;
      const billJustPaid = !wasCleared && nextIsCleared && trx.type === "EXPENSE";
      if (req.body.payFromGoalId && !billJustPaid) {
        throw new HttpError(400, "A savings goal can only pay a bill as it is marked paid.");
      }
      if (billJustPaid && trx.recurringGroupId) {
        sinkingFund = await payLinkedBill(
          trx,
          { payFromGoalId: req.body.payFromGoalId || null },
          getTodayString(),
          dbTx
        );
      }
      // A card payment just marked paid: the bills on it that savings goals save for are paid from
      // them as the "Use $X from <fund>" boxes say (fundBills)
      let cardFunds = null;
      const paymentJustPaid = !wasCleared && nextIsCleared && trx.toAccountId && ["EXPENSE", "TRANSFER"].includes(trx.type);
      if (req.body.fundBills) {
        const card = paymentJustPaid ? await Account.findByPk(trx.toAccountId, { transaction: dbTx }) : null;
        if (!card || card.type !== "CREDIT_CARD") {
          throw new HttpError(400, "Savings goals can only pay bills as a card payment is marked paid.");
        }
        cardFunds = await settleCardFundBills(card, trx, req.body.fundBills, getTodayString(), dbTx);
      }
      // Un-marked: what a fund paid for this bill (or for the bills on this card payment) goes back,
      // and the goals return to the charge they were saving for
      let fundReversed = null;
      if (wasCleared && !nextIsCleared) {
        const back = ((await reverseFundPayment(trx.id, dbTx)) || 0) + (await reverseCardFundPayments(trx.id, dbTx));
        fundReversed = Math.round(back * 100) / 100;
      }
      await assertArchivedBalancesUnchanged(archivedBefore, dbTx);

      updated = {
        ...trx.toJSON(),
        seriesEnded,
        removedUpcomingCount,
        removedUpcomingTotal,
        sinkingFund,
        cardFunds,
        fundReversed,
      };
      if (dryRun) {
        await dbTx.rollback();
        return res.json({ ...updated, dryRun: true });
      }
      await dbTx.commit();
    } catch (error) {
      if (!dbTx.finished) await dbTx.rollback();
      throw error;
    }

    if (req.body.recurrence && req.body.recurrence !== "none") {
      await generateAfterSave();
    }
    res.json(updated);
  })
);

router.post(
  "/expenses/bulk-delete",
  validateBody(schemas.bulkDelete),
  asyncHandler(async (req, res) => {
    const dbTx = await sequelize.transaction();
    try {
      const { ids } = req.body;

      const toDelete = await Transaction.findAll({
        where: { id: { [Op.in]: ids } },
        transaction: dbTx,
      });

      // Balances come off now; the rows go to the Trash and POST /expenses/restore brings them back
      const deletedCount = await softDeleteTransactions(toDelete, dbTx);

      await dbTx.commit();
      res.json({ deletedCount, ids: toDelete.map((t) => t.id) });
    } catch (error) {
      await dbTx.rollback();
      throw error;
    }
  })
);

router.delete(
  "/expenses/:id",
  asyncHandler(async (req, res) => {
    const dbTx = await sequelize.transaction();
    try {
      const trx = await Transaction.findByPk(req.params.id, {
        transaction: dbTx,
      });
      if (!trx) {
        await dbTx.rollback();
        return res.status(404).json({ error: "Transaction not found" });
      }

      await softDeleteTransactions([trx], dbTx);

      await dbTx.commit();
      res.status(204).send();
    } catch (error) {
      await dbTx.rollback();
      throw error;
    }
  })
);

// Trash: deleted rows (purged 30 days after their delete), newest delete first
router.get(
  "/expenses/trash",
  asyncHandler(async (req, res) => {
    res.json(await listTrash());
  })
);

// Undo / Restore from Trash: brings rows back and re-applies the balance their delete took off
router.post(
  "/expenses/restore",
  validateBody(schemas.restoreExpenses),
  asyncHandler(async (req, res) => {
    const dbTx = await sequelize.transaction();
    let result;
    try {
      result = await restoreTransactions(req.body.ids, dbTx);
      await dbTx.commit();
    } catch (error) {
      await dbTx.rollback();
      throw error;
    }
    const { restored, moved, refused } = result;
    // A restored row may be the newest of a series again (runs after commit, like every save)
    if (restored.some((t) => t.recurrence && t.recurrence !== "none")) {
      await generateAfterSave();
    }
    // moved: unpaid rows put on Checking because their account is archived; refused: left in the Trash
    res.json({ restoredCount: restored.length, ids: restored.map((t) => t.id), moved, refused });
  })
);

module.exports = router;
