const express = require("express");
const { getBalancesSummary } = require("../services/netWorthService");
const { sequelize, Account, Transaction } = require("../models");
const { Op } = require("sequelize");
const { toZonedTime, format } = require("date-fns-tz");
const { subDays } = require("date-fns");
const authMiddleware = require("../middleware/authMiddleware");
const { validateBody, schemas } = require("../middleware/validate");
const { asyncHandler } = require("../middleware/errorHandler");
const router = express.Router();

router.use(["/dashboard", "/spending-summary", "/trends", "/checking"], authMiddleware);

const TIMEZONE = "America/Toronto";

const formatYMD = (y, mZeroIndexed, d) => {
  const dateObj = new Date(y, mZeroIndexed, d);
  const yr = dateObj.getFullYear();
  const mo = String(dateObj.getMonth() + 1).padStart(2, "0");
  const da = String(dateObj.getDate()).padStart(2, "0");
  return `${yr}-${mo}-${da}`;
};

const {
  getPrimaryCheckingAccount,
  getCheckingActivity,
} = require("../services/checkingService");
const { usesArchivedAccount } = require("../services/accountArchiveService");
const { setBalanceAnchor } = require("../services/balanceAnchorService");
const { getClearedMonthTotals } = require("../services/trendsService");
const { getSinkingFunds } = require("../services/sinkingFundService");
const { getForecast, getManualDebtPaymentsBetween, getUpcomingUntil } = require("../services/forecastService");

