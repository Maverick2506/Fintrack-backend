const { Account, Transaction, Setting, Budget } = require("../models");
const { Op } = require("sequelize");
const { getTodayString } = require("./accountBalanceService");
const { addCalendarDays, getForecast } = require("./forecastService");
const { toZonedTime } = require("date-fns-tz");
const { getCardStatement, getStatementDueDate } = require("./statementService");
const { shortDate } = require("../utils/shortDate");
const { takePendingPriceAlerts, formatPriceAlert } = require("./alertService");
const { buildMonthClose, previousMonthOf, generateCommentary, digestLines } = require("./monthCloseService");
const { reserveCall, releaseUnanswered } = require("./aiUsageService");
const gemini = require("../routes/gemini");

const LOW_BALANCE_WINDOW_DAYS = 14;
const NO_INCOME_NOTE = "No income in your forecast — log your paycheques or set Expected pay";
// Last pay_title value the digest has mentioned as ignored, so each override is mentioned once
const PAY_OVERRIDE_NOTIFIED_KEY = "pay_title_ignored_notified";

// The no-income note, naming an ignored pay choice when there is one
const noIncomeNote = (forecast) => {
  const ignored = forecast.payOverrideIgnored;
  if (!ignored) return NO_INCOME_NOTE;
  return `No income in your forecast — '${ignored.label}' doesn't look like regular pay (${ignored.reason}). Log your paycheques or set Expected pay`;
};

// One line on a pay choice that's ignored while it isn't a regular series
const payOverrideLine = (forecast) => {
  const ignored = forecast.payOverrideIgnored;
  const using = forecast.paySeries ? `using '${forecast.paySeries.label}' instead` : "it's ignored for now";
  return `ℹ️ Your chosen pay '${ignored.label}' doesn't look like regular pay (${ignored.reason}) — ${using}.`;
};

/**
 * The lowest day below the buffer within the alert window (the next LOW_BALANCE_WINDOW_DAYS days,
 * or the days before the next projected payday if sooner), or null when there's no such dip.
 */
const lowBalanceDip = (forecast) => {
  const windowEnd = addCalendarDays(forecast.today, LOW_BALANCE_WINDOW_DAYS);
  let lowest = null;
  for (const day of forecast.days) {
    if (day.date > windowEnd) break;
    if (forecast.nextPayday && day.date >= forecast.nextPayday) break;
    if (day.balance < forecast.buffer && (!lowest || day.balance < lowest.balance)) {
      lowest = { date: day.date, balance: day.balance };
    }
  }
  return lowest;
};

/**
 * A card's next payment: { date, amount, what }, or null when the card has no due date.
 * With a statement day it is what is left to pay on the statement (its balance, or the planned
 * payment) on the statement's due date. Without one it is the full balance on the next due day: the
 * saved due date is the first one, and nothing moves it forward each month.
 */
const nextCardPayment = async (card, todayStr, dbTx = null) => {
  if (!card.dueDate) return null;
  if (card.statementDay) {
    const statement = await getCardStatement(card, todayStr, dbTx);
    if (!statement?.dueDate) return null;
    const what = statement.plannedPayment === null ? "statement balance" : "planned payment";
    return { date: statement.dueDate, amount: statement.toPay, what };
  }
  const dueDay = Number(String(card.dueDate).split("-")[2]);
  const date = card.dueDate >= todayStr ? card.dueDate : getStatementDueDate(addCalendarDays(todayStr, -1), dueDay);
  return { date, amount: parseFloat(card.initialBalance || 0), what: "balance" };
};

/**
 * Builds the morning summary the Android app shows as a notification (GET /api/alerts/morning).
 * Returns { date, title, message, priority } or null if nothing to report.
 *
 * @param {import("sequelize").Transaction|null} [dbTx=null]
 * @param {{ todayStr?: string }} [options] todayStr overrides "today" (America/Toronto) for tests
 * @returns {Promise<{ date: string, title: string, message: string, priority: "high"|"default" } | null>}
 */
