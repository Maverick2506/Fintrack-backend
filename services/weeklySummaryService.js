const { Transaction, Setting } = require("../models");
const { Op } = require("sequelize");
const { addCalendarDays } = require("./forecastService");
const { getClearedMonthTotals } = require("./trendsService");
const { shortDate } = require("../utils/shortDate");

// The weekly part of Sunday's morning summary: last week's spending, the bills of the week ahead and a
// short focus from Gemini. The facts come from FinTrack itself, so there is a weekly summary every
// Sunday, also when nothing is due or Gemini doesn't answer.

const WEEKLY_HEADING = "📆 Your Week:";
// The focus Gemini wrote today, so opening the summary again doesn't spend another call
const FOCUS_KEY = "weekly_focus";
const TOP_CATEGORIES = 2;

const round2 = (n) => Math.round(n * 100) / 100;
const money = (n) => `$${n.toFixed(2)}`;
const isSunday = (dateStr) => new Date(`${dateStr}T00:00:00Z`).getUTCDay() === 0;

/** Cleared spending from startDate to endDate (refunds subtract; transfers and balance fixes don't count) */
const getSpending = async (startDate, endDate) => {
  let total = 0;
  const byCategory = {};
  for (const month of Object.values(await getClearedMonthTotals(startDate, endDate))) {
    total += month.spending;
    for (const [category, amount] of Object.entries(month.byCategory)) {
      byCategory[category] = (byCategory[category] || 0) + amount;
    }
  }
  return { total: round2(total), byCategory };
};

/** The week that ended yesterday, compared with the one before it, and the seven days from today */
const buildWeek = async (todayStr, forecast = null, dbTx = null) => {
  const from = addCalendarDays(todayStr, -7);
  const to = addCalendarDays(todayStr, -1);
  const [week, before, bills] = await Promise.all([
    getSpending(from, to),
    getSpending(addCalendarDays(todayStr, -14), addCalendarDays(todayStr, -8)),
    Transaction.findAll({
      attributes: ["amount"],
      where: {
        isCleared: false,
        type: { [Op.in]: ["EXPENSE", "TRANSFER"] },
        date: { [Op.between]: [todayStr, addCalendarDays(todayStr, 6)] },
      },
      raw: true,
      transaction: dbTx,
    }),
  ]);
  const topCategories = Object.entries(week.byCategory)
    .map(([category, amount]) => ({ category, amount: round2(amount) }))
    .filter((c) => c.amount > 0)
    .sort((a, b) => b.amount - a.amount || a.category.localeCompare(b.category))
    .slice(0, TOP_CATEGORIES);
  const hasIncome = Boolean(forecast && forecast.incomeSource !== "none");
  return {
    from,
    to,
    spent: week.total,
    previousSpent: before.total,
    topCategories,
    bills: { count: bills.length, total: round2(bills.reduce((sum, b) => sum + (parseFloat(b.amount) || 0), 0)) },
    safeToSpend: hasIncome ? forecast.safeToSpend : null,
    nextPayday: hasIncome ? forecast.nextPayday || null : null,
  };
};

const weekLines = (week, showAmounts) => {
  const dates = `${shortDate(week.from)} – ${shortDate(week.to)}`;
  const difference = round2(week.spent - week.previousSpent);
  const size = showAmounts ? `${money(Math.abs(difference))} ` : "";
  const change =
    difference === 0
      ? "the same as the week before"
      : `${size}${difference > 0 ? "more" : "less"} than the week before`;

  const lines = [WEEKLY_HEADING];
  if (week.spent <= 0) lines.push(`  • No spending (${dates})`);
  else if (showAmounts) lines.push(`  • Spent ${money(week.spent)} (${dates}), ${change}`);
  else lines.push(`  • Spent ${change} (${dates})`);

  if (week.topCategories.length > 0) {
    const names = week.topCategories.map((c) => (showAmounts ? `${c.category} ${money(c.amount)}` : c.category));
    lines.push(`  • Most went to ${names.join(" and ")}`);
  }

  const { count, total } = week.bills;
  if (count === 0) lines.push("  • No bills in the next 7 days");
  else lines.push(`  • Next 7 days: ${count} ${count === 1 ? "bill" : "bills"}${showAmounts ? ` totaling ${money(total)}` : ""}`);

  if (showAmounts && week.safeToSpend !== null) {
    const until = week.nextPayday ? ` until ${shortDate(week.nextPayday)}` : "";
    lines.push(`  • Safe to spend: ${money(week.safeToSpend)}${until}`);
  }
  return lines;
};

const readFocus = async (todayStr, showAmounts) => {
  const saved = await Setting.findByPk(FOCUS_KEY);
  try {
    const focus = JSON.parse(saved?.value || "null");
    return focus?.date === todayStr && focus.showAmounts === showAmounts ? focus.text : null;
  } catch {
    return null;
  }
};

/** Gemini's two sentences for the week ahead, or null (no key, daily limit reached, or no answer) */
const getWeeklyFocus = async (points, { ai, generate, reserveCall, releaseUnanswered, model, todayStr, showAmounts }) => {
  const saved = await readFocus(todayStr, showAmounts);
  if (saved) return saved;
  if (!ai) return null;
  const reservation = await reserveCall(todayStr);
  if (!reservation.allowed) return null;
  const usage = { todayStr, endpoint: "weekly-focus", reserved: true };
  const prompt = `Maverick has received their Sunday summary with these points:
${points.join("\n")}
Provide a 2-sentence encouraging weekly wrap-up highlighting their top focus for this week. Use only the figures above. Keep it very punchy and concise. No markdown headers or disclaimers.`;
  try {
    const response = await generate(
      ai,
      { model, contents: prompt, config: { abortSignal: AbortSignal.timeout(10000) } },
      usage
    );
    const text = String(response.text || "").replace(/\s+/g, " ").trim();
    if (!text) return null;
    await Setting.upsert({ key: FOCUS_KEY, value: JSON.stringify({ date: todayStr, showAmounts, text }) });
    return text;
  } catch (err) {
    await releaseUnanswered(usage);
    console.error("Weekly focus error:", err.message);
    return null;
  }
};

module.exports = { WEEKLY_HEADING, FOCUS_KEY, isSunday, buildWeek, weekLines, getWeeklyFocus };