router.get(
  "/dashboard",
  asyncHandler(async (req, res) => {
    const nowZoned = toZonedTime(new Date(), TIMEZONE);
    const todayStr = format(nowZoned, "yyyy-MM-dd", { timeZone: TIMEZONE });

    const year = req.query.year
      ? parseInt(req.query.year)
      : nowZoned.getFullYear();
    const month = req.query.month
      ? parseInt(req.query.month) - 1
      : nowZoned.getMonth();

    const startOfMonth = formatYMD(year, month, 1);
    const endOfMonth = formatYMD(year, month + 1, 0);

    const startOfPreviousMonth = formatYMD(year, month - 1, 1);
    const endOfPreviousMonth = formatYMD(year, month, 0);

    const isPastMonth = endOfMonth < todayStr;
    const isCurrentMonth =
      year === nowZoned.getFullYear() && month === nowZoned.getMonth();
    const cashFlowEndOfMonth = isCurrentMonth ? todayStr : endOfMonth;
    const upcomingStartDate = isCurrentMonth ? todayStr : startOfMonth;

    // This month's Upcoming runs from today to the next payday, even when that payday is next month
    // (the same payday Safe to Spend uses). Any other month lists its own bills, start to end.
    const forecast = isCurrentMonth ? await getForecast(60, null, [], { todayStr }) : null;
    const upcomingUntil = isCurrentMonth ? getUpcomingUntil(todayStr, forecast.nextPayday) : null;
    const upcomingEndDate = upcomingUntil || endOfMonth;

    const upcomingBillsQuery = isPastMonth
      ? Promise.resolve([])
      : Transaction.findAll({
          where: {
            type: { [Op.in]: ["EXPENSE", "TRANSFER"] },
            isCleared: false,
            date: { [Op.between]: [upcomingStartDate, upcomingEndDate] },
          },
          order: [["date", "ASC"]],
          include: [
            { model: Account, as: "fromAccount" },
            { model: Account, as: "toAccount" },
          ],
        });

    const checking = await getPrimaryCheckingAccount();

    // Run all independent dashboard queries in parallel (including spendingByCategory) to eliminate extra HTTP round-trips
    const [
      previousMonthIncome,
      previousMonthSpending,
      totalIncome,
      totalSpending,
      upcomingBills,
      debtSummary,
      savingsSummaryRaw,
      creditCardSummary,
      spendingByCategoryRaw,
      balancesSummary,
    ] = await Promise.all([
      Transaction.sum("amount", {
        where: {
          type: "INCOME",
          date: { [Op.between]: [startOfPreviousMonth, endOfPreviousMonth] },
        },
      }),
      Transaction.sum("amount", {
        where: {
          type: "EXPENSE",
          date: { [Op.between]: [startOfPreviousMonth, endOfPreviousMonth] },
        },
      }),
      Transaction.sum("amount", {
        where: {
          type: "INCOME",
          ...(isCurrentMonth ? { isCleared: true } : {}),
          date: { [Op.between]: [startOfMonth, cashFlowEndOfMonth] },
        },
      }),
      Transaction.sum("amount", {
        where: {
          type: "EXPENSE",
          ...(isCurrentMonth ? { isCleared: true } : {}),
          date: { [Op.between]: [startOfMonth, cashFlowEndOfMonth] },
        },
      }),
      upcomingBillsQuery,
      Account.findAll({
        where: {
          type: "DEBT",
          isActive: { [Op.ne]: false },
          initialBalance: { [Op.gt]: 0 },
        },
        order: [["createdAt", "ASC"]],
      }),
      Account.findAll({
        where: { type: "SAVINGS_GOAL", isActive: { [Op.ne]: false } },
        order: [["createdAt", "ASC"]],
      }),
      Account.findAll({
        where: { type: "CREDIT_CARD", isActive: { [Op.ne]: false } },
        order: [["createdAt", "ASC"]],
      }),
      Transaction.findAll({
        attributes: [
          "category",
          [sequelize.fn("SUM", sequelize.col("amount")), "total_amount"],
        ],
        where: {
          type: "EXPENSE",
          isCleared: true,
          date: { [Op.between]: [startOfMonth, endOfMonth] },
        },
        group: ["category"],
        raw: true,
      }),
      getBalancesSummary(null, todayStr),
    ]);

    const cutoff90Days = format(subDays(nowZoned, 90), "yyyy-MM-dd", {
      timeZone: TIMEZONE,
    });
    const goalIds = (savingsSummaryRaw || []).map((g) => g.id);
    const goalContributionMap = {};
    if (goalIds.length > 0) {
      const contributions = await Transaction.findAll({
        attributes: ["toAccountId", "amount"],
        where: {
          toAccountId: { [Op.in]: goalIds },
          isCleared: true,
          date: { [Op.gte]: cutoff90Days },
        },
        raw: true,
      });
      for (const c of contributions) {
        goalContributionMap[c.toAccountId] =
          (goalContributionMap[c.toAccountId] || 0) + (parseFloat(c.amount) || 0);
      }
    }

    // A sinking fund with no target of its own shows its bill's amount and next date
    const sinkingFunds = await getSinkingFunds(todayStr, null, savingsSummaryRaw || []);
    const savingsSummary = (savingsSummaryRaw || []).map((g) => ({
      ...g.toJSON(),
      current_amount: g.initialBalance,
      goal_amount: parseFloat(g.targetAmount) > 0 ? g.targetAmount : sinkingFunds.get(g.id)?.target || g.targetAmount,
      target_date: g.dueDate || sinkingFunds.get(g.id)?.dueDate || null,
      contributedLast90Days:
        Math.round((goalContributionMap[g.id] || 0) * 100) / 100,
      // The sinking fund's monthly amount (the one Safe to Spend plans), or null for a plain goal
      sinkingMonthly: sinkingFunds.get(g.id)?.monthly ?? null,
    }));

    const checkingCurrentBalance = balancesSummary.checking;

    // Each debt paid by hand: its first payment the forecast counts within the same window as the
    // bills (an overdue one is due today). Payments a recurring transfer covers are not offered.
    const upcomingDebtPayments = isPastMonth
      ? []
      : await getManualDebtPaymentsBetween({
          todayStr,
          fromStr: upcomingStartDate,
          toStr: upcomingEndDate,
          forecast,
        });

    const spendingSummary = (spendingByCategoryRaw || []).map((item) => ({
      name: item.category,
      value: parseFloat(item.total_amount),
    }));

    res.json({
      monthlySummary: {
        totalIncome: parseFloat(totalIncome) || 0,
        totalSpending: parseFloat(totalSpending) || 0,
        netFlow:
          (parseFloat(totalIncome) || 0) - (parseFloat(totalSpending) || 0),
        previousMonthNetFlow:
          (parseFloat(previousMonthIncome) || 0) -
          (parseFloat(previousMonthSpending) || 0),
      },
      checkingAccount: {
        id: checking.id,
        name: checking.name,
        initialBalance: parseFloat(checking.initialBalance) || 0,
        currentBalance: checkingCurrentBalance,
      },
      upcomingBills: upcomingBills.filter((b) => !usesArchivedAccount(b)),
      upcomingDebtPayments,
      // The last day the two lists above cover for the current month; null for any other month
      upcomingUntil,
      debtSummary,
      savingsSummary,
      creditCardSummary,
      spendingSummary,
      balancesSummary,
    });
  })
);