const buildMorningDigest = async (dbTx = null, options = {}) => {
  // options.todayStr overrides "today" (America/Toronto) so tests can use fixed dates
  const todayStr = options.todayStr || getTodayString();
  const threeDaysAhead = addCalendarDays(todayStr, 3);
  const fiveDaysAhead = addCalendarDays(todayStr, 5);

  // 1. Check privacy preference (Setting NOTIFY_DETAIL: "amounts" | "counts")
  const notifyDetailSetting = await Setting.findByPk("NOTIFY_DETAIL", { transaction: dbTx });
  const showAmounts = notifyDetailSetting ? notifyDetailSetting.value !== "counts" : true;

  const sections = [];
  let isHighPriority = false;

  // 2. Bills due in next 3 days (strictly <= 3 days, not 4 days)
  const dueBills = await Transaction.findAll({
    where: {
      isCleared: false,
      type: { [Op.in]: ["EXPENSE", "TRANSFER"] },
      date: {
        [Op.gte]: todayStr,
        [Op.lte]: threeDaysAhead,
      },
    },
    order: [["date", "ASC"]],
    transaction: dbTx,
  });

  if (dueBills.length > 0) {
    const totalBillsAmt = dueBills.reduce(
      (sum, b) => sum + (parseFloat(b.amount) || 0),
      0
    );
    if (showAmounts) {
      sections.push(
        `📅 Bills Due (Next 3 Days): ${dueBills.length} bill(s) totaling $${totalBillsAmt.toFixed(2)}`
      );
      for (const bill of dueBills) {
        sections.push(`  • ${bill.title}: $${parseFloat(bill.amount).toFixed(2)} (due ${shortDate(bill.date)})`);
      }
    } else {
      sections.push(`📅 Bills Due (Next 3 Days): ${dueBills.length} bill(s) due`);
    }
  }

  // 3. Cards with a payment due in the next 5 days and something left to pay
  const cards = await Account.findAll({
    where: { type: "CREDIT_CARD", isActive: { [Op.ne]: false }, dueDate: { [Op.ne]: null } },
    order: [["createdAt", "ASC"]],
    transaction: dbTx,
  });
  const dueCards = [];
  for (const card of cards) {
    const payment = await nextCardPayment(card, todayStr, dbTx);
    if (payment && payment.amount > 0 && payment.date >= todayStr && payment.date <= fiveDaysAhead) {
      dueCards.push({ name: card.name, ...payment });
    }
  }

  if (dueCards.length > 0) {
    sections.push(`💳 Credit Cards Due (Next 5 Days):`);
    for (const card of dueCards) {
      if (showAmounts) {
        sections.push(`  • ${card.name}: $${card.amount.toFixed(2)} ${card.what} (due ${shortDate(card.date)})`);
      } else {
        sections.push(`  • ${card.name} payment due on ${shortDate(card.date)}`);
      }
    }
  }

  // 3b. Price changes the nightly job found since the last digest; each is sent on one day only
  const priceAlerts = await takePendingPriceAlerts(todayStr, dbTx);
  if (priceAlerts.length > 0) {
    sections.push(`💸 Price Changes:`);
    for (const alert of priceAlerts) {
      sections.push(
        showAmounts
          ? `  • ${formatPriceAlert(alert)}`
          : `  • ${alert.title} price went ${alert.to > alert.from ? "up" : "down"}`
      );
    }
  }

  // 3c. On the 1st: the month that just ended (F6), with Gemini's lines when amounts are shown
  if (todayStr.endsWith("-01")) {
    try {
      const close = await buildMonthClose(previousMonthOf(todayStr.slice(0, 7)), todayStr);
      sections.push(`🗓️ ${close.label} close:`);
      sections.push(...digestLines(close, showAmounts));
      if (showAmounts) {
        const commentary = await generateCommentary(close, {
          ai: gemini.getAiClient(),
          generate: gemini.generate,
          reserveCall,
          releaseUnanswered,
          model: gemini.getModels().advice,
          todayStr,
          endpoint: "digest-month-close",
        });
        for (const line of commentary.lines) sections.push(`  💬 ${line}`);
      }
    } catch (err) {
      console.error("Month close error while building digest:", err);
    }
  }

  // 4. Forecast & Low-Balance Alert
  //    With no income in the forecast, every bill looks like a dip, so say that instead.
  //    Otherwise only a dip soon matters: within LOW_BALANCE_WINDOW_DAYS, or before the next
  //    projected payday if that comes first.
  try {
    const forecast = await getForecast(60, dbTx, [], options.todayStr ? { todayStr: options.todayStr } : {});
    if (forecast.incomeSource === "none") {
      sections.push(noIncomeNote(forecast));
    } else {
      const ignored = forecast.payOverrideIgnored;
      if (ignored) {
        const notified = await Setting.findByPk(PAY_OVERRIDE_NOTIFIED_KEY, { transaction: dbTx });
        if (!notified || notified.value !== ignored.title) {
          sections.push(payOverrideLine(forecast));
          await Setting.upsert({ key: PAY_OVERRIDE_NOTIFIED_KEY, value: ignored.title }, { transaction: dbTx });
        }
      }
      const lowest = lowBalanceDip(forecast);
      if (lowest) {
        isHighPriority = true;
        if (showAmounts) {
          sections.push(
            `⚠️ Low Balance Alert: Lowest projected balance is $${lowest.balance.toFixed(2)} on ${shortDate(lowest.date)} (below $${forecast.buffer.toFixed(2)} buffer). Safe to spend is $${forecast.safeToSpend.toFixed(2)}.`
          );
        } else {
          sections.push(
            `⚠️ Low Balance Alert: Projected checking balance dips below buffer on ${shortDate(lowest.date)}.`
          );
        }
      }
    }
  } catch (err) {
    console.error("Forecast error while building digest:", err);
  }

  // 5. Auto-pays and bills sweep processed in the last 24h
  const sweepSetting = await Setting.findByPk("last_sweep_summary", { transaction: dbTx });
  if (sweepSetting && sweepSetting.value) {
    try {
      const sweepData = JSON.parse(sweepSetting.value);
      const hoursAgo = (Date.now() - new Date(sweepData.timestamp).getTime()) / (1000 * 60 * 60);
      if (hoursAgo <= 24 && (sweepData.clearedExpenses > 0 || sweepData.autoPayProcessed > 0)) {
        sections.push(
          `🔄 Daily Sweep Activity: Cleared ${sweepData.clearedExpenses || 0} bill(s) and processed ${sweepData.autoPayProcessed || 0} auto-pay(s).`
        );
      }
    } catch {
      // Ignore parse failure
    }
  }

  // 6. Over-budget categories for the current month
  const budgets = await Budget.findAll({ transaction: dbTx });
  if (budgets.length > 0) {
    const [y, m] = todayStr.split("-").map(Number);
    const startOfMonth = `${y}-${String(m).padStart(2, "0")}-01`;
    const lastDayOfMonth = new Date(y, m, 0).getDate();
    const endOfMonth = `${y}-${String(m).padStart(2, "0")}-${String(lastDayOfMonth).padStart(2, "0")}`;

    const clearedSpending = await Transaction.findAll({
      where: {
        type: "EXPENSE",
        isCleared: true,
        date: { [Op.gte]: startOfMonth, [Op.lte]: endOfMonth },
      },
      attributes: ["category", "amount"],
      transaction: dbTx,
    });

    const categoryTotals = {};
    for (const trx of clearedSpending) {
      const cat = trx.category || "Other";
      categoryTotals[cat] = (categoryTotals[cat] || 0) + (parseFloat(trx.amount) || 0);
    }

    const overBudgets = [];
    for (const b of budgets) {
      const spent = categoryTotals[b.category] || 0;
      const limit = parseFloat(b.monthlyLimit) || 0;
      if (limit > 0 && spent > limit) {
        overBudgets.push({ category: b.category, spent, limit });
      }
    }

    if (overBudgets.length > 0) {
      sections.push(`📊 Over-Budget Alert:`);
      for (const ob of overBudgets) {
        if (showAmounts) {
          sections.push(`  • ${ob.category}: $${ob.spent.toFixed(2)} spent of $${ob.limit.toFixed(2)} limit`);
        } else {
          sections.push(`  • ${ob.category} has exceeded its monthly limit`);
        }
      }
    }
  }

  // 7. Sunday Weekly AI Summary (G16)
  const torontoNow = toZonedTime(new Date(), "America/Toronto");
  const isSunday = torontoNow.getDay() === 0;
  if (isSunday && process.env.GEMINI_API_KEY && sections.length > 0) {
    try {
      const { GoogleGenAI } = require("@google/genai");
      const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
      const prompt = `Maverick has received their morning digest with these points:
${sections.join("\n")}
Provide a 2-sentence encouraging weekly wrap-up highlighting their top focus for this week. Keep it very punchy and concise. No markdown headers or disclaimers.`;
      const aiRes = await ai.models.generateContent({
        model: process.env.GEMINI_MODEL_FAST || "gemini-3.5-flash",
        contents: prompt,
        config: {
          abortSignal: AbortSignal.timeout(6000),
        },
      });
      const summaryText = (aiRes.text || "").trim();
      if (summaryText) {
        sections.push(`💡 Weekly Focus: ${summaryText}`);
      }
    } catch (err) {
      console.error("Sunday AI digest summary error:", err.message);
    }
  }

  // If there's nothing to report, return null (HTTP 204)
  if (sections.length === 0) {
    return null;
  }

  return {
    date: todayStr,
    title: isHighPriority ? "Low balance ahead" : "Your morning summary",
    message: sections.join("\n"),
    priority: isHighPriority ? "high" : "default",
  };
};

module.exports = {
  LOW_BALANCE_WINDOW_DAYS,
  NO_INCOME_NOTE,
  PAY_OVERRIDE_NOTIFIED_KEY,
  noIncomeNote,
  lowBalanceDip,
  nextCardPayment,
  buildMorningDigest,
};