router.put(
  "/checking",
  validateBody(schemas.updateChecking),
  asyncHandler(async (req, res) => {
    const checking = await getPrimaryCheckingAccount();

    const nowZoned = toZonedTime(new Date(), TIMEZONE);
    const todayStr = format(nowZoned, "yyyy-MM-dd", { timeZone: TIMEZONE });

    const netCheckingActivity = await getCheckingActivity(
      checking.id,
      todayStr
    );

    const desiredBalance = parseFloat(req.body.balance);
    if (!isNaN(desiredBalance)) {
      const calculatedInitial =
        Math.round((desiredBalance - netCheckingActivity) * 100) / 100;
      checking.initialBalance = calculatedInitial;
      await checking.save({ fields: ["initialBalance", "updatedAt"] });
      // A typed balance includes everything up to today; a bank import treats older rows as history
      await setBalanceAnchor(checking.id, todayStr);
    }

    const currentBalance =
      Math.round(
        ((parseFloat(checking.initialBalance) || 0) + netCheckingActivity) * 100
      ) / 100;

    res.json({
      id: checking.id,
      name: checking.name,
      initialBalance: parseFloat(checking.initialBalance) || 0,
      currentBalance,
    });
  })
);

router.get(
  "/spending-summary",
  asyncHandler(async (req, res) => {
    const nowZoned = toZonedTime(new Date(), TIMEZONE);
    const year = req.query.year
      ? parseInt(req.query.year)
      : nowZoned.getFullYear();
    const month = req.query.month
      ? parseInt(req.query.month) - 1
      : nowZoned.getMonth();
    const startOfMonth = formatYMD(year, month, 1);
    const endOfMonth = formatYMD(year, month + 1, 0);

    const spendingByCategory = await Transaction.findAll({
      attributes: [
        "category",
        [sequelize.fn("SUM", sequelize.col("amount")), "total_amount"],
      ],
      where: {
        type: "EXPENSE",
        isCleared: true,
        date: { [Op.between]: [startOfMonth, endOfMonth] },
      },
      group: ["category"],
      raw: true,
    });

    const formattedData = spendingByCategory.map((item) => ({
      name: item.category,
      value: parseFloat(item.total_amount),
    }));
    res.json(formattedData);
  })
);

router.get(
  "/trends",
  asyncHandler(async (req, res) => {
    const nowZoned = toZonedTime(new Date(), TIMEZONE);
    const baseYear = req.query.year
      ? parseInt(req.query.year)
      : nowZoned.getFullYear();
    const baseMonth = req.query.month
      ? parseInt(req.query.month) - 1
      : nowZoned.getMonth();

    const buckets = [];
    const bucketMap = {};
    for (let i = 5; i >= 0; i--) {
      const d = new Date(baseYear, baseMonth - i, 1);
      const ym = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(
        2,
        "0"
      )}`;
      const entry = {
        ym,
        name: d.toLocaleString("en-US", { month: "short" }),
        income: 0,
        spending: 0,
      };
      buckets.push(entry);
      bucketMap[ym] = entry;
    }

    const windowStart = formatYMD(baseYear, baseMonth - 5, 1);
    const windowEnd = formatYMD(baseYear, baseMonth + 1, 0);

    const months = await getClearedMonthTotals(windowStart, windowEnd);
    for (const [ym, totals] of Object.entries(months)) {
      const bucket = bucketMap[ym];
      if (!bucket) continue;
      bucket.income += totals.income;
      bucket.spending += totals.spending;
    }

    res.json(
      buckets.map(({ name, income, spending }) => ({
        name,
        income: Number(income.toFixed(2)),
        spending: Number(spending.toFixed(2)),
      }))
    );
  })
);

module.exports = router;
