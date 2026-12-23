// The test process must never touch a remote database.
process.env.NODE_ENV = "test"; // database.js -> always local SQLite
delete process.env.USE_PRODUCTION_DB;
delete process.env.DATABASE_URL;
process.env.RELAX_RATE_LIMIT = "true";
const { Sequelize, Op } = require("sequelize");
const { sequelize, Account, Transaction, Setting, Budget, NetWorthSnapshot } = require("../models");
const { restoreBackup } = require("../scripts/restore");
const { execSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const http = require("http");
const { getBalancesSummary } = require("../services/netWorthService");
const { getNextOccurrenceDate, getNextDueDate } = require("../routes/recurring");
const { toZonedTime, format } = require("date-fns-tz");
const TIMEZONE = "America/Toronto";
const getTorontoToday = () =>
  format(toZonedTime(new Date(), TIMEZONE), "yyyy-MM-dd", { timeZone: TIMEZONE });
const getTorontoOffsetDate = (days) => {
  const [y, m, d] = getTorontoToday().split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days, 12, 0, 0));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}-${String(dt.getUTCDate()).padStart(2, "0")}`;
};
// The 1st of a month counted from Toronto's current month (-1 = last month)
const getTorontoMonthStart = (monthOffset) => {
  const [y, m] = getTorontoToday().split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1 + monthOffset, 1, 12, 0, 0));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}-01`;
};
// For suites that need a fixed calendar (Jan 31 -> Feb 28 and so on): a year at least two years ahead
// of Toronto's today and never a leap year, so its dates are always in the future and month ends never change
const FUTURE_YEAR = (() => {
  let y = Number(getTorontoToday().slice(0, 4)) + 2;
  while ((y % 4 === 0 && y % 100 !== 0) || y % 400 === 0) y++;
  return y;
})();
// On the 1st every digest also carries last month's close ("🗓️ October 2026 close:" and its "  " lines).
// On Sundays it carries the week ("📆 Your Week:"), in the same form.
// Tests that check what else a digest says drop those sections, so they mean the same on any day.
const withoutMonthClose = (message) => {
  const kept = [];
  let inClose = false;
  for (const line of String(message || "").split("\n")) {
    if (/^(🗓️ .* close|📆 Your Week):$/.test(line)) inClose = true;
    else if (!(inClose && line.startsWith("  "))) {
      inClose = false;
      kept.push(line);
    }
  }
  return kept.join("\n").trim();
};
const digestHasNothingElse = (res) =>
  res.status === 204 || (res.status === 200 && withoutMonthClose(res.body?.message) === "");



// Hard stop safety verification for the test process itself
if (require("../database").isProductionDb) {
  console.error("❌ Test process is connected to a remote database. Aborting.");
  process.exit(1);
}

function request(options, body = null) {
  return new Promise((resolve, reject) => {
    const payload = body ? (typeof body === "string" ? body : JSON.stringify(body)) : null;
    if (payload) {
      // Node sends a DELETE body without framing unless Content-Length is set
      options = { ...options, headers: { ...(options.headers || {}), "Content-Length": Buffer.byteLength(payload) } };
    }
    const req = http.request(options, (res) => {
      let data = "";
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => {
        try {
          const parsed = data ? JSON.parse(data) : {};
          resolve({ status: res.statusCode, headers: res.headers, body: parsed, raw: data });
        } catch {
          resolve({ status: res.statusCode, headers: res.headers, raw: data });
        }
      });
    });
    req.on("error", reject);
    if (payload) {
      req.write(payload);
    }
    req.end();
  });
}

async function runTestSuite() {
  console.log("==================================================");
  console.log("   FINTRACK BACKEND AUTOMATED TEST SUITE        ");
  console.log("==================================================");

  let passed = 0;
  let failed = 0;

  function assert(condition, message) {
    if (condition) {
      console.log(`  [PASS] ${message}`);
      passed++;
    } else {
      console.error(`  [FAIL] ${message}`);
      failed++;
    }
  }

  // 0. Pre-Flight Safety Verification: Refuse to run against production database
  const healthRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/health",
    method: "GET",
  });
  if (healthRes.body?.isProductionDb === true) {
    console.error("\n❌ CRITICAL SAFETY ERROR: Target backend on localhost:8000 is connected to the PRODUCTION database!");
    console.error("Test execution aborted immediately to protect live production financial records.\n");
    process.exit(1);
  }
  if (healthRes.body?.environment !== "test") {
    console.error("\n❌ The server on localhost:8000 is not in test mode. Start it with NODE_ENV=test (uses test-database.sqlite) and re-run.\n");
    process.exit(1);
  }
  assert(
    healthRes.status === 200 && healthRes.body.isProductionDb === false && healthRes.body.environment === "test",
    "Target server verified running in test mode on safe test database (test-database.sqlite)"
  );
  // Reset test database to clean slate for reproducible runs
  await sequelize.sync();
  await Transaction.destroy({ where: {}, force: true });
  await Account.destroy({ where: { name: { [Op.ne]: "Primary Checking" } } });
  await Account.findOrCreate({
    where: { name: "Primary Checking" },
    defaults: { type: "CHECKING", initialBalance: 0.0 },
  });


  // 1. Auth & Security Tests
  console.log("\n--- Suite 1: Authentication & Security ---");
  const badLogin = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/auth/login",
    method: "POST",
    headers: { "Content-Type": "application/json" },
  }, { password: "incorrect-password-xyz" });
  assert(badLogin.status === 401, "Rejects incorrect password with HTTP 401");

  const validLogin = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/auth/login",
    method: "POST",
    headers: { "Content-Type": "application/json" },
  }, { devBypass: true });
  assert(validLogin.status === 200 && validLogin.body.token, "Authenticates and returns signed JWT token");
  const token = validLogin.body.token;
  const authHeaders = {
    "Content-Type": "application/json",
    "Authorization": `Bearer ${token}`,
  };
  // R1 Safety Guard: Verify all registered routes reject unauthenticated requests
  const routeAuthRouters = [
    { prefix: "/api/auth", r: require("../routes/auth") },
    { prefix: "/api/export", r: require("../routes/export") },
    { prefix: "/api/cron", r: require("../routes/cron") },
    { prefix: "/api/recurring", r: require("../routes/recurring") },
    { prefix: "/api", r: require("../routes/expenses") },
    { prefix: "/api", r: require("../routes/debts") },
    { prefix: "/api", r: require("../routes/savingsGoals") },
    { prefix: "/api", r: require("../routes/dashboard") },
    { prefix: "/api", r: require("../routes/gemini") },
    { prefix: "/api", r: require("../routes/creditCards") },
    { prefix: "/api", r: require("../routes/accounts") },
    { prefix: "/api", r: require("../routes/paycheques") },
    { prefix: "/api/budgets", r: require("../routes/budgets") },
    { prefix: "/api/forecast", r: require("../routes/forecast") },
    { prefix: "/api/settings", r: require("../routes/settings") },
    { prefix: "/api/net-worth-history", r: require("../routes/netWorthHistory") },
    { prefix: "/api/subscriptions", r: require("../routes/subscriptions") },
    { prefix: "/api/rules", r: require("../routes/rules") },
    { prefix: "/api/import", r: require("../routes/import") },
    { prefix: "/api/alerts", r: require("../routes/alerts") },
    { prefix: "/api/reports", r: require("../routes/reports") },
  ];
  const publicAllowlist = [
    /^\/api\/health/,
    /^\/api\/auth\/login/,
    /^\/api\/cron/,
    /^\/api\/daily-check/,
    // Only the key-protected feeds; the rest of /api/export (config, regenerate, settings) needs a login
    /^\/api\/export\/(financial-feed\.csv|financial-feed\.md|widget\.json)$/,
  ];
  for (const { prefix, r } of routeAuthRouters) {
    const stack = r.stack || [];
    for (const layer of stack) {
      if (layer.route) {
        const fullPath = (prefix === "/" ? "" : prefix) + (layer.route.path === "/" ? "" : layer.route.path);
        if (publicAllowlist.some((re) => re.test(fullPath))) continue;
        const testPath = fullPath.replace(/:[a-zA-Z_]+/g, "test-id");
        for (const m of Object.keys(layer.route.methods)) {
          const res = await request({
            hostname: "localhost",
            port: 8000,
            path: testPath,
            method: m.toUpperCase() === "_ALL" ? "GET" : m.toUpperCase(),
          });
          assert(
            res.status === 401,
            `Endpoint ${m.toUpperCase()} ${fullPath} rejects unauthenticated request with HTTP 401`
          );
        }
      }
    }
  }


  // 2. Cron & Schedulers Tests
  console.log("\n--- Suite 2: Cron Jobs & Scheduled Sweeps ---");
  const badCron = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/daily-check",
    method: "GET",
    headers: { "Authorization": "Bearer invalid_secret_token" },
  });
  assert(badCron.status === 401, "Rejects unauthorized cron request with HTTP 401");

  const cronDaily = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/daily-check",
    method: "GET",
    headers: authHeaders,
  });
  assert(cronDaily.status === 200, "Executes GET /api/daily-check successfully with HTTP 200");

  const cronRecurring = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/recurring/trigger-recurring",
    method: "GET",
    headers: authHeaders,
  });
  assert(cronRecurring.status === 200, "Executes GET /api/recurring/trigger-recurring successfully with HTTP 200");

  // 3. Zod Input Validation Tests
  console.log("\n--- Suite 3: Zod Schema Validation ---");
  const negExp = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/expenses",
    method: "POST",
    headers: authHeaders,
  }, { name: "Invalid Neg", amount: -25.0 });
  assert(negExp.status === 400 && Array.isArray(negExp.body.details), "Rejects negative expense amount with HTTP 400 & validation details");

  const badDateExp = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/expenses",
    method: "POST",
    headers: authHeaders,
  }, { name: "Invalid Date", amount: 25.0, due_date: "not-a-date" });
  assert(badDateExp.status === 400, "Rejects malformed date format with HTTP 400");

  // 4. Financial Math & Ledger Integrity Tests
  console.log("\n--- Suite 4: Financial Math & Ledger Accuracy ---");
  const futurePay = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/paycheques",
    method: "POST",
    headers: authHeaders,
  }, { name: "Test Forward Salary", amount: 7500, payment_date: "2099-12-31" });
  assert(futurePay.status === 201 && futurePay.body.isCleared === false, "Future paycheque defaults to isCleared: false");
  const futurePayId = futurePay.body.id;

  const cardRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/credit-cards",
    method: "POST",
    headers: authHeaders,
  }, { name: "Automated Suite Card", creditLimit: 4000, currentBalance: 400 });
  assert(cardRes.status === 201 && cardRes.body.id, "Creates test credit card with balance $400");
  const cardId = cardRes.body.id;

  const cardPayRes = await request({
    hostname: "localhost",
    port: 8000,
    path: `/api/credit-cards/${cardId}/pay`,
    method: "POST",
    headers: authHeaders,
  }, { amount: 100 });
  assert(cardPayRes.status === 200 && cardPayRes.body.currentBalance === 300, "Card payment reduces balance to $300");

  const ledgerRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/expenses/all",
    method: "GET",
    headers: authHeaders,
  });
  const payTx = (ledgerRes.body?.rows || []).find((t) => t.toAccount === "Automated Suite Card");
  assert(payTx && payTx.type === "transfer", `Card payment categorized as TRANSFER (not EXPENSE) to avoid double counting`);

  if (payTx) {
    const delTx = await request({
      hostname: "localhost",
      port: 8000,
      path: `/api/expenses/${payTx.id}`,
      method: "DELETE",
      headers: authHeaders,
    });
    assert(delTx.status === 204, "Payment transaction deleted");

    const cardsAfterDel = await request({
      hostname: "localhost",
      port: 8000,
      path: "/api/credit-cards",
      method: "GET",
      headers: authHeaders,
    });
    const restoredCard = (cardsAfterDel.body || []).find((c) => c.id === cardId);
    assert(restoredCard && parseFloat(restoredCard.currentBalance) === 400, "Deleting payment cleanly restores balance to $400 without clamping loss");
  }

  // 5. Permanent Deletion & CASCADE Protection Tests
  console.log("\n--- Suite 5: Hard-Delete & CASCADE Protection ---");
  const testExp = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/expenses",
    method: "POST",
    headers: authHeaders,
  }, {
    name: "Preserved Card Purchase",
    amount: 50.0,
    category: "Essentials",
    creditCardId: cardId,
  });
  assert(testExp.status === 201 && testExp.body.id, "Created purchase transaction on card");
  const testExpId = testExp.body.id;

  // Archive and delete need a $0 balance, so settle it first
  await request({ hostname: "localhost", port: 8000, path: `/api/accounts/${cardId}/final-payment`, method: "POST", headers: authHeaders }, {});
  const delCard = await request({
    hostname: "localhost",
    port: 8000,
    path: `/api/credit-cards/${cardId}`,
    method: "DELETE",
    headers: authHeaders,
  });
  assert(delCard.status === 204, "Card deleted with HTTP 204");

  const activeCards = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/credit-cards",
    method: "GET",
    headers: authHeaders,
  });
  const activeMatch = (activeCards.body || []).find((c) => c.id === cardId);
  assert(!activeMatch, "Deleted card omitted from active cards query");

  // Deleting debt permanently removes debt
  const testDebt = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/debts",
    method: "POST",
    headers: authHeaders,
  }, {
    name: "Test Delete Debt",
    total_amount: 500,
    monthly_payment: 50,
  });
  assert(testDebt.status === 201 && testDebt.body.id, "Created test debt for deletion");
  // Archive and delete need a $0 balance, so settle it first
  await request({ hostname: "localhost", port: 8000, path: `/api/accounts/${testDebt.body.id}/final-payment`, method: "POST", headers: authHeaders }, {});
  const delDebt = await request({
    hostname: "localhost",
    port: 8000,
    path: `/api/debts/${testDebt.body.id}`,
    method: "DELETE",
    headers: authHeaders,
  });
  assert(delDebt.status === 204, "Debt deleted with HTTP 204");
  const activeDebts = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/debts",
    method: "GET",
    headers: authHeaders,
  });
  assert(!(activeDebts.body || []).find((d) => d.id === testDebt.body.id), "Deleted debt omitted from debts query");

  // Deleting savings goal permanently removes goal
  const testGoal = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/savings-goals",
    method: "POST",
    headers: authHeaders,
  }, {
    name: "Test Delete Goal",
    target_amount: 1000,
    current_amount: 100,
  });
  assert(testGoal.status === 201 && testGoal.body.id, "Created test savings goal for deletion");
  // Archive and delete need a $0 balance, so settle it first
  await request({ hostname: "localhost", port: 8000, path: `/api/accounts/${testGoal.body.id}/final-payment`, method: "POST", headers: authHeaders }, {});
  const delGoal = await request({
    hostname: "localhost",
    port: 8000,
    path: `/api/savings-goals/${testGoal.body.id}`,
    method: "DELETE",
    headers: authHeaders,
  });
  assert(delGoal.status === 204, "Savings goal deleted with HTTP 204");
  const activeGoals = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/savings-goals",
    method: "GET",
    headers: authHeaders,
  });
  assert(!(activeGoals.body || []).find((g) => g.id === testGoal.body.id), "Deleted savings goal omitted from savings goals query");

  const ledgerAfterDel = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/expenses/all",
    method: "GET",
    headers: authHeaders,
  });
  const preservedTx = (ledgerAfterDel.body?.rows || []).find((t) => t.id === testExpId);
  assert(preservedTx && preservedTx.name === "Preserved Card Purchase", "Purchase transaction preserved in ledger (No CASCADE deletion!)");

  // Clean up test transactions & future paycheque
  await request({
    hostname: "localhost",
    port: 8000,
    path: `/api/expenses/${testExpId}`,
    method: "DELETE",
    headers: authHeaders,
  });
  await request({
    hostname: "localhost",
    port: 8000,
    path: `/api/paycheques/${futurePayId}`,
    method: "DELETE",
    headers: authHeaders,
  });

  // 6. Historical vs Today Credit Card Expense & Paydown Behavior
  console.log("\n--- Suite 6: Historical vs Today Credit Card Behavior ---");
  const cardHistRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/credit-cards",
    method: "POST",
    headers: authHeaders,
  }, { name: "Historical Test Card", creditLimit: 2000, currentBalance: 500 });
  assert(cardHistRes.status === 201 && cardHistRes.body.id, "Creates card with $500 balance");
  const histCardId = cardHistRes.body.id;

  // 6a. Past-dated expense does NOT increase card balance
  const pastExpRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/expenses",
    method: "POST",
    headers: authHeaders,
  }, {
    name: "Pre-existing Coffee",
    amount: 75.0,
    category: "Food & Drink",
    due_date: "2020-01-01",
    creditCardId: histCardId,
  });
  assert(pastExpRes.status === 201 && pastExpRes.body.id, "Creates historical expense dated 2020-01-01");
  const pastExpId = pastExpRes.body.id;

  let cardQuery = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/credit-cards",
    method: "GET",
    headers: authHeaders,
  });
  let histCard = (cardQuery.body || []).find((c) => c.id === histCardId);
  assert(parseFloat(histCard.currentBalance) === 500, "Past expense does not increase pre-existing card balance");

  await request({
    hostname: "localhost",
    port: 8000,
    path: `/api/expenses/${pastExpId}`,
    method: "DELETE",
    headers: authHeaders,
  });

  cardQuery = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/credit-cards",
    method: "GET",
    headers: authHeaders,
  });
  histCard = (cardQuery.body || []).find((c) => c.id === histCardId);
  assert(parseFloat(histCard.currentBalance) === 500, "Deleting past expense does not decrement card balance");

  // 6b. Past-dated paydown does NOT decrease card balance
  const pastPaydownRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/expenses",
    method: "POST",
    headers: authHeaders,
  }, {
    name: "Past Card Paydown",
    amount: 100.0,
    category: "Debt",
    due_date: "2020-01-01",
    targetAccountId: histCardId,
  });
  assert(pastPaydownRes.status === 201 && pastPaydownRes.body.id, "Creates past paydown dated 2020-01-01");
  const pastPaydownId = pastPaydownRes.body.id;

  cardQuery = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/credit-cards",
    method: "GET",
    headers: authHeaders,
  });
  histCard = (cardQuery.body || []).find((c) => c.id === histCardId);
  assert(parseFloat(histCard.currentBalance) === 500, "Past paydown does not decrease pre-existing card balance");

  await request({
    hostname: "localhost",
    port: 8000,
    path: `/api/expenses/${pastPaydownId}`,
    method: "DELETE",
    headers: authHeaders,
  });

  cardQuery = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/credit-cards",
    method: "GET",
    headers: authHeaders,
  });
  histCard = (cardQuery.body || []).find((c) => c.id === histCardId);
  assert(parseFloat(histCard.currentBalance) === 500, "Deleting past paydown does not alter card balance");

  // 6c. Today-dated paydown DOES decrease card balance
  const todayPaydownRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/expenses",
    method: "POST",
    headers: authHeaders,
  }, {
    name: "Today Card Paydown",
    amount: 100.0,
    category: "Debt",
    targetAccountId: histCardId,
  });
  assert(todayPaydownRes.status === 201 && todayPaydownRes.body.id, "Creates today paydown");
  const todayPaydownId = todayPaydownRes.body.id;

  cardQuery = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/credit-cards",
    method: "GET",
    headers: authHeaders,
  });
  histCard = (cardQuery.body || []).find((c) => c.id === histCardId);
  assert(parseFloat(histCard.currentBalance) === 400, "Today paydown decreases card balance to $400");

  await request({
    hostname: "localhost",
    port: 8000,
    path: `/api/expenses/${todayPaydownId}`,
    method: "DELETE",
    headers: authHeaders,
  });

  cardQuery = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/credit-cards",
    method: "GET",
    headers: authHeaders,
  });
  histCard = (cardQuery.body || []).find((c) => c.id === histCardId);
  assert(parseFloat(histCard.currentBalance) === 500, "Deleting today paydown cleanly restores balance to $500");

  // 6d. Today-dated expense on card DOES increase card balance
  const todayExpRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/expenses",
    method: "POST",
    headers: authHeaders,
  }, {
    name: "Today Grocery Charge",
    amount: 60.0,
    category: "Food & Drink",
    creditCardId: histCardId,
  });
  assert(todayExpRes.status === 201 && todayExpRes.body.id, "Creates today card charge");
  const todayExpId = todayExpRes.body.id;

  cardQuery = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/credit-cards",
    method: "GET",
    headers: authHeaders,
  });
  histCard = (cardQuery.body || []).find((c) => c.id === histCardId);
  assert(parseFloat(histCard.currentBalance) === 560, "Today expense increases card balance to $560");

  await request({
    hostname: "localhost",
    port: 8000,
    path: `/api/expenses/${todayExpId}`,
    method: "DELETE",
    headers: authHeaders,
  });

  cardQuery = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/credit-cards",
    method: "GET",
    headers: authHeaders,
  });
  histCard = (cardQuery.body || []).find((c) => c.id === histCardId);
  assert(parseFloat(histCard.currentBalance) === 500, "Deleting today expense cleanly restores balance to $500");

  await request({
    hostname: "localhost",
    port: 8000,
    path: `/api/credit-cards/${histCardId}`,
    method: "DELETE",
    headers: authHeaders,
  });

  // 7. Tax-Exclusive Recurring Payments (Issue 5)
  console.log("\n--- Suite 7: Tax-Exclusive Recurring Payments ---");
  const taxExpRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/expenses",
    method: "POST",
    headers: authHeaders,
  }, {
    name: "Fiber Internet Bill",
    amount: 100.0,
    category: "Subscription",
    due_date: "2099-05-15",
    recurrence: "monthly",
    isTaxExclusive: true,
    taxRate: 13.0,
    is_paid: false,
  });
  assert(taxExpRes.status === 201 && taxExpRes.body.id, "Creates tax-exclusive upcoming bill");
  assert(parseFloat(taxExpRes.body.amount) === 100.0 && taxExpRes.body.taxApplied === false, "Upcoming bill starts with base amount ($100) and taxApplied: false");
  const taxExpId = taxExpRes.body.id;

  const payTaxRes = await request({
    hostname: "localhost",
    port: 8000,
    path: `/api/expenses/${taxExpId}`,
    method: "PUT",
    headers: authHeaders,
  }, {
    is_paid: true,
  });
  assert(payTaxRes.status === 200, "Marks bill as paid");
  assert(parseFloat(payTaxRes.body.amount) === 113.0 && payTaxRes.body.taxApplied === true, "Applies 13% tax upon payment ($113.00) and sets taxApplied: true");

  const unpayTaxRes = await request({
    hostname: "localhost",
    port: 8000,
    path: `/api/expenses/${taxExpId}`,
    method: "PUT",
    headers: authHeaders,
  }, {
    is_paid: false,
  });
  assert(unpayTaxRes.status === 200, "Unmarks bill as paid");
  assert(parseFloat(unpayTaxRes.body.amount) === 100.0 && unpayTaxRes.body.taxApplied === false, "Unmarking bill cleanly restores base amount ($100.00)");

  await request({
    hostname: "localhost",
    port: 8000,
    path: `/api/expenses/${taxExpId}`,
    method: "DELETE",
    headers: authHeaders,
  });

  // 8. Upcoming Bills Scope (today to the next payday; Suite 80 covers the exact limit)
  console.log("\n--- Suite 8: Upcoming Bills Scope ---");
  const nextMonthExpRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/expenses",
    method: "POST",
    headers: authHeaders,
  }, {
    name: "Far Future Bill",
    amount: 150.0,
    category: "Essentials",
    due_date: "2099-12-25",
    is_paid: false,
  });
  assert(nextMonthExpRes.status === 201 && nextMonthExpRes.body.id, "Creates upcoming bill in far future month");
  const farFutureId = nextMonthExpRes.body.id;

  const currentDashRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/dashboard",
    method: "GET",
    headers: authHeaders,
  });
  const currentUpcoming = currentDashRes.body?.upcomingBills || [];
  const foundFarFuture = currentUpcoming.some((b) => b.id === farFutureId);
  assert(!foundFarFuture, "A far-future expense is excluded from the current month's upcomingBills");

  await request({
    hostname: "localhost",
    port: 8000,
    path: `/api/expenses/${farFutureId}`,
    method: "DELETE",
    headers: authHeaders,
  });
  // 9. Pure Calendar Recurrence Accuracy & Multi-Frequency Math
  console.log("\n--- Suite 9: Pure Calendar Recurrence Accuracy & Multi-Frequency Math ---");
  assert(getNextDueDate("2026-10-01", "monthly") === "2026-11-01", "Monthly recurrence from 1st of month advances to 1st of next month (never drifts to 30th)");
  assert(getNextDueDate("2026-10-01", "weekly") === "2026-10-08", "Weekly recurrence advances by exactly 7 calendar days");
  assert(getNextDueDate("2026-10-01", "bi-weekly") === "2026-10-15", "Bi-weekly recurrence advances by exactly 14 calendar days");
  assert(getNextDueDate("2026-10-01", "yearly") === "2027-10-01", "Yearly recurrence advances by exactly 1 year");
  assert(getNextDueDate("2026-01-31", "monthly") === "2026-02-28", "Monthly recurrence caps cleanly at month end (Jan 31 -> Feb 28)");
  assert(getNextOccurrenceDate("2026-01-31", "monthly", 2) === "2026-03-31", "Multi-step monthly recurrence restores day 31 after short month (Jan 31 -> Mar 31)");
  assert(getNextOccurrenceDate("2024-02-29", "yearly", 4) === "2028-02-29", "Yearly recurrence preserves leap day after full 4-year cycle");

  // End-to-end Rent test: create rent on the 1st of last month with monthly recurrence
  const rentStart = getTorontoMonthStart(-1);
  const rentNext = getTorontoMonthStart(0);
  const rentRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/expenses",
    method: "POST",
    headers: authHeaders,
  }, {
    name: "Automated Suite Rent",
    amount: 500.0,
    category: "Essentials",
    due_date: rentStart,
    recurrence: "monthly",
    is_paid: true,
  });
  assert(rentRes.status === 201 && rentRes.body.id, "Creates monthly rent expense on the 1st of last month");
  const rentId = rentRes.body.id;

  // Trigger recurring generation
  await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/recurring/trigger-recurring",
    method: "POST",
    headers: authHeaders,
  });

  const allLedgerRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/expenses/all",
    method: "GET",
    headers: authHeaders,
  });
  const allTxs = allLedgerRes.body?.rows || [];
  // Every row of the series stays on the 1st (no drift to the 30th or any other day), whatever last month was
  const rentRows = allTxs.filter((t) => t.name === "Automated Suite Rent");
  assert(
    rentRows.length >= 2 && rentRows.every((t) => t.date.endsWith("-01")),
    `Every rent row in the series is on the 1st of a month, never drifting to another day (got ${rentRows.map((t) => t.date).join(",")})`
  );

  const nextRent = allTxs.find((t) => t.name === "Automated Suite Rent" && t.date === rentNext);
  assert(nextRent, `Next recurring rent instance generated on exactly the 1st of this month (${rentNext})`);

  // Clean up recurring rent test transactions
  await request({
    hostname: "localhost",
    port: 8000,
    path: `/api/expenses/${rentId}`,
    method: "DELETE",
    headers: authHeaders,
  });
  if (nextRent) {
    await request({
      hostname: "localhost",
      port: 8000,
      path: `/api/expenses/${nextRent.id}`,
      method: "DELETE",
      headers: authHeaders,
    });
  }
  // The generator also adds the 1st of next month and later ones; remove the rest of the series
  // (unpaid, so no balance to undo) or Suite 30 sees it as a 4th subscription
  if (rentRes.body.recurringGroupId) {
    await Transaction.destroy({ where: { recurringGroupId: rentRes.body.recurringGroupId, isCleared: false }, force: true });
  }

  // 10. Gemini Gem & Live Feed Export
  console.log("\n--- Suite 10: Gemini Gem & Live Feed Export ---");
  const missingKeyRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/export/financial-feed.csv",
    method: "GET",
  });
  assert(missingKeyRes.status === 401, "Rejects feed request without key with HTTP 401");

  const invalidKeyRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/export/financial-feed.csv?key=invalid-secret-key-12345",
    method: "GET",
  });
  assert(invalidKeyRes.status === 401, "Rejects feed request with invalid key with HTTP 401");

  const geminiConfigRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/export/gemini-config",
    method: "GET",
    headers: authHeaders,
  });
  assert(
    geminiConfigRes.status === 200 &&
      geminiConfigRes.body.feedKey &&
      geminiConfigRes.body.sheetFormula &&
      geminiConfigRes.body.instructions,
    "GET /api/export/gemini-config returns valid feedKey, sheetFormula, and instructions"
  );
  const activeFeedKey = geminiConfigRes.body.feedKey;

  const validCsvRes = await request({
    hostname: "localhost",
    port: 8000,
    path: `/api/export/financial-feed.csv?key=${activeFeedKey}`,
    method: "GET",
  });
  assert(
    validCsvRes.status === 200 &&
      validCsvRes.headers["content-type"].includes("text/csv") &&
      validCsvRes.raw.includes("OVERVIEW") &&
      validCsvRes.raw.includes("ACCOUNTS") &&
      validCsvRes.raw.includes("DEDUCTED_FROM"),
    "Returns formatted CSV feed containing OVERVIEW, ACCOUNTS, and DEDUCTED_FROM in UPCOMING_BILLS"
  );

  const validMdRes = await request({
    hostname: "localhost",
    port: 8000,
    path: `/api/export/financial-feed.md?key=${activeFeedKey}`,
    method: "GET",
  });
  assert(
    validMdRes.status === 200 &&
      validMdRes.headers["content-type"].includes("text/markdown") &&
      validMdRes.raw.includes("# FINTRACK FINANCIAL SNAPSHOT"),
    "Returns formatted Markdown snapshot with executive summary"
  );

  const regenRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/export/regenerate-key",
    method: "POST",
    headers: authHeaders,
  });
  assert(
    regenRes.status === 200 &&
      regenRes.body.feedKey &&
      regenRes.body.feedKey !== activeFeedKey,
    "Regenerates new secret feed token"
  );
  const newFeedKey = regenRes.body.feedKey;

  const oldKeyRevoked = await request({
    hostname: "localhost",
    port: 8000,
    path: `/api/export/financial-feed.csv?key=${activeFeedKey}`,
    method: "GET",
  });
  assert(oldKeyRevoked.status === 401, "Revoked feed key is immediately rejected with HTTP 401");

  const newKeyWorks = await request({
    hostname: "localhost",
    port: 8000,
    path: `/api/export/financial-feed.csv?key=${newFeedKey}`,
    method: "GET",
  });
  assert(newKeyWorks.status === 200, "New regenerated feed key serves live CSV feed with HTTP 200");

  // 11. Checking Balance Persistence & Dashboard Integration
  console.log("\n--- Suite 11: Checking Balance Persistence & Dashboard Integration ---");
  const updateCheckingRes = await request(
    {
      hostname: "localhost",
      port: 8000,
      path: "/api/checking",
      method: "PUT",
      headers: authHeaders,
    },
    { balance: 750.50 }
  );
  assert(
    updateCheckingRes.status === 200 &&
      updateCheckingRes.body.currentBalance === 750.5,
    "PUT /api/checking successfully updates checking currentBalance to $750.50"
  );

  const dashAfterChecking = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/dashboard",
    method: "GET",
    headers: authHeaders,
  });
  assert(
    dashAfterChecking.status === 200 &&
      dashAfterChecking.body.checkingAccount?.currentBalance === 750.5,
    "GET /api/dashboard returns updated checking currentBalance of $750.50"
  );

  const invalidCheckingRes = await request(
    {
      hostname: "localhost",
      port: 8000,
      path: "/api/checking",
      method: "PUT",
      headers: authHeaders,
    },
    { balance: "invalid-number" }
  );
  assert(
    invalidCheckingRes.status === 400,
    "PUT /api/checking rejects non-numeric payload with HTTP 400"
  );

  // --- Suite 12: Financial Symmetry, Backfills & Compounding Tax Edge Cases ---
  console.log("\n--- Suite 12: Financial Symmetry & Tax Compounding Edge Cases ---");

  // 12a. Overpaying debt and deleting payment restores balance with 100% symmetry (no inflation)
  const debtRes = await request(
    {
      hostname: "localhost",
      port: 8000,
      path: "/api/debts",
      method: "POST",
      headers: authHeaders,
    },
    {
      name: "Symmetry Test Debt",
      total_amount: 30.0,
      monthly_payment: 10.0,
    }
  );
  assert(debtRes.status === 201 && debtRes.body.id, "Creates test debt with balance $30");
  const symDebtId = debtRes.body.id;

  const overpayRes = await request(
    {
      hostname: "localhost",
      port: 8000,
      path: "/api/expenses",
      method: "POST",
      headers: authHeaders,
    },
    {
      name: "Overpayment $50",
      amount: 50.0,
      category: "Debt",
      targetAccountId: symDebtId,
    }
  );
  assert(overpayRes.status === 201 && overpayRes.body.id, "Creates $50 paydown on $30 debt");
  const overpayExpId = overpayRes.body.id;

  let debtCheck = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/debts",
    method: "GET",
    headers: authHeaders,
  });
  let foundDebt = (debtCheck.body || []).find((d) => d.id === symDebtId);
  assert(parseFloat(foundDebt.total_remaining) === -20, "Debt balance is -$20 without asymmetric clamping floor");

  await request({
    hostname: "localhost",
    port: 8000,
    path: `/api/expenses/${overpayExpId}`,
    method: "DELETE",
    headers: authHeaders,
  });

  debtCheck = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/debts",
    method: "GET",
    headers: authHeaders,
  });
  foundDebt = (debtCheck.body || []).find((d) => d.id === symDebtId);
  assert(parseFloat(foundDebt.total_remaining) === 30, "Deleting overpayment cleanly restores debt to $30 (NOT inflated to $50)");

  await request({
    hostname: "localhost",
    port: 8000,
    path: `/api/debts/${symDebtId}`,
    method: "DELETE",
    headers: authHeaders,
  });

  // 12b. Editing expense the day after entry preserves card balance
  const cardSymRes = await request(
    {
      hostname: "localhost",
      port: 8000,
      path: "/api/credit-cards",
      method: "POST",
      headers: authHeaders,
    },
    {
      name: "Symmetry Card",
      creditLimit: 1000,
      currentBalance: 100,
    }
  );
  assert(cardSymRes.status === 201 && cardSymRes.body.id, "Creates test card with balance $100");
  const cardSymId = cardSymRes.body.id;

  const cardChargeRes = await request(
    {
      hostname: "localhost",
      port: 8000,
      path: "/api/expenses",
      method: "POST",
      headers: authHeaders,
    },
    {
      name: "Card Charge $50",
      amount: 50.0,
      category: "Food & Drink",
      creditCardId: cardSymId,
    }
  );
  assert(cardChargeRes.status === 201 && cardChargeRes.body.id, "Creates $50 charge on card");
  const cardChargeId = cardChargeRes.body.id;

  // Simulate backdating / editing the day after entry: change date to a past date and rename
  const editPastRes = await request(
    {
      hostname: "localhost",
      port: 8000,
      path: `/api/expenses/${cardChargeId}`,
      method: "PUT",
      headers: authHeaders,
    },
    {
      name: "Renamed Card Charge $50",
      amount: 50.0,
      date: "2020-01-01",
    }
  );
  assert(editPastRes.status === 200, "Successfully edits already-applied expense with past date");

  let cardSymCheck = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/credit-cards",
    method: "GET",
    headers: authHeaders,
  });
  let foundCardSym = (cardSymCheck.body || []).find((c) => c.id === cardSymId);
  assert(parseFloat(foundCardSym.currentBalance) === 150, "Card balance remains $150 after editing previously-applied expense (does NOT drop to 100)");

  await request({
    hostname: "localhost",
    port: 8000,
    path: `/api/expenses/${cardChargeId}`,
    method: "DELETE",
    headers: authHeaders,
  });

  cardSymCheck = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/credit-cards",
    method: "GET",
    headers: authHeaders,
  });
  foundCardSym = (cardSymCheck.body || []).find((c) => c.id === cardSymId);
  assert(parseFloat(foundCardSym.currentBalance) === 100, "Deleting card charge restores balance to $100");

  await request({
    hostname: "localhost",
    port: 8000,
    path: `/api/credit-cards/${cardSymId}`,
    method: "DELETE",
    headers: authHeaders,
  });

  // 12c. Tax compounding prevention: editing tax-exclusive expense without baseAmount
  const taxCompExp = await request(
    {
      hostname: "localhost",
      port: 8000,
      path: "/api/expenses",
      method: "POST",
      headers: authHeaders,
    },
    {
      name: "Compounding Tax Test",
      amount: 100.0,
      category: "Essentials",
      isTaxExclusive: true,
      taxRate: 13,
      date: "2099-12-01",
    }
  );
  assert(taxCompExp.status === 201 && taxCompExp.body.id, "Creates tax-exclusive upcoming bill");
  const taxCompId = taxCompExp.body.id;

  // Pay the bill -> amount becomes 113.00, taxApplied: true
  const payTaxCompRes = await request(
    {
      hostname: "localhost",
      port: 8000,
      path: `/api/expenses/${taxCompId}`,
      method: "PUT",
      headers: authHeaders,
    },
    {
      isCleared: true,
    }
  );
  assert(payTaxCompRes.status === 200 && parseFloat(payTaxCompRes.body.amount) === 113.0, "Bill paid with 13% tax applied ($113.00)");

  // Edit sending only amount (113.00) without baseAmount
  const edit1Res = await request(
    {
      hostname: "localhost",
      port: 8000,
      path: `/api/expenses/${taxCompId}`,
      method: "PUT",
      headers: authHeaders,
    },
    {
      name: "Compounding Tax Test - First Edit",
      amount: 113.0,
    }
  );
  assert(edit1Res.status === 200 && parseFloat(edit1Res.body.amount) === 113.0, "First edit without baseAmount maintains $113.00 (NOT $127.69)");

  // Edit a second time sending only amount (113.00)
  const edit2Res = await request(
    {
      hostname: "localhost",
      port: 8000,
      path: `/api/expenses/${taxCompId}`,
      method: "PUT",
      headers: authHeaders,
    },
    {
      name: "Compounding Tax Test - Second Edit",
      amount: 113.0,
    }
  );
  assert(edit2Res.status === 200 && parseFloat(edit2Res.body.amount) === 113.0, "Second edit without baseAmount maintains $113.00 (NOT $144.29)");

  await request({
    hostname: "localhost",
    port: 8000,
    path: `/api/expenses/${taxCompId}`,
    method: "DELETE",
    headers: authHeaders,
  });

  // --- Suite 13: Sweep Atomicity, Multi-Bill Charges & Unblocked Auto-Pay ---
  console.log("\n--- Suite 13: Sweep Atomicity & Multi-Bill Charges ---");

  const todayStr = format(toZonedTime(new Date(), "America/Toronto"), "yyyy-MM-dd");

  // 13a. Daily sweep with multiple bills due on same day to same card accumulates all charges (no lost updates)
  const sweepCardRes = await request(
    {
      hostname: "localhost",
      port: 8000,
      path: "/api/credit-cards",
      method: "POST",
      headers: authHeaders,
    },
    {
      name: "Multi-Bill Sweep Card",
      creditLimit: 1000,
      currentBalance: 0,
    }
  );
  assert(sweepCardRes.status === 201 && sweepCardRes.body.id, "Creates test card with balance $0");
  const sweepCardId = sweepCardRes.body.id;

  const bill1 = await request(
    {
      hostname: "localhost",
      port: 8000,
      path: "/api/expenses",
      method: "POST",
      headers: authHeaders,
    },
    {
      name: "Due Bill 1",
      amount: 10.0,
      category: "Essentials",
      creditCardId: sweepCardId,
      due_date: todayStr,
      is_paid: false,
    }
  );
  const bill2 = await request(
    {
      hostname: "localhost",
      port: 8000,
      path: "/api/expenses",
      method: "POST",
      headers: authHeaders,
    },
    {
      name: "Due Bill 2",
      amount: 15.0,
      category: "Essentials",
      creditCardId: sweepCardId,
      due_date: todayStr,
      is_paid: false,
    }
  );
  assert(bill1.status === 201 && bill2.status === 201, "Creates two unpaid bills ($10 & $15) due today on same card");

  const sweepCheck = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/daily-check",
    method: "GET",
    headers: authHeaders,
  });
  assert(sweepCheck.status === 200, "Executes daily sweep on due bills");

  let sweepCardQuery = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/credit-cards",
    method: "GET",
    headers: authHeaders,
  });
  let foundSweepCard = (sweepCardQuery.body || []).find((c) => c.id === sweepCardId);
  assert(parseFloat(foundSweepCard.currentBalance) === 25.0, "Card balance is exactly $25.00 (accumulated both $10 and $15 without lost update)");

  await request({
    hostname: "localhost",
    port: 8000,
    path: `/api/expenses/${bill1.body.id}`,
    method: "DELETE",
    headers: authHeaders,
  });
  await request({
    hostname: "localhost",
    port: 8000,
    path: `/api/expenses/${bill2.body.id}`,
    method: "DELETE",
    headers: authHeaders,
  });

  sweepCardQuery = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/credit-cards",
    method: "GET",
    headers: authHeaders,
  });
  foundSweepCard = (sweepCardQuery.body || []).find((c) => c.id === sweepCardId);
  assert(parseFloat(foundSweepCard.currentBalance) === 0.0, "Deleting both swept bills cleanly returns card balance to $0");

  await request({
    hostname: "localhost",
    port: 8000,
    path: `/api/credit-cards/${sweepCardId}`,
    method: "DELETE",
    headers: authHeaders,
  });

  // 13b. Updating tax-exclusive expense with a new amount without baseAmount updates amount cleanly
  const taxNewAmtExp = await request(
    {
      hostname: "localhost",
      port: 8000,
      path: "/api/expenses",
      method: "POST",
      headers: authHeaders,
    },
    {
      name: "Tax New Amount Test",
      amount: 100.0,
      category: "Essentials",
      isTaxExclusive: true,
      taxRate: 13,
      date: "2099-12-01",
    }
  );
  assert(taxNewAmtExp.status === 201 && taxNewAmtExp.body.id, "Creates tax-exclusive bill $100");

  // Pay bill -> 113.00
  await request(
    {
      hostname: "localhost",
      port: 8000,
      path: `/api/expenses/${taxNewAmtExp.body.id}`,
      method: "PUT",
      headers: authHeaders,
    },
    { isCleared: true }
  );

  // Edit with a brand new amount (200.00) without baseAmount
  const editNewAmtRes = await request(
    {
      hostname: "localhost",
      port: 8000,
      path: `/api/expenses/${taxNewAmtExp.body.id}`,
      method: "PUT",
      headers: authHeaders,
    },
    {
      amount: 200.0,
    }
  );
  assert(
    editNewAmtRes.status === 200 && parseFloat(editNewAmtRes.body.amount) === 226.0,
    "Editing tax-exclusive expense with new amount 200.00 applies tax to yield $226.00 (not silently ignored)"
  );

  await request({
    hostname: "localhost",
    port: 8000,
    path: `/api/expenses/${taxNewAmtExp.body.id}`,
    method: "DELETE",
    headers: authHeaders,
  });

  // 13c. Manual debt payment on due date does NOT block scheduled auto-pay
  const autoPayDebtRes = await request(
    {
      hostname: "localhost",
      port: 8000,
      path: "/api/debts",
      method: "POST",
      headers: authHeaders,
    },
    {
      name: "Unblocked AutoPay Debt",
      total_amount: 100.0,
      monthly_payment: 25.0,
      auto_pay: true,
      next_due_date: todayStr,
    }
  );
  assert(autoPayDebtRes.status === 201 && autoPayDebtRes.body.id, "Creates auto-pay debt due today with balance $100");
  const autoPayDebtId = autoPayDebtRes.body.id;

  // Make manual payment of $10 today
  const manualPayRes = await request(
    {
      hostname: "localhost",
      port: 8000,
      path: `/api/debts/${autoPayDebtId}/pay`,
      method: "POST",
      headers: authHeaders,
    },
    { amount: 10.0 }
  );
  assert(manualPayRes.status === 200 && parseFloat(manualPayRes.body.total_remaining) === 90.0, "Manual payment of $10 reduces debt to $90");

  // Run daily sweep: auto-pay should NOT be blocked by manual payment
  await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/daily-check",
    method: "GET",
    headers: authHeaders,
  });

  const debtAfterSweep = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/debts",
    method: "GET",
    headers: authHeaders,
  });
  const foundDebtAfterSweep = (debtAfterSweep.body || []).find((d) => d.id === autoPayDebtId);
  assert(
    parseFloat(foundDebtAfterSweep.total_remaining) === 65.0,
    "Scheduled auto-pay ($25) executes successfully despite earlier manual payment ($90 - $25 = $65)"
  );

  await request({
    hostname: "localhost",
    port: 8000,
    path: `/api/debts/${autoPayDebtId}`,
    method: "DELETE",
    headers: authHeaders,
  });

  // --- Suite 14: Overdue Manual Bill Payment & Savings Goal Balance Preservation ---
  console.log("\n--- Suite 14: Overdue Manual Bill Payment & Savings Goal Balance ---");

  // 14a. Overdue bill marked paid by hand reduces the debt balance (not ignored)
  const overdueDebtRes = await request(
    {
      hostname: "localhost",
      port: 8000,
      path: "/api/debts",
      method: "POST",
      headers: authHeaders,
    },
    {
      name: "Overdue Loan",
      total_amount: 100.0,
      monthly_payment: 10.0,
    }
  );
  assert(overdueDebtRes.status === 201 && overdueDebtRes.body.id, "Creates test debt $100");
  const overdueDebtId = overdueDebtRes.body.id;

  // Unpaid bill due in past
  const overdueBillRes = await request(
    {
      hostname: "localhost",
      port: 8000,
      path: "/api/expenses",
      method: "POST",
      headers: authHeaders,
    },
    {
      name: "Overdue Bill",
      amount: 10.0,
      category: "Debt",
      targetAccountId: overdueDebtId,
      due_date: "2020-01-01",
      is_paid: false,
    }
  );
  assert(overdueBillRes.status === 201 && overdueBillRes.body.id, "Creates unpaid bill dated in past on debt");
  const overdueBillId = overdueBillRes.body.id;

  // Verify debt balance is still 100 before payment
  let debtQuery = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/debts",
    method: "GET",
    headers: authHeaders,
  });
  let foundOverdueDebt = (debtQuery.body || []).find((d) => d.id === overdueDebtId);
  assert(parseFloat(foundOverdueDebt.total_remaining) === 100.0, "Debt balance is $100 before marking bill paid");

  // Mark bill paid by hand via PUT /expenses/:id
  const markPaidRes = await request(
    {
      hostname: "localhost",
      port: 8000,
      path: `/api/expenses/${overdueBillId}`,
      method: "PUT",
      headers: authHeaders,
    },
    { is_paid: true }
  );
  assert(markPaidRes.status === 200, "Marks overdue bill paid by hand with HTTP 200");

  debtQuery = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/debts",
    method: "GET",
    headers: authHeaders,
  });
  foundOverdueDebt = (debtQuery.body || []).find((d) => d.id === overdueDebtId);
  assert(parseFloat(foundOverdueDebt.total_remaining) === 90.0, "Overdue bill marked paid by hand reduces debt balance to $90.00 (not ignored)");

  await request({
    hostname: "localhost",
    port: 8000,
    path: `/api/expenses/${overdueBillId}`,
    method: "DELETE",
    headers: authHeaders,
  });

  debtQuery = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/debts",
    method: "GET",
    headers: authHeaders,
  });
  foundOverdueDebt = (debtQuery.body || []).find((d) => d.id === overdueDebtId);
  assert(parseFloat(foundOverdueDebt.total_remaining) === 100.0, "Deleting paid overdue bill cleanly restores debt balance to $100.00");

  await request({
    hostname: "localhost",
    port: 8000,
    path: `/api/debts/${overdueDebtId}`,
    method: "DELETE",
    headers: authHeaders,
  });

  // 14b. Savings goal contributions always preserve balanceApplied and cleanly reverse on delete
  const savingsGoalRes = await request(
    {
      hostname: "localhost",
      port: 8000,
      path: "/api/savings-goals",
      method: "POST",
      headers: authHeaders,
    },
    {
      name: "Vacation Fund",
      target_amount: 1000,
      current_amount: 100,
    }
  );
  assert(savingsGoalRes.status === 201 && savingsGoalRes.body.id, "Creates test savings goal with $100");
  const savingsGoalId = savingsGoalRes.body.id;

  const contribRes = await request(
    {
      hostname: "localhost",
      port: 8000,
      path: `/api/savings-goals/${savingsGoalId}/contribute`,
      method: "POST",
      headers: authHeaders,
    },
    { amount: 50.0 }
  );
  assert(contribRes.status === 200 && parseFloat(contribRes.body.current_amount) === 150.0, "Contribution of $50 increases savings goal to $150");

  // Query transactions from full ledger to find the contribution
  const trxList = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/expenses/all",
    method: "GET",
    headers: authHeaders,
  });
  const allTrx = Array.isArray(trxList.body?.rows) ? trxList.body.rows : [];
  const contribTrx = allTrx.find((t) => t.targetAccountId === savingsGoalId);
  assert(contribTrx && contribTrx.balanceApplied === true, "Savings contribution has balanceApplied: true");

  await request({
    hostname: "localhost",
    port: 8000,
    path: `/api/expenses/${contribTrx.id}`,
    method: "DELETE",
    headers: authHeaders,
  });

  const goalsList = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/savings-goals",
    method: "GET",
    headers: authHeaders,
  });
  const foundGoal = (goalsList.body || []).find((g) => g.id === savingsGoalId);
  assert(parseFloat(foundGoal.current_amount) === 100.0, "Deleting savings contribution cleanly reduces savings goal to $100");

  await request({
    hostname: "localhost",
    port: 8000,
    path: `/api/savings-goals/${savingsGoalId}`,
    method: "DELETE",
    headers: authHeaders,
  });

  // 14c. Backdated savings contribution entered via Add Transaction applies to goal balance
  const backdatedGoalRes = await request(
    {
      hostname: "localhost",
      port: 8000,
      path: "/api/savings-goals",
      method: "POST",
      headers: authHeaders,
    },
    {
      name: "Emergency Fund",
      target_amount: 1000,
      current_amount: 500,
    }
  );
  assert(backdatedGoalRes.status === 201 && backdatedGoalRes.body.id, "Creates test savings goal with $500");
  const backdatedGoalId = backdatedGoalRes.body.id;

  // Add a $100 contribution dated 10 days ago (2020-01-01)
  const backdatedExpRes = await request(
    {
      hostname: "localhost",
      port: 8000,
      path: "/api/expenses",
      method: "POST",
      headers: authHeaders,
    },
    {
      name: "Backdated Savings Deposit",
      amount: 100.0,
      category: "Savings Transfer",
      targetAccountId: backdatedGoalId,
      due_date: "2020-01-01",
      is_paid: true,
    }
  );
  assert(backdatedExpRes.status === 201 && backdatedExpRes.body.id, "Creates backdated savings contribution of $100");
  const backdatedExpId = backdatedExpRes.body.id;

  let goalCheck = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/savings-goals",
    method: "GET",
    headers: authHeaders,
  });
  let foundBackdatedGoal = (goalCheck.body || []).find((g) => g.id === backdatedGoalId);
  assert(parseFloat(foundBackdatedGoal.current_amount) === 600.0, "Backdated savings contribution applies to goal ($500 -> $600)");

  await request({
    hostname: "localhost",
    port: 8000,
    path: `/api/expenses/${backdatedExpId}`,
    method: "DELETE",
    headers: authHeaders,
  });

  goalCheck = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/savings-goals",
    method: "GET",
    headers: authHeaders,
  });
  foundBackdatedGoal = (goalCheck.body || []).find((g) => g.id === backdatedGoalId);
  assert(parseFloat(foundBackdatedGoal.current_amount) === 500.0, "Deleting backdated savings contribution cleanly restores goal to $500.00");

  await request({
    hostname: "localhost",
    port: 8000,
    path: `/api/savings-goals/${backdatedGoalId}`,
    method: "DELETE",
    headers: authHeaders,
  });

  // 15. Future Unpaid Transfers, Upcoming Bills & Checking Balance Integrity
  console.log("\n--- Suite 15: Future Unpaid Transfers & Advisor Balance Integrity ---");

  // Create test card with $1,000 balance
  const s15CardRes = await request(
    {
      hostname: "localhost",
      port: 8000,
      path: "/api/credit-cards",
      method: "POST",
      headers: authHeaders,
    },
    {
      name: "Suite 15 Sapphire Card",
      currentBalance: 1000.0,
      creditLimit: 5000.0,
      dueDate: getTorontoOffsetDate(28),
    }
  );
  assert(s15CardRes.status === 201 && s15CardRes.body.id, "Creates test credit card with balance $1,000");
  const s15CardId = s15CardRes.body.id;

  // Get current checking balance
  const s15InitialDash = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/dashboard",
    method: "GET",
    headers: authHeaders,
  });
  const s15InitialChecking = parseFloat(s15InitialDash.body?.checkingAccount?.currentBalance || 0);

  // Compute a future date (5 days from today in Toronto timezone)
  const s15NowToronto = toZonedTime(new Date(), "America/Toronto");
  const s15FutureToronto = new Date(s15NowToronto.getTime() + 5 * 24 * 60 * 60 * 1000);
  const s15FutureDateStr = format(s15FutureToronto, "yyyy-MM-dd", { timeZone: "America/Toronto" });

  // Add an unpaid $200 card payment scheduled for future date
  const s15UnpaidTransfer = await request(
    {
      hostname: "localhost",
      port: 8000,
      path: "/api/expenses",
      method: "POST",
      headers: authHeaders,
    },
    {
      name: "Suite 15 Sapphire Payment",
      amount: 200.0,
      category: "Credit Card Payment",
      targetAccountId: s15CardId,
      due_date: s15FutureDateStr,
      is_paid: false,
    }
  );
  assert(s15UnpaidTransfer.status === 201 && s15UnpaidTransfer.body.id, "Schedules unpaid $200 card payment in future");
  const s15TransferId = s15UnpaidTransfer.body.id;
  assert(s15UnpaidTransfer.body.type === "TRANSFER", "Transaction categorized as TRANSFER");
  assert(s15UnpaidTransfer.body.isCleared === false, "Transaction created with isCleared: false");
  assert(s15UnpaidTransfer.body.balanceApplied === false, "Transaction created with balanceApplied: false");

  // Verify card balance remains $1,000 (NOT deducted to $800)
  const s15CardsCheck = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/credit-cards",
    method: "GET",
    headers: authHeaders,
  });
  const s15FoundCard = (s15CardsCheck.body || []).find((c) => c.id === s15CardId);
  assert(parseFloat(s15FoundCard?.currentBalance || 0) === 1000.0, "Future unpaid card payment does NOT deduct card balance immediately (remains $1,000)");

  // Verify checking balance has NOT decreased by $200
  const s15AfterSchedDash = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/dashboard",
    method: "GET",
    headers: authHeaders,
  });
  const s15AfterChecking = parseFloat(s15AfterSchedDash.body?.checkingAccount?.currentBalance || 0);
  assert(s15AfterChecking === s15InitialChecking, "Future unpaid transfer does NOT deduct checking balance immediately");

  // Verify future transfer appears in upcoming bills. Upcoming Bills is month-bounded, so ask for the month
  // the payment falls in: in the last 5 days of a month it lands in the next one.
  const [s15FutureYear, s15FutureMonth] = s15FutureDateStr.split("-").map(Number);
  const s15FutureMonthDash = await request({
    hostname: "localhost",
    port: 8000,
    path: `/api/dashboard?year=${s15FutureYear}&month=${s15FutureMonth}`,
    method: "GET",
    headers: authHeaders,
  });
  const s15UpcomingBills = s15FutureMonthDash.body?.upcomingBills || [];
  const s15FoundUpcoming = s15UpcomingBills.find((b) => b.id === s15TransferId);
  assert(Boolean(s15FoundUpcoming), "Future unpaid transfer appears in Upcoming Bills");

  // Mark the payment paid via PUT /api/expenses/:id
  const s15MarkPaidRes = await request(
    {
      hostname: "localhost",
      port: 8000,
      path: `/api/expenses/${s15TransferId}`,
      method: "PUT",
      headers: authHeaders,
    },
    {
      name: "Suite 15 Sapphire Payment",
      amount: 200.0,
      category: "Credit Card Payment",
      targetAccountId: s15CardId,
      due_date: s15FutureDateStr,
      is_paid: true,
    }
  );
  assert(s15MarkPaidRes.status === 200, "Marks future transfer as paid via PUT /api/expenses/:id");

  // Verify card balance is now $800.00
  const s15CardsAfterPaid = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/credit-cards",
    method: "GET",
    headers: authHeaders,
  });
  const s15FoundCardPaid = (s15CardsAfterPaid.body || []).find((c) => c.id === s15CardId);
  assert(parseFloat(s15FoundCardPaid?.currentBalance || 0) === 800.0, "Marking payment as paid reduces card balance to $800.00");

  // Verify checking balance decreases by $200
  const s15PaidDash = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/dashboard",
    method: "GET",
    headers: authHeaders,
  });
  const s15PaidChecking = parseFloat(s15PaidDash.body?.checkingAccount?.currentBalance || 0);
  assert(s15PaidChecking === s15InitialChecking - 200.0, "Marking transfer as paid reflects in checking balance");

  // Delete the paid payment and verify card balance is restored to $1,000
  const s15DeleteTransferRes = await request({
    hostname: "localhost",
    port: 8000,
    path: `/api/expenses/${s15TransferId}`,
    method: "DELETE",
    headers: authHeaders,
  });
  assert(s15DeleteTransferRes.status === 204, "Deletes paid transfer");

  const s15CardsRestored = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/credit-cards",
    method: "GET",
    headers: authHeaders,
  });
  const s15FoundCardRestored = (s15CardsRestored.body || []).find((c) => c.id === s15CardId);
  assert(parseFloat(s15FoundCardRestored?.currentBalance || 0) === 1000.0, "Deleting paid transfer restores card balance to $1,000.00");

  // Verify recurring transfer generation: create recurring transfer and trigger recurring generator
  const s15RecTransferRes = await request(
    {
      hostname: "localhost",
      port: 8000,
      path: "/api/expenses",
      method: "POST",
      headers: authHeaders,
    },
    {
      name: "Suite 15 Recurring Card Payment",
      amount: 50.0,
      category: "Credit Card Payment",
      targetAccountId: s15CardId,
      due_date: format(s15NowToronto, "yyyy-MM-dd", { timeZone: "America/Toronto" }),
      is_paid: true,
      recurrence: "monthly",
    }
  );
  assert(s15RecTransferRes.status === 201, "Creates recurring monthly credit card transfer");
  const s15BaseRecId = s15RecTransferRes.body.id;

  // Trigger recurring generation
  const s15TriggerRecRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/recurring/trigger-recurring",
    method: "GET",
    headers: authHeaders,
  });
  assert(s15TriggerRecRes.status === 200, "Triggers recurring generation for TRANSFER types");

  // Check generated upcoming transfers
  const s15RecDashRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/dashboard",
    method: "GET",
    headers: authHeaders,
  });
  const s15UpcomingRec = (s15RecDashRes.body?.upcomingBills || []).find(
    (b) => b.title === "Suite 15 Recurring Card Payment" || b.name === "Suite 15 Recurring Card Payment"
  );
  if (s15UpcomingRec) {
    assert(s15UpcomingRec.isCleared === false || s15UpcomingRec.is_paid === false, "Generated recurring transfer is unpaid (isCleared: false)");
    assert(s15UpcomingRec.balanceApplied === false, "Generated recurring transfer has balanceApplied: false");
    await request({
      hostname: "localhost",
      port: 8000,
      path: `/api/expenses/${s15UpcomingRec.id}`,
      method: "DELETE",
      headers: authHeaders,
    });
  }

  // Cleanup base recurring transfer and test card
  await request({
    hostname: "localhost",
    port: 8000,
    path: `/api/expenses/${s15BaseRecId}`,
    method: "DELETE",
    headers: authHeaders,
  });
  await request({
    hostname: "localhost",
    port: 8000,
    path: `/api/credit-cards/${s15CardId}`,
    method: "DELETE",
    headers: authHeaders,
  });

  // Test Item 9: Paydown target resolution prefix & exact matching
  const s15DebtRes = await request(
    {
      hostname: "localhost",
      port: 8000,
      path: "/api/debts",
      method: "POST",
      headers: authHeaders,
    },
    {
      name: "Student Loan 15",
      total_amount: 1000.0,
      monthly_payment: 50.0,
      next_due_date: getTorontoOffsetDate(14),
    }
  );
  assert(s15DebtRes.status === 201 && s15DebtRes.body.id, "Creates test debt for paydown target resolution");
  const s15DebtId = s15DebtRes.body.id;

  // 1. Exact match
  const s15ExactExpRes = await request(
    {
      hostname: "localhost",
      port: 8000,
      path: "/api/expenses",
      method: "POST",
      headers: authHeaders,
    },
    {
      name: "Student Loan 15",
      amount: 100.0,
      category: "Debt",
      is_paid: true,
    }
  );
  assert(s15ExactExpRes.status === 201 && s15ExactExpRes.body.toAccountId === s15DebtId, "Exact name matches target debt account");

  // 2. Prefix 'Payment for <Account>'
  const s15PrefixExpRes = await request(
    {
      hostname: "localhost",
      port: 8000,
      path: "/api/expenses",
      method: "POST",
      headers: authHeaders,
    },
    {
      name: "Payment for Student Loan 15",
      amount: 100.0,
      category: "Debt",
      is_paid: true,
    }
  );
  assert(s15PrefixExpRes.status === 201 && s15PrefixExpRes.body.toAccountId === s15DebtId, "Prefix 'Payment for <Account>' matches target debt account");

  // 3. Unrelated debt title should NOT resolve randomly
  const s15UnrelatedExpRes = await request(
    {
      hostname: "localhost",
      port: 8000,
      path: "/api/expenses",
      method: "POST",
      headers: authHeaders,
    },
    {
      name: "Random Other Expense",
      amount: 100.0,
      category: "Debt",
      is_paid: true,
    }
  );
  assert(s15UnrelatedExpRes.status === 201 && s15UnrelatedExpRes.body.toAccountId === null, "Unrelated expense does NOT resolve to target debt");

  // Cleanup debt and expenses
  await request({ hostname: "localhost", port: 8000, path: `/api/expenses/${s15ExactExpRes.body.id}`, method: "DELETE", headers: authHeaders });
  await request({ hostname: "localhost", port: 8000, path: `/api/expenses/${s15PrefixExpRes.body.id}`, method: "DELETE", headers: authHeaders });
  await request({ hostname: "localhost", port: 8000, path: `/api/expenses/${s15UnrelatedExpRes.body.id}`, method: "DELETE", headers: authHeaders });
  await request({ hostname: "localhost", port: 8000, path: `/api/debts/${s15DebtId}`, method: "DELETE", headers: authHeaders });

  // 16. Edge Cases: Pre-Fix Transfers, Target Preservation & Sweep Savings Contributions
  console.log("\n--- Suite 16: Pre-Fix Transfers, Target Preservation & Sweep Savings ---");

  // Scenario A: Pre-fix scheduled card payment with balanceApplied: true does NOT get applied twice by the sweep
  // Setup: card at 800 (1000 minus 200 already applied in pre-fix state)
  const s16CardA = await request(
    { hostname: "localhost", port: 8000, path: "/api/credit-cards", method: "POST", headers: authHeaders },
    { name: "Suite 16 Card A", currentBalance: 800.0, creditLimit: 2000.0, dueDate: getTorontoOffsetDate(28) }
  );
  assert(s16CardA.status === 201 && s16CardA.body.id, "Creates test card at $800 balance");
  const s16CardAId = s16CardA.body.id;

  const s16Today = format(toZonedTime(new Date(), "America/Toronto"), "yyyy-MM-dd", { timeZone: "America/Toronto" });

  // Create pre-fix style unpaid transfer due today that has balanceApplied: true
  const { Transaction: DBTransaction } = require("../models");
  const s16PreFixTrx = await DBTransaction.create({
    title: "Pre-Fix Card Payment",
    amount: 200.0,
    date: s16Today,
    type: "TRANSFER",
    category: "Credit Card Payment",
    isCleared: false,
    balanceApplied: true, // simulates pre-fix state
    toAccountId: s16CardAId,
  });
  assert(Boolean(s16PreFixTrx.id), "Directly seeds pre-fix unpaid card payment with balanceApplied: true");

  // Run the daily sweep
  const s16SweepRes = await request({ hostname: "localhost", port: 8000, path: "/api/daily-check", method: "GET" });
  assert(s16SweepRes.status === 200, "Daily check/sweep executes successfully");

  // Card balance must still be $800, NOT $600!
  const s16CardsCheckA = await request({ hostname: "localhost", port: 8000, path: "/api/credit-cards", method: "GET", headers: authHeaders });
  const s16FoundCardA = (s16CardsCheckA.body || []).find((c) => c.id === s16CardAId);
  assert(parseFloat(s16FoundCardA?.currentBalance || 0) === 800.0, "Pre-fix transfer with balanceApplied: true is NOT applied twice by sweep (stays $800, not $600)");

  // Cleanup A
  await DBTransaction.destroy({ where: { id: s16PreFixTrx.id } });
  await request({ hostname: "localhost", port: 8000, path: `/api/credit-cards/${s16CardAId}`, method: "DELETE", headers: authHeaders });

  // Scenario A2: Pre-6b06ed2 transfer (balanceApplied: false, but prematurely applied at creation)
  const s16CardA2 = await request(
    { hostname: "localhost", port: 8000, path: "/api/credit-cards", method: "POST", headers: authHeaders },
    { name: "Suite 16 Card A2", currentBalance: 800.0, creditLimit: 2000.0, dueDate: getTorontoOffsetDate(28) }
  );
  assert(s16CardA2.status === 201 && s16CardA2.body.id, "Creates test card A2 at $800 balance");
  const s16CardA2Id = s16CardA2.body.id;

  const s16Pre6bTrx = await DBTransaction.create({
    title: "Pre-6b06ed2 Card Payment",
    amount: 200.0,
    date: s16Today,
    type: "TRANSFER",
    category: "Credit Card Payment",
    isCleared: false,
    balanceApplied: false, // pre-6b06ed2 rows had balanceApplied: false
    toAccountId: s16CardA2Id,
    createdAt: new Date("2026-10-18T12:00:00Z"), // before LEGACY_CUTOFF (a fixed past instant, safe on any run date)
  });

  // Verify atomic concurrency claim mechanism on this row
  const { Setting: DBSetting, Account: DBAccount, sequelize: DBSequelize } = require("../models");
  const claimKey = `remed_unpaid_transfer_${s16Pre6bTrx.id}`;
  
  // Instance 1 claims
  const t1 = await DBSequelize.transaction();
  const [_, created1] = await DBSetting.findOrCreate({
    where: { key: claimKey },
    defaults: { key: claimKey, value: "restored" },
    transaction: t1,
  });
  if (created1) {
    await DBAccount.increment("initialBalance", { by: 200.0, where: { id: s16CardA2Id }, transaction: t1 });
    await DBTransaction.update({ balanceApplied: false }, { where: { id: s16Pre6bTrx.id }, transaction: t1 });
    await t1.commit();
  }
  assert(created1 === true, "First server instance successfully claims pre-6b06ed2 transfer and restores $200");

  // Instance 2 attempts concurrent claim on same row
  const t2 = await DBSequelize.transaction();
  let created2 = false;
  try {
    const [__, c2] = await DBSetting.findOrCreate({
      where: { key: claimKey },
      defaults: { key: claimKey, value: "restored" },
      transaction: t2,
    });
    created2 = c2;
    if (created2) {
      await DBAccount.increment("initialBalance", { by: 200.0, where: { id: s16CardA2Id }, transaction: t2 });
      await t2.commit();
    } else {
      await t2.rollback();
    }
  } catch {
    await t2.rollback().catch(() => {});
  }
  assert(created2 === false, "Second concurrent server instance fails claim and does NOT double-increment balance");

  // Check card balance before sweep: 800 + 200 restored = 1000
  let cardA2Check = await request({ hostname: "localhost", port: 8000, path: "/api/credit-cards", method: "GET", headers: authHeaders });
  let foundCardA2 = (cardA2Check.body || []).find((c) => c.id === s16CardA2Id);
  assert(parseFloat(foundCardA2?.currentBalance || 0) === 1000.0, "Card A2 balance restored to $1,000 prior to sweep");

  // Sweep runs on due date: applies $200 payment cleanly
  await request({ hostname: "localhost", port: 8000, path: "/api/daily-check", method: "GET" });
  cardA2Check = await request({ hostname: "localhost", port: 8000, path: "/api/credit-cards", method: "GET", headers: authHeaders });
  foundCardA2 = (cardA2Check.body || []).find((c) => c.id === s16CardA2Id);
  assert(parseFloat(foundCardA2?.currentBalance || 0) === 800.0, "After sweep, pre-6b06ed2 payment leaves card cleanly at $800.00 (not $600)");

  // Cleanup A2
  await DBTransaction.destroy({ where: { id: s16Pre6bTrx.id } });
  await DBSetting.destroy({ where: { key: claimKey } });
  await request({ hostname: "localhost", port: 8000, path: `/api/credit-cards/${s16CardA2Id}`, method: "DELETE", headers: authHeaders });

  // Scenario A3: A payment scheduled under the new code is untouched by the cleanup
  const s16CardA3 = await request(
    { hostname: "localhost", port: 8000, path: "/api/credit-cards", method: "POST", headers: authHeaders },
    { name: "Suite 16 Card A3", currentBalance: 1000.0, creditLimit: 2000.0, dueDate: getTorontoOffsetDate(28) }
  );
  assert(s16CardA3.status === 201 && s16CardA3.body.id, "Creates test card A3 at $1,000 balance");
  const s16CardA3Id = s16CardA3.body.id;

  // Schedule a $200 unpaid card payment due today under the new code
  const s16NewPayment = await request(
    { hostname: "localhost", port: 8000, path: "/api/expenses", method: "POST", headers: authHeaders },
    {
      name: "Scheduled Payment New Code",
      amount: 200.0,
      category: "Credit Card Payment",
      targetAccountId: s16CardA3Id,
      due_date: s16Today,
      is_paid: false,
    }
  );
  assert(s16NewPayment.status === 201, "Schedules unpaid $200 card payment under new code");
  const s16NewPaymentId = s16NewPayment.body.id;

  // Verify initial state: card balance stays at $1,000 and payment has balanceApplied = false
  let cardA3Check = await request({ hostname: "localhost", port: 8000, path: "/api/credit-cards", method: "GET", headers: authHeaders });
  let foundCardA3 = (cardA3Check.body || []).find((c) => c.id === s16CardA3Id);
  assert(parseFloat(foundCardA3?.currentBalance || 0) === 1000.0, "Card A3 starts at $1,000 balance upon payment scheduling");

  const newTrxInDb = await DBTransaction.findByPk(s16NewPaymentId);
  // The cleanup's fixed cutoff from the code's history: a past instant, so it never moves with today
  const LEGACY_CUTOFF = new Date("2026-10-20T06:00:00Z");
  assert(newTrxInDb.balanceApplied === false, "Payment scheduled under new code has balanceApplied = false");
  assert(new Date(newTrxInDb.createdAt) >= LEGACY_CUTOFF, "Payment scheduled under new code has createdAt >= LEGACY_CUTOFF");

  // Run the cleanup logic on candidate transfers
  const candidateTransfersA3 = await DBTransaction.findAll({
    where: {
      id: s16NewPaymentId,
      type: "TRANSFER",
      isCleared: false,
      toAccountId: { [Op.ne]: null },
    },
    include: [{ model: DBAccount, as: "toAccount" }],
  });

  let a3RestoredCount = 0;
  for (const trx of candidateTransfersA3) {
    const isTargetDebtOrCard =
      trx.toAccount && ["CREDIT_CARD", "DEBT"].includes(trx.toAccount.type);
    if (!isTargetDebtOrCard) continue;

    const createdDateStr = trx.createdAt
      ? format(toZonedTime(trx.createdAt, "America/Toronto"), "yyyy-MM-dd")
      : null;
    const isPremature =
      trx.balanceApplied === true ||
      (trx.balanceApplied === false &&
        trx.createdAt < LEGACY_CUTOFF &&
        createdDateStr &&
        trx.date >= createdDateStr);

    if (!isPremature) continue;

    const claimKeyA3 = `remed_unpaid_transfer_${trx.id}`;
    const [_, created] = await DBSetting.findOrCreate({
      where: { key: claimKeyA3 },
      defaults: { key: claimKeyA3, value: "restored" },
    });
    if (created) {
      await DBAccount.increment("initialBalance", { by: parseFloat(trx.amount), where: { id: trx.toAccountId } });
      a3RestoredCount++;
    }
  }

  assert(a3RestoredCount === 0, "A payment scheduled under the new code is untouched by the cleanup (0 restored)");

  // Card A3 balance must remain $1,000 (NOT incremented to $1,200)
  cardA3Check = await request({ hostname: "localhost", port: 8000, path: "/api/credit-cards", method: "GET", headers: authHeaders });
  foundCardA3 = (cardA3Check.body || []).find((c) => c.id === s16CardA3Id);
  assert(parseFloat(foundCardA3?.currentBalance || 0) === 1000.0, "Card A3 balance remains $1,000 after cleanup (not corrupted to $1,200)");

  // Daily sweep then runs on due date and cleanly applies the $200 payment (1,000 -> 800)
  await request({ hostname: "localhost", port: 8000, path: "/api/daily-check", method: "GET" });
  cardA3Check = await request({ hostname: "localhost", port: 8000, path: "/api/credit-cards", method: "GET", headers: authHeaders });
  foundCardA3 = (cardA3Check.body || []).find((c) => c.id === s16CardA3Id);
  assert(parseFloat(foundCardA3?.currentBalance || 0) === 800.0, "Daily sweep applies scheduled payment on due date leaving card cleanly at $800.00");

  // Cleanup A3
  await DBTransaction.destroy({ where: { id: s16NewPaymentId } });
  await request({ hostname: "localhost", port: 8000, path: `/api/credit-cards/${s16CardA3Id}`, method: "DELETE", headers: authHeaders });

  // Scenario B: Editing in Ledger preserves targetAccountId and does not unlink
  // 1. Mark a scheduled $200 card payment paid: card 1,000 -> 800, still linked
  const s16CardB = await request(
    { hostname: "localhost", port: 8000, path: "/api/credit-cards", method: "POST", headers: authHeaders },
    { name: "Suite 16 Card B", currentBalance: 1000.0, creditLimit: 2000.0, dueDate: getTorontoOffsetDate(28) }
  );
  const s16CardBId = s16CardB.body.id;

  const s16SchedPayment = await request(
    { hostname: "localhost", port: 8000, path: "/api/expenses", method: "POST", headers: authHeaders },
    { name: "Suite 16 Sapphire Payment", amount: 200.0, category: "Credit Card Payment", targetAccountId: s16CardBId, due_date: s16Today, is_paid: false }
  );
  assert(s16SchedPayment.status === 201, "Creates scheduled unpaid card payment");
  const s16SchedId = s16SchedPayment.body.id;

  // Edit via PUT (simulating Ledger marking paid without sending targetAccountId or sending targetAccountId: null)
  const s16EditPayment = await request(
    { hostname: "localhost", port: 8000, path: `/api/expenses/${s16SchedId}`, method: "PUT", headers: authHeaders },
    { name: "Suite 16 Sapphire Payment", amount: 200.0, category: "Credit Card Payment", is_paid: true, targetAccountId: null }
  );
  assert(s16EditPayment.status === 200, "Edits scheduled payment to mark as paid");
  assert(s16EditPayment.body.toAccountId === s16CardBId, "Preserves targetAccountId link to card when targetAccountId was omitted/null in edit");

  const s16CardsCheckB = await request({ hostname: "localhost", port: 8000, path: "/api/credit-cards", method: "GET", headers: authHeaders });
  const s16FoundCardB = (s16CardsCheckB.body || []).find((c) => c.id === s16CardBId);
  assert(parseFloat(s16FoundCardB?.currentBalance || 0) === 800.0, "Card balance reduces to $800 after marking paid in Ledger");

  // 2. Rename a $100 savings contribution in the Ledger: goal stays 600, still linked
  const s16GoalB = await request(
    { hostname: "localhost", port: 8000, path: "/api/savings-goals", method: "POST", headers: authHeaders },
    { name: "Suite 16 Vacation Goal", target_amount: 1000.0, current_amount: 500.0 }
  );
  const s16GoalBId = s16GoalB.body.id;

  const s16SavingsTrx = await request(
    { hostname: "localhost", port: 8000, path: "/api/expenses", method: "POST", headers: authHeaders },
    { name: "Trip Deposit", amount: 100.0, category: "Savings Transfer", targetAccountId: s16GoalBId, due_date: s16Today, is_paid: true }
  );
  assert(s16SavingsTrx.status === 201, "Adds $100 savings contribution");
  const s16SavingsTrxId = s16SavingsTrx.body.id;

  // Rename the savings contribution with targetAccountId: null
  const s16RenameRes = await request(
    { hostname: "localhost", port: 8000, path: `/api/expenses/${s16SavingsTrxId}`, method: "PUT", headers: authHeaders },
    { name: "Renamed Trip Deposit", amount: 100.0, category: "Savings Transfer", is_paid: true, targetAccountId: null }
  );
  assert(s16RenameRes.status === 200, "Renames savings contribution in Ledger");
  assert(s16RenameRes.body.toAccountId === s16GoalBId, "Savings contribution remains linked to goal after rename");

  const s16GoalsCheckB = await request({ hostname: "localhost", port: 8000, path: "/api/savings-goals", method: "GET", headers: authHeaders });
  const s16FoundGoalB = (s16GoalsCheckB.body || []).find((g) => g.id === s16GoalBId);
  assert(parseFloat(s16FoundGoalB?.current_amount || 0) === 600.0, "Savings goal balance remains $600 after rename");

  // Cleanup B
  await request({ hostname: "localhost", port: 8000, path: `/api/expenses/${s16SchedId}`, method: "DELETE", headers: authHeaders });
  await request({ hostname: "localhost", port: 8000, path: `/api/credit-cards/${s16CardBId}`, method: "DELETE", headers: authHeaders });
  await request({ hostname: "localhost", port: 8000, path: `/api/expenses/${s16SavingsTrxId}`, method: "DELETE", headers: authHeaders });
  await request({ hostname: "localhost", port: 8000, path: `/api/savings-goals/${s16GoalBId}`, method: "DELETE", headers: authHeaders });

  // 3. Edit debt payment to "Food & Drink" unlinks toAccountId
  const s16DebtB = await request(
    { hostname: "localhost", port: 8000, path: "/api/debts", method: "POST", headers: authHeaders },
    { name: "Suite 16 Debt Unlink", total_amount: 500.0, monthly_payment: 25.0, next_due_date: getTorontoOffsetDate(14) }
  );
  const s16DebtBId = s16DebtB.body.id;

  const s16DebtPayment = await request(
    { hostname: "localhost", port: 8000, path: "/api/expenses", method: "POST", headers: authHeaders },
    { name: "Debt Payment Test", amount: 50.0, category: "Debt", targetAccountId: s16DebtBId, due_date: s16Today, is_paid: true }
  );
  assert(s16DebtPayment.status === 201 && s16DebtPayment.body.toAccountId === s16DebtBId, "Creates debt payment linked to debt");
  const s16DebtPaymentId = s16DebtPayment.body.id;

  // Change category to "Food & Drink" with targetAccountId: null
  const s16SwitchCatRes = await request(
    { hostname: "localhost", port: 8000, path: `/api/expenses/${s16DebtPaymentId}`, method: "PUT", headers: authHeaders },
    { name: "Lunch with Team", amount: 50.0, category: "Food & Drink", is_paid: true, targetAccountId: null }
  );
  assert(s16SwitchCatRes.status === 200, "Updates transaction category to Food & Drink");
  assert(s16SwitchCatRes.body.toAccountId === null, "Changing category to Food & Drink unlinks toAccountId");

  await request({ hostname: "localhost", port: 8000, path: `/api/expenses/${s16DebtPaymentId}`, method: "DELETE", headers: authHeaders });
  await request({ hostname: "localhost", port: 8000, path: `/api/debts/${s16DebtBId}`, method: "DELETE", headers: authHeaders });

  // Scenario C: The sweep adds unpaid savings contributions to the goal
  const s16GoalC = await request(
    { hostname: "localhost", port: 8000, path: "/api/savings-goals", method: "POST", headers: authHeaders },
    { name: "Suite 16 Sweep Goal", target_amount: 1000.0, current_amount: 500.0 }
  );
  const s16GoalCId = s16GoalC.body.id;

  const s16UnpaidContrib = await request(
    { hostname: "localhost", port: 8000, path: "/api/expenses", method: "POST", headers: authHeaders },
    { name: "Pending Savings Contribution", amount: 100.0, category: "Savings Transfer", targetAccountId: s16GoalCId, due_date: s16Today, is_paid: false }
  );
  assert(s16UnpaidContrib.status === 201, "Creates unpaid $100 savings contribution due today");
  const s16UnpaidContribId = s16UnpaidContrib.body.id;

  // Execute daily sweep
  await request({ hostname: "localhost", port: 8000, path: "/api/daily-check", method: "GET" });

  const s16GoalsCheckC = await request({ hostname: "localhost", port: 8000, path: "/api/savings-goals", method: "GET", headers: authHeaders });
  const s16FoundGoalC = (s16GoalsCheckC.body || []).find((g) => g.id === s16GoalCId);
  assert(parseFloat(s16FoundGoalC?.current_amount || 0) === 600.0, "Daily sweep adds unpaid savings contribution to goal ($500 -> $600)");

  // Deleting contribution restores goal to 500
  await request({ hostname: "localhost", port: 8000, path: `/api/expenses/${s16UnpaidContribId}`, method: "DELETE", headers: authHeaders });
  const s16GoalsCheckC2 = await request({ hostname: "localhost", port: 8000, path: "/api/savings-goals", method: "GET", headers: authHeaders });
  const s16FoundGoalC2 = (s16GoalsCheckC2.body || []).find((g) => g.id === s16GoalCId);
  assert(parseFloat(s16FoundGoalC2?.current_amount || 0) === 500.0, "Deleting swept savings contribution cleanly restores goal to $500.00");

  await request({ hostname: "localhost", port: 8000, path: `/api/savings-goals/${s16GoalCId}`, method: "DELETE", headers: authHeaders });

  // 17. Validation & Atomic Increments: Debts, Savings Goals, and Card Payments
  console.log("\n--- Suite 17: PUT Validation & Atomic Payment Increments ---");

  // 1. Debt PUT validation and atomic pay
  const s17Debt = await request(
    { hostname: "localhost", port: 8000, path: "/api/debts", method: "POST", headers: authHeaders },
    { name: "Suite 17 Debt", total_amount: 1000.0, monthly_payment: 100.0, next_due_date: getTorontoOffsetDate(14) }
  );
  assert(s17Debt.status === 201 && s17Debt.body.id, "Creates test debt for Suite 17");
  const s17DebtId = s17Debt.body.id;

  // Rejects invalid payload on PUT /debts/:id
  const s17BadDebtPut = await request(
    { hostname: "localhost", port: 8000, path: `/api/debts/${s17DebtId}`, method: "PUT", headers: authHeaders },
    { payment_frequency: "invalid_freq_value" }
  );
  assert(s17BadDebtPut.status === 400, "PUT /debts/:id rejects invalid payment_frequency with HTTP 400");

  // Valid PUT /debts/:id
  const s17GoodDebtPut = await request(
    { hostname: "localhost", port: 8000, path: `/api/debts/${s17DebtId}`, method: "PUT", headers: authHeaders },
    { name: "Updated Suite 17 Debt", monthly_payment: 150.0, auto_pay: true }
  );
  assert(s17GoodDebtPut.status === 200 && s17GoodDebtPut.body.name === "Updated Suite 17 Debt", "PUT /debts/:id successfully updates with valid payload");

  // Rejects malformed next_due_date on PUT /debts/:id
  const s17MalformedDateDebt = await request(
    { hostname: "localhost", port: 8000, path: `/api/debts/${s17DebtId}`, method: "PUT", headers: authHeaders },
    { next_due_date: "invalid-date-format" }
  );
  assert(s17MalformedDateDebt.status === 400, "PUT /debts/:id rejects malformed next_due_date with HTTP 400");

  // Empty string monthly_payment leaves existing value unchanged (does NOT become 0 or NaN)
  const s17EmptyStringDebtPut = await request(
    { hostname: "localhost", port: 8000, path: `/api/debts/${s17DebtId}`, method: "PUT", headers: authHeaders },
    { monthly_payment: "" }
  );
  assert(s17EmptyStringDebtPut.status === 200 && parseFloat(s17EmptyStringDebtPut.body.monthly_payment) === 150.0, "PUT /debts/:id with empty string leaves monthly_payment unchanged at $150.00 (not 0 or NaN)");

  // Atomic debt payment
  const s17DebtPay = await request(
    { hostname: "localhost", port: 8000, path: `/api/debts/${s17DebtId}/pay`, method: "POST", headers: authHeaders },
    { amount: 200.0 }
  );
  assert(s17DebtPay.status === 200 && parseFloat(s17DebtPay.body.total_remaining) === 800.0, "Atomic debt payment reduces debt balance from $1,000 to $800.00");

  // null total_remaining leaves existing value unchanged (does NOT reset to 0)
  const s17NullDebtPut = await request(
    { hostname: "localhost", port: 8000, path: `/api/debts/${s17DebtId}`, method: "PUT", headers: authHeaders },
    { total_remaining: null }
  );
  assert(s17NullDebtPut.status === 200 && parseFloat(s17NullDebtPut.body.total_remaining) === 800.0, "PUT /debts/:id with null total_remaining leaves balance unchanged at $800.00 (not reset to 0)");

  // null monthly_payment explicitly clears monthly_payment to null
  const s17ClearPaymentDebtPut = await request(
    { hostname: "localhost", port: 8000, path: `/api/debts/${s17DebtId}`, method: "PUT", headers: authHeaders },
    { monthly_payment: null }
  );
  assert(s17ClearPaymentDebtPut.status === 200 && s17ClearPaymentDebtPut.body.monthly_payment === null, "PUT /debts/:id with null monthly_payment clears monthly_payment to null");

  // 2. Savings Goal PUT validation and atomic contribute
  const s17Goal = await request(
    { hostname: "localhost", port: 8000, path: "/api/savings-goals", method: "POST", headers: authHeaders },
    { name: "Suite 17 Goal", target_amount: 1000.0, current_amount: 200.0 }
  );
  assert(s17Goal.status === 201 && s17Goal.body.id, "Creates test savings goal for Suite 17");
  const s17GoalId = s17Goal.body.id;

  // Rejects invalid payload on PUT /savings-goals/:id
  const s17BadGoalPut = await request(
    { hostname: "localhost", port: 8000, path: `/api/savings-goals/${s17GoalId}`, method: "PUT", headers: authHeaders },
    { current_amount: -50 }
  );
  assert(s17BadGoalPut.status === 400, "PUT /savings-goals/:id rejects negative current_amount with HTTP 400");

  // Valid PUT /savings-goals/:id
  const s17GoodGoalPut = await request(
    { hostname: "localhost", port: 8000, path: `/api/savings-goals/${s17GoalId}`, method: "PUT", headers: authHeaders },
    { name: "Updated Suite 17 Goal", goal_amount: 1500.0 }
  );
  assert(s17GoodGoalPut.status === 200 && parseFloat(s17GoodGoalPut.body.goal_amount) === 1500.0, "PUT /savings-goals/:id successfully updates with valid payload");

  // Rejects malformed target_date on PUT /savings-goals/:id
  const s17MalformedDateGoal = await request(
    { hostname: "localhost", port: 8000, path: `/api/savings-goals/${s17GoalId}`, method: "PUT", headers: authHeaders },
    { target_date: "invalid-date-format" }
  );
  assert(s17MalformedDateGoal.status === 400, "PUT /savings-goals/:id rejects malformed target_date with HTTP 400");

  // Empty string goal_amount leaves existing value unchanged (does NOT become null or NaN)
  const s17EmptyStringGoalPut = await request(
    { hostname: "localhost", port: 8000, path: `/api/savings-goals/${s17GoalId}`, method: "PUT", headers: authHeaders },
    { goal_amount: "" }
  );
  assert(s17EmptyStringGoalPut.status === 200 && parseFloat(s17EmptyStringGoalPut.body.goal_amount) === 1500.0, "PUT /savings-goals/:id with empty string leaves goal_amount unchanged at $1,500.00 (not null or NaN)");

  // Atomic contribution to savings goal
  const s17GoalContribute = await request(
    { hostname: "localhost", port: 8000, path: `/api/savings-goals/${s17GoalId}/contribute`, method: "POST", headers: authHeaders },
    { amount: 150.0 }
  );
  assert(s17GoalContribute.status === 200 && parseFloat(s17GoalContribute.body.current_amount) === 350.0, "Atomic contribution increases savings goal from $200 to $350.00");

  // null current_amount leaves existing value unchanged (does NOT reset to 0)
  const s17NullGoalPut = await request(
    { hostname: "localhost", port: 8000, path: `/api/savings-goals/${s17GoalId}`, method: "PUT", headers: authHeaders },
    { current_amount: null }
  );
  assert(s17NullGoalPut.status === 200 && parseFloat(s17NullGoalPut.body.current_amount) === 350.0, "PUT /savings-goals/:id with null current_amount leaves balance unchanged at $350.00 (not reset to 0)");

  // 3. Atomic credit card payment
  const s17Card = await request(
    { hostname: "localhost", port: 8000, path: "/api/credit-cards", method: "POST", headers: authHeaders },
    { name: "Suite 17 Card", currentBalance: 500.0, creditLimit: 2000.0, dueDate: getTorontoOffsetDate(28) }
  );
  assert(s17Card.status === 201 && s17Card.body.id, "Creates test credit card for Suite 17");
  const s17CardId = s17Card.body.id;

  const s17CardPay = await request(
    { hostname: "localhost", port: 8000, path: `/api/credit-cards/${s17CardId}/pay`, method: "POST", headers: authHeaders },
    { amount: 150.0 }
  );
  assert(s17CardPay.status === 200 && parseFloat(s17CardPay.body.currentBalance) === 350.0, "Atomic credit card payment reduces balance from $500 to $350.00");

  // Cleanup Suite 17
  await request({ hostname: "localhost", port: 8000, path: `/api/credit-cards/${s17CardId}`, method: "DELETE", headers: authHeaders });
  await request({ hostname: "localhost", port: 8000, path: `/api/savings-goals/${s17GoalId}`, method: "DELETE", headers: authHeaders });
  await request({ hostname: "localhost", port: 8000, path: `/api/debts/${s17DebtId}`, method: "DELETE", headers: authHeaders });

  // --- Suite 18: Auto-Pay Atomic Decrements & Transfer Type Re-derivation ---
  console.log("\n--- Suite 18: Auto-Pay Atomic Decrements & Transfer Type Re-derivation ---");

  // 18a. Auto-Pay atomic decrement & scheduling advancement
  const s18Today = format(toZonedTime(new Date(), "America/Toronto"), "yyyy-MM-dd", { timeZone: "America/Toronto" });
  const s18Debt = await request(
    { hostname: "localhost", port: 8000, path: "/api/debts", method: "POST", headers: authHeaders },
    {
      name: "Suite 18 Auto-Pay Debt",
      total_amount: 500.0,
      monthly_payment: 100.0,
      auto_pay: true,
      next_due_date: s18Today,
      payment_frequency: "monthly",
    }
  );
  assert(s18Debt.status === 201 && s18Debt.body.id, "Creates test auto-pay debt due today with $500 balance");
  const s18DebtId = s18Debt.body.id;

  // Payoff debt: balance equal to payment amount to test zero-floor and autoPay deactivation
  const s18PayoffDebt = await request(
    { hostname: "localhost", port: 8000, path: "/api/debts", method: "POST", headers: authHeaders },
    {
      name: "Suite 18 Payoff Debt",
      total_amount: 100.0,
      monthly_payment: 100.0,
      auto_pay: true,
      next_due_date: s18Today,
      payment_frequency: "monthly",
    }
  );
  assert(s18PayoffDebt.status === 201 && s18PayoffDebt.body.id, "Creates test auto-pay debt due today for complete payoff");
  const s18PayoffDebtId = s18PayoffDebt.body.id;

  // Run sweep: should process both due auto-pay debts
  const s18Sweep1 = await request({ hostname: "localhost", port: 8000, path: "/api/daily-check", method: "GET" });
  assert(s18Sweep1.status === 200, "Daily sweep processes due auto-pay debts");

  const s18DebtAfterSweep1 = await request({ hostname: "localhost", port: 8000, path: "/api/debts", method: "GET", headers: authHeaders });
  const s18FoundDebt1 = (s18DebtAfterSweep1.body || []).find((d) => d.id === s18DebtId);
  assert(
    parseFloat(s18FoundDebt1.total_remaining) === 400.0,
    "Auto-pay atomically decrements debt balance from $500 to $400"
  );
  assert(
    s18FoundDebt1.next_due_date > s18Today,
    "Auto-pay advances next_due_date to next monthly cycle"
  );
  assert(
    s18FoundDebt1.auto_pay === true,
    "Auto-pay remains active when remaining balance > 0"
  );

  const s18FoundPayoffDebt = (s18DebtAfterSweep1.body || []).find((d) => d.id === s18PayoffDebtId);
  assert(
    parseFloat(s18FoundPayoffDebt.total_remaining) === 0.0,
    "Auto-pay decrements debt to exactly $0.00 upon payoff"
  );
  assert(
    s18FoundPayoffDebt.auto_pay === false,
    "Auto-pay automatically turns off when debt balance reaches zero"
  );

  // 18b. Editing a TRANSFER to target a DEBT account keeps it a TRANSFER (debt payments are transfers, C5)
  const s18Card = await request(
    { hostname: "localhost", port: 8000, path: "/api/credit-cards", method: "POST", headers: authHeaders },
    // Due date kept well past the digest's 5-day card window (Suite 26 expects nothing due)
    { name: "Suite 18 Card", currentBalance: 300.0, creditLimit: 1000.0, dueDate: getTorontoOffsetDate(20) }
  );
  assert(s18Card.status === 201 && s18Card.body.id, "Creates test card for transfer re-derivation");
  const s18CardId = s18Card.body.id;

  const s18Transfer = await request(
    { hostname: "localhost", port: 8000, path: "/api/expenses", method: "POST", headers: authHeaders },
    {
      name: "Card Paydown Transfer",
      amount: 50.0,
      due_date: s18Today,
      category: "Credit Card Payment",
      targetAccountId: s18CardId,
      is_paid: false,
    }
  );
  assert(s18Transfer.status === 201 && s18Transfer.body.type === "TRANSFER", "Card payment created with type TRANSFER");
  const s18TrxId = s18Transfer.body.id;

  // Edit transaction: target the debt account instead of the card
  const s18RetargetDebt = await request(
    { hostname: "localhost", port: 8000, path: `/api/expenses/${s18TrxId}`, method: "PUT", headers: authHeaders },
    {
      name: "Payment for Suite 18 Auto-Pay Debt",
      category: "Debt",
      targetAccountId: s18DebtId,
    }
  );
  assert(
    s18RetargetDebt.status === 200 && s18RetargetDebt.body.type === "TRANSFER",
    "Editing transfer to target a DEBT account keeps type TRANSFER"
  );
  assert(
    s18RetargetDebt.body.category === "Debt",
    "Editing transfer to target debt sets category to Debt"
  );

  // Edit transaction back to target the credit card: re-derives as TRANSFER
  const s18RetargetCard = await request(
    { hostname: "localhost", port: 8000, path: `/api/expenses/${s18TrxId}`, method: "PUT", headers: authHeaders },
    {
      name: "Payment for Suite 18 Card",
      category: "Credit Card Payment",
      targetAccountId: s18CardId,
    }
  );
  assert(
    s18RetargetCard.status === 200 && s18RetargetCard.body.type === "TRANSFER",
    "Editing debt expense to target a CREDIT_CARD account re-derives type as TRANSFER"
  );

  // Clean up Suite 18 records
  await request({ hostname: "localhost", port: 8000, path: `/api/expenses/${s18TrxId}`, method: "DELETE", headers: authHeaders });
  // The card still owes $300 and a card with a balance can't be removed (409), so sync it to $0 through the
  // real balance path (Sync with statement) and delete it for good; otherwise it stays active and its due date
  // shows up in later suites' digests and forecasts
  const s18CardZero = await request(
    { hostname: "localhost", port: 8000, path: `/api/accounts/${s18CardId}/reconcile`, method: "POST", headers: authHeaders },
    { actualBalance: 0, reason: "adjustment" }
  );
  assert(
    s18CardZero.status === 201 && parseFloat((await Account.findByPk(s18CardId)).initialBalance) === 0,
    `Syncing the Suite 18 card to $0 brings its balance to $0 (got ${s18CardZero.status} ${s18CardZero.raw || ""})`
  );
  const s18CardDelete = await request(
    { hostname: "localhost", port: 8000, path: `/api/credit-cards/${s18CardId}`, method: "DELETE", headers: authHeaders },
    { mode: "delete" }
  );
  assert(
    s18CardDelete.status === 204 && (await Account.findByPk(s18CardId)) === null,
    `The Suite 18 card is deleted at the end of the suite (got ${s18CardDelete.status})`
  );
  await request({ hostname: "localhost", port: 8000, path: `/api/debts/${s18DebtId}`, method: "DELETE", headers: authHeaders });
  await request({ hostname: "localhost", port: 8000, path: `/api/debts/${s18PayoffDebtId}`, method: "DELETE", headers: authHeaders });

  // 19. Hardening: Production Auth Enforcement & Recurring Group Idempotency (Unique Index)
  console.log("\n--- Suite 19: Production Auth Enforcement & Recurring Group Idempotency ---");
  const { assertAuthConfiguration } = require("../config/auth");
  const { createRecurringExpenses } = require("../routes/recurring");

  // 19.1: Verify assertAuthConfiguration in production mode
  const origNodeEnv = process.env.NODE_ENV;
  const origPassword = process.env.SUPER_SECRET_PASSWORD;
  const origJwtSecret = process.env.JWT_SECRET;

  try {
    process.env.NODE_ENV = "production";
    delete process.env.SUPER_SECRET_PASSWORD;
    let authError = null;
    try {
      assertAuthConfiguration();
    } catch (err) {
      authError = err;
    }
    assert(
      authError !== null && authError.message.includes("FATAL CONFIGURATION ERROR: SUPER_SECRET_PASSWORD is not set"),
      "assertAuthConfiguration() refuses to start when NODE_ENV is production and SUPER_SECRET_PASSWORD is unset"
    );

    // In production with default "maverick" password
    process.env.SUPER_SECRET_PASSWORD = "maverick";
    let authMaverickError = null;
    try {
      assertAuthConfiguration();
    } catch (err) {
      authMaverickError = err;
    }
    assert(
      authMaverickError !== null && authMaverickError.message.includes("Refusing to boot with default credentials"),
      "assertAuthConfiguration() refuses to start when NODE_ENV is production and SUPER_SECRET_PASSWORD is 'maverick'"
    );

    // Password set but no JWT_SECRET: production must not derive the signing key from the password (C2)
    process.env.SUPER_SECRET_PASSWORD = "test-prod-password-123";
    delete process.env.JWT_SECRET;
    let jwtMissingError = null;
    try {
      assertAuthConfiguration();
    } catch (err) {
      jwtMissingError = err;
    }
    assert(
      jwtMissingError !== null && jwtMissingError.message.includes("JWT_SECRET must be set"),
      "assertAuthConfiguration() refuses to start in production when JWT_SECRET is unset"
    );

    process.env.JWT_SECRET = "too-short";
    let jwtShortOk = true;
    try {
      assertAuthConfiguration();
    } catch (err) {
      jwtShortOk = false;
    }
    assert(jwtShortOk, "assertAuthConfiguration() only warns (does not refuse to boot) when JWT_SECRET is short");

    // With password and JWT_SECRET set in production
    process.env.JWT_SECRET = "a".repeat(48);
    let prodSuccess = true;
    try {
      assertAuthConfiguration();
    } catch (err) {
      prodSuccess = false;
    }
    assert(prodSuccess, "assertAuthConfiguration() succeeds in production when SUPER_SECRET_PASSWORD and JWT_SECRET are provided");

    // Hashed password in production (C2)
    const { hashPassword, verifyPassword } = require("../config/auth");
    delete process.env.SUPER_SECRET_PASSWORD;
    process.env.SUPER_SECRET_PASSWORD_HASH = hashPassword("hashed-prod-password");
    let hashSuccess = true;
    try {
      assertAuthConfiguration();
    } catch (err) {
      hashSuccess = false;
    }
    assert(hashSuccess, "assertAuthConfiguration() succeeds in production with SUPER_SECRET_PASSWORD_HASH and no plaintext password");
    assert(verifyPassword("hashed-prod-password") === true, "verifyPassword() accepts the password matching SUPER_SECRET_PASSWORD_HASH");
    assert(verifyPassword("wrong-password") === false, "verifyPassword() rejects a password not matching SUPER_SECRET_PASSWORD_HASH");

    process.env.SUPER_SECRET_PASSWORD_HASH = "scrypt$nothex$bad";
    let malformedError = null;
    try {
      assertAuthConfiguration();
    } catch (err) {
      malformedError = err;
    }
    assert(
      malformedError !== null && malformedError.message.includes("SUPER_SECRET_PASSWORD_HASH is malformed"),
      "assertAuthConfiguration() refuses to start in production with a malformed SUPER_SECRET_PASSWORD_HASH"
    );
  } finally {
    process.env.NODE_ENV = origNodeEnv;
    if (origPassword !== undefined) {
      process.env.SUPER_SECRET_PASSWORD = origPassword;
    } else {
      delete process.env.SUPER_SECRET_PASSWORD;
    }
    if (origJwtSecret !== undefined) {
      process.env.JWT_SECRET = origJwtSecret;
    } else {
      delete process.env.JWT_SECRET;
    }
    delete process.env.SUPER_SECRET_PASSWORD_HASH;
  }

  // 19.2: Unique Index on (recurringGroupId, date) prevents duplicate transactions
  const s19GroupId = "99999999-9999-9999-9999-999999999999";
  const s19Date = "2029-06-15";

  const s19FirstTrx = await Transaction.create({
    title: "Suite 19 Recurring Test A",
    amount: 75.0,
    baseAmount: 75.0,
    type: "EXPENSE",
    recurrence: "weekly",
    date: s19Date,
    recurringGroupId: s19GroupId,
    isCleared: false,
    balanceApplied: false,
  });
  assert(s19FirstTrx && s19FirstTrx.id, "Successfully creates initial recurring group occurrence");

  let s19DupError = null;
  try {
    await Transaction.create({
      title: "Suite 19 Recurring Test Duplicate",
      amount: 75.0,
      baseAmount: 75.0,
      type: "EXPENSE",
      date: s19Date,
      recurringGroupId: s19GroupId,
      isCleared: false,
      balanceApplied: false,
    });
  } catch (err) {
    s19DupError = err;
  }
  assert(
    s19DupError !== null &&
      (s19DupError.name === "SequelizeUniqueConstraintError" ||
        (s19DupError.original && s19DupError.original.code === "SQLITE_CONSTRAINT")),
    "Unique index on (recurringGroupId, date) strictly rejects duplicate transaction on identical date"
  );

  // 19.2b: Moving an occurrence onto a sibling's date returns HTTP 409 Conflict
  const s19Date2 = "2029-06-22";
  const s19SecondTrx = await Transaction.create({
    title: "Suite 19 Recurring Test B",
    amount: 75.0,
    baseAmount: 75.0,
    type: "EXPENSE",
    recurrence: "weekly",
    date: s19Date2,
    recurringGroupId: s19GroupId,
    isCleared: false,
    balanceApplied: false,
  });

  const moveRes = await request(
    { hostname: "localhost", port: 8000, path: `/api/expenses/${s19SecondTrx.id}`, method: "PUT", headers: authHeaders },
    { due_date: s19Date }
  );
  assert(
    moveRes.status === 409,
    "Moving an occurrence onto a sibling's date returns HTTP 409 Conflict"
  );
  assert(
    moveRes.body.error === "Another occurrence of this recurring series is already on that date.",
    "Returns clear user-facing error message on recurring date conflict"
  );

  // 19.3: Multiple non-recurring transactions with recurringGroupId = null on the same date are permitted
  let s19NullDateError = null;
  let s19Null1, s19Null2;
  try {
    s19Null1 = await Transaction.create({
      title: "Suite 19 One-off 1",
      amount: 10.0,
      type: "EXPENSE",
      date: s19Date,
      recurringGroupId: null,
      isCleared: false,
    });
    s19Null2 = await Transaction.create({
      title: "Suite 19 One-off 2",
      amount: 20.0,
      type: "EXPENSE",
      date: s19Date,
      recurringGroupId: null,
      isCleared: false,
    });
  } catch (err) {
    s19NullDateError = err;
  }
  assert(
    s19NullDateError === null && s19Null1 && s19Null2,
    "Multiple non-recurring transactions with NULL recurringGroupId on the same date are accepted"
  );

  // 19.4: createRecurringExpenses handles idempotent execution safely
  let s19JobError = null;
  try {
    await createRecurringExpenses();
  } catch (err) {
    s19JobError = err;
  }
  assert(s19JobError === null, "createRecurringExpenses() executes safely and idempotently without crashing");

  // Clean up Suite 19 records
  await Transaction.destroy({
    where: {
      id: [s19FirstTrx.id, s19SecondTrx && s19SecondTrx.id, s19Null1 && s19Null1.id, s19Null2 && s19Null2.id].filter(Boolean),
    },
  });

  // --- Suite 20: Cleared-Only Filter for Spending Charts vs Unfiltered Monthly Expenses (U3) ---
  console.log("\n--- Suite 20: Cleared-Only Filter for Spending Charts vs Unfiltered Monthly Expenses (U3) ---");
  const s20Zoned = toZonedTime(new Date(), "America/Toronto");
  const s20Year = s20Zoned.getFullYear();
  const s20Month = s20Zoned.getMonth() + 1; // 1-indexed
  const s20Date = `${s20Year}-${String(s20Month).padStart(2, "0")}-25`;

  // 1. Create one unpaid bill in current month with unique category
  const s20Category = "Suite20UnpaidCat";
  const s20UnpaidBill = await Transaction.create({
    title: "Suite 20 Unpaid Upcoming Bill",
    amount: 155.0,
    baseAmount: 155.0,
    type: "EXPENSE",
    category: s20Category,
    date: s20Date,
    isCleared: false,
    balanceApplied: false,
  });

  // 2. Create one unpaid future paycheque in current month
  const s20UnpaidPaycheque = await Transaction.create({
    title: "Suite 20 Unpaid Future Paycheque",
    amount: 850.0,
    type: "INCOME",
    category: "Income",
    date: s20Date,
    isCleared: false,
    balanceApplied: false,
  });

  // 3. Check /dashboard spendingSummary excludes the unpaid bill
  const s20DashRes = await request({
    hostname: "localhost",
    port: 8000,
    path: `/api/dashboard?year=${s20Year}&month=${s20Month}`,
    method: "GET",
    headers: authHeaders,
  });
  const s20DashCat = (s20DashRes.body.spendingSummary || []).find((cat) => cat.name === s20Category);
  assert(
    !s20DashCat,
    "/dashboard spendingSummary excludes unpaid bills (isCleared: false)"
  );

  // 4. Check /spending-summary excludes the unpaid bill
  const s20SpendRes = await request({
    hostname: "localhost",
    port: 8000,
    path: `/api/spending-summary?year=${s20Year}&month=${s20Month}`,
    method: "GET",
    headers: authHeaders,
  });
  const s20SpendCat = (s20SpendRes.body || []).find((cat) => cat.name === s20Category);
  assert(
    !s20SpendCat,
    "/spending-summary excludes unpaid bills (isCleared: false)"
  );

  // 5. Check /trends excludes both unpaid income and unpaid expense
  const s20TrendsRes = await request({
    hostname: "localhost",
    port: 8000,
    path: `/api/trends?year=${s20Year}&month=${s20Month}`,
    method: "GET",
    headers: authHeaders,
  });
  const s20MonthName = new Date(s20Year, s20Month - 1, 1).toLocaleString("en-US", { month: "short" });
  const s20Bucket = (s20TrendsRes.body || []).find((b) => b.name === s20MonthName);
  const s20DashSummary = s20DashRes.body.monthlySummary;
  assert(
    s20Bucket !== undefined,
    "/trends returns bucket for active month"
  );
  assert(
    s20Bucket && Math.abs(s20Bucket.spending - s20DashSummary.totalSpending) < 0.01,
    "/trends monthly spending aligns with dashboard cleared totalSpending"
  );
  assert(
    s20Bucket && Math.abs(s20Bucket.income - s20DashSummary.totalIncome) < 0.01,
    "/trends monthly income aligns with dashboard cleared totalIncome"
  );

  // 6. Check /expenses/monthly still includes the unpaid bill with is_paid: false
  const s20MonthlyRes = await request({
    hostname: "localhost",
    port: 8000,
    path: `/api/expenses/monthly?year=${s20Year}&month=${s20Month}`,
    method: "GET",
    headers: authHeaders,
  });
  const s20FoundBill = (s20MonthlyRes.body || []).find((e) => e.id === s20UnpaidBill.id);
  assert(
    s20FoundBill !== undefined && s20FoundBill.is_paid === false,
    "/expenses/monthly preserves upcoming bills with is_paid: false"
  );

  // 7. Check /expenses/category still includes the unpaid bill with is_paid: false
  const s20CatDrillRes = await request({
    hostname: "localhost",
    port: 8000,
    path: `/api/expenses/category?year=${s20Year}&month=${s20Month}&category=${encodeURIComponent(s20Category)}`,
    method: "GET",
    headers: authHeaders,
  });
  const s20FoundCatDrill = (s20CatDrillRes.body || []).find((e) => e.id === s20UnpaidBill.id);
  assert(
    s20FoundCatDrill !== undefined && s20FoundCatDrill.is_paid === false,
    "/expenses/category preserves upcoming bills with is_paid: false for drill-down"
  );

  // Clean up Suite 20 records
  await Transaction.destroy({
    where: {
      id: [s20UnpaidBill.id, s20UnpaidPaycheque.id],
    },
  });

  // --- Suite 21: Net Worth Service & Balances Summary Consistency (Phase A) ---
  console.log("\n--- Suite 21: Net Worth Service & Balances Summary Consistency (Phase A) ---");
  const s21Summary = await getBalancesSummary();
  assert(
    typeof s21Summary.checking === "number" &&
      typeof s21Summary.savings === "number" &&
      typeof s21Summary.debt === "number" &&
      typeof s21Summary.cards === "number" &&
      typeof s21Summary.netWorth === "number",
    "getBalancesSummary() returns valid numeric balances for checking, savings, debt, cards, and netWorth"
  );
  assert(
    Math.abs(s21Summary.netWorth - (s21Summary.checking + s21Summary.savings - s21Summary.debt - s21Summary.cards)) < 0.01,
    "netWorth arithmetic strictly matches checking + savings - debt - cards"
  );

  const s21DashRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/dashboard",
    method: "GET",
    headers: authHeaders,
  });
  assert(
    s21DashRes.status === 200 && s21DashRes.body.balancesSummary !== undefined,
    "GET /api/dashboard returns balancesSummary object"
  );
  assert(
    s21DashRes.body.balancesSummary &&
      Math.abs(s21DashRes.body.balancesSummary.netWorth - s21Summary.netWorth) < 0.01,
    "Dashboard balancesSummary.netWorth matches netWorthService calculation"
  );
  assert(
    s21DashRes.body.balancesSummary &&
      Math.abs(s21DashRes.body.balancesSummary.checking - s21Summary.checking) < 0.01,
    "Dashboard balancesSummary.checking matches netWorthService live checking"
  );

  const s21ConfigRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/export/gemini-config",
    method: "GET",
    headers: authHeaders,
  });
  const s21FeedKey = s21ConfigRes.body.feedKey;
  const s21CsvRes = await request({
    hostname: "localhost",
    port: 8000,
    path: `/api/export/financial-feed.csv?key=${s21FeedKey}`,
    method: "GET",
  });
  assert(
    s21CsvRes.status === 200 &&
      s21CsvRes.raw.includes("Estimated Net Worth,$" + s21Summary.netWorth.toFixed(2)),
    "Export CSV feed Estimated Net Worth strictly equals netWorthService calculation"
  );



  
  // 22. Nightly Encrypted Backups & Round-Trip Restore (Phase B)
  console.log("\n--- Suite 22: Nightly Encrypted Backups & Round-Trip Restore (Phase B) ---");
  const badBackupRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/cron/backup",
    method: "GET",
    headers: { Authorization: "Bearer bad_secret_key" },
  });
  assert(badBackupRes.status === 401, "Rejects unauthorized backup request with HTTP 401");

  const s22BackupRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/cron/backup",
    method: "GET",
    headers: authHeaders,
  });
  assert(s22BackupRes.status === 200, "GET /api/cron/backup returns HTTP 200 with valid authorization");
  assert(
    s22BackupRes.body.format === "fintrack-backup" && s22BackupRes.body.version === 1,
    "Backup payload format is fintrack-backup version 1"
  );
  assert(
    typeof s22BackupRes.body.exportedAt === "string" && !isNaN(Date.parse(s22BackupRes.body.exportedAt)),
    "Backup payload includes valid ISO exportedAt timestamp"
  );
  assert(
    Array.isArray(s22BackupRes.body.accounts) &&
      Array.isArray(s22BackupRes.body.transactions) &&
      Array.isArray(s22BackupRes.body.settings),
    "Backup payload contains accounts, transactions, and settings arrays"
  );

  const s22BackupAliasRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/backup",
    method: "GET",
    headers: authHeaders,
  });
  assert(s22BackupAliasRes.status === 200, "Alias GET /api/backup returns HTTP 200");

  // Verify restore script refuses to overwrite without --force
  const s22TestDb = new Sequelize({ dialect: "sqlite", storage: ":memory:", logging: false });
  const S22Account = s22TestDb.define("Account", Account.rawAttributes, { timestamps: true });
  const S22Transaction = s22TestDb.define("Transaction", Transaction.rawAttributes, { timestamps: true });
  const S22Setting = s22TestDb.define("Setting", Setting.rawAttributes, { timestamps: true });
  const S22Budget = s22TestDb.define("Budget", Budget.rawAttributes, { timestamps: true });
  await s22TestDb.sync();

  await S22Account.create({ id: "99999999-9999-9999-9999-999999999999", name: "Existing Guard", type: "CHECKING" });
  let s22RefusedWithoutForce = false;
  try {
    await restoreBackup(s22BackupRes.body, {
      force: false,
      sequelizeInstance: s22TestDb,
      models: { Account: S22Account, Transaction: S22Transaction, Setting: S22Setting, Budget: S22Budget },
    });
  } catch (err) {
    s22RefusedWithoutForce = err.message.includes("Refusing to overwrite");
  }
  assert(s22RefusedWithoutForce, "restoreBackup() refuses to overwrite existing database without force flag");

  // Verify clean round-trip restore into isolated database
  const s22RestoreRes = await restoreBackup(s22BackupRes.body, {
    force: true,
    sequelizeInstance: s22TestDb,
    models: { Account: S22Account, Transaction: S22Transaction, Setting: S22Setting, Budget: S22Budget },
  });
  assert(
    s22RestoreRes.accountsRestored === s22BackupRes.body.accounts.length &&
      s22RestoreRes.transactionsRestored === s22BackupRes.body.transactions.length &&
      s22RestoreRes.settingsRestored === s22BackupRes.body.settings.length,
    "Round-trip restore completes with exact account, transaction, and setting counts"
  );

  const restoredAccounts = await S22Account.findAll({ raw: true, order: [["id", "ASC"]] });
  const restoredTransactions = await S22Transaction.findAll({ raw: true, order: [["id", "ASC"]] });

  let accountsMatch = restoredAccounts.length === s22BackupRes.body.accounts.length;
  if (accountsMatch && restoredAccounts.length > 0) {
    accountsMatch = restoredAccounts.every((acc, i) => {
      const orig = s22BackupRes.body.accounts[i];
      return acc.id === orig.id && acc.name === orig.name && Number(acc.initialBalance) === Number(orig.initialBalance);
    });
  }
  assert(accountsMatch, "Restored accounts preserve exact IDs, names, and balances");

  let txMatch = restoredTransactions.length === s22BackupRes.body.transactions.length;
  if (txMatch && restoredTransactions.length > 0) {
    txMatch = restoredTransactions.every((tx, i) => {
      const orig = s22BackupRes.body.transactions[i];
      return (
        tx.id === orig.id &&
        Number(tx.amount) === Number(orig.amount) &&
        Boolean(tx.balanceApplied) === Boolean(orig.balanceApplied) &&
        Boolean(tx.isCleared) === Boolean(orig.isCleared)
      );
    });
  }
  assert(txMatch, "Restored transactions preserve exact IDs, amounts, and balanceApplied/isCleared states");

  // Verify production guard refuses to restore without --production flag
  s22TestDb.isProductionDb = true;
  let s22ProdRefusedWithoutFlag = false;
  try {
    await restoreBackup(s22BackupRes.body, {
      force: true,
      production: false,
      sequelizeInstance: s22TestDb,
      models: { Account: S22Account, Transaction: S22Transaction, Setting: S22Setting, Budget: S22Budget },
    });
  } catch (err) {
    s22ProdRefusedWithoutFlag = err.message.includes("Target is the remote database; re-run with --production to confirm.");
  }
  s22TestDb.isProductionDb = false;
  assert(s22ProdRefusedWithoutFlag, "restoreBackup() strictly refuses to restore to production database without --production flag");


  // Verify CLI invocation with invalid file rejected
  const tmpBackupPath = path.join(__dirname, "temp_suite22_test.json");
  fs.writeFileSync(tmpBackupPath, JSON.stringify({ format: "corrupt", version: 1 }));
  let cliRejectedCorrupt = false;
  try {
    execSync(`node scripts/restore.js "${tmpBackupPath}"`, { stdio: "pipe" });
  } catch (err) {
    cliRejectedCorrupt = true;
  }
  if (fs.existsSync(tmpBackupPath)) fs.unlinkSync(tmpBackupPath);
  assert(cliRejectedCorrupt, "scripts/restore.js CLI rejects invalid backup formats with non-zero exit code");

  
  // 23. Server-Backed Category Budgets (Phase C)
  console.log("\n--- Suite 23: Server-Backed Category Budgets (Phase C) ---");
  const unauthBudget = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/budgets",
    method: "GET",
  });
  assert(unauthBudget.status === 401, "GET /api/budgets rejects unauthenticated requests with HTTP 401");

  const invalidLimitRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/budgets/TestCat",
    method: "PUT",
    headers: authHeaders,
  }, { monthlyLimit: -50 });
  assert(invalidLimitRes.status === 400, "PUT /api/budgets/:category rejects negative monthly limit with HTTP 400");

  const zeroLimitRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/budgets/TestCat",
    method: "PUT",
    headers: authHeaders,
  }, { monthlyLimit: 0 });
  assert(zeroLimitRes.status === 400, "PUT /api/budgets/:category rejects zero monthly limit with HTTP 400");

  const createBudgetRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/budgets/Groceries",
    method: "PUT",
    headers: authHeaders,
  }, { monthlyLimit: 400 });
  assert(
    createBudgetRes.status === 200 &&
      createBudgetRes.body.category === "Groceries" &&
      createBudgetRes.body.monthlyLimit === 400,
    "PUT /api/budgets/:category creates new budget limit with HTTP 200"
  );

  const upsertBudgetRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/budgets/Groceries",
    method: "PUT",
    headers: authHeaders,
  }, { monthlyLimit: 550, rollover: true });
  assert(
    upsertBudgetRes.status === 200 &&
      upsertBudgetRes.body.monthlyLimit === 550 &&
      upsertBudgetRes.body.rollover === true,
    "PUT /api/budgets/:category upserts existing budget with new limit and rollover: true"
  );

  const listBudgetsRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/budgets",
    method: "GET",
    headers: authHeaders,
  });
  assert(
    listBudgetsRes.status === 200 &&
      Array.isArray(listBudgetsRes.body) &&
      listBudgetsRes.body.some((b) => b.category === "Groceries" && b.monthlyLimit === 550),
    "GET /api/budgets returns list containing upserted budget with computed available"
  );

  const deleteBudgetRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/budgets/Groceries",
    method: "DELETE",
    headers: authHeaders,
  });
  assert(deleteBudgetRes.status === 204, "DELETE /api/budgets/:category removes budget with HTTP 204");

  const deleteNotFoundRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/budgets/NonExistentCategory",
    method: "DELETE",
    headers: authHeaders,
  });
  assert(deleteNotFoundRes.status === 404, "DELETE /api/budgets/:category returns HTTP 404 for non-existent category");

  // Verify C1: /api does not mistakenly mount budget router
  const notARouteRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/not-a-route",
    method: "PUT",
    headers: authHeaders,
  }, { monthlyLimit: 50 });
  assert(notARouteRes.status === 404, "PUT /api/not-a-route returns HTTP 404 (not matched by budgets router)");

  const budgetsAfterNotARoute = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/budgets",
    method: "GET",
    headers: authHeaders,
  });
  const budgetsList = Array.isArray(budgetsAfterNotARoute.body) ? budgetsAfterNotARoute.body : [];
  assert(!budgetsList.some((b) => b.category === "not-a-route"), "GET /api/budgets does not contain not-a-route");

  const longCatName = "A".repeat(101);
  const longCatRes = await request({
    hostname: "localhost",
    port: 8000,
    path: `/api/budgets/${longCatName}`,
    method: "PUT",
    headers: authHeaders,
  }, { monthlyLimit: 100 });
  assert(longCatRes.status === 400, "PUT /api/budgets/:category rejects category name > 100 chars with HTTP 400");

  // 24. Past-Dated Credit Card Toggle Tests (Phase D)
  console.log("\n--- Suite 24: Past-Dated Credit Card Toggle (Phase D) ---");

  const testCardRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/credit-cards",
    method: "POST",
    headers: authHeaders,
  }, { name: "Test Card Phase D", creditLimit: 2000, currentBalance: 500 });
  assert(testCardRes.status === 201, "Creates test card for Phase D with $500 balance");
  const testCardId = testCardRes.body.id;

  const yesterdayStr = getTorontoOffsetDate(-1);
  const fiveDaysAgoStr = getTorontoOffsetDate(-5);
  const todayIso = getTorontoToday();

  // 1. Past-dated card charge with applyToBalance: true
  const pastAppliedExp = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/expenses",
    method: "POST",
    headers: authHeaders,
  }, {
    name: "Past Charge Applied",
    amount: 50,
    due_date: yesterdayStr,
    creditCardId: testCardId,
    applyToBalance: true,
  });
  assert(pastAppliedExp.status === 201 && pastAppliedExp.body.balanceApplied === true, "Past-dated expense with applyToBalance: true has balanceApplied: true");

  let cardCheck = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/credit-cards",
    method: "GET",
    headers: authHeaders,
  });
  let cardObj = cardCheck.body.find((c) => c.id === testCardId);
  assert(parseFloat(cardObj.currentBalance) === 550, "Card balance increased to $550 with applyToBalance: true");

  // 2. Past-dated card charge with applyToBalance omitted
  const pastUnappliedExp = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/expenses",
    method: "POST",
    headers: authHeaders,
  }, {
    name: "Past Charge Already Included",
    amount: 30,
    due_date: fiveDaysAgoStr,
    creditCardId: testCardId,
  });
  assert(pastUnappliedExp.status === 201 && pastUnappliedExp.body.balanceApplied === false, "Past-dated expense without applyToBalance has balanceApplied: false");

  cardCheck = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/credit-cards",
    method: "GET",
    headers: authHeaders,
  });
  cardObj = cardCheck.body.find((c) => c.id === testCardId);
  assert(parseFloat(cardObj.currentBalance) === 550, "Card balance remains $550 for charge with applyToBalance omitted");

  // 3. Today charge without applyToBalance
  const todayExp = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/expenses",
    method: "POST",
    headers: authHeaders,
  }, {
    name: "Today Card Charge",
    amount: 20,
    due_date: todayIso,
    creditCardId: testCardId,
  });
  assert(todayExp.status === 201 && todayExp.body.balanceApplied === true, "Today expense defaults to balanceApplied: true");

  cardCheck = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/credit-cards",
    method: "GET",
    headers: authHeaders,
  });
  cardObj = cardCheck.body.find((c) => c.id === testCardId);
  assert(parseFloat(cardObj.currentBalance) === 570, "Card balance increased to $570 for today charge");

  // 4. Delete pastAppliedExp
  const delPastApplied = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/expenses/" + pastAppliedExp.body.id,
    method: "DELETE",
    headers: authHeaders,
  });
  assert(delPastApplied.status === 204, "Successfully deleted past-dated applied expense with HTTP 204");

  cardCheck = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/credit-cards",
    method: "GET",
    headers: authHeaders,
  });
  cardObj = cardCheck.body.find((c) => c.id === testCardId);
  assert(parseFloat(cardObj.currentBalance) === 520, "Deleting applied past expense decrements card balance to $520");

  // 5. Delete pastUnappliedExp
  const delPastUnapplied = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/expenses/" + pastUnappliedExp.body.id,
    method: "DELETE",
    headers: authHeaders,
  });
  assert(delPastUnapplied.status === 204, "Successfully deleted past-dated unapplied expense with HTTP 204");

  cardCheck = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/credit-cards",
    method: "GET",
    headers: authHeaders,
  });
  cardObj = cardCheck.body.find((c) => c.id === testCardId);
  assert(parseFloat(cardObj.currentBalance) === 520, "Deleting unapplied past expense leaves card balance unchanged at $520");

  // 25. Safe to Spend & Cashflow Forecast Tests (Phase E)
  console.log("\n--- Suite 25: Safe to Spend & Cashflow Forecast (Phase E) ---");

  // Setting endpoint: rejects negative buffer with HTTP 400
  const negBufferRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/settings/forecast-buffer",
    method: "PUT",
    headers: authHeaders,
  }, { buffer: -50 });
  assert(negBufferRes.status === 400, "PUT /api/settings/forecast-buffer rejects negative buffer with HTTP 400");

  // Set buffer to 200
  const setBufferRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/settings/forecast-buffer",
    method: "PUT",
    headers: authHeaders,
  }, { buffer: 200 });
  assert(setBufferRes.status === 200 && setBufferRes.body.buffer === 200, "PUT /api/settings/forecast-buffer sets buffer to 200");

  // Set primary checking balance to known 2500
  const setCheckRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/checking",
    method: "PUT",
    headers: authHeaders,
  }, { balance: 2500 });
  assert(setCheckRes.status === 200, "Initializes checking balance to $2500.00 for forecast test");

  // Determine dates using calendar arithmetic
  const now = new Date();
  const getOffsetDate = (days) => getTorontoOffsetDate(days);

  const day1Str = getOffsetDate(1);
  const day2Str = getOffsetDate(2);
  const day40Str = getOffsetDate(40);

  // 1. Create bill paid from checking on Day 1 ($300)
  const checkingBillRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/expenses",
    method: "POST",
    headers: authHeaders,
  }, {
    name: "Suite 25 Hydro Bill",
    amount: 300,
    due_date: day1Str,
    is_paid: false,
  });
  assert(checkingBillRes.status === 201, "Creates upcoming checking bill on Day 1 for $300");

  // 2. Create credit card & charge on Day 1 ($150) -> must NOT reduce checking
  const cardPhaseERes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/credit-cards",
    method: "POST",
    headers: authHeaders,
  }, {
    name: "Suite 25 Card",
    creditLimit: 2000,
    currentBalance: 0,
  });
  const phaseECardId = cardPhaseERes.body.id;

  const suite25CardChargeRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/expenses",
    method: "POST",
    headers: authHeaders,
  }, {
    name: "Suite 25 Card Charge",
    amount: 150,
    due_date: day1Str,
    creditCardId: phaseECardId,
    is_paid: false,
  });
  assert(suite25CardChargeRes.status === 201, "Creates credit card charge on Day 1 for $150");

  // 3. Create auto-pay debt due on Day 1 ($100 minimum payment, $500 balance)
  const debtPhaseERes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/debts",
    method: "POST",
    headers: authHeaders,
  }, {
    name: "Suite 25 Student Loan",
    total_amount: 500,
    monthly_payment: 100,
    next_due_date: day1Str,
    auto_pay: true,
    payment_frequency: "monthly",
  });
  const phaseEDebtId = debtPhaseERes.body.id;
  assert(debtPhaseERes.status === 201, "Creates auto-pay debt due on Day 1 with $100 min payment");

  // 4. Create paycheque on Day 2 ($1000)
  const paychequeRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/paycheques",
    method: "POST",
    headers: authHeaders,
  }, {
    name: "Suite 25 Paycheque",
    amount: 1000,
    payment_date: day2Str,
  });
  assert(paychequeRes.status === 201, "Creates paycheque on Day 2 for $1000");

  // 5. Create a recurring income transaction that repeats monthly into the 40+ day horizon
  const recurringIncomeRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/paycheques",
    method: "POST",
    headers: authHeaders,
  }, {
    name: "Suite 25 Recurring Bonus",
    amount: 500,
    payment_date: day40Str,
    recurrence: "monthly",
  });
  assert(recurringIncomeRes.status === 201, "Creates recurring income to verify projection");

  // Query 60-day forecast
  const forecastRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/forecast?days=60",
    method: "GET",
    headers: authHeaders,
  });
  assert(forecastRes.status === 200, "GET /api/forecast returns HTTP 200");
  const forecast = forecastRes.body;

  assert(forecast.startBalance === 2500, "Forecast reports startBalance of $2500");
  assert(forecast.buffer === 200, "Forecast reports buffer of $200");
  assert(forecast.nextPayday === day2Str, "Forecast identifies nextPayday on Day 2");

  // Verify Day 1: checking bill ($300) + auto-pay ($100) applied; card charge ($150) omitted
  const forecastDay1 = forecast.days.find((d) => d.date === day1Str);
  assert(forecastDay1 !== undefined, "Forecast contains Day 1 entry");
  assert(forecastDay1.balance === 2100, "Day 1 balance is exactly $2100 (2500 - 300 - 100, omitting card charge)");

  const day1ItemTitles = forecastDay1.items.map((it) => it.title);
  assert(day1ItemTitles.includes("Suite 25 Hydro Bill"), "Day 1 includes checking bill");
  assert(day1ItemTitles.some((t) => t.includes("Suite 25 Student Loan")), "Day 1 includes auto-pay debt");
  assert(!day1ItemTitles.includes("Suite 25 Card Charge"), "Day 1 strictly excludes credit card charge");

  // Verify Safe to Spend:
  // Before Day 2 (Day 0 balance is 2500, Day 1 balance is 2100) -> min is 2100.
  // safeToSpend = 2100 - buffer(200) = 1900.
  assert(forecast.safeToSpend === 1900, "safeToSpend correctly calculated as $1900.00 (minBeforePayday 2100 - buffer 200)");

  // Test Fix #4: Bill marked paid before its due date must not be deducted twice
  const day5Str = getOffsetDate(5);
  const paidEarlyBillRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/expenses",
    method: "POST",
    headers: authHeaders,
  }, {
    name: "Suite 25 Early Paid Bill",
    amount: 100,
    due_date: day5Str,
    is_paid: true,
  });
  assert(paidEarlyBillRes.status === 201, "Creates bill due on Day 5 marked paid today");

  const forecastAfterEarlyPaid = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/forecast?days=60",
    method: "GET",
    headers: authHeaders,
  });
  const day5Entry = forecastAfterEarlyPaid.body.days.find((d) => d.date === day5Str);
  const day5Titles = day5Entry ? day5Entry.items.map((it) => it.title) : [];
  assert(!day5Titles.includes("Suite 25 Early Paid Bill"), "Forecast does NOT count early-paid bill again on Day 5 due date");

  await request({ hostname: "localhost", port: 8000, path: "/api/expenses/" + paidEarlyBillRes.body.id, method: "DELETE", headers: authHeaders });

  // Clean up Suite 25 records
  await request({ hostname: "localhost", port: 8000, path: "/api/expenses/" + checkingBillRes.body.id, method: "DELETE", headers: authHeaders });
  await request({ hostname: "localhost", port: 8000, path: "/api/expenses/" + suite25CardChargeRes.body.id, method: "DELETE", headers: authHeaders });
  await request({ hostname: "localhost", port: 8000, path: "/api/credit-cards/" + phaseECardId, method: "DELETE", headers: authHeaders });
  await request({ hostname: "localhost", port: 8000, path: "/api/debts/" + phaseEDebtId, method: "DELETE", headers: authHeaders });
  await request({ hostname: "localhost", port: 8000, path: "/api/paycheques/" + paychequeRes.body.id, method: "DELETE", headers: authHeaders });
  await request({ hostname: "localhost", port: 8000, path: "/api/paycheques/" + recurringIncomeRes.body.id, method: "DELETE", headers: authHeaders });

  // --- Suite 25.1: Estimated Paycheques & Settings (Review 17 Part 2) ---
  console.log("\n--- Suite 25.1: Estimated Paycheques & Settings (Review 17 Part 2) ---");

  // 1. Setting GET /api/settings/forecast-estimate-income returns true by default
  const getEstSettingRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/settings/forecast-estimate-income",
    method: "GET",
    headers: authHeaders,
  });
  assert(getEstSettingRes.status === 200 && getEstSettingRes.body.enabled === true, "GET /api/settings/forecast-estimate-income returns true by default");

  // 2. Setting PUT /api/settings/forecast-estimate-income rejects invalid body
  const badEstSettingRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/settings/forecast-estimate-income",
    method: "PUT",
    headers: authHeaders,
  }, { enabled: "invalid" });
  assert(badEstSettingRes.status === 400, "PUT /api/settings/forecast-estimate-income rejects invalid body with HTTP 400");

  // 3. Test 1: Three paid one-off bi-weekly paycheques (-28, -14, today) -> estimated items at +14, +28, +42, +56
  //    The pay series is found by name, so all three share one; only paid rows dated today or earlier count.
  const p1Res = await request({ hostname: "localhost", port: 8000, path: "/api/paycheques", method: "POST", headers: authHeaders }, {
    name: "Paycheque",
    amount: 2100,
    payment_date: getOffsetDate(-28),
  });
  const p2Res = await request({ hostname: "localhost", port: 8000, path: "/api/paycheques", method: "POST", headers: authHeaders }, {
    name: "Paycheque",
    amount: 2100,
    payment_date: getOffsetDate(-14),
  });
  const p3Res = await request({ hostname: "localhost", port: 8000, path: "/api/paycheques", method: "POST", headers: authHeaders }, {
    name: "Paycheque",
    amount: 2100,
    payment_date: getOffsetDate(0),
  });
  assert(p1Res.status === 201 && p2Res.status === 201 && p3Res.status === 201, "Creates 3 one-off paycheques at -28, -14, and today");

  const forecastEst1Res = await request({ hostname: "localhost", port: 8000, path: "/api/forecast?days=60", method: "GET", headers: authHeaders });
  const f1 = forecastEst1Res.body;
  assert(f1.estimatedIncome !== null, "Forecast returns estimatedIncome object");
  assert(f1.estimatedIncome?.cadence === "bi-weekly", "estimatedIncome cadence is 'bi-weekly'");
  assert(f1.estimatedIncome?.amount === 2100, "estimatedIncome amount is $2100");
  assert(f1.estimatedIncome?.basedOn === 3, "estimatedIncome basedOn is 3");

  const expDates = [getOffsetDate(14), getOffsetDate(28), getOffsetDate(42), getOffsetDate(56)];
  assert(
    expDates.every((d) => f1.estimatedIncome?.dates?.includes(d)),
    "estimatedIncome dates include +14, +28, +42, and +56 days"
  );

  const day16 = f1.days.find((d) => d.date === getOffsetDate(14));
  assert(
    day16 && day16.items.some((it) => it.title === "Estimated paycheque" && it.estimated === true && it.amount === 2100),
    "Day +14 contains Estimated paycheque item with estimated: true"
  );

  // 4. Test 2: A recurring bi-weekly series -> estimatedIncome === null, no estimated items
  const recurringSeriesRes = await request({ hostname: "localhost", port: 8000, path: "/api/paycheques", method: "POST", headers: authHeaders }, {
    name: "Recurring Paycheque Series",
    amount: 2100,
    payment_date: getOffsetDate(2),
    recurrence: "bi-weekly",
  });
  const forecastRecRes = await request({ hostname: "localhost", port: 8000, path: "/api/forecast?days=60", method: "GET", headers: authHeaders });
  assert(forecastRecRes.body.estimatedIncome === null, "Recurring bi-weekly series results in estimatedIncome === null");
  const hasAnyEstimated = forecastRecRes.body.days.some((d) => d.items.some((it) => it.estimated === true));
  assert(!hasAnyEstimated, "No days contain estimated items when recurring series exists");
  await request({ hostname: "localhost", port: 8000, path: "/api/paycheques/" + recurringSeriesRes.body.id, method: "DELETE", headers: authHeaders });

  // 5. Test 3: A real one-off paycheque 2 days after a projected date -> that date is skipped (±3-day rule)
  const realP18Res = await request({ hostname: "localhost", port: 8000, path: "/api/paycheques", method: "POST", headers: authHeaders }, {
    name: "Real Paycheque +16",
    amount: 2100,
    payment_date: getOffsetDate(16),
  });
  const forecastSkipRes = await request({ hostname: "localhost", port: 8000, path: "/api/forecast?days=60", method: "GET", headers: authHeaders });
  assert(!forecastSkipRes.body.estimatedIncome?.dates?.includes(getOffsetDate(14)), "+14 is skipped when real paycheque exists at +16");
  await request({ hostname: "localhost", port: 8000, path: "/api/paycheques/" + realP18Res.body.id, method: "DELETE", headers: authHeaders });

  // 6. Test 4: forecast_estimate_income = "false" -> estimatedIncome === null
  const disableSettingRes = await request({ hostname: "localhost", port: 8000, path: "/api/settings/forecast-estimate-income", method: "PUT", headers: authHeaders }, { enabled: false });
  assert(disableSettingRes.status === 200 && disableSettingRes.body.enabled === false, "PUT /api/settings/forecast-estimate-income sets enabled to false");
  const forecastDisabledRes = await request({ hostname: "localhost", port: 8000, path: "/api/forecast?days=60", method: "GET", headers: authHeaders });
  assert(forecastDisabledRes.body.estimatedIncome === null, "When forecast_estimate_income is false, estimatedIncome is null");
  // Re-enable setting
  await request({ hostname: "localhost", port: 8000, path: "/api/settings/forecast-estimate-income", method: "PUT", headers: authHeaders }, { enabled: true });

  // Clean up the 3 one-off paycheques
  await request({ hostname: "localhost", port: 8000, path: "/api/paycheques/" + p1Res.body.id, method: "DELETE", headers: authHeaders });
  await request({ hostname: "localhost", port: 8000, path: "/api/paycheques/" + p2Res.body.id, method: "DELETE", headers: authHeaders });
  await request({ hostname: "localhost", port: 8000, path: "/api/paycheques/" + p3Res.body.id, method: "DELETE", headers: authHeaders });

  // 7. Test 5: Irregular incomes (gaps of 5, 20 and 40 days) -> no estimates
  const irr1 = await request({ hostname: "localhost", port: 8000, path: "/api/paycheques", method: "POST", headers: authHeaders }, {
    name: "Irr",
    amount: 1500,
    payment_date: getOffsetDate(-65),
  });
  const irr2 = await request({ hostname: "localhost", port: 8000, path: "/api/paycheques", method: "POST", headers: authHeaders }, {
    name: "Irr",
    amount: 1500,
    payment_date: getOffsetDate(-25),
  });
  const irr3 = await request({ hostname: "localhost", port: 8000, path: "/api/paycheques", method: "POST", headers: authHeaders }, {
    name: "Irr",
    amount: 1500,
    payment_date: getOffsetDate(-5),
  });
  const irr4 = await request({ hostname: "localhost", port: 8000, path: "/api/paycheques", method: "POST", headers: authHeaders }, {
    name: "Irr",
    amount: 1500,
    payment_date: getOffsetDate(0),
  });
  const forecastIrrRes = await request({ hostname: "localhost", port: 8000, path: "/api/forecast?days=60", method: "GET", headers: authHeaders });
  assert(forecastIrrRes.body.estimatedIncome === null, "Irregular income gaps result in estimatedIncome === null");
  await request({ hostname: "localhost", port: 8000, path: "/api/paycheques/" + irr1.body.id, method: "DELETE", headers: authHeaders });
  await request({ hostname: "localhost", port: 8000, path: "/api/paycheques/" + irr2.body.id, method: "DELETE", headers: authHeaders });
  await request({ hostname: "localhost", port: 8000, path: "/api/paycheques/" + irr3.body.id, method: "DELETE", headers: authHeaders });
  await request({ hostname: "localhost", port: 8000, path: "/api/paycheques/" + irr4.body.id, method: "DELETE", headers: authHeaders });

  // 8. Test 6: Bills only, no income history -> unchanged from today (estimatedIncome === null)
  const forecastNoIncRes = await request({ hostname: "localhost", port: 8000, path: "/api/forecast?days=60", method: "GET", headers: authHeaders });
  assert(forecastNoIncRes.body.estimatedIncome === null, "Bills only with no income history leaves estimatedIncome === null");

  // 26. Morning Push Notifications & Daily Digest Tests (Phase F)
  console.log("\n--- Suite 26: Morning Push Notifications & Daily Digest (Phase F) ---");

  // 1. Rejects unauthorized request with HTTP 401
  const unauthDigestRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/alerts/morning",
    method: "GET",
    headers: { Authorization: "Bearer invalid_secret_token" },
  });
  assert(unauthDigestRes.status === 401, "GET /api/alerts/morning rejects unauthenticated request with HTTP 401");

  const cronHeaders = authHeaders;

  // 2. Returns 204 when clean / nothing to report
  // Ensure buffer is low and checking balance is high so no low balance alert triggers
  await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/settings/forecast-buffer",
    method: "PUT",
    headers: authHeaders,
  }, { buffer: 0 });

  await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/checking",
    method: "PUT",
    headers: authHeaders,
  }, { balance: 5000 });

  // Clean any existing sweep setting, notify setting, or leftover bills for isolation
  await Setting.destroy({ where: { key: ["last_sweep_summary", "NOTIFY_DETAIL"] } });
  await Transaction.destroy({ where: { title: ["Day 4 Far Bill", "Day 3 Near Bill"] } });

  const emptyDigestRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/alerts/morning",
    method: "GET",
    headers: cronHeaders,
  });
  assert(digestHasNothingElse(emptyDigestRes), "GET /api/alerts/morning returns HTTP 204 when there is nothing to report (on the 1st, only last month's close)");

  // 3. Verify 3-day boundary: Bill on Day 4 is excluded (returns 204), Bill on Day 3 is included (returns 200)
  const d3Str = getTorontoOffsetDate(3);
  const d4Str = getTorontoOffsetDate(4);

  const billDay4Res = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/expenses",
    method: "POST",
    headers: authHeaders,
  }, {
    name: "Day 4 Far Bill",
    amount: 120,
    due_date: d4Str,
    is_paid: false,
  });

  const digestWithDay4Res = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/alerts/morning",
    method: "GET",
    headers: cronHeaders,
  });
  assert(digestHasNothingElse(digestWithDay4Res), "Digest strictly ignores bills due on Day 4 (returns HTTP 204; on the 1st, only last month's close)");

  const billDay3Res = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/expenses",
    method: "POST",
    headers: authHeaders,
  }, {
    name: "Day 3 Near Bill",
    amount: 75,
    due_date: d3Str,
    is_paid: false,
  });

  const digestWithDay3Res = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/alerts/morning",
    method: "GET",
    headers: cronHeaders,
  });
  assert(digestWithDay3Res.status === 200, "Digest includes bills due within 3 days (returns HTTP 200)");
  assert(digestWithDay3Res.body.message.includes("Day 3 Near Bill"), "Digest message includes near bill title");
  assert(digestWithDay3Res.body.message.includes("$75.00"), "Digest message includes formatted bill amount");
  assert(!digestWithDay3Res.body.message.includes("Day 4 Far Bill"), "Digest message strictly excludes Day 4 bill");

  // 4. Low-balance alert triggers priority: "high"
  await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/settings/forecast-buffer",
    method: "PUT",
    headers: authHeaders,
  }, { buffer: 200 });

  await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/checking",
    method: "PUT",
    headers: authHeaders,
  }, { balance: 50 });
  // A dip only alerts when the forecast has income (otherwise the digest says no income is logged)
  await Setting.upsert({ key: "expected_pay", value: JSON.stringify({ nextDate: getOffsetDate(20), cadence: "bi-weekly", amount: 1000 }) });

  const lowBalDigestRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/alerts/morning",
    method: "GET",
    headers: cronHeaders,
  });
  assert(lowBalDigestRes.status === 200 && lowBalDigestRes.body.priority === "high", "Low-balance alert escalates digest to priority: high");
  assert(lowBalDigestRes.body.message.includes("Low Balance Alert"), "Digest contains explicit Low Balance Alert text");
  await Setting.destroy({ where: { key: "expected_pay" } });

  // 5. Privacy setting NOTIFY_DETAIL: "counts" suppresses dollar amounts
  await Setting.upsert({ key: "NOTIFY_DETAIL", value: "counts" });
  const countsDigestRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/alerts/morning",
    method: "GET",
    headers: cronHeaders,
  });
  assert(countsDigestRes.status === 200, "Digest with NOTIFY_DETAIL=counts returns HTTP 200");
  assert(countsDigestRes.body.message.includes("1 bill(s) due"), "Counts mode states bill count");
  assert(!countsDigestRes.body.message.includes("$75.00"), "Counts mode suppresses dollar amounts");

  // Cleanup Suite 26
  await Setting.destroy({ where: { key: "NOTIFY_DETAIL" } });
  await request({ hostname: "localhost", port: 8000, path: "/api/expenses/" + billDay4Res.body.id, method: "DELETE", headers: authHeaders });
  await request({ hostname: "localhost", port: 8000, path: "/api/expenses/" + billDay3Res.body.id, method: "DELETE", headers: authHeaders });




  // 27. Net Worth History & Daily Snapshots (Phase G)
  console.log("\n--- Suite 27: Net Worth History & Daily Snapshots ---");

  // Cleanup any leftover snapshots from previous runs
  await NetWorthSnapshot.destroy({ where: {} });

  // 1. Initial GET /api/net-worth-history rejects without auth
  const unauthHistoryRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/net-worth-history",
    method: "GET",
  });
  assert(unauthHistoryRes.status === 401, "GET /api/net-worth-history returns 401 unauthenticated");

  // 2. Initial history is empty
  const initialHistoryRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/net-worth-history",
    method: "GET",
    headers: authHeaders,
  });
  assert(
    initialHistoryRes.status === 200 &&
      Array.isArray(initialHistoryRes.body.snapshots) &&
      initialHistoryRes.body.snapshots.length === 0,
    "GET /api/net-worth-history returns empty snapshots list initially"
  );
  assert(
    initialHistoryRes.body.change30Days === null,
    "change30Days is null when no historical snapshot exists"
  );

  // 3. Trigger Daily Sweep - captures today's snapshot
  const sweepRes1 = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/daily-check",
    method: "GET",
    headers: authHeaders,
  });
  assert(sweepRes1.status === 200, "Daily sweep execution succeeds");

  const snapshotCount1 = await NetWorthSnapshot.count();
  assert(snapshotCount1 === 1, "Daily sweep created exactly one NetWorthSnapshot for today");

  const todaySnapshot = await NetWorthSnapshot.findOne();
  assert(
    todaySnapshot !== null && typeof todaySnapshot.netWorth !== "undefined",
    "NetWorthSnapshot records today's date and computed netWorth"
  );

  // 4. Second Daily Sweep on same day is idempotent (updates, does not duplicate)
  const sweepRes2 = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/daily-check",
    method: "GET",
    headers: authHeaders,
  });
  assert(sweepRes2.status === 200, "Second daily sweep succeeds");
  const snapshotCount2 = await NetWorthSnapshot.count();
  assert(snapshotCount2 === 1, "Second daily sweep on same day updates snapshot idempotently without duplicating");

  // 5. Seed a baseline snapshot 30 days prior and verify change30Days calculation
  const todayDateStr = todaySnapshot.date;
  const { subDays, parseISO, format: fmtDate } = require("date-fns");
  const priorDate30 = fmtDate(subDays(parseISO(todayDateStr), 30), "yyyy-MM-dd");

  const baselineNW = Math.round((parseFloat(todaySnapshot.netWorth) - 500) * 100) / 100;
  await NetWorthSnapshot.create({
    date: priorDate30,
    checking: 1000,
    savings: 2000,
    debt: 500,
    cards: 100,
    netWorth: baselineNW,
  });

  const historyWithBaselineRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/net-worth-history",
    method: "GET",
    headers: authHeaders,
  });
  assert(historyWithBaselineRes.status === 200, "GET /api/net-worth-history returns 200 with baseline data");
  assert(
    historyWithBaselineRes.body.snapshots.length === 2,
    "Returns both snapshots in chronological order"
  );
  assert(
    historyWithBaselineRes.body.change30Days !== null &&
      Math.abs(historyWithBaselineRes.body.change30Days.absolute - 500) < 0.01,
    "Calculates change30Days.absolute accurately (+500 difference)"
  );
  assert(
    historyWithBaselineRes.body.change30Days.priorDate === priorDate30,
    "change30Days references the correct priorDate"
  );

  // 6. Backup includes netWorthSnapshots
  const backupRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/cron/backup",
    method: "GET",
    headers: cronHeaders,
  });
  assert(backupRes.status === 200, "Backup endpoint returns HTTP 200");
  assert(
    Array.isArray(backupRes.body.netWorthSnapshots) && backupRes.body.netWorthSnapshots.length === 2,
    "Backup payload includes netWorthSnapshots array with 2 records"
  );

  // Cleanup Suite 27
  await NetWorthSnapshot.destroy({ where: {} });



  // 28. Savings Goal Pacing & 90-Day Contribution Window (Phase I)
  console.log("\n--- Suite 28: Savings Goal Pacing & 90-Day Contributions ---");

  // 1. Create a test savings goal
  const pacingGoalRes = await request(
    {
      hostname: "localhost",
      port: 8000,
      path: "/api/savings-goals",
      method: "POST",
      headers: authHeaders,
    },
    {
      name: "Emergency Pacing Fund",
      target_amount: 5000,
      current_amount: 1000,
      target_date: getTorontoOffsetDate(320),
    }
  );
  assert(pacingGoalRes.status === 201 && pacingGoalRes.body.id, "Creates test savings goal with target date");
  const pacingGoalId = pacingGoalRes.body.id;

  // 2. Initial GET /api/savings-goals reports contributedLast90Days === 0
  const initialGoalsRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/savings-goals",
    method: "GET",
    headers: authHeaders,
  });
  const foundGoal1 = (initialGoalsRes.body || []).find((g) => g.id === pacingGoalId);
  assert(foundGoal1 && foundGoal1.contributedLast90Days === 0, "Initial savings goal reports contributedLast90Days === 0");

  // 3. Create transactions:
  // a) Cleared contribution 10 days ago ($150) -> should be counted
  const { subDays: sDays, format: fmtD } = require("date-fns");
  const date10DaysAgo = fmtD(sDays(new Date(), 10), "yyyy-MM-dd");
  const date120DaysAgo = fmtD(sDays(new Date(), 120), "yyyy-MM-dd");

  const txRecentCleared = await Transaction.create({
    title: "Recent Cleared Savings Transfer",
    amount: 150,
    type: "TRANSFER",
    toAccountId: pacingGoalId,
    date: date10DaysAgo,
    isCleared: true,
    balanceApplied: true,
  });

  // b) Uncleared contribution 10 days ago ($50) -> should NOT be counted
  const txRecentUncleared = await Transaction.create({
    title: "Pending Savings Transfer",
    amount: 50,
    type: "TRANSFER",
    toAccountId: pacingGoalId,
    date: date10DaysAgo,
    isCleared: false,
    balanceApplied: false,
  });

  // c) Cleared contribution 120 days ago ($200) -> should NOT be counted (outside 90-day window)
  const txOldCleared = await Transaction.create({
    title: "Old Cleared Savings Transfer",
    amount: 200,
    type: "TRANSFER",
    toAccountId: pacingGoalId,
    date: date120DaysAgo,
    isCleared: true,
    balanceApplied: true,
  });

  // 4. GET /api/savings-goals reflects exactly $150.00
  const updatedGoalsRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/savings-goals",
    method: "GET",
    headers: authHeaders,
  });
  const foundGoal2 = (updatedGoalsRes.body || []).find((g) => g.id === pacingGoalId);
  assert(foundGoal2 && foundGoal2.contributedLast90Days === 150, "contributedLast90Days includes cleared 90-day transactions and excludes uncleared and old ones ($150.00)");

  // 5. GET /api/dashboard savingsSummary includes matching contributedLast90Days
  const dashboardRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/dashboard",
    method: "GET",
    headers: authHeaders,
  });
  const dashSavingsGoal = (dashboardRes.body?.savingsSummary || []).find((g) => g.id === pacingGoalId);
  assert(dashSavingsGoal && dashSavingsGoal.contributedLast90Days === 150, "Dashboard savingsSummary includes accurate contributedLast90Days");

  // Cleanup Suite 28
  await txRecentCleared.destroy();
  await txRecentUncleared.destroy();
  await txOldCleared.destroy();
  await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/savings-goals/" + pacingGoalId,
    method: "DELETE",
    headers: authHeaders,
  });



  // 29. Registered Accounts Tracking: TFSA, RRSP, FHSA (Phase J)
  console.log("\n--- Suite 29: Registered Accounts (TFSA / RRSP / FHSA) ---");

  // 1. Create a registered TFSA goal
  const tfsaRes = await request(
    {
      hostname: "localhost",
      port: 8000,
      path: "/api/savings-goals",
      method: "POST",
      headers: authHeaders,
    },
    {
      name: "Wealthsimple TFSA",
      target_amount: 50000,
      current_amount: 10000,
      registeredType: "TFSA",
      contributionRoom: 7000,
      roomYear: 2026, // pins the contribution year, so the 2026 rows below count the same on any run date
    }
  );
  assert(tfsaRes.status === 201 && tfsaRes.body.id, "Creates registered TFSA savings goal with room 7000");
  const tfsaId = tfsaRes.body.id;

  // 2. Initial state
  const initialTfsaRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/savings-goals",
    method: "GET",
    headers: authHeaders,
  });
  const tfsaRecord1 = (initialTfsaRes.body || []).find((g) => g.id === tfsaId);
  assert(tfsaRecord1 && tfsaRecord1.registeredType === "TFSA", "Recognizes goal registeredType as TFSA");
  assert(tfsaRecord1.contributionRoom === 7000, "Reports contribution room $7,000");
  assert(tfsaRecord1.contributedThisYear === 0, "Initial contributedThisYear is 0");
  assert(tfsaRecord1.roomLeft === 7000, "Initial roomLeft is 7000");
  assert(tfsaRecord1.isOverContributed === false, "isOverContributed is false");

  // 3. Add $2,000 contribution and $500 withdrawal in 2026
  const tfsaDeposit = await Transaction.create({
    title: "TFSA 2026 Contribution",
    amount: 2000,
    type: "TRANSFER",
    toAccountId: tfsaId,
    date: "2026-03-15",
    isCleared: true,
    balanceApplied: true,
  });

  const tfsaWithdrawal = await Transaction.create({
    title: "TFSA 2026 Withdrawal",
    amount: 500,
    type: "TRANSFER",
    fromAccountId: tfsaId,
    date: "2026-06-20",
    isCleared: true,
    balanceApplied: true,
  });

  const activeTfsaRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/savings-goals",
    method: "GET",
    headers: authHeaders,
  });
  const tfsaRecord2 = (activeTfsaRes.body || []).find((g) => g.id === tfsaId);
  assert(tfsaRecord2.contributedThisYear === 2000, "Accurately calculates contributedThisYear ($2,000)");
  assert(tfsaRecord2.withdrawnThisYear === 500, "Accurately calculates withdrawnThisYear ($500)");
  assert(tfsaRecord2.roomLeft === 5000, "Accurately calculates roomLeft (7000 - 2000 = 5000)");
  assert(tfsaRecord2.roomReturnsNextYear === 500, "Calculates roomReturnsNextYear for TFSA (+$500 on Jan 1)");

  // 4. Test Over-Contribution: Add $6,000 contribution (total 8000 on 7000 limit)
  const tfsaOverDeposit = await Transaction.create({
    title: "TFSA Second Contribution",
    amount: 6000,
    type: "TRANSFER",
    toAccountId: tfsaId,
    date: "2026-08-10",
    isCleared: true,
    balanceApplied: true,
  });

  const overTfsaRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/savings-goals",
    method: "GET",
    headers: authHeaders,
  });
  const tfsaRecord3 = (overTfsaRes.body || []).find((g) => g.id === tfsaId);
  assert(tfsaRecord3.contributedThisYear === 8000, "contributedThisYear reaches $8,000");
  assert(tfsaRecord3.roomLeft === -1000, "roomLeft is -$1,000");
  assert(tfsaRecord3.isOverContributed === true, "Flags isOverContributed: true when over limit");

  // Cleanup Suite 29
  await tfsaDeposit.destroy();
  await tfsaWithdrawal.destroy();
  await tfsaOverDeposit.destroy();
  await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/savings-goals/" + tfsaId,
    method: "DELETE",
    headers: authHeaders,
  });



  // 30. Subscriptions & Recurring Series Intelligence (Phase K)
  console.log("\n--- Suite 30: Subscriptions & Recurring Series Intelligence (Phase K) ---");

  // 1. Unauthenticated request rejected
  const unauthSub = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/subscriptions",
    method: "GET",
  });
  assert(unauthSub.status === 401, "GET /api/subscriptions rejects unauthenticated request with HTTP 401");

  // 2. Create test card for subscriptions
  const subCardRes = await request(
    {
      hostname: "localhost",
      port: 8000,
      path: "/api/credit-cards",
      method: "POST",
      headers: authHeaders,
    },
    {
      name: "Streaming Card",
      creditLimit: 5000,
      currentBalance: 0,
    }
  );
  const subCardId = subCardRes.body.id;

  const netflixGroupId = crypto.randomUUID();
  const gymGroupId = crypto.randomUUID();
  const primeGroupId = crypto.randomUUID();
  const cancelledGroupId = crypto.randomUUID();

  // Fixed past dates on purpose: subscriptions read each series' rows and amounts, which stay valid as time passes
  // Netflix occurrences (price hike from 16.49 to 18.99)
  const netflix1 = await Transaction.create({
    title: "Netflix Standard",
    amount: 16.49,
    date: "2026-01-15",
    type: "EXPENSE",
    category: "Entertainment",
    recurrence: "monthly",
    isCleared: true,
    recurringGroupId: netflixGroupId,
    fromAccountId: subCardId,
  });

  const netflix2 = await Transaction.create({
    title: "Netflix Standard",
    amount: 18.99,
    date: "2026-02-15",
    type: "EXPENSE",
    category: "Entertainment",
    recurrence: "monthly",
    isCleared: true,
    recurringGroupId: netflixGroupId,
    fromAccountId: subCardId,
  });

  const netflix3 = await Transaction.create({
    title: "Netflix Standard",
    amount: 18.99,
    date: "2026-03-15",
    type: "EXPENSE",
    category: "Entertainment",
    recurrence: "monthly",
    isCleared: false,
    recurringGroupId: netflixGroupId,
    fromAccountId: subCardId,
  });

  // Gym membership (Bi-weekly $25)
  const gym1 = await Transaction.create({
    title: "GoodLife Fitness",
    amount: 25.0,
    date: "2026-02-01",
    type: "EXPENSE",
    category: "Health & Fitness",
    recurrence: "bi-weekly",
    isCleared: true,
    recurringGroupId: gymGroupId,
  });

  // Amazon Prime (Yearly $120)
  const prime1 = await Transaction.create({
    title: "Amazon Prime",
    amount: 120.0,
    date: "2026-01-01",
    type: "EXPENSE",
    category: "Subscriptions",
    recurrence: "yearly",
    isCleared: true,
    recurringGroupId: primeGroupId,
  });

  // Cancelled subscription (recurrence set to 'none' on latest occurrence)
  const cancelled1 = await Transaction.create({
    title: "Old Magazine Sub",
    amount: 10.0,
    date: "2025-11-01",
    type: "EXPENSE",
    category: "Entertainment",
    recurrence: "none",
    isCleared: true,
    recurringGroupId: cancelledGroupId,
  });

  // 3. Query GET /api/subscriptions
  const subRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/subscriptions",
    method: "GET",
    headers: authHeaders,
  });

  assert(subRes.status === 200, "GET /api/subscriptions returns HTTP 200");
  assert(subRes.body.count === 3, "Returns exactly 3 active subscriptions (excludes cancelled)");

  const subs = subRes.body.subscriptions || [];
  const netflixSub = subs.find((s) => s.recurringGroupId === netflixGroupId);
  const gymSub = subs.find((s) => s.recurringGroupId === gymGroupId);
  const primeSub = subs.find((s) => s.recurringGroupId === primeGroupId);

  assert(Boolean(netflixSub), "Includes Netflix subscription");
  assert(Boolean(gymSub), "Includes Gym subscription");
  assert(Boolean(primeSub), "Includes Prime subscription");

  // Verify monthly and annual cost normalization
  assert(netflixSub && netflixSub.monthlyCost === 18.99, "Netflix monthly cost is $18.99");
  assert(netflixSub && netflixSub.annualCost === 227.88, "Netflix annual cost is $227.88");
  assert(gymSub && Math.abs(gymSub.monthlyCost - 54.17) < 0.05, "Gym bi-weekly $25 normalizes to ~$54.17/mo");
  assert(gymSub && gymSub.annualCost === 650.0, "Gym annual cost is $650.00");
  assert(primeSub && primeSub.monthlyCost === 10.0, "Prime yearly $120 normalizes to $10.00/mo");
  assert(primeSub && primeSub.annualCost === 120.0, "Prime annual cost is $120.00");

  // Verify price change detection on Netflix
  assert(netflixSub && Boolean(netflixSub.priceChange), "Detects price change on Netflix");
  assert(netflixSub && netflixSub.priceChange.from === 16.49, "Price change from is $16.49");
  assert(netflixSub && netflixSub.priceChange.to === 18.99, "Price change to is $18.99");
  assert(netflixSub && netflixSub.priceChange.difference === 2.5, "Price change difference is +$2.50");
  assert(netflixSub && netflixSub.priceChange.percent === 15.2, "Price change percent is +15.2%");

  // Verify paying account association
  assert(netflixSub && netflixSub.payingAccount === "Streaming Card", "Netflix correctly identifies paying card");
  assert(netflixSub && netflixSub.isCreditCard === true, "Identifies paying account as credit card");
  assert(gymSub && gymSub.payingAccount === "Primary Checking", "Gym defaults to Primary Checking");

  // Verify sorting: highest monthly cost first
  assert(subs[0].monthlyCost >= subs[1].monthlyCost && subs[1].monthlyCost >= subs[2].monthlyCost, "Subscriptions sorted by monthlyCost descending");

  // Verify totals
  const expectedTotalMonthly = Math.round((netflixSub.monthlyCost + gymSub.monthlyCost + primeSub.monthlyCost) * 100) / 100;
  assert(subRes.body.totalMonthly === expectedTotalMonthly, "totalMonthly accurately reflects sum of active subscriptions");
  const expectedTotalAnnual = Math.round((netflixSub.annualCost + gymSub.annualCost + primeSub.annualCost) * 100) / 100;
  assert(subRes.body.totalAnnual === expectedTotalAnnual, "totalAnnual accurately reflects sum of active subscriptions");

  // Test Fix #5: Unknown /api/* paths return 404 without authorization token
  const unauthUnknownRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/does-not-exist-xyz",
    method: "GET",
  });
  assert(unauthUnknownRes.status === 404, "GET /api/does-not-exist-xyz without token returns HTTP 404 (not 401)");

  // Test Fix #2: Dedicated POST /api/subscriptions/:recurringGroupId/cancel
  const cancelTestGroupId = crypto.randomUUID();
  // A fixed past (paid) row: cancel keeps history, and a past date stays past
  const subCancelPast = await Transaction.create({
    title: "Spotify Family",
    amount: 18.99,
    date: "2026-01-10",
    type: "EXPENSE",
    category: "Entertainment",
    recurrence: "monthly",
    isCleared: true,
    recurringGroupId: cancelTestGroupId,
    fromAccountId: subCardId,
  });
  const subCancelFutureUnpaid = await Transaction.create({
    title: "Spotify Family",
    amount: 18.99,
    date: getTorontoOffsetDate(30), // always in the future, so cancel removes it
    type: "EXPENSE",
    category: "Entertainment",
    recurrence: "monthly",
    isCleared: false,
    recurringGroupId: cancelTestGroupId,
    fromAccountId: subCardId,
  });

  // Verify cancel endpoint
  const cancelRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/subscriptions/" + cancelTestGroupId + "/cancel",
    method: "POST",
    headers: authHeaders,
  });
  assert(cancelRes.status === 200 && cancelRes.body.success === true, "POST /api/subscriptions/:id/cancel returns HTTP 200 with success: true");
  assert(cancelRes.body.deletedRows >= 1, "Cancelling subscription deletes future unpaid occurrences");

  // Verify future unpaid was destroyed
  const checkFuture = await Transaction.findByPk(subCancelFutureUnpaid.id);
  assert(checkFuture === null, "Future unpaid occurrence successfully deleted from DB");

  // Verify historical occurrence kept recurringGroupId but recurrence is 'none'
  const checkPast = await Transaction.findByPk(subCancelPast.id);
  assert(checkPast.recurrence === "none", "Past occurrence recurrence updated to 'none'");
  assert(checkPast.recurringGroupId === cancelTestGroupId, "Past occurrence keeps its recurringGroupId intact");

  // Verify createRecurringExpenses generates no duplicate rows
  await createRecurringExpenses();
  const afterSweepOccurrences = await Transaction.findAll({
    where: { recurringGroupId: cancelTestGroupId },
  });
  assert(afterSweepOccurrences.length === 1, "Sweep does not resurrect cancelled subscription or create duplicate charges");

  // Cleanup cancel test records
  await subCancelPast.destroy();

  // Cleanup Suite 30
  await Transaction.destroy({
    where: {
      recurringGroupId: {
        [Op.in]: [netflixGroupId, gymGroupId, primeGroupId, cancelledGroupId, cancelTestGroupId],
      },
    },
  });
  await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/credit-cards/" + subCardId,
    method: "DELETE",
    headers: authHeaders,
  });


  // 31. Idempotent Offline Retries & clientRef Deduplication (Phase L)
  console.log("\n--- Suite 31: Idempotent Offline Retries & clientRef Deduplication (Phase L) ---");

  const testClientRef1 = crypto.randomUUID();
  const testClientRef2 = crypto.randomUUID();

  // 1. First expense submission with clientRef
  // Fixed past dates: these check clientRef idempotency, which doesn't depend on the date
  const expRes1 = await request(
    {
      hostname: "localhost",
      port: 8000,
      path: "/api/expenses",
      method: "POST",
      headers: authHeaders,
    },
    {
      name: "Lunch at Cafe",
      amount: 14.50,
      due_date: "2026-04-15",
      category: "Food & Drink",
      clientRef: testClientRef1,
    }
  );
  assert(expRes1.status === 201 && expRes1.body.id, "Creates first transaction with clientRef with HTTP 201");
  const expId1 = expRes1.body.id;

  // 2. Retry identical submission with the same clientRef
  const retryExpRes = await request(
    {
      hostname: "localhost",
      port: 8000,
      path: "/api/expenses",
      method: "POST",
      headers: authHeaders,
    },
    {
      name: "Lunch at Cafe",
      amount: 14.50,
      due_date: "2026-04-15",
      category: "Food & Drink",
      clientRef: testClientRef1,
    }
  );
  assert(retryExpRes.status === 200, "Retrying identical submission returns HTTP 200 (idempotent)");
  assert(retryExpRes.body.id === expId1, "Returns the existing transaction ID without duplicating");
  assert(retryExpRes.body.isDuplicate === true, "Flags response with isDuplicate: true");

  // Verify only 1 row exists in database for this clientRef
  const matchCount = await Transaction.count({
    where: { clientRef: testClientRef1 },
  });
  assert(matchCount === 1, "Database strictly contains exactly 1 record for unique clientRef");

  // The Ledger list (GET /expenses/all) carries each row's clientRef, so an app whose save timed out
  // but arrived can see it is already saved and drop its queued copy
  const s31Ledger = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/expenses/all?from=2026-04-01&to=2026-04-30",
    method: "GET",
    headers: authHeaders,
  });
  const ledgerRow = (s31Ledger.body.rows || []).find((r) => r.id === expId1);
  assert(ledgerRow && ledgerRow.clientRef === testClientRef1, "GET /expenses/all returns the row's clientRef");

  // 3. First paycheque submission with clientRef
  const payRes1 = await request(
    {
      hostname: "localhost",
      port: 8000,
      path: "/api/paycheques",
      method: "POST",
      headers: authHeaders,
    },
    {
      name: "Freelance Design",
      amount: 750.00,
      payment_date: "2026-04-15",
      clientRef: testClientRef2,
    }
  );
  assert(payRes1.status === 201 && payRes1.body.id, "Creates paycheque with clientRef with HTTP 201");
  const payId1 = payRes1.body.id;

  // 4. Retry paycheque with same clientRef
  const retryPayRes = await request(
    {
      hostname: "localhost",
      port: 8000,
      path: "/api/paycheques",
      method: "POST",
      headers: authHeaders,
    },
    {
      name: "Freelance Design",
      amount: 750.00,
      payment_date: "2026-04-15",
      clientRef: testClientRef2,
    }
  );
  assert(retryPayRes.status === 200, "Retrying paycheque returns HTTP 200");
  assert(retryPayRes.body.id === payId1, "Returns existing paycheque ID without duplicating");

  // Cleanup Suite 31
  await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/expenses/" + expId1,
    method: "DELETE",
    headers: authHeaders,
  });
  await Transaction.destroy({ where: { id: payId1 } });

  // Cleanup
  await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/expenses/" + todayExp.body.id,
    method: "DELETE",
    headers: authHeaders,
  });
  await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/credit-cards/" + testCardId,
    method: "DELETE",
    headers: authHeaders,
  });




  // --- Suite 32: Gemini Integration Modernization (Phases G1 - G16) ---
  console.log("\n--- Suite 32: Gemini Integration & Modernized AI Features (Phases G1 - G16) ---");

  // 1. Health check exposes AI status (G5)
  const healthCheck = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/health",
    method: "GET",
  });
  assert(healthCheck.status === 200, "GET /api/health returns HTTP 200");
  assert(typeof healthCheck.body.ai === "boolean", "GET /api/health exposes ai boolean flag");
  assert(healthCheck.body.ai === false, "AI is reported as false when GEMINI_API_KEY is not configured");

  // 2. Missing key returns HTTP 503 instead of 500 (G5)
  const adviceNoKey = await request(
    {
      hostname: "localhost",
      port: 8000,
      path: "/api/financial-advice",
      method: "POST",
      headers: authHeaders,
    },
    {}
  );
  assert(adviceNoKey.status === 503, "POST /api/financial-advice returns HTTP 503 when AI service is not configured");
  assert(adviceNoKey.body.error === "AI service is not configured.", "Returns clear 503 error message");

  const chatNoKey = await request(
    {
      hostname: "localhost",
      port: 8000,
      path: "/api/chat-advisor",
      method: "POST",
      headers: authHeaders,
    },
    { message: "Can I afford $300?" }
  );
  assert(chatNoKey.status === 503, "POST /api/chat-advisor returns HTTP 503 when AI service is not configured");

  // 3. Categorize fallback without API key (G5)
  const catNoKey = await request(
    {
      hostname: "localhost",
      port: 8000,
      path: "/api/categorize-expense",
      method: "POST",
      headers: authHeaders,
    },
    { name: "Brand New Unique Merchant XYZ" }
  );
  assert(catNoKey.status === 200, "POST /api/categorize-expense returns HTTP 200");
  assert(catNoKey.body.category === "Other", "Defaults to 'Other' when unconfigured and not in history");
  assert(catNoKey.body.source === "default", "Reports source as default");

  // 4. Input Validation & Capping via Zod (G7)
  const catEmpty = await request(
    {
      hostname: "localhost",
      port: 8000,
      path: "/api/categorize-expense",
      method: "POST",
      headers: authHeaders,
    },
    { name: "" }
  );
  assert(catEmpty.status === 400, "POST /api/categorize-expense rejects empty name with HTTP 400");

  const catOversized = await request(
    {
      hostname: "localhost",
      port: 8000,
      path: "/api/categorize-expense",
      method: "POST",
      headers: authHeaders,
    },
    { name: "A".repeat(101) }
  );
  assert(catOversized.status === 400, "POST /api/categorize-expense rejects name > 100 chars with HTTP 400");

  const chatEmpty = await request(
    {
      hostname: "localhost",
      port: 8000,
      path: "/api/chat-advisor",
      method: "POST",
      headers: authHeaders,
    },
    { message: "" }
  );
  assert(chatEmpty.status === 400, "POST /api/chat-advisor rejects empty message with HTTP 400");

  const chatOversized = await request(
    {
      hostname: "localhost",
      port: 8000,
      path: "/api/chat-advisor",
      method: "POST",
      headers: authHeaders,
    },
    { message: "A".repeat(2001) }
  );
  assert(chatOversized.status === 400, "POST /api/chat-advisor rejects message > 2000 chars with HTTP 400");

  const chatHistoryOversized = await request(
    {
      hostname: "localhost",
      port: 8000,
      path: "/api/chat-advisor",
      method: "POST",
      headers: authHeaders,
    },
    {
      message: "Hello",
      history: Array(9).fill({ role: "user", text: "hi" }),
    }
  );
  assert(chatHistoryOversized.status === 503, "POST /api/chat-advisor gracefully trims history > 8 entries without 400 error (C1)");

  // 5. Smart History & Normalized Matching (G8)
  const pastTxRecord = await Transaction.create({
    title: "Tim Hortons",
    amount: 5.75,
    type: "EXPENSE",
    category: "Food & Drink",
    date: getTorontoToday(),
    isCleared: true,
  });

  const catHistoryMatch = await request(
    {
      hostname: "localhost",
      port: 8000,
      path: "/api/categorize-expense",
      method: "POST",
      headers: authHeaders,
    },
    { name: "Tim Hortons #4812" }
  );
  assert(catHistoryMatch.status === 200, "POST /api/categorize-expense matches normalized history");
  assert(catHistoryMatch.body.category === "Food & Drink", "Returns matched category 'Food & Drink'");
  assert(catHistoryMatch.body.source === "history", "Attributes source to history (0ms latency, zero API cost)");

  await pastTxRecord.destroy();

  // 6. Export Feed Key Hardening & Timing-Safe Check (G11)
  const configRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/export/gemini-config",
    method: "GET",
    headers: authHeaders,
  });
  assert(configRes.status === 200, "GET /api/export/gemini-config returns HTTP 200");
  assert(Boolean(configRes.body.feedKey), "Returns valid feedKey");

  const badFeedRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/export/financial-feed.csv?key=invalid_feed_key_123",
    method: "GET",
  });
  assert(badFeedRes.status === 401, "GET /api/export/financial-feed.csv rejects invalid key with HTTP 401");

  const goodFeedRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/export/financial-feed.csv?key=" + configRes.body.feedKey,
    method: "GET",
  });
  assert(goodFeedRes.status === 200, "GET /api/export/financial-feed.csv returns HTTP 200 with valid key");
  assert(goodFeedRes.headers["content-type"].includes("text/csv"), "Returns text/csv content type");

  const goodMdFeedRes = await request({
    hostname: "localhost",
    port: 8000,
    path: "/api/export/financial-feed.md?key=" + configRes.body.feedKey,
    method: "GET",
  });
  assert(goodMdFeedRes.status === 200, "GET /api/export/financial-feed.md returns HTTP 200 with valid key");
  assert(goodMdFeedRes.headers["content-type"].includes("text/markdown"), "Returns text/markdown content type");

  // 33. Code review remediation (C5, B2, B3, B6, B11, B13, B14, B15, B17, S4)
  console.log("\n--- Suite 33: Code Review Remediation ---");
  const s33 = (method, path, body = null, headers = authHeaders) =>
    request({ hostname: "localhost", port: 8000, path, method, headers }, body);
  const s33Today = getTorontoToday();
  const [s33Year, s33Month] = s33Today.split("-").map(Number);
  const s33Spending = async () => {
    const dash = await s33("GET", `/api/dashboard?year=${s33Year}&month=${s33Month}`);
    return parseFloat(dash.body.monthlySummary.totalSpending) || 0;
  };

  // C5: debt payments are TRANSFERs and do not count as spending
  const s33Debt = await s33("POST", "/api/debts", { name: "Suite 33 Loan", total_amount: 400.0, monthly_payment: 20.0, next_due_date: getTorontoOffsetDate(14) });
  assert(s33Debt.status === 201, "Creates Suite 33 debt");
  const s33DebtId = s33Debt.body.id;
  const s33SpendBefore = await s33Spending();
  const s33Pay = await s33("POST", `/api/debts/${s33DebtId}/pay`, { amount: 40.0 });
  assert(s33Pay.status === 200, "Pays $40 toward Suite 33 debt");
  const s33Ledger = await s33("GET", "/api/expenses/all");
  const s33PayRow = (s33Ledger.body?.rows || []).find((r) => r.name === "Payment for Suite 33 Loan");
  assert(s33PayRow && s33PayRow.type === "transfer", "Debt payment via /debts/:id/pay is stored as a TRANSFER (C5)");
  const s33SpendAfter = await s33Spending();
  assert(Math.abs(s33SpendAfter - s33SpendBefore) < 0.01, "Debt payment does not change monthly totalSpending (C5)");

  const s33LedgerPay = await s33("POST", "/api/expenses", { name: "Loan top-up", amount: 10.0, category: "Debt", targetAccountId: s33DebtId, due_date: s33Today, is_paid: true });
  assert(s33LedgerPay.status === 201 && s33LedgerPay.body.type === "TRANSFER", "Debt payment via /expenses is stored as a TRANSFER (C5)");

  // Removing the target from a debt payment turns it into ordinary spending
  const s33Unlink = await s33("PUT", `/api/expenses/${s33LedgerPay.body.id}`, { name: "Groceries", amount: 10.0, category: "Groceries", is_paid: true, targetAccountId: null });
  assert(s33Unlink.status === 200 && s33Unlink.body.type === "EXPENSE" && s33Unlink.body.toAccountId === null, "Unlinking a debt payment re-derives it as an EXPENSE");
  await s33("DELETE", `/api/expenses/${s33LedgerPay.body.id}`);

  // B6: explicit "General Debt Expense" (null target) is not re-linked by name
  const s33General = await s33("POST", "/api/expenses", { name: "Suite 33 Loan", amount: 5.0, category: "Debt", targetAccountId: null, due_date: s33Today, is_paid: true });
  assert(s33General.status === 201 && s33General.body.toAccountId === null, "Explicit null target on a Debt expense stays unlinked even when the title matches a debt (B6)");
  const s33Matched = await s33("POST", "/api/expenses", { name: "Suite 33 Loan", amount: 5.0, category: "Debt", due_date: s33Today, is_paid: true });
  assert(s33Matched.status === 201 && s33Matched.body.toAccountId === s33DebtId, "Omitted target on a Debt expense still links by exact name (quick add)");
  await s33("DELETE", `/api/expenses/${s33General.body.id}`);
  await s33("DELETE", `/api/expenses/${s33Matched.body.id}`);

  // B2: the ledger returns tax fields
  const s33Tax = await s33("POST", "/api/expenses", { name: "Suite 33 Taxed", amount: 100.0, category: "Shopping", due_date: s33Today, is_paid: true, isTaxExclusive: true, taxRate: 13 });
  assert(s33Tax.status === 201, "Creates tax-exclusive expense");
  const s33Ledger2 = await s33("GET", "/api/expenses/all");
  const s33TaxRow = (s33Ledger2.body?.rows || []).find((r) => r.id === s33Tax.body.id);
  assert(
    s33TaxRow && s33TaxRow.isTaxExclusive === true && s33TaxRow.taxRate === 13 && s33TaxRow.baseAmount === 100 && s33TaxRow.taxApplied === true,
    "/expenses/all returns isTaxExclusive, taxRate, baseAmount and taxApplied (B2)"
  );
  await s33("DELETE", `/api/expenses/${s33Tax.body.id}`);

  // B3: setting a recurring row to "none" stops the series
  const s33Series = await s33("POST", "/api/expenses", { name: "Suite 33 Streaming", amount: 15.0, category: "Entertainment", due_date: s33Today, is_paid: true, recurrence: "weekly" });
  assert(s33Series.status === 201 && s33Series.body.recurringGroupId, "Creates weekly recurring series");
  const s33GroupId = s33Series.body.recurringGroupId;
  const s33SeriesRows = await Transaction.findAll({ where: { recurringGroupId: s33GroupId }, order: [["date", "ASC"]] });
  assert(s33SeriesRows.length > 2, "Recurring generation creates future occurrences for the series");

  // Making a later (not current) occurrence one-time changes only that row
  const s33Middle = s33SeriesRows[1];
  const s33MiddleRes = await s33("PUT", `/api/expenses/${s33Middle.id}`, { recurrence: "none" });
  assert(s33MiddleRes.status === 200 && s33MiddleRes.body.seriesEnded === false, "Setting a later occurrence to none does not end the series (B3)");
  await s33("GET", "/api/recurring/trigger-recurring");
  const s33AfterMiddle = await Transaction.findAll({ where: { recurringGroupId: s33GroupId } });
  const s33MiddleAfter = s33AfterMiddle.find((t) => t.id === s33Middle.id);
  assert(
    s33AfterMiddle.length >= s33SeriesRows.length && s33MiddleAfter && s33MiddleAfter.recurrence === "none" &&
      s33AfterMiddle.filter((t) => t.date === s33Middle.date).length === 1,
    "Other occurrences are kept, the edited one stays one-time, and generation does not duplicate its date (B3)"
  );

  const s33Stop = await s33("PUT", `/api/expenses/${s33Series.body.id}`, { recurrence: "none" });
  assert(s33Stop.status === 200, "Sets the series' current row to recurrence none");
  assert(s33Stop.body.seriesEnded === true && s33Stop.body.removedUpcomingCount > 0, "Setting the current occurrence to none ends the series and reports removed rows (B3)");
  await s33("GET", "/api/recurring/trigger-recurring");
  const s33AfterStop = await Transaction.findAll({ where: { recurringGroupId: s33GroupId } });
  assert(
    s33AfterStop.length === 1 && s33AfterStop.every((t) => t.recurrence === "none"),
    "Stopping a series removes its unpaid future rows and generation does not recreate them (B3)"
  );
  await Transaction.destroy({ where: { recurringGroupId: s33GroupId } });

  // B11: upcoming bills are returned once
  const s33Dash = await s33("GET", `/api/dashboard?year=${s33Year}&month=${s33Month}`);
  assert(s33Dash.body.allUpcomingBills === undefined && Array.isArray(s33Dash.body.upcomingBills), "Dashboard returns upcomingBills once (B11)");

  // B13: missing query params are a 400, not a 500
  const s33NoQuery = await s33("GET", "/api/expenses/monthly");
  assert(s33NoQuery.status === 400, "GET /expenses/monthly without year/month returns 400 (B13)");
  const s33WithQuery = await s33("GET", `/api/expenses/monthly?year=${s33Year}&month=${s33Month}`);
  assert(s33WithQuery.status === 200 && Array.isArray(s33WithQuery.body), "GET /expenses/monthly with year/month still returns 200");

  // B14: non-UUID ids are rejected with 400
  const s33BadId = await s33("PUT", "/api/expenses/not-a-uuid", { name: "x" });
  assert(s33BadId.status === 400, "PUT /expenses/:id with a non-UUID id returns 400 (B14)");
  const s33BadDebtId = await s33("DELETE", "/api/debts/123");
  assert(s33BadDebtId.status === 400, "DELETE /debts/:id with a non-UUID id returns 400 (B14)");
  const s33BadTarget = await s33("POST", "/api/expenses", { name: "Bad target", amount: 1, targetAccountId: "abc" });
  assert(s33BadTarget.status === 400, "POST /expenses with a non-UUID targetAccountId returns 400 (B14)");

  // B15: bulk delete validates its payload
  const s33BulkBad = await s33("POST", "/api/expenses/bulk-delete", { ids: ["not-a-uuid"] });
  assert(s33BulkBad.status === 400, "Bulk delete rejects non-UUID ids (B15)");
  const s33BulkEmpty = await s33("POST", "/api/expenses/bulk-delete", { ids: [] });
  assert(s33BulkEmpty.status === 400, "Bulk delete rejects an empty id list (B15)");

  // B17: card due date must be YYYY-MM-DD
  const s33BadCard = await s33("POST", "/api/credit-cards", { name: "Suite 33 Card", creditLimit: 500, dueDate: 15 });
  assert(s33BadCard.status === 400, "Credit card dueDate as a day number is rejected (B17)");

  // S4: rejected CORS origins get 403, not 500
  const s33Cors = await s33("GET", "/api/health", null, { Origin: "https://evil.example.com" });
  assert(s33Cors.status === 403, "Requests from a disallowed CORS origin return 403 (S4)");

  await s33("DELETE", `/api/debts/${s33DebtId}`);
  await Transaction.destroy({ where: { title: "Payment for Suite 33 Loan" } });

  // 34. Post-merge review fixes (N1, N4)
  console.log("\n--- Suite 34: Post-merge Review Fixes ---");
  // Started 10 days ago so next month's date falls inside the 30-day generation horizon
  const s34Start = getTorontoOffsetDate(-10);
  const s34NextMonth = getNextOccurrenceDate(s34Start, "monthly", 1);

  // N1: a Quick Add row (with clientRef) that is later made recurring still generates
  const s34Quick = await s33("POST", "/api/expenses", {
    name: "Suite 34 Quick Gym", amount: 40, due_date: s34Start, category: "Other", is_paid: true,
    recurrence: "none", clientRef: "7d8c1c1e-3a43-4b8e-9a51-0f2b1e9f5a34",
  });
  assert(s34Quick.status === 201, "Creates a Quick Add expense with a clientRef");
  const s34QuickPut = await s33("PUT", `/api/expenses/${s34Quick.body.id}`, { recurrence: "monthly" });
  assert(s34QuickPut.status === 200, "Makes the Quick Add expense monthly");
  const s34QuickRows = await Transaction.findAll({ where: { recurringGroupId: s34QuickPut.body.recurringGroupId } });
  const s34QuickNext = s34QuickRows.find((t) => t.date === s34NextMonth);
  assert(s34QuickNext, "Next month's occurrence is generated for a series that started from Quick Add (N1)");
  assert(s34QuickNext && s34QuickNext.clientRef === null, "Generated occurrence does not copy the original clientRef (N1)");
  await Transaction.destroy({ where: { recurringGroupId: s34QuickPut.body.recurringGroupId } });

  const s34Income = await s33("POST", "/api/paycheques", {
    name: "Suite 34 Quick Income", amount: 100, payment_date: s34Start, recurrence: "none",
    clientRef: "7d8c1c1e-3a43-4b8e-9a51-0f2b1e9f5a35",
  });
  assert(s34Income.status === 201, "Creates a Quick Add income with a clientRef");
  const s34IncomePut = await s33("PUT", `/api/expenses/${s34Income.body.id}`, { recurrence: "monthly", payment_date: s34Start });
  const s34IncomeRows = await Transaction.findAll({ where: { recurringGroupId: s34IncomePut.body.recurringGroupId } });
  assert(s34IncomeRows.some((t) => t.date === s34NextMonth), "Quick Add income made monthly generates next month's paycheque (N1)");
  await Transaction.destroy({ where: { recurringGroupId: s34IncomePut.body.recurringGroupId } });

  // N4: month-end dates come back after a short month instead of drifting to the clamped day
  assert(getNextOccurrenceDate("2026-02-28", "monthly", 1, 31) === "2026-03-31", "Monthly step with anchor day 31 returns from Feb 28 to Mar 31 (N4)");
  assert(getNextOccurrenceDate("2026-01-31", "monthly", 1, 31) === "2026-02-28", "Monthly step with anchor day 31 still clamps to Feb 28 (N4)");
  assert(getNextOccurrenceDate("2028-02-29", "yearly", 1) === "2029-02-28", "Yearly step clamps Feb 29 to Feb 28");
  const { getSeriesAnchorDay } = require("../routes/recurring");
  assert(getSeriesAnchorDay(["2026-02-28", "2026-01-31"]) === 31, "A clamped month-end date keeps the series' original day (N4)");
  assert(getSeriesAnchorDay(["2026-03-15", "2026-01-31"]) === 15, "A series moved to another day keeps the new day (N4)");
  assert(getSeriesAnchorDay(["2026-03-31"]) === 31, "A single-row series uses its own day");
  assert(getSeriesAnchorDay(["2026-09-30", "2026-08-31", "2026-07-15"]) === 31, "A series moved to the 31st keeps the 31st after a 30-day month");
  assert(getSeriesAnchorDay(["2026-02-28", "2026-01-29"]) === 29, "A series on the 29th returns to the 29th after February");
  assert(getSeriesAnchorDay(["2026-04-30", "2026-03-30", "2026-02-28"]) === 30, "A series on the 30th stays on the 30th");

  // Fixed dates through the generator's todayStr option, so these checks do not depend on the run date
  const { createRecurringExpenses: s34Generate, QUICK_ADD_CATCHUP_KEY } = require("../routes/recurring");
  const s34FixedToday = "2026-03-05"; // 30-day horizon ends 2026-04-04
  const s34GroupDates = async (groupId) =>
    (await Transaction.findAll({ where: { recurringGroupId: groupId }, order: [["date", "ASC"]] })).map((t) => t.date);

  // N4 integration: a series on the 31st whose newest row was clamped to Feb 28 returns to Mar 31
  const s34RentGroup = "4b0b5f2e-6c1d-4a8e-9f3a-2d7c8e9f0a34";
  await Transaction.bulkCreate([
    { title: "Suite 34 Month End Rent", amount: 10, date: "2026-01-31", type: "EXPENSE", category: "Essentials", isCleared: true, recurrence: "monthly", recurringGroupId: s34RentGroup },
    { title: "Suite 34 Month End Rent", amount: 10, date: "2026-02-28", type: "EXPENSE", category: "Essentials", isCleared: true, recurrence: "monthly", recurringGroupId: s34RentGroup },
  ]);
  await s34Generate(null, { todayStr: s34FixedToday });
  const s34RentDates = await s34GroupDates(s34RentGroup);
  assert(s34RentDates[2] === "2026-03-31", `Month-end series generates 2026-03-31 after 2026-02-28 (N4), got ${s34RentDates[2]}`);
  await Transaction.destroy({ where: { recurringGroupId: s34RentGroup } });

  // Series moved from the 15th to the 31st keeps the 31st after a 30-day month
  const s34MovedGroup = "4b0b5f2e-6c1d-4a8e-9f3a-2d7c8e9f0a35";
  await Transaction.bulkCreate([
    { title: "Suite 34 Moved Rent", amount: 10, date: "2025-12-15", type: "EXPENSE", category: "Essentials", isCleared: true, recurrence: "monthly", recurringGroupId: s34MovedGroup },
    { title: "Suite 34 Moved Rent", amount: 10, date: "2026-01-31", type: "EXPENSE", category: "Essentials", isCleared: true, recurrence: "monthly", recurringGroupId: s34MovedGroup },
    { title: "Suite 34 Moved Rent", amount: 10, date: "2026-02-28", type: "EXPENSE", category: "Essentials", isCleared: true, recurrence: "monthly", recurringGroupId: s34MovedGroup },
  ]);
  await s34Generate(null, { todayStr: s34FixedToday });
  const s34MovedDates = await s34GroupDates(s34MovedGroup);
  assert(s34MovedDates[3] === "2026-03-31", `Series moved to the 31st generates 2026-03-31, got ${s34MovedDates[3]}`);
  await Transaction.destroy({ where: { recurringGroupId: s34MovedGroup } });

  // One-time effect of N1: a Quick Add series that never generated does not backfill months before the
  // first run after deploy (stored in a Setting); it picks up from that date instead
  const s34SavedCatchup = await Setting.findByPk(QUICK_ADD_CATCHUP_KEY);
  await Setting.upsert({ key: QUICK_ADD_CATCHUP_KEY, value: s34FixedToday });
  const s34OldGym = "4b0b5f2e-6c1d-4a8e-9f3a-2d7c8e9f0a36";
  const s34OldPay = "4b0b5f2e-6c1d-4a8e-9f3a-2d7c8e9f0a37";
  const s34Plain = "4b0b5f2e-6c1d-4a8e-9f3a-2d7c8e9f0a38";
  await Transaction.bulkCreate([
    { title: "Suite 34 Old Gym", amount: 40, date: "2026-01-13", type: "EXPENSE", category: "Other", isCleared: true, recurrence: "monthly", recurringGroupId: s34OldGym, clientRef: "7d8c1c1e-3a43-4b8e-9a51-0f2b1e9f5a36" },
    { title: "Suite 34 Old Pay", amount: 100, date: "2026-01-13", type: "INCOME", isCleared: true, recurrence: "monthly", recurringGroupId: s34OldPay, clientRef: "7d8c1c1e-3a43-4b8e-9a51-0f2b1e9f5a37" },
    { title: "Suite 34 Plain Bill", amount: 20, date: "2026-01-13", type: "EXPENSE", category: "Other", isCleared: true, recurrence: "monthly", recurringGroupId: s34Plain },
  ]);
  await s34Generate(null, { todayStr: s34FixedToday });
  const s34GymDates = await s34GroupDates(s34OldGym);
  const s34PayDates = await s34GroupDates(s34OldPay);
  assert(
    s34GymDates.join(",") === "2026-01-13,2026-03-13",
    `Quick Add expense series skips missed past months and resumes on 2026-03-13, got ${s34GymDates.join(",")}`
  );
  assert(
    s34PayDates.join(",") === "2026-01-13,2026-03-13",
    `Quick Add income series skips missed past months and resumes on 2026-03-13, got ${s34PayDates.join(",")}`
  );
  // Later runs follow the new newest row (no clientRef) and do not go back for the skipped months
  await s34Generate(null, { todayStr: "2026-03-20" });
  const s34GymLater = await s34GroupDates(s34OldGym);
  assert(
    s34GymLater.join(",") === "2026-01-13,2026-03-13,2026-04-13",
    `A later run continues the Quick Add series without backfilling, got ${s34GymLater.join(",")}`
  );
  const s34PlainDates = await s34GroupDates(s34Plain);
  assert(s34PlainDates.includes("2026-02-13"), "A series without a clientRef still fills in a missed month as before");
  await Transaction.destroy({ where: { recurringGroupId: [s34OldGym, s34OldPay, s34Plain] } });
  if (s34SavedCatchup) {
    await Setting.upsert({ key: QUICK_ADD_CATCHUP_KEY, value: s34SavedCatchup.value });
  } else {
    await Setting.destroy({ where: { key: QUICK_ADD_CATCHUP_KEY } });
  }

  // N5 call path: a new monthly expense is saved and next month's row is generated after the commit
  const s34Monthly = await s33("POST", "/api/expenses", {
    name: "Suite 34 New Monthly", amount: 12, due_date: s34Start, category: "Other", is_paid: true, recurrence: "monthly",
  });
  assert(s34Monthly.status === 201, "Creates a monthly expense (N5)");
  const s34MonthlyDates = await s34GroupDates(s34Monthly.body.recurringGroupId);
  assert(s34MonthlyDates.includes(s34NextMonth), "Next month's row is generated after the save commits (N5)");
  await Transaction.destroy({ where: { recurringGroupId: s34Monthly.body.recurringGroupId } });

  console.log("\n--- Suite 35: Simultaneous Retries With the Same clientRef ---");
  // Fixed past dates (2026-04-15): retries are matched by clientRef, not by date
  const { isClientRefConflict } = require("../services/clientRefService");
  const s35Post = (path, body) =>
    request({ hostname: "localhost", port: 8000, path, method: "POST", headers: authHeaders }, body);

  // A retry that reaches the server together with the first save: one row is
  // created and every other request gets that row back as a duplicate (not 409/500).
  let s35CleanRounds = 0;
  const s35Rounds = 5;
  for (let round = 0; round < s35Rounds; round++) {
    const ref = crypto.randomUUID();
    const body = { name: "Suite 35 Pay", amount: 100, payment_date: "2026-04-15", clientRef: ref };
    const results = await Promise.all([0, 1, 2].map(() => s35Post("/api/paycheques", body)));
    const created = results.filter((r) => r.status === 201);
    const dups = results.filter((r) => r.status === 200 && r.body.isDuplicate === true);
    const rows = await Transaction.count({ where: { clientRef: ref } });
    if (
      created.length === 1 &&
      dups.length === 2 &&
      dups.every((r) => r.body.id === created[0].body.id && r.body.name === "Suite 35 Pay") &&
      rows === 1
    ) {
      s35CleanRounds++;
    } else {
      console.error("    Suite 35 round statuses:", results.map((r) => r.status).join(", "), "rows:", rows);
    }
    await Transaction.destroy({ where: { clientRef: ref } });
  }
  assert(
    s35CleanRounds === s35Rounds,
    "Simultaneous POST /paycheques with one clientRef: one 201, the rest 200 isDuplicate with the same row"
  );

  // The expenses route runs inside a transaction. On Postgres the race loser fails on the
  // clientRef unique index; SQLite (tests) locks instead, so check the detection directly.
  const s35Ref = crypto.randomUUID();
  const s35Row = { title: "Suite 35 Coffee", amount: 4, date: "2026-04-15", type: "EXPENSE", category: "Food & Drink" };
  await Transaction.create({ ...s35Row, clientRef: s35Ref });
  let s35SqliteErr = null;
  try {
    await Transaction.create({ ...s35Row, clientRef: s35Ref });
  } catch (err) {
    s35SqliteErr = err;
  }
  await Transaction.destroy({ where: { clientRef: s35Ref } });
  assert(isClientRefConflict(s35SqliteErr), "A duplicate clientRef insert on SQLite is recognised as a clientRef conflict");
  // Shape of the error Postgres (Neon) raises for the same race, as Sequelize reports it
  const s35PgErr = Object.assign(new Error("Validation error"), {
    name: "SequelizeUniqueConstraintError",
    fields: { clientRef: s35Ref },
    parent: { code: "23505", constraint: "transactions_client_ref_unique" },
    original: { code: "23505", constraint: "transactions_client_ref_unique" },
  });
  assert(isClientRefConflict(s35PgErr), "A duplicate clientRef insert on Postgres is recognised as a clientRef conflict");
  const s35RecurringErr = Object.assign(new Error("Validation error"), {
    name: "SequelizeUniqueConstraintError",
    fields: { recurringGroupId: s35Ref, date: "2026-04-15" },
    parent: { code: "23505", constraint: "transactions_recurring_group_date_unique" },
  });
  assert(!isClientRefConflict(s35RecurringErr), "Other unique conflicts (recurring series date) are not treated as clientRef duplicates");
  assert(!isClientRefConflict(new Error("SQLITE_BUSY: database is locked")), "Non-unique errors are not treated as clientRef duplicates");

  // POST /expenses race branch, end to end. SQLite locks before two live requests reach the
  // index, so run the real route in-process and make its first lookup miss, as when the other
  // request commits between this request's lookup and its insert. The insert then fails on the
  // real clientRef unique index and the route must answer with the saved row.
  const s35Express = require("express");
  const { JWT_SECRET } = require("../config/auth");
  const { errorHandler: s35ErrorHandler } = require("../middleware/errorHandler");
  const s35App = s35Express();
  s35App.use(s35Express.json());
  s35App.use("/api", require("../routes/expenses"));
  s35App.use(s35ErrorHandler);
  const s35Server = await new Promise((resolve) => {
    const srv = s35App.listen(0, () => resolve(srv));
  });
  // Carry the current token_version, so the token still works after an earlier run used Sign out all devices (Suite 76)
  const s35Tv = await require("../services/tokenVersionService").getTokenVersion();
  const s35Token = require("jsonwebtoken").sign({ user: "Maverick", tv: s35Tv }, JWT_SECRET, { expiresIn: "5m" });
  const s35RaceRef = crypto.randomUUID();
  const s35Winner = await Transaction.create({
    ...s35Row, title: "Suite 35 Race Coffee", isCleared: true, clientRef: s35RaceRef,
  });
  const s35Balances = async () =>
    JSON.stringify((await Account.findAll({ order: [["id", "ASC"]] })).map((a) => [a.id, a.initialBalance]));
  const s35BalancesBefore = await s35Balances();
  const s35OrigFindOne = Transaction.findOne;
  let s35LookupMissed = false;
  Transaction.findOne = function (opts, ...rest) {
    if (!s35LookupMissed && opts && opts.where && opts.where.clientRef === s35RaceRef && opts.transaction) {
      s35LookupMissed = true;
      return Promise.resolve(null);
    }
    return s35OrigFindOne.call(this, opts, ...rest);
  };
  let s35Race;
  try {
    s35Race = await request(
      {
        hostname: "localhost",
        port: s35Server.address().port,
        path: "/api/expenses",
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${s35Token}` },
      },
      { name: "Suite 35 Race Coffee", amount: 4, due_date: "2026-04-15", category: "Food & Drink", is_paid: true, applyToBalance: true, clientRef: s35RaceRef }
    );
  } finally {
    Transaction.findOne = s35OrigFindOne;
    await new Promise((resolve) => s35Server.close(resolve));
  }
  assert(s35LookupMissed, "Race test reached the POST /expenses clientRef lookup");
  assert(
    s35Race.status === 200 && s35Race.body.isDuplicate === true && s35Race.body.id === s35Winner.id,
    `POST /expenses that loses the clientRef race returns the saved row with 200 isDuplicate (got ${s35Race.status})`
  );
  assert((await Transaction.count({ where: { clientRef: s35RaceRef } })) === 1, "Losing the clientRef race stores no second row");
  assert((await s35Balances()) === s35BalancesBefore, "Losing the clientRef race changes no account balance");
  await Transaction.destroy({ where: { clientRef: s35RaceRef } });

  // 36. Gemini Gem feed v2: forecast, paid-only recent rows, accounts, payees, monthly categories
  console.log("\n--- Suite 36: Gemini Gem Feed v2 ---");
  const { normalizePayeeTitle } = require("../utils/payeeNormalizer");
  const s36 = (path, headers = {}) => request({ hostname: "localhost", port: 8000, path, method: "GET", headers });
  // Small CSV parser (quoted fields, doubled quotes) for reading the feed back
  const s36ParseCsv = (text) =>
    text.split("\n").map((line) => {
      const out = [];
      let cur = "";
      let quoted = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (quoted) {
          if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
          else if (ch === '"') quoted = false;
          else cur += ch;
        } else if (ch === '"') quoted = true;
        else if (ch === ",") { out.push(cur); cur = ""; }
        else cur += ch;
      }
      out.push(cur);
      return out;
    });

  // Maverick's rule: drop dates and reference numbers, keep digits that belong to the name
  const s36NormCases = [
    ["7-Eleven #2231", "7-eleven"],
    ["Hydro Oct", "hydro"],
    ["hydro", "hydro"],
    [" HYDRO 10/15 ", "hydro"],
    ["Hydro Oct 22", "hydro"],
    ["COSTCO WHOLESALE 1234", "costco wholesale"],
    ["99 Ranch Market", "99 ranch market"],
    ["Rent 2026-10-01", "rent"],
    ["Netflix.com", "netflix.com"],
    ["3M", "3m"],
    ["A&W", "a&w"],
    ["POS 000123 Tim Hortons", "pos tim hortons"],
    ["Store #4521 Walmart", "store walmart"],
    ["Gym no. 12", "gym"],
    ["Visa ref 88912", "visa"],
    ["No Frills", "no frills"],
    ["Bell Sept. bill", "bell bill"],
    ["Café Nero", "cafe nero"],
    ["Marché Jean-Talon", "marche jean-talon"],
  ];
  const s36NormWrong = s36NormCases.filter(([raw, want]) => normalizePayeeTitle(raw) !== want);
  assert(
    s36NormWrong.length === 0,
    `Payee titles drop dates and reference numbers but keep digits in names (wrong: ${
      s36NormWrong.map(([raw, want]) => `${raw} -> ${normalizePayeeTitle(raw)} (want ${want})`).join("; ") || "none"
    })`
  );

  const s36Today = getTorontoToday();
  const s36Card = await Account.create({ name: "Suite 36 Visa", type: "CREDIT_CARD", initialBalance: 0, creditLimit: 1000 });
  const s36Rows = await Transaction.bulkCreate([
    { title: "Hydro Oct", amount: 80, date: getTorontoOffsetDate(-10), type: "EXPENSE", category: "Essentials", isCleared: true },
    { title: "hydro", amount: 70, date: getTorontoOffsetDate(-40), type: "EXPENSE", category: "Essentials", isCleared: true },
    { title: "Suite 36 Unpaid Past", amount: 33, date: getTorontoOffsetDate(-2), type: "EXPENSE", category: "Other", isCleared: false },
    { title: "Suite 36 Future Paid", amount: 44, date: getTorontoOffsetDate(3), type: "EXPENSE", category: "Other", isCleared: true },
    // Gives checking money so SAFE_TO_SPEND is a real number, not the 0 floor
    { title: "Suite 36 Pay", amount: 5000, date: s36Today, type: "INCOME", category: "Income", isCleared: true },
    // A card payment whose card was deleted (toAccountId set to NULL by the FK)
    { title: "Payment for Suite 36 Gone Card", amount: 61, date: getTorontoOffsetDate(-1), type: "TRANSFER", category: "Debt", isCleared: true, toAccountId: null },
    { title: "Suite 36 Upcoming Bill", amount: 55, date: getTorontoOffsetDate(5), type: "EXPENSE", category: "Essentials", isCleared: false },
  ]);
  // Created last, dated today: first row of RECENT_TRANSACTIONS
  const s36CardRow = await Transaction.create({
    title: "Suite 36 Card Lunch", amount: 12.5, date: s36Today, type: "EXPENSE", category: "Food & Drink",
    isCleared: true, fromAccountId: s36Card.id,
  });

  const s36Config = await s36("/api/export/gemini-config", authHeaders);
  const s36Key = s36Config.body.feedKey;
  const [s36CsvRes, s36MdRes, s36ForecastRes] = await Promise.all([
    s36(`/api/export/financial-feed.csv?key=${s36Key}`),
    s36(`/api/export/financial-feed.md?key=${s36Key}`),
    s36("/api/forecast", authHeaders),
  ]);
  assert(s36CsvRes.status === 200 && s36MdRes.status === 200 && s36ForecastRes.status === 200, "Feed (CSV, MD) and GET /forecast return HTTP 200");
  const s36Csv = s36ParseCsv(s36CsvRes.raw);
  const s36Section = (name) => s36Csv.filter((r) => r[0] === name);

  assert(
    s36Csv[0][0] === "SNAPSHOT_AT" && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(s36Csv[0][1]) && s36Csv[0][1].startsWith(s36Today),
    `CSV first row is SNAPSHOT_AT with today's Toronto date and time (got ${s36Csv[0].join(",")})`
  );
  const s36Sections = ["FORECAST", "OVERVIEW", "ACCOUNTS", "UPCOMING_BILLS", "RECENT_TRANSACTIONS", "PAYEES", "MONTHLY_CATEGORIES"];
  const s36Missing = s36Sections.filter((name) => s36Section(name).length === 0);
  assert(s36Missing.length === 0, `CSV feed has every section (missing: ${s36Missing.join(", ") || "none"})`);
  const s36MdMissing = ["Forecast", "Executive Summary", "Accounts & Liabilities", "Upcoming Unpaid Bills", "Recent Transactions", "Payees", "Monthly Categories"]
    .filter((h) => !new RegExp(`^## (\\d+\\. )?${h}`, "m").test(s36MdRes.raw));
  assert(s36MdMissing.length === 0, `Markdown feed has every section (missing: ${s36MdMissing.join(", ") || "none"})`);

  const s36Forecast = Object.fromEntries(s36Section("FORECAST").map((r) => [r[1], r[2]]));
  const s36Metrics = ["SAFE_TO_SPEND", "UNTIL", "BUFFER", "LOWEST_BALANCE", "LOWEST_DATE", "NEXT_PAYDAY", "ESTIMATED_INCOME_INCLUDED"];
  assert(s36Metrics.every((m) => m in s36Forecast), "FORECAST section has every metric");
  const s36Api = s36ForecastRes.body;
  assert(
    s36Api.safeToSpend > 0 && parseFloat(s36Forecast.SAFE_TO_SPEND) === s36Api.safeToSpend,
    `CSV SAFE_TO_SPEND equals GET /forecast safeToSpend (${s36Forecast.SAFE_TO_SPEND} vs ${s36Api.safeToSpend})`
  );
  assert(
    s36MdRes.raw.includes(`**SAFE_TO_SPEND:** **$${s36Api.safeToSpend.toFixed(2)}**`),
    "Markdown SAFE_TO_SPEND equals GET /forecast safeToSpend"
  );
  assert(
    parseFloat(s36Forecast.BUFFER) === s36Api.buffer &&
      parseFloat(s36Forecast.LOWEST_BALANCE) === s36Api.lowestPoint.balance &&
      s36Forecast.LOWEST_DATE === s36Api.lowestPoint.date &&
      s36Forecast.NEXT_PAYDAY === (s36Api.nextPayday || "") &&
      s36Forecast.ESTIMATED_INCOME_INCLUDED === (s36Api.estimatedIncome ? "YES" : "NO"),
    "FORECAST BUFFER, LOWEST_BALANCE, LOWEST_DATE, NEXT_PAYDAY, ESTIMATED_INCOME_INCLUDED match GET /forecast"
  );

  const s36RecentHeader = s36Csv.find((r) => r[0] === "SECTION" && r[1] === "DATE" && r[2] === "TYPE");
  const s36Recent = s36Section("RECENT_TRANSACTIONS");
  const s36RecentIds = s36Recent.map((r) => r[4]);
  const s36RecentDb = await Transaction.findAll({ where: { title: { [Op.in]: s36RecentIds } }, attributes: ["title", "amount", "isCleared", "date"] });
  const s36RecentPaid = s36Recent.every((r) =>
    s36RecentDb.some((t) => t.title === r[4] && t.date === r[1] && parseFloat(t.amount).toFixed(2) === r[5] && t.isCleared === true)
  );
  assert(
    s36Recent.length > 0 && s36Recent.length <= 50 && s36Recent.every((r) => r[1] <= s36Today) && s36RecentPaid,
    `RECENT_TRANSACTIONS has at most 50 rows, all paid and dated today or earlier (${s36Recent.length} rows)`
  );
  assert(
    !s36RecentIds.includes("Suite 36 Unpaid Past") && !s36RecentIds.includes("Suite 36 Future Paid") &&
      !s36RecentIds.includes("Suite 36 Upcoming Bill"),
    "RECENT_TRANSACTIONS leaves out unpaid rows and rows dated after today"
  );
  assert(s36Section("UPCOMING_BILLS").some((r) => r[2] === "Suite 36 Upcoming Bill"), "Upcoming bills stay in their own UPCOMING_BILLS section");
  assert(
    s36RecentHeader && s36RecentHeader[6] === "ACCOUNT" &&
      s36Recent[0][4] === "Suite 36 Card Lunch" && s36Recent[0][6] === "Suite 36 Visa",
    `RECENT_TRANSACTIONS has an ACCOUNT column naming the card (got ${s36Recent[0] && s36Recent[0].join(",")})`
  );
  const s36HydroRecent = s36Recent.find((r) => r[4] === "Hydro Oct");
  assert(s36HydroRecent && s36HydroRecent[6] === "Primary Checking", "ACCOUNT is the checking account for a checking expense");
  assert(s36MdRes.raw.includes("| Suite 36 Card Lunch | $12.50 | Suite 36 Visa |"), "Markdown recent ledger shows the ACCOUNT");
  const s36Gone = s36Recent.find((r) => r[4] === "Payment for Suite 36 Gone Card");
  assert(
    s36Gone && s36Gone[6] === "Primary Checking → Suite 36 Gone Card (deleted)",
    `A transfer to a deleted card names the card as deleted, not checking (got ${s36Gone && s36Gone[6]})`
  );

  const s36Payees = s36Section("PAYEES");
  const s36PayeeHeader = s36Csv.find((r) => r[0] === "SECTION" && r[1] === "TITLE");
  assert(
    s36PayeeHeader && s36PayeeHeader.slice(1).join(",") === "TITLE,CATEGORY,ACCOUNT,LAST_PAID_DATE,LAST_AMOUNT,TIMES_12M,TOTAL_12M,TOTAL_YTD",
    "PAYEES has the TITLE, CATEGORY, ACCOUNT, LAST_PAID_DATE, LAST_AMOUNT, TIMES_12M, TOTAL_12M, TOTAL_YTD columns"
  );
  const s36Hydro = s36Payees.find((r) => r[1] === "hydro");
  assert(
    s36Hydro && s36Hydro[2] === "Essentials" && s36Hydro[3] === "Primary Checking" &&
      s36Hydro[4] === getTorontoOffsetDate(-10) && s36Hydro[5] === "80.00" && s36Hydro[6] === "2" && s36Hydro[7] === "150.00" &&
      !s36Payees.some((r) => r[1] === "hydro oct"),
    `PAYEES groups "Hydro Oct" with "hydro" on one row (got ${s36Hydro && s36Hydro.join(",")})`
  );
  const s36Ytd = [getTorontoOffsetDate(-10), getTorontoOffsetDate(-40)]
    .filter((dt) => dt >= `${s36Today.slice(0, 4)}-01-01`)
    .reduce((sum, dt) => sum + (dt === getTorontoOffsetDate(-10) ? 80 : 70), 0);
  assert(s36Hydro && parseFloat(s36Hydro[8]) === s36Ytd, `PAYEES TOTAL_YTD counts this year only (${s36Hydro && s36Hydro[8]} vs ${s36Ytd})`);
  const s36Totals = s36Payees.map((r) => parseFloat(r[7]));
  assert(
    s36Payees.length <= 300 && s36Totals.every((v, i) => i === 0 || s36Totals[i - 1] >= v) &&
      !s36Payees.some((r) => r[1].includes("unpaid past") || r[1].includes("future paid")),
    "PAYEES is capped at 300, ordered by TOTAL_12M, and counts only paid rows up to today"
  );

  const s36Monthly = s36Section("MONTHLY_CATEGORIES");
  const s36Months = [...new Set(s36Monthly.map((r) => r[1]))];
  assert(s36Months.length === 12 && s36Months[0] === s36Today.slice(0, 7), `MONTHLY_CATEGORIES covers the last 12 months, newest first (got ${s36Months.length})`);
  const s36HydroMonth = getTorontoOffsetDate(-10).slice(0, 7);
  const [s36My, s36Mm] = s36HydroMonth.split("-").map(Number);
  const s36MonthEnd = `${s36HydroMonth}-${String(new Date(s36My, s36Mm, 0).getDate()).padStart(2, "0")}`;
  const s36EssentialsSpent = await Transaction.sum("amount", {
    where: { type: "EXPENSE", isCleared: true, category: "Essentials", date: { [Op.between]: [`${s36HydroMonth}-01`, s36MonthEnd < s36Today ? s36MonthEnd : s36Today] } },
  });
  const s36EssRow = s36Monthly.find((r) => r[1] === s36HydroMonth && r[2] === "Essentials");
  const s36EssBudget = await Budget.findOne({ where: { category: "Essentials" } });
  assert(
    s36EssRow && parseFloat(s36EssRow[3]) === Math.round((s36EssentialsSpent || 0) * 100) / 100 &&
      s36EssRow[4] === (s36EssBudget ? parseFloat(s36EssBudget.monthlyLimit).toFixed(2) : ""),
    `MONTHLY_CATEGORIES SPENT and BUDGET match the database (got ${s36EssRow && s36EssRow.join(",")})`
  );

  const s36Instr = s36Config.body.instructions || "";
  assert(
    s36Instr.includes("SAFE_TO_SPEND") && s36Instr.includes("NEVER compute") && !s36Instr.includes("Determine the remaining Safe Liquid Float"),
    "Gem instructions use SAFE_TO_SPEND for affordability and never compute it"
  );
  assert(
    s36Instr.includes("PAYEES") && s36Instr.includes("MONTHLY_CATEGORIES") && s36Instr.includes("say so") && s36Instr.includes("Data as of"),
    "Gem instructions cover history questions and stale data"
  );
  assert(
    s36Instr.includes("https://fintrack-frontend-jet.vercel.app/quick?text=") && s36Instr.includes("NEVER say or imply that something was saved"),
    "Gem instructions answer add/record/log with a Quick Add link and never claim a save"
  );
  assert(
    s36Instr.includes("as %2B") && s36Instr.includes("/quick?text=23.40%20lunch%20visa%0A%2B2100%20paycheque"),
    "Gem instructions encode the income + as %2B and show an income item in the link example"
  );
  const s36Script = s36Config.body.appsScript || "";
  assert(
    s36Script.includes("function installTrigger()") && s36Script.includes("everyHours(1)") &&
      s36Script.includes("deleteTrigger") && s36Script.includes("function onOpen()"),
    "Apps Script has installTrigger (hourly, removes duplicates) and keeps onOpen"
  );
  assert(
    s36Script.includes('getSheetByName("FinTrack") || ss.insertSheet("FinTrack")') && !s36Script.includes("getSheets()[0]"),
    "Apps Script writes to its own FinTrack tab, not whichever tab is first"
  );
  assert(
    !s36CsvRes.raw.includes("Expected on: None") && s36CsvRes.raw.includes("For the next payday use FORECAST NEXT_PAYDAY"),
    "OVERVIEW income projection is labelled context only and points to FORECAST NEXT_PAYDAY"
  );

  await Transaction.destroy({ where: { id: [...s36Rows.map((t) => t.id), s36CardRow.id] } });
  await s36Card.destroy();

  // 37. Safe archive and delete for cards, debts and goals
  console.log("\n--- Suite 37: Safe Archive and Delete for Cards, Debts and Goals ---");
  const { createRecurringExpenses: s37Generate } = require("../routes/recurring");
  const { getPrimaryCheckingAccount: s37GetChecking } = require("../services/checkingService");
  const s37Checking = await s37GetChecking();
  const s37Past = getTorontoOffsetDate(-10);
  const s37NextMonth = getNextOccurrenceDate(s37Past, "monthly", 1);
  const s37Soon = getTorontoOffsetDate(5);
  const s37ForecastTitles = async () => {
    const f = await s33("GET", "/api/forecast?days=60");
    return (f.body.days || []).flatMap((d) => (d.items || []).map((i) => i.title));
  };
  const s37UpcomingTitles = async () => {
    const dash = await s33("GET", "/api/dashboard");
    return (dash.body.upcomingBills || []).map((b) => b.title);
  };

  // 37.1 Archive a card that has a monthly Netflix charge and an upcoming payment, then run the generator
  const s37Card = await s33("POST", "/api/credit-cards", { name: "Suite 37 Visa", creditLimit: 1000, currentBalance: 0 });
  assert(s37Card.status === 201, "Creates Suite 37 card");
  const s37CardId = s37Card.body.id;
  const s37NetflixGroup = "6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a46";
  await Transaction.bulkCreate([
    { title: "Suite 37 Netflix", amount: 17, date: s37Past, type: "EXPENSE", category: "Entertainment", isCleared: true, recurrence: "monthly", recurringGroupId: s37NetflixGroup, fromAccountId: s37CardId },
    { title: "Suite 37 Netflix", amount: 17, date: s37NextMonth, type: "EXPENSE", category: "Entertainment", isCleared: false, recurrence: "monthly", recurringGroupId: s37NetflixGroup, fromAccountId: s37CardId },
    // After the next Netflix charge: a card payment is capped at what the card owes by its date (Suite 59)
    { title: "Payment for Suite 37 Visa", amount: 50, date: getTorontoOffsetDate(25), type: "TRANSFER", category: "Credit Card Payment", isCleared: false, fromAccountId: s37Checking.id, toAccountId: s37CardId },
  ]);
  assert((await s37ForecastTitles()).includes("Payment for Suite 37 Visa"), "Before archiving, the forecast includes the card's upcoming payment");

  const s37Impact = await s33("GET", `/api/accounts/${s37CardId}/delete-impact`);
  assert(
    s37Impact.status === 200 &&
      s37Impact.body.unpaid?.count === 2 &&
      s37Impact.body.unpaid?.total === 67 &&
      s37Impact.body.unpaid?.titles.includes("Suite 37 Netflix") &&
      s37Impact.body.unpaid?.titles.includes("Payment for Suite 37 Visa"),
    `delete-impact lists the card's 2 unpaid rows totalling $67 (got ${s37Impact.status} ${JSON.stringify(s37Impact.body.unpaid)})`
  );
  assert(
    s37Impact.status === 200 &&
      s37Impact.body.series?.length === 1 &&
      s37Impact.body.series[0].recurringGroupId === s37NetflixGroup &&
      s37Impact.body.series[0].title === "Suite 37 Netflix" &&
      s37Impact.body.series[0].recurrence === "monthly",
    "delete-impact lists Netflix as the card's active monthly series"
  );
  assert(s37Impact.status === 200 && s37Impact.body.balance === 0, "delete-impact returns the card balance");
  assert(
    s37Impact.status === 200 &&
      s37Impact.body.unpaid.items.find((i) => i.title === "Suite 37 Netflix")?.movable === true &&
      s37Impact.body.unpaid.items.find((i) => i.title === "Payment for Suite 37 Visa")?.movable === false,
    "delete-impact marks the card charge as movable to Checking and the payment to the card as not"
  );
  const s37ImpactBad = await s33("GET", "/api/accounts/not-a-uuid/delete-impact");
  assert(s37ImpactBad.status === 400, "delete-impact rejects a non-UUID id with 400");
  const s37ImpactChecking = await s33("GET", `/api/accounts/${s37Checking.id}/delete-impact`);
  assert(s37ImpactChecking.status === 404, "delete-impact refuses Primary Checking (404)");

  const s37BadBody = await s33("DELETE", `/api/credit-cards/${s37CardId}`, { mode: "shred" });
  assert(s37BadBody.status === 400, `DELETE rejects an unknown mode with 400 (got ${s37BadBody.status})`);
  assert((await Account.findByPk(s37CardId))?.isActive !== false, "A rejected DELETE leaves the card untouched");

  const s37Archive = await s33("DELETE", `/api/credit-cards/${s37CardId}`, { mode: "archive", series: "end" });
  assert(s37Archive.status === 204, "Archives the card (204)");
  const s37CardAfter = await Account.findByPk(s37CardId);
  assert(s37CardAfter && s37CardAfter.isActive === false, "Archive keeps the card as inactive");
  const s37NetflixRows = await Transaction.findAll({ where: { recurringGroupId: s37NetflixGroup } });
  assert(
    s37NetflixRows.length === 1 && s37NetflixRows[0].date === s37Past && s37NetflixRows[0].fromAccountId === s37CardId,
    "Archive removes the upcoming Netflix charge and keeps the paid one linked to the card"
  );
  assert(
    (await Transaction.count({ where: { title: "Payment for Suite 37 Visa" } })) === 0,
    "Archive removes the upcoming payment for the card"
  );
  await s37Generate();
  assert(
    (await Transaction.count({ where: { recurringGroupId: s37NetflixGroup } })) === 1,
    "The recurring generator does not bring Netflix back after the card is archived"
  );
  const s37Cards = await s33("GET", "/api/credit-cards");
  assert(!(s37Cards.body || []).some((c) => c.id === s37CardId), "Archived card is left out of the card list (pickers)");
  assert(!(await s37ForecastTitles()).some((t) => t.includes("Suite 37")), "Archived card's rows are left out of the forecast");
  assert(!(await s37UpcomingTitles()).some((t) => t.includes("Suite 37")), "Archived card's rows are left out of Upcoming Bills");
  const s37Ledger = await s33("GET", "/api/expenses/all");
  const s37LedgerRow = (s37Ledger.body?.rows || []).find((r) => r.recurringGroupId === s37NetflixGroup);
  assert(
    s37LedgerRow && s37LedgerRow.fromAccount === "Suite 37 Visa" && s37LedgerRow.fromAccountArchived === true,
    "The Ledger still shows the archived card's name on its past rows"
  );

  // 37.2 Move a card's recurring charges to Checking
  const s37Card2 = await s33("POST", "/api/credit-cards", { name: "Suite 37 Amex", creditLimit: 1000, currentBalance: 0 });
  const s37Card2Id = s37Card2.body.id;
  const s37SpotifyGroup = "6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a47";
  const s37GymGroup = "6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a48";
  const s37GymPast = getTorontoOffsetDate(-30);
  const s37GymNext = getNextOccurrenceDate(s37GymPast, "yearly", 1);
  await Transaction.bulkCreate([
    { title: "Suite 37 Spotify", amount: 12, date: s37Past, type: "EXPENSE", category: "Entertainment", isCleared: true, recurrence: "monthly", recurringGroupId: s37SpotifyGroup, fromAccountId: s37Card2Id },
    { title: "Suite 37 Spotify", amount: 12, date: s37NextMonth, type: "EXPENSE", category: "Entertainment", isCleared: false, recurrence: "monthly", recurringGroupId: s37SpotifyGroup, fromAccountId: s37Card2Id },
    { title: "Suite 37 Gym", amount: 300, date: s37GymPast, type: "EXPENSE", category: "Other", isCleared: true, recurrence: "yearly", recurringGroupId: s37GymGroup, fromAccountId: s37Card2Id },
    { title: "Payment for Suite 37 Amex", amount: 40, date: s37Soon, type: "TRANSFER", category: "Credit Card Payment", isCleared: false, fromAccountId: s37Checking.id, toAccountId: s37Card2Id },
  ]);
  const s37Move = await s33("DELETE", `/api/credit-cards/${s37Card2Id}`, { mode: "archive", series: "moveToChecking" });
  assert(s37Move.status === 204, "Archives the second card, moving its series to Checking");
  const s37SpotifyNext = await Transaction.findOne({ where: { recurringGroupId: s37SpotifyGroup, date: s37NextMonth } });
  assert(
    s37SpotifyNext && s37SpotifyNext.fromAccountId === s37Checking.id && s37SpotifyNext.isCleared === false,
    "moveToChecking moves the upcoming Spotify charge to Checking"
  );
  const s37GymNextRow = await Transaction.findOne({ where: { recurringGroupId: s37GymGroup, date: s37GymNext } });
  assert(
    s37GymNextRow && s37GymNextRow.fromAccountId === s37Checking.id && s37GymNextRow.isCleared === false,
    "moveToChecking starts a series with no upcoming row (yearly gym) on Checking"
  );
  assert(
    (await Transaction.count({ where: { title: "Payment for Suite 37 Amex" } })) === 0,
    "moveToChecking still ends the upcoming payment to the archived card"
  );
  const s37SpotifyPaid = await Transaction.findOne({ where: { recurringGroupId: s37SpotifyGroup, date: s37Past } });
  assert(s37SpotifyPaid && s37SpotifyPaid.fromAccountId === s37Card2Id, "Paid Spotify history stays on the archived card");
  await s37Generate(null, { todayStr: getTorontoOffsetDate(30) });
  const s37SpotifyRows = await Transaction.findAll({ where: { recurringGroupId: s37SpotifyGroup }, order: [["date", "ASC"]] });
  const s37SpotifyNewest = s37SpotifyRows[s37SpotifyRows.length - 1];
  assert(
    s37SpotifyRows.length >= 3 && s37SpotifyNewest.fromAccountId === s37Checking.id,
    `The generator keeps Spotify going on Checking (${s37SpotifyRows.length} rows)`
  );
  const s37Upcoming2 = await s33("GET", "/api/dashboard");
  const s37SpotifyBill = (s37Upcoming2.body.upcomingBills || []).find((b) => b.title === "Suite 37 Spotify");
  assert(!s37SpotifyBill || s37SpotifyBill.fromAccount?.type === "CHECKING", "A moved Spotify bill shows as paid from Checking");

  // 37.3 Delete a goal that holds money, moving it back to Checking: net worth is unchanged
  const s37Goal = await s33("POST", "/api/savings-goals", { name: "Suite 37 Trip", target_amount: 1000 });
  const s37GoalId = s37Goal.body.id;
  const s37Contrib = await s33("POST", `/api/savings-goals/${s37GoalId}/contribute`, { amount: 300 });
  assert(s37Contrib.status === 200, "Contributes $300 from Checking to the goal");
  const s37GoalImpact = await s33("GET", `/api/accounts/${s37GoalId}/delete-impact`);
  assert(s37GoalImpact.body.balance === 300, "delete-impact returns the goal's $300 balance");
  const s37NetBefore = (await getBalancesSummary()).netWorth;
  const s37CheckingBefore = (await getBalancesSummary()).checking;
  const s37GoalDelete = await s33("DELETE", `/api/savings-goals/${s37GoalId}`, { mode: "delete", series: "end", moveBalanceToChecking: true });
  assert(s37GoalDelete.status === 204, "Deletes the goal permanently, moving its money to Checking");
  assert((await Account.findByPk(s37GoalId)) === null, "The deleted goal is gone");
  const s37After = await getBalancesSummary();
  assert(
    s37After.netWorth === s37NetBefore,
    `Net worth is unchanged after deleting a goal with moveBalanceToChecking (${s37NetBefore} -> ${s37After.netWorth})`
  );
  assert(Math.round((s37After.checking - s37CheckingBefore) * 100) / 100 === 300, "Checking gains the goal's $300");
  const s37MoveRow = await Transaction.findOne({ where: { title: "Moved from Suite 37 Trip" } });
  assert(
    s37MoveRow && s37MoveRow.type === "TRANSFER" && s37MoveRow.isCleared === true && parseFloat(s37MoveRow.amount) === 300 && s37MoveRow.toAccountId === s37Checking.id,
    "One cleared $300 TRANSFER from the goal to Checking is recorded"
  );

  // Archive variant: the goal keeps its history but is emptied into Checking
  const s37Goal2 = await s33("POST", "/api/savings-goals", { name: "Suite 37 Car", target_amount: 1000 });
  const s37Goal2Id = s37Goal2.body.id;
  await s33("POST", `/api/savings-goals/${s37Goal2Id}/contribute`, { amount: 120 });
  const s37Net2Before = (await getBalancesSummary()).netWorth;
  const s37Goal2Archive = await s33("DELETE", `/api/savings-goals/${s37Goal2Id}`, { moveBalanceToChecking: true });
  assert(s37Goal2Archive.status === 204, "Archives the second goal (default mode) moving its money");
  const s37Goal2After = await Account.findByPk(s37Goal2Id);
  assert(
    s37Goal2After && s37Goal2After.isActive === false && parseFloat(s37Goal2After.initialBalance) === 0,
    "The archived goal is inactive and empty"
  );
  assert((await getBalancesSummary()).netWorth === s37Net2Before, "Net worth is unchanged after archiving a goal with moveBalanceToChecking");

  // 37.4 An archived account and any unpaid row still pointing at it stay out of the forecast, dashboard, feed and AI context
  const s37Card3 = await s33("POST", "/api/credit-cards", { name: "Suite 37 Hidden Card", creditLimit: 500, currentBalance: 80 });
  const s37Card3Id = s37Card3.body.id;
  await Transaction.create({ title: "Suite 37 Leftover Bill", amount: 80, date: s37Soon, type: "TRANSFER", category: "Credit Card Payment", isCleared: false, fromAccountId: s37Checking.id, toAccountId: s37Card3Id });
  await Account.update({ isActive: false }, { where: { id: s37Card3Id } });
  assert(!(await s37ForecastTitles()).includes("Suite 37 Leftover Bill"), "Forecast skips a row that uses an archived account");
  const s37Dash = await s33("GET", "/api/dashboard");
  assert(
    !(s37Dash.body.upcomingBills || []).some((b) => b.title === "Suite 37 Leftover Bill") &&
      !(s37Dash.body.creditCardSummary || []).some((c) => c.id === s37Card3Id),
    "Dashboard leaves out the archived card and its upcoming payment"
  );
  const s37Config = await s33("GET", "/api/export/gemini-config");
  const s37Feed = await request({ hostname: "localhost", port: 8000, path: `/api/export/financial-feed.md?key=${s37Config.body.feedKey}`, method: "GET" });
  assert(s37Feed.status === 200 && !s37Feed.raw.includes("Suite 37 Hidden Card"), "Export feed leaves out the archived card");
  const { getContextAccounts: s37ContextAccounts } = require("../routes/gemini");
  const s37Ctx =
    typeof s37ContextAccounts === "function"
      ? s37ContextAccounts([
          { type: "CREDIT_CARD", name: "On", isActive: true },
          { type: "CREDIT_CARD", name: "Off", isActive: false },
          { type: "SAVINGS_GOAL", name: "Goal Off", isActive: false, initialBalance: 5 },
          { type: "DEBT", name: "Debt Off", isActive: false, initialBalance: 5 },
        ])
      : null;
  assert(
    s37Ctx && s37Ctx.cards.map((c) => c.name).join() === "On" && s37Ctx.goals.length === 0 && s37Ctx.debts.length === 0,
    "Gemini context leaves out archived cards, goals and debts (R7)"
  );

  // 37.5 A debt with money owed cannot be archived until a final payment brings it to $0
  const s37Debt = await s33("POST", "/api/debts", { name: "Suite 37 Loan", total_amount: 500, monthly_payment: 50 });
  const s37DebtId = s37Debt.body.id;
  const s37DebtPay = await s33("POST", `/api/debts/${s37DebtId}/pay`, { amount: 50 });
  assert(s37DebtPay.status === 200, "Pays $50 toward the Suite 37 debt");
  await Transaction.create({ title: "Payment for Suite 37 Loan", amount: 50, date: s37Soon, type: "TRANSFER", category: "Debt", isCleared: false, recurrence: "monthly", fromAccountId: s37Checking.id, toAccountId: s37DebtId });
  const s37DebtImpact = await s33("GET", `/api/accounts/${s37DebtId}/delete-impact`);
  assert(s37DebtImpact.body.balance === 450 && s37DebtImpact.body.canRetire === false, "delete-impact says a debt with $450 owed cannot be archived yet");
  const s37DebtRefused = await s33("DELETE", `/api/debts/${s37DebtId}`, { mode: "archive" });
  assert(
    s37DebtRefused.status === 409 && s37DebtRefused.body.details?.balance === 450,
    `Archive is refused while the debt still has a balance (got ${s37DebtRefused.status})`
  );
  const s37DebtStill = await Account.findByPk(s37DebtId);
  assert(s37DebtStill && s37DebtStill.isActive !== false && parseFloat(s37DebtStill.initialBalance) === 450, "A refused archive leaves the debt and its balance untouched");
  assert(
    (await Transaction.count({ where: { title: "Payment for Suite 37 Loan", isCleared: false } })) === 1,
    "A refused archive leaves the debt's upcoming payment untouched"
  );
  const s37DebtNetBefore = (await getBalancesSummary()).netWorth;
  const s37Final = await s33("POST", `/api/accounts/${s37DebtId}/final-payment`, {});
  assert(s37Final.status === 201 && s37Final.body.balance === 0, "Final payment brings the debt to $0");
  const s37FinalRow = await Transaction.findByPk(s37Final.body.transactionId);
  assert(
    s37FinalRow && s37FinalRow.type === "TRANSFER" && s37FinalRow.isCleared === true && parseFloat(s37FinalRow.amount) === 450 &&
      s37FinalRow.fromAccountId === s37Checking.id && s37FinalRow.toAccountId === s37DebtId,
    "Final payment is one cleared $450 TRANSFER from Checking to the debt"
  );
  const s37FinalAgain = await s33("POST", `/api/accounts/${s37DebtId}/final-payment`, {});
  assert(s37FinalAgain.status === 409, "A second final payment on a $0 debt is refused");
  const s37DebtDelete = await s33("DELETE", `/api/debts/${s37DebtId}`, { mode: "delete", series: "moveToChecking" });
  assert(s37DebtDelete.status === 204, "Deletes the settled debt permanently");
  assert((await getBalancesSummary()).netWorth === s37DebtNetBefore, "Final payment then delete leaves net worth unchanged");
  assert((await Account.findByPk(s37DebtId)) === null, "The deleted debt is gone");
  const s37DebtRows = await Transaction.findAll({ where: { title: "Payment for Suite 37 Loan" } });
  assert(
    s37DebtRows.length === 1 && s37DebtRows[0].isCleared === true && s37DebtRows[0].toAccountId === null,
    "The paid debt payment stays in history (unlinked) and the upcoming one is removed"
  );

  // 37.6 A card with money owed: final payment then archive keeps net worth; overdue and upcoming are told apart
  const s37Card4 = await s33("POST", "/api/credit-cards", { name: "Suite 37 Mastercard", creditLimit: 2000, currentBalance: 300 });
  const s37Card4Id = s37Card4.body.id;
  await Transaction.bulkCreate([
    { title: "Suite 37 Overdue Hydro", amount: 80, date: getTorontoOffsetDate(-3), type: "EXPENSE", category: "Essentials", isCleared: false, fromAccountId: s37Card4Id },
    { title: "Suite 37 Upcoming Gas", amount: 40, date: s37Soon, type: "EXPENSE", category: "Essentials", isCleared: false, fromAccountId: s37Card4Id },
  ]);
  const s37Card4Impact = await s33("GET", `/api/accounts/${s37Card4Id}/delete-impact`);
  const s37OverdueItem = (s37Card4Impact.body.unpaid?.items || []).find((i) => i.title === "Suite 37 Overdue Hydro");
  const s37UpcomingItem = (s37Card4Impact.body.unpaid?.items || []).find((i) => i.title === "Suite 37 Upcoming Gas");
  assert(
    s37Card4Impact.body.unpaid?.overdueCount === 1 && s37Card4Impact.body.unpaid?.upcomingCount === 1 &&
      s37OverdueItem?.overdue === true && s37UpcomingItem?.overdue === false && s37OverdueItem?.date === getTorontoOffsetDate(-3),
    "delete-impact lists 1 overdue and 1 upcoming bill, with dates"
  );
  const s37Card4Refused = await s33("DELETE", `/api/credit-cards/${s37Card4Id}`, {});
  assert(s37Card4Refused.status === 409, "Archive is refused while the card still has $300 owed");
  const s37Card4NetBefore = (await getBalancesSummary()).netWorth;
  const s37Card4Final = await s33("POST", `/api/accounts/${s37Card4Id}/final-payment`, {});
  assert(s37Card4Final.status === 201 && s37Card4Final.body.balance === 0, "Final payment brings the card to $0");
  const s37Card4Archive = await s33("DELETE", `/api/credit-cards/${s37Card4Id}`, { mode: "archive", series: "end" });
  assert(s37Card4Archive.status === 204, "Archives the settled card");
  assert(
    (await getBalancesSummary()).netWorth === s37Card4NetBefore,
    "Final payment then archive leaves net worth unchanged"
  );

  // 37.7 Adjust to $0 records exactly one Adjustment row and leaves Checking alone
  const s37Card5 = await s33("POST", "/api/credit-cards", { name: "Suite 37 Store Card", creditLimit: 500, currentBalance: 120 });
  const s37Card5Id = s37Card5.body.id;
  const s37BadReason = await s33("POST", `/api/accounts/${s37Card5Id}/adjust-to-zero`, { reason: "lost it" });
  assert(s37BadReason.status === 400, "Adjust to $0 rejects an unknown reason with 400");
  const s37CheckingBeforeAdjust = (await getBalancesSummary()).checking;
  const s37Adjust = await s33("POST", `/api/accounts/${s37Card5Id}/adjust-to-zero`, { reason: "closed_by_bank" });
  assert(s37Adjust.status === 201 && s37Adjust.body.balance === 0, "Adjust to $0 brings the card to $0");
  const s37AdjustRows = await Transaction.findAll({
    where: { [Op.or]: [{ fromAccountId: s37Card5Id }, { toAccountId: s37Card5Id }] },
  });
  assert(
    s37AdjustRows.length === 1 && s37AdjustRows[0].category === "Adjustment" && s37AdjustRows[0].isCleared === true &&
      parseFloat(s37AdjustRows[0].amount) === 120 && s37AdjustRows[0].title.includes("closed by bank"),
    `Adjust to $0 records exactly one $120 Adjustment row with its reason (${s37AdjustRows.length} rows)`
  );
  assert((await getBalancesSummary()).checking === s37CheckingBeforeAdjust, "Adjust to $0 does not touch Checking");
  const s37AdjustAgain = await s33("POST", `/api/accounts/${s37Card5Id}/adjust-to-zero`, { reason: "written_off" });
  assert(s37AdjustAgain.status === 409, "Adjust to $0 on a $0 card is refused");
  const s37Card5Archive = await s33("DELETE", `/api/credit-cards/${s37Card5Id}`, {});
  assert(s37Card5Archive.status === 204, "Archives the card once it is adjusted to $0");

  // Goal money already spent, and an overpaid (negative) card, both adjust to exactly $0
  const s37Goal3 = await s33("POST", "/api/savings-goals", { name: "Suite 37 Spent Goal", target_amount: 500, current_amount: 75 });
  const s37Goal3Id = s37Goal3.body.id;
  const s37GoalAdjust = await s33("POST", `/api/accounts/${s37Goal3Id}/adjust-to-zero`, { reason: "spent" });
  assert(s37GoalAdjust.status === 201 && s37GoalAdjust.body.balance === 0, "Adjust to $0 empties a goal whose money was spent");
  const s37Card6 = await s33("POST", "/api/credit-cards", { name: "Suite 37 Overpaid Card", creditLimit: 500, currentBalance: -20 });
  const s37NegAdjust = await s33("POST", `/api/accounts/${s37Card6.body.id}/adjust-to-zero`, { reason: "written_off" });
  assert(s37NegAdjust.status === 201 && s37NegAdjust.body.balance === 0, "Adjust to $0 also clears an overpaid card's credit");
  const s37CheckingImpact = await s33("POST", `/api/accounts/${s37Checking.id}/final-payment`, {});
  assert(s37CheckingImpact.status === 404, "Final payment refuses Primary Checking (404)");

  // 37.8 Ledger edits and deletes cannot change an archived account's balance (it left net worth at $0)
  const s37ArchivedMove = await Transaction.findOne({ where: { title: "Moved from Suite 37 Car" } });
  const s37ArchivedNetBefore = (await getBalancesSummary()).netWorth;
  const s37ArchivedGoalBalance = async () => parseFloat((await Account.findByPk(s37Goal2Id)).initialBalance);
  const s37DelArchived = await s33("DELETE", `/api/expenses/${s37ArchivedMove.id}`);
  assert(
    s37DelArchived.status === 409 && /archived/i.test(s37DelArchived.body?.error || ""),
    `Deleting "Moved from" an archived goal is refused with 409 (got ${s37DelArchived.status})`
  );
  assert(Boolean(await Transaction.findByPk(s37ArchivedMove.id)), "The refused delete keeps the row");
  const s37BulkArchived = await s33("POST", "/api/expenses/bulk-delete", { ids: [s37ArchivedMove.id] });
  assert(s37BulkArchived.status === 409, `Bulk delete of a row on an archived goal is refused with 409 (got ${s37BulkArchived.status})`);
  const s37EditArchived = await s33("PUT", `/api/expenses/${s37ArchivedMove.id}`, { amount: 50 });
  assert(s37EditArchived.status === 409, `Changing the amount of a row on an archived goal is refused with 409 (got ${s37EditArchived.status})`);
  assert(
    parseFloat((await Transaction.findByPk(s37ArchivedMove.id)).amount) === 120,
    "The refused edit keeps the row's amount"
  );
  const s37RenameArchived = await s33("PUT", `/api/expenses/${s37ArchivedMove.id}`, { name: "Moved from Suite 37 Car (old car)", category: "Other" });
  assert(s37RenameArchived.status === 200, `Renaming a row on an archived goal is still allowed (got ${s37RenameArchived.status})`);
  const s37AdjustRow = await Transaction.findOne({ where: { title: { [Op.like]: "Balance adjustment: Suite 37 Store Card%" } } });
  const s37DelAdjust = await s33("DELETE", `/api/expenses/${s37AdjustRow.id}`);
  assert(s37DelAdjust.status === 409, `Deleting the Adjustment row of an archived card is refused with 409 (got ${s37DelAdjust.status})`);
  assert((await s37ArchivedGoalBalance()) === 0, "The archived goal stays at $0");
  assert(parseFloat((await Account.findByPk(s37Card5Id)).initialBalance) === 0, "The archived card stays at $0");
  assert((await getBalancesSummary()).netWorth === s37ArchivedNetBefore, "Refused Ledger changes leave net worth unchanged");

  await Transaction.destroy({
    where: {
      [Op.or]: [
        { title: { [Op.like]: "Suite 37 %" } },
        { title: { [Op.like]: "Payment for Suite 37 %" } },
        { title: { [Op.like]: "Contribution to Suite 37 %" } },
        { title: { [Op.like]: "Moved from Suite 37 %" } },
        { title: { [Op.like]: "Final payment for Suite 37 %" } },
        { title: { [Op.like]: "Balance adjustment: Suite 37 %" } },
      ],
    },
  });
  await Account.destroy({ where: { name: { [Op.like]: "Suite 37 %" } } });

  // --- Suite 38: Debt Interest and Due-Date Anchor (R2, R3) ---
  console.log("\n--- Suite 38: Debt Interest and Due-Date Anchor (R2, R3) ---");
  const { runDailySweep: s38Sweep } = require("../services/dailySweepService");
  const { getForecast: s38Forecast } = require("../services/forecastService");
  const { simulate: s38Simulate } = require("../services/debtPayoffService");
  const {
    computePeriodInterest: s38Interest,
    getNextDebtDueDate: s38NextDue,
    projectDebtSchedule: s38Project,
    interestClientRef: s38Ref,
    DEBT_INTEREST_START_KEY: s38StartKey,
  } = require("../services/debtInterestService");
  const s38Bal = async (id) => parseFloat((await Account.findByPk(id)).initialBalance);
  const { getPrimaryCheckingAccount: s39GetCheckingForS38 } = require("../services/checkingService");
  const s38InterestRows = (id) =>
    Transaction.findAll({ where: { fromAccountId: id, category: "Interest" }, order: [["date", "ASC"]] });
  // A fixed calendar in FUTURE_YEAR (always ahead of today, never a leap year), so the month-end checks
  // mean the same on any run date. Interest starts Jan 1 of that year.
  const s38StartBefore = await Setting.findByPk(s38StartKey);
  await Setting.upsert({ key: s38StartKey, value: `${FUTURE_YEAR}-01-01` });

  // 38.1 Interest math: round(balance × APR/100 / 12, 2), scaled for other frequencies
  assert(s38Interest(12000, 6.9, "monthly") === 69, "Monthly interest on $12,000 at 6.9% is $69.00");
  assert(s38Interest(12000, 6.9, "bi-weekly") === 31.85, "Bi-weekly interest on $12,000 at 6.9% is $31.85 (APR/26)");
  assert(s38Interest(12000, 6.9, "weekly") === 15.92, "Weekly interest on $12,000 at 6.9% is $15.92 (APR/52)");
  assert(
    s38Interest(12000, 0) === 0 && s38Interest(12000, null) === 0 && s38Interest(12000, "") === 0 && s38Interest(0, 6.9) === 0 && s38Interest(-5, 6.9) === 0,
    "No interest when APR is empty or 0, or the balance is <= 0"
  );

  // 38.2 Due-date anchor: 31st -> Feb 28 -> Mar 31 (R3)
  assert(s38NextDue(`${FUTURE_YEAR}-01-31`, "monthly", 31) === `${FUTURE_YEAR}-02-28`, "Jan 31 advances to Feb 28");
  assert(s38NextDue(`${FUTURE_YEAR}-02-28`, "monthly", 31) === `${FUTURE_YEAR}-03-31`, "Feb 28 with anchor day 31 advances to Mar 31");
  assert(s38NextDue(`${FUTURE_YEAR}-04-30`, "monthly", 31) === `${FUTURE_YEAR}-05-31`, "Apr 30 with anchor day 31 advances to May 31");
  assert(s38NextDue(`${FUTURE_YEAR}-02-28`, "monthly", null) === `${FUTURE_YEAR}-03-28`, "Without an anchor day Feb 28 stays on the 28th (old behaviour)");

  // 38.3 POST /debts stores dueDay; PUT with a new due date moves the anchor
  const s38Loan = await s33("POST", "/api/debts", {
    name: "Suite 38 Car Loan", total_amount: 12000, monthly_payment: 350, auto_pay: true,
    next_due_date: `${FUTURE_YEAR}-01-31`, payment_frequency: "monthly", interest_rate: 6.9,
  });
  assert(s38Loan.status === 201 && s38Loan.body.dueDay === 31, `POST /debts stores dueDay 31 (got ${s38Loan.body?.dueDay})`);
  const s38LoanId = s38Loan.body.id;
  const s38Moved = await s33("POST", "/api/debts", { name: "Suite 38 Moved", total_amount: 100, next_due_date: `${FUTURE_YEAR}-01-31` });
  const s38MovedPut = await s33("PUT", `/api/debts/${s38Moved.body.id}`, { next_due_date: `${FUTURE_YEAR}-02-15` });
  assert(s38MovedPut.status === 200 && s38MovedPut.body.dueDay === 15, "PUT /debts with a new due date sets dueDay 15");
  const s38SamePut = await s33("PUT", `/api/debts/${s38LoanId}`, { next_due_date: `${FUTURE_YEAR}-01-31`, name: "Suite 38 Car Loan" });
  assert(s38SamePut.body.dueDay === 31, "PUT /debts with the same due date keeps dueDay");

  // 38.4 Forecast projection made before the sweeps (today = Jan 30, 3 months ahead)
  const s38Fc = await s38Forecast(70, null, [], { todayStr: `${FUTURE_YEAR}-01-30` });
  const s38FcLoan = (s38Fc.debts || []).find((d) => d.id === s38LoanId);
  assert(
    s38FcLoan && s38FcLoan.schedule.map((s) => s.date).join(",") === `${FUTURE_YEAR}-01-31,${FUTURE_YEAR}-02-28,${FUTURE_YEAR}-03-31`,
    `Forecast projects due dates ${FUTURE_YEAR}-01-31, 02-28, 03-31 (got ${s38FcLoan?.schedule.map((s) => s.date).join(",")})`
  );
  const s38FcPays = s38Fc.days.flatMap((d) => d.items.filter((i) => i.title === "Auto-Pay for Suite 38 Car Loan").map((i) => [d.date, i.amount]));
  assert(s38FcPays.length === 3 && s38FcPays.every(([, a]) => a === -350), "Forecast shows three -$350 auto-pays from Checking");

  // 38.5 Sweep on the due date: interest first, then auto-pay
  await s38Sweep({ todayStr: `${FUTURE_YEAR}-01-31` });
  let s38Rows = await s38InterestRows(s38LoanId);
  assert(s38Rows.length === 1, `Sweep records one interest row on the due date (got ${s38Rows.length})`);
  const s38Row = s38Rows[0];
  assert(
    s38Row && s38Row.title === "Interest – Suite 38 Car Loan" && s38Row.type === "EXPENSE" && s38Row.isCleared &&
      parseFloat(s38Row.amount) === 69 && s38Row.date === `${FUTURE_YEAR}-01-31` && s38Row.balanceApplied &&
      s38Row.clientRef === s38Ref(s38LoanId, `${FUTURE_YEAR}-01-31`),
    "Interest row: 'Interest – <debt>', cleared EXPENSE of $69.00 on the due date, balance applied, clientRef from debt + date"
  );
  assert((await s38Bal(s38LoanId)) === 11719, `Auto-pay after interest leaves $12,000 + $69 - $350 = $11,719.00 (got ${await s38Bal(s38LoanId)})`);
  const s38Pay = await Transaction.findOne({ where: { title: "Auto-Pay for Suite 38 Car Loan", date: `${FUTURE_YEAR}-01-31` } });
  assert(s38Pay && parseFloat(s38Pay.amount) === 350, "Auto-pay of $350 recorded on the due date");
  assert((await Account.findByPk(s38LoanId)).dueDate === `${FUTURE_YEAR}-02-28`, "Due date advances from Jan 31 to Feb 28");

  // 38.6 Running the sweep twice records interest once per due date
  await s38Sweep({ todayStr: `${FUTURE_YEAR}-01-31` });
  assert((await s38InterestRows(s38LoanId)).length === 1 && (await s38Bal(s38LoanId)) === 11719, "A second sweep the same day adds no interest and no payment");
  // Even if the due date were put back (a retry after a crash), the clientRef keeps it to one row
  await Account.update({ dueDate: `${FUTURE_YEAR}-01-31`, autoPay: false }, { where: { id: s38LoanId } });
  await s38Sweep({ todayStr: `${FUTURE_YEAR}-01-31` });
  assert((await s38InterestRows(s38LoanId)).length === 1 && (await s38Bal(s38LoanId)) === 11719, "Re-running a due date that already has interest adds nothing");
  await Account.update({ dueDate: `${FUTURE_YEAR}-02-28`, autoPay: true }, { where: { id: s38LoanId } });

  // 38.7 Forecast matches the sweep for 3 months, and the due date goes 31 -> 28 -> 31
  await s38Sweep({ todayStr: `${FUTURE_YEAR}-02-28` });
  const s38Feb = await s38Bal(s38LoanId);
  assert((await Account.findByPk(s38LoanId)).dueDate === `${FUTURE_YEAR}-03-31`, "After Feb 28 the due date returns to Mar 31");
  await s38Sweep({ todayStr: `${FUTURE_YEAR}-03-31` });
  const s38Mar = await s38Bal(s38LoanId);
  const s38Actual = [11719, s38Feb, s38Mar];
  const s38Projected = s38FcLoan.schedule.map((s) => s.balance);
  assert(
    s38Projected.join(",") === s38Actual.join(","),
    `Forecast balances match the sweep for 3 months (forecast ${s38Projected.join(", ")} vs sweep ${s38Actual.join(", ")})`
  );
  assert(s38Mar === 11152.14, `Balance after 3 months with interest is $11,152.14 (got ${s38Mar})`);
  assert((await Account.findByPk(s38LoanId)).dueDate === `${FUTURE_YEAR}-04-30`, "After Mar 31 the due date is Apr 30");
  assert((await s38InterestRows(s38LoanId)).map((r) => parseFloat(r.amount)).join(",") === "69,67.38,65.76", "Interest rows are $69.00, $67.38, $65.76");

  // 38.8 The payoff planner projects the same interest as the sweep
  const s38Plan = s38Simulate([{ id: "p", name: "P", initialBalance: 12000, minimumPayment: 350, interestRate: 6.9 }], 0, "avalanche", new Date(2027, 0, 31));
  const s38Full = s38Project({ balance: 12000, apr: 6.9, minimumPayment: 350, autoPay: true, dueDate: `${FUTURE_YEAR}-01-31`, frequency: "monthly", fromDate: `${FUTURE_YEAR}-01-31`, toDate: `${FUTURE_YEAR + 13}-01-01` });
  const s38FullInterest = Math.round(s38Full.reduce((s, x) => s + x.interest, 0) * 100) / 100;
  assert(
    s38Plan.totalInterest === s38FullInterest && s38Plan.perDebt[0].payoffMonth === s38Full.length,
    `Planner total interest and payoff month match the sweep projection ($${s38Plan.totalInterest} in ${s38Plan.perDebt[0].payoffMonth} vs $${s38FullInterest} in ${s38Full.length})`
  );

  // 38.9 Interest whether or not auto-pay is on; manual debts move to the next due date
  const s38Manual = await s33("POST", "/api/debts", { name: "Suite 38 Manual", total_amount: 1000, monthly_payment: 50, auto_pay: false, next_due_date: `${FUTURE_YEAR}-01-15`, interest_rate: 12 });
  const s38ManualId = s38Manual.body.id;
  await s38Sweep({ todayStr: `${FUTURE_YEAR}-04-20` });
  const s38ManualRows = await s38InterestRows(s38ManualId);
  // Catches up Jan 15, Feb 15, Mar 15 and Apr 15 at 1% a month, compounding
  assert(
    s38ManualRows.map((r) => parseFloat(r.amount)).join(",") === "10,10.1,10.2,10.3",
    `Manual debt gets interest on each missed due date (got ${s38ManualRows.map((r) => r.amount).join(",")})`
  );
  assert((await s38Bal(s38ManualId)) === 1040.6, `Manual debt balance includes interest, no payment ($1,040.60, got ${await s38Bal(s38ManualId)})`);
  assert((await Account.findByPk(s38ManualId)).dueDate === `${FUTURE_YEAR}-05-15`, "Manual debt's due date moves to the next one (May 15)");
  assert(!(await Transaction.findOne({ where: { toAccountId: s38ManualId } })), "No payment is recorded for a debt without auto-pay");

  // 38.10 Skips: APR 0, APR empty, archived debt, credit cards, due dates before interest started
  const s38Zero = await s33("POST", "/api/debts", { name: "Suite 38 Zero", total_amount: 500, next_due_date: `${FUTURE_YEAR}-01-10`, interest_rate: 0 });
  const s38NoApr = await s33("POST", "/api/debts", { name: "Suite 38 No APR", total_amount: 500, next_due_date: `${FUTURE_YEAR}-01-10` });
  const s38Archived = await s33("POST", "/api/debts", { name: "Suite 38 Archived", total_amount: 500, next_due_date: `${FUTURE_YEAR}-01-10`, interest_rate: 20 });
  await Account.update({ isActive: false }, { where: { id: s38Archived.body.id } });
  const s38Old = await s33("POST", "/api/debts", { name: "Suite 38 Old Due", total_amount: 600, next_due_date: `${FUTURE_YEAR - 1}-12-10`, interest_rate: 12 });
  const s38Card = await s33("POST", "/api/credit-cards", { name: "Suite 38 Card", creditLimit: 1000, currentBalance: 300, dueDate: `${FUTURE_YEAR}-01-10` });
  await s38Sweep({ todayStr: `${FUTURE_YEAR}-01-10` });
  assert((await s38InterestRows(s38Zero.body.id)).length === 0 && (await s38Bal(s38Zero.body.id)) === 500, "No interest when APR is 0");
  assert((await s38InterestRows(s38NoApr.body.id)).length === 0 && (await s38Bal(s38NoApr.body.id)) === 500, "No interest when APR is empty");
  const s38ArchivedAcc = await Account.findByPk(s38Archived.body.id);
  assert(
    (await s38InterestRows(s38Archived.body.id)).length === 0 && parseFloat(s38ArchivedAcc.initialBalance) === 500 && s38ArchivedAcc.dueDate === `${FUTURE_YEAR}-01-10`,
    "Archived debt: no interest, balance and due date unchanged"
  );
  assert((await s38InterestRows(s38Card.body.id)).length === 0, "Credit cards get no interest rows");
  const s38OldRows = await s38InterestRows(s38Old.body.id);
  assert(
    s38OldRows.length === 1 && s38OldRows[0].date === `${FUTURE_YEAR}-01-10`,
    `A due date before interest started (${FUTURE_YEAR - 1}-12-10) is skipped, the next one (${FUTURE_YEAR}-01-10) is charged (got ${s38OldRows.map((r) => r.date).join(",")})`
  );

  // 38.11 Setting toggle: debt_interest_enabled
  const s38GetOn = await s33("GET", "/api/settings/debt-interest");
  assert(s38GetOn.status === 200 && s38GetOn.body.enabled === true, "GET /settings/debt-interest defaults to enabled");
  const s38Off = await s33("PUT", "/api/settings/debt-interest", { enabled: false });
  assert(s38Off.status === 200 && s38Off.body.enabled === false, "PUT /settings/debt-interest turns it off");
  const s38BadToggle = await s33("PUT", "/api/settings/debt-interest", { enabled: "maybe" });
  assert(s38BadToggle.status === 400, "PUT /settings/debt-interest rejects a non-boolean with 400");
  const s38OffDebt = await s33("POST", "/api/debts", { name: "Suite 38 Off", total_amount: 800, next_due_date: `${FUTURE_YEAR}-01-12`, interest_rate: 10 });
  await s38Sweep({ todayStr: `${FUTURE_YEAR}-01-12` });
  assert((await s38InterestRows(s38OffDebt.body.id)).length === 0 && (await s38Bal(s38OffDebt.body.id)) === 800, "No interest while the setting is off");
  const s38FcOff = await s38Forecast(60, null, [], { todayStr: `${FUTURE_YEAR}-04-30` });
  const s38FcOffLoan = s38FcOff.debts.find((d) => d.id === s38LoanId);
  assert(s38FcOffLoan && s38FcOffLoan.schedule.every((s) => s.interest === 0), "Forecast projects no interest while the setting is off");
  await s33("PUT", "/api/settings/debt-interest", { enabled: true });

  // 38.12 Ledger shows interest rows; editing one from the Ledger keeps it on the debt
  const s38Ledger = await s33("GET", "/api/expenses/all");
  const s38LedgerRow = (s38Ledger.body?.rows || []).find((r) => r.id === s38Row.id);
  assert(s38LedgerRow && s38LedgerRow.category === "Interest" && s38LedgerRow.fromAccountType === "DEBT", "Ledger lists the interest row with category Interest, from the debt");
  const s38Edit = await s33("PUT", `/api/expenses/${s38Row.id}`, { name: "Interest – Suite 38 Car Loan", amount: 70, creditCardId: null, category: "Interest" });
  const s38Edited = await Transaction.findByPk(s38Row.id);
  assert(
    s38Edit.status === 200 && s38Edited.fromAccountId === s38LoanId && (await s38Bal(s38LoanId)) === 11153.14,
    `Editing interest from $69 to $70 keeps it on the debt and moves the balance by $1 (got ${await s38Bal(s38LoanId)})`
  );

  // 38.14 clientRef is a UUIDv5 in a fixed namespace, and the unique index enforces one row per key
  const { uuidV5: s38V5, INTEREST_UUID_NAMESPACE: s38Ns } = require("../services/debtInterestService");
  assert(
    s38V5("www.example.com", "6ba7b810-9dad-11d1-80b4-00c04fd430c8") === "2ed6657d-e927-568b-95e1-2665a8aea6a2",
    "uuidV5 matches the RFC 4122 test vector (www.example.com in the DNS namespace)"
  );
  assert(s38Ns === "3f6c2b8e-5d4a-4e1b-9c7f-2a8d6e0b4c91", "Interest clientRefs use the fixed hard-coded FinTrack namespace");
  const s38RefA = s38Ref("11111111-1111-4111-8111-111111111111", `${FUTURE_YEAR}-01-31`);
  assert(
    s38RefA === s38V5(`interest:11111111-1111-4111-8111-111111111111:${FUTURE_YEAR}-01-31`, s38Ns) &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(s38RefA) &&
      s38RefA === s38Ref("11111111-1111-4111-8111-111111111111", `${FUTURE_YEAR}-01-31`) &&
      s38RefA !== s38Ref("11111111-1111-4111-8111-111111111111", `${FUTURE_YEAR}-02-28`),
    "interestClientRef is UUIDv5 of interest:<debtId>:<dueDate>, stable per key and different per due date"
  );
  const s38Idx = await sequelize.getQueryInterface().showIndex("Transactions");
  assert(s38Idx.some((i) => i.name === "transactions_client_ref_unique" && i.unique), "Unique index transactions_client_ref_unique exists on Transactions(clientRef)");
  let s38DupError = null;
  try {
    await Transaction.create({ title: "Suite 38 dup", amount: 1, date: `${FUTURE_YEAR}-01-31`, type: "EXPENSE", category: "Interest", clientRef: s38Row.clientRef });
  } catch (err) {
    s38DupError = err;
  }
  assert(s38DupError && s38DupError.name === "SequelizeUniqueConstraintError", "A second row with the same interest clientRef is rejected by the index");

  // 38.15 Missed payment flag on GET /debts (manual debts move on even when unpaid)
  const { getPreviousDebtDueDate: s38Prev } = require("../services/debtInterestService");
  const s38MissDue = getTorontoOffsetDate(10);
  const s38Miss = await s33("POST", "/api/debts", { name: "Suite 38 Missed", total_amount: 900, monthly_payment: 50, next_due_date: s38MissDue });
  const s38MissId = s38Miss.body.id;
  const s38MissLast = s38Prev(s38MissDue, "monthly", s38Miss.body.dueDay);
  const s38MissStart = s38Prev(s38MissLast, "monthly", s38Miss.body.dueDay);
  const s38MissFlag = async () => ((await s33("GET", "/api/debts")).body || []).find((d) => d.id === s38MissId)?.missed_payment_due_date;
  assert((await s38MissFlag()) === null, "A debt added after its last due date is not flagged");
  await sequelize.query("UPDATE Accounts SET createdAt = :c WHERE id = :id", { replacements: { c: `${s38MissStart} 12:00:00.000 +00:00`, id: s38MissId } });
  assert((await s38MissFlag()) === s38MissLast, `No payment since the ${s38MissLast} due date is flagged (got ${await s38MissFlag()})`);
  const s38AdjRow = await Transaction.create({ title: "Statement sync – Suite 38 Missed", amount: 5, date: s38MissLast, type: "TRANSFER", category: "Adjustment", isCleared: true, toAccountId: s38MissId });
  assert((await s38MissFlag()) === null, "A statement-sync Adjustment down (paid at the bank, then synced) counts as a payment");
  await s38AdjRow.update({ category: "Interest" });
  assert((await s38MissFlag()) === s38MissLast, "A row paid to the debt but labelled Interest is not a payment");
  const s38Paid = await Transaction.create({ title: "Payment for Suite 38 Missed", amount: 50, date: s38MissLast, type: "TRANSFER", category: "Debt", isCleared: true, fromAccountId: (await s39GetCheckingForS38()).id, toAccountId: s38MissId });
  assert((await s38MissFlag()) === null, "A payment between the previous and the last due date clears the flag");
  await s38Paid.update({ date: getTorontoToday() });
  assert((await s38MissFlag()) === null, "A late payment (after the due date, up to today) also clears the flag");
  await s38Paid.update({ date: s38MissStart });
  assert((await s38MissFlag()) === s38MissLast, "A payment on or before the previous due date does not count for this one");
  await s38Paid.update({ isCleared: false, date: s38MissLast });
  assert((await s38MissFlag()) === s38MissLast, "An unpaid (scheduled) payment does not clear the flag");
  await s38AdjRow.destroy();
  await Transaction.destroy({ where: { toAccountId: s38MissId } });
  // Move the due date through the API so dueDay follows it, as in the app. Writing only dueDate left
  // dueDay on the old day, and whenever today + 10 fell in the next month the two disagreed
  const s38MoveToToday = await s33("PUT", `/api/debts/${s38MissId}`, { next_due_date: getTorontoToday() });
  assert(
    s38MoveToToday.status === 200 && s38MoveToToday.body.dueDay === Number(getTorontoToday().slice(8)),
    `Moving the debt's due date to today also moves dueDay to today's day (got ${s38MoveToToday.status}, dueDay ${s38MoveToToday.body?.dueDay})`
  );
  const s38TodayLast = s38Prev(getTorontoToday(), "monthly", s38MoveToToday.body.dueDay);
  assert((await s38MissFlag()) === s38TodayLast, "On the due day itself, the earlier due date is the one checked");

  // 38.13 dueDay backfill on boot (one-off, behind a Setting flag; server initialize() calls it)
  const { backfillDebtDueDays: s38Backfill, DUE_DAY_BACKFILL_KEY: s38BackfillKey } = require("../services/debtInterestService");
  const s38Legacy = await Account.create({ name: "Suite 38 Legacy", type: "DEBT", initialBalance: 50, dueDate: `${FUTURE_YEAR}-05-31`, dueDay: null });
  await Setting.destroy({ where: { key: s38BackfillKey } });
  await s38Backfill(Account, Setting);
  assert((await Account.findByPk(s38Legacy.id)).dueDay === 31, "Backfill sets dueDay from the due date");
  assert((await Setting.findByPk(s38BackfillKey))?.value === "true", "Backfill sets its Setting flag");
  await Account.update({ dueDay: null }, { where: { id: s38Legacy.id } });
  await s38Backfill(Account, Setting);
  assert((await Account.findByPk(s38Legacy.id)).dueDay === null, "Backfill runs only once");
  assert(/backfillDebtDueDays\(Account, Setting\)/.test(fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8")), "server.js initialize() runs the backfill");

  if (s38StartBefore) await Setting.upsert({ key: s38StartKey, value: s38StartBefore.value });
  else await Setting.destroy({ where: { key: s38StartKey } });
  const s38Ids = (await Account.findAll({ where: { name: { [Op.like]: "Suite 38 %" } } })).map((a) => a.id);
  await Transaction.destroy({ where: { [Op.or]: [{ fromAccountId: s38Ids }, { toAccountId: s38Ids }] } });
  await Account.destroy({ where: { id: s38Ids } });
  await NetWorthSnapshot.destroy({ where: { date: { [Op.gt]: getTorontoToday() } } });

  // --- Suite 39: Sync with Statement (F4) ---
  console.log("\n--- Suite 39: Sync with Statement (F4) ---");
  const { getPrimaryCheckingAccount: s39GetChecking, getCalculatedCheckingBalance: s39CheckingBal } = require("../services/checkingService");
  const s39Today = getTorontoToday();
  const s39Bal = async (id) => parseFloat((await Account.findByPk(id)).initialBalance);
  const s39Count = () => Transaction.count();
  const s39Reconcile = (id, body) => s33("POST", `/api/accounts/${id}/reconcile`, body);
  const s39Debt = await s33("POST", "/api/debts", { name: "Suite 39 Loan", total_amount: 1000, next_due_date: getTorontoOffsetDate(180), interest_rate: 5 });
  const s39DebtId = s39Debt.body.id;
  const s39Card = await s33("POST", "/api/credit-cards", { name: "Suite 39 Card", creditLimit: 2000, currentBalance: 200 });
  const s39CardId = s39Card.body.id;

  // 39.1 Debt: statement says more (interest) -> one cleared Interest EXPENSE on the debt
  let s39Before = await s39Count();
  const s39NetBefore = (await getBalancesSummary()).netWorth;
  const s39Up = await s39Reconcile(s39DebtId, { actualBalance: 1012.34, reason: "interest" });
  assert(s39Up.status === 201, `Reconcile a debt returns 201 (got ${s39Up.status} ${s39Up.raw})`);
  assert((await s39Count()) === s39Before + 1, "Reconcile records exactly one row");
  let s39Row = await Transaction.findByPk(s39Up.body.transactionId);
  assert(
    s39Row.type === "EXPENSE" && s39Row.category === "Interest" && s39Row.title === "Interest – Suite 39 Loan" &&
      parseFloat(s39Row.amount) === 12.34 && s39Row.isCleared && s39Row.balanceApplied && s39Row.fromAccountId === s39DebtId && !s39Row.toAccountId && s39Row.date === s39Today,
    "Debt up: cleared Interest EXPENSE of $12.34 from the debt, dated today"
  );
  assert((await s39Bal(s39DebtId)) === 1012.34 && s39Up.body.balance === 1012.34 && s39Up.body.difference === 12.34 && s39Up.body.previousBalance === 1000, "Debt balance is now the statement's $1,012.34; response has previous balance and difference");
  assert(Math.round(((await getBalancesSummary()).netWorth - s39NetBefore) * 100) / 100 === -12.34, "Net worth drops by the $12.34 of interest");

  // 39.2 Debt: statement says less (adjustment) -> one TRANSFER towards the debt that leaves Checking alone
  const s39Checking = await s39GetChecking();
  const s39CheckingBefore = await s39CheckingBal(s39Checking, s39Today);
  s39Before = await s39Count();
  // The statement is dated before today's $12.34 of interest, so it is compared with the $1,000 owed then
  const s39StatementDate = getTorontoOffsetDate(-45);
  const s39Down = await s39Reconcile(s39DebtId, { actualBalance: 990, reason: "adjustment", date: s39StatementDate });
  s39Row = await Transaction.findByPk(s39Down.body.transactionId);
  assert(s39Down.status === 201 && (await s39Count()) === s39Before + 1, "Debt down: exactly one row");
  assert(
    s39Row.type === "TRANSFER" && s39Row.category === "Adjustment" && s39Row.title === "Statement sync – Suite 39 Loan" &&
      parseFloat(s39Row.amount) === 10 && s39Row.toAccountId === s39DebtId && !s39Row.fromAccountId && s39Row.date === s39StatementDate,
    `Debt down: a past statement is compared with the balance on its date ($1,000), so $10 towards the debt (got ${s39Row.amount})`
  );
  assert(s39Down.body.balanceOnDate === 1000 && s39Down.body.difference === -10, "Response shows the balance on the statement date and the difference");
  assert((await s39Bal(s39DebtId)) === 1002.34, "Today's balance moves by the $10 difference and keeps the later interest ($1,002.34)");
  assert((await s39CheckingBal(await s39GetChecking(), s39Today)) === s39CheckingBefore, "Adjusting a debt does not touch Checking");

  // 39.3 Card up and down
  const s39CardUp = await s39Reconcile(s39CardId, { actualBalance: 250, reason: "adjustment" });
  s39Row = await Transaction.findByPk(s39CardUp.body.transactionId);
  assert(s39CardUp.status === 201 && s39Row.type === "TRANSFER" && s39Row.category === "Adjustment" && s39Row.fromAccountId === s39CardId && !s39Row.toAccountId && parseFloat(s39Row.amount) === 50 && (await s39Bal(s39CardId)) === 250, "Card up (adjustment): $50 TRANSFER out of the card to no account, balance $250");
  s39Before = await s39Count();
  const s39CardDownInterest = await s39Reconcile(s39CardId, { actualBalance: 180.5, reason: "interest" });
  assert(s39CardDownInterest.status === 400 && (await s39Count()) === s39Before && (await s39Bal(s39CardId)) === 250, `A lower statement can't be recorded as interest: 400, nothing recorded (got ${s39CardDownInterest.status})`);
  const s39DebtDownInterest = await s39Reconcile(s39DebtId, { actualBalance: 900, reason: "interest" });
  assert(s39DebtDownInterest.status === 400 && (await s39Bal(s39DebtId)) === 1002.34, "Same for a debt: a lower statement as interest is refused");
  const s39CardDown = await s39Reconcile(s39CardId, { actualBalance: 180.5, reason: "adjustment" });
  s39Row = await Transaction.findByPk(s39CardDown.body.transactionId);
  assert(s39CardDown.status === 201 && s39Row.type === "TRANSFER" && s39Row.toAccountId === s39CardId && s39Row.category === "Adjustment" && parseFloat(s39Row.amount) === 69.5 && (await s39Bal(s39CardId)) === 180.5, "Card down: $69.50 Adjustment credit towards the card, balance $180.50");

  // 39.4 Checking up and down, with the right sign
  const s39C0 = await s39CheckingBal(await s39GetChecking(), s39Today);
  s39Before = await s39Count();
  assert((await s39Reconcile(s39Checking.id, { actualBalance: s39C0 + 100, reason: "interest" })).status === 400, "Checking can't be synced as interest (400)");
  assert((await s39Count()) === s39Before, "The refused Checking interest sync records nothing");
  const s39CUp = await s39Reconcile(s39Checking.id, { actualBalance: s39C0 + 100, reason: "adjustment" });
  s39Row = await Transaction.findByPk(s39CUp.body.transactionId);
  assert(s39CUp.status === 201 && (await s39Count()) === s39Before + 1, "Checking up: exactly one row");
  assert(s39Row.type === "TRANSFER" && s39Row.toAccountId === s39Checking.id && !s39Row.fromAccountId && parseFloat(s39Row.amount) === 100 && s39Row.category === "Adjustment", "Checking up: $100 Adjustment TRANSFER into Checking");
  assert((await s39CheckingBal(await s39GetChecking(), s39Today)) === Math.round((s39C0 + 100) * 100) / 100, "Checking balance went up by $100");
  const s39CDown = await s39Reconcile(s39Checking.id, { actualBalance: Math.round((s39C0 - 25.5) * 100) / 100 });
  s39Row = await Transaction.findByPk(s39CDown.body.transactionId);
  assert(s39Row.type === "TRANSFER" && s39Row.fromAccountId === s39Checking.id && !s39Row.toAccountId && parseFloat(s39Row.amount) === 125.5 && s39Row.category === "Adjustment", "Checking down: $125.50 TRANSFER out of Checking; reason defaults to adjustment");
  assert((await s39CheckingBal(await s39GetChecking(), s39Today)) === Math.round((s39C0 - 25.5) * 100) / 100, "Checking balance is the statement's");
  const s39Dash = await s33("GET", "/api/dashboard");
  assert(s39Dash.status === 200, "Dashboard still loads after a Checking sync");

  // 39.5 Refusals
  s39Before = await s39Count();
  assert((await s39Reconcile(s39CardId, { actualBalance: 180.5, reason: "adjustment" })).status === 409, "Same balance is refused with 409");
  const s39Goal = await s33("POST", "/api/savings-goals", { name: "Suite 39 Goal", target_amount: 500, current_amount: 10 });
  assert((await s39Reconcile(s39Goal.body.id, { actualBalance: 20 })).status === 400, "Savings goals are refused with 400");
  const s39Arch = await s33("POST", "/api/debts", { name: "Suite 39 Archived", total_amount: 10 });
  await Account.update({ isActive: false }, { where: { id: s39Arch.body.id } });
  assert((await s39Reconcile(s39Arch.body.id, { actualBalance: 20 })).status === 409, "Archived accounts are refused with 409");
  assert((await s39Reconcile(s39CardId, { actualBalance: 1, reason: "other" })).status === 400, "An unknown reason is refused with 400");
  assert((await s39Reconcile(s39CardId, { reason: "interest" })).status === 400, "A missing actualBalance is refused with 400");
  assert((await s39Reconcile(s39CardId, { actualBalance: 1, date: "2099-01-01" })).status === 400, "A future statement date is refused with 400");
  assert((await s39Reconcile("not-a-uuid", { actualBalance: 1 })).status === 400, "A non-UUID id is refused with 400");
  assert((await s39Reconcile("00000000-0000-4000-8000-000000000000", { actualBalance: 1 })).status === 404, "An unknown account returns 404");
  assert((await s39Count()) === s39Before, "Refused syncs record nothing");
  const s39NoAuth = await request({ hostname: "localhost", port: 8000, path: `/api/accounts/${s39CardId}/reconcile`, method: "POST", headers: { "Content-Type": "application/json" } }, { actualBalance: 1 });
  assert(s39NoAuth.status === 401, "Reconcile needs auth");

  // 39.7 Interest counts as spending; Adjustments are not spending or income anywhere (still change balances)
  const { buildMorningDigest: s39Digest } = require("../services/notificationService");
  const { executeTool: s39Tool } = require("../routes/gemini");
  const [s39Y, s39M] = s39Today.split("-").map(Number);
  const s39Totals = async () => {
    const [dash, summary, trends, feed] = await Promise.all([
      s33("GET", `/api/dashboard?year=${s39Y}&month=${s39M}`),
      s33("GET", `/api/spending-summary?year=${s39Y}&month=${s39M}`),
      s33("GET", "/api/trends"),
      s36(`/api/export/financial-feed.csv?key=${s36Key}`),
    ]);
    const csv = s36ParseCsv(feed.raw);
    const overview = (metric) => parseFloat(String((csv.find((r) => r[0] === "OVERVIEW" && r[2] === metric) || [])[3] || "0").replace(/[$,]/g, ""));
    const monthCat = (cat) => parseFloat(String((csv.find((r) => r[0] === "MONTHLY_CATEGORIES" && r[1] === s39Today.slice(0, 7) && r[2] === cat) || [])[3] || "0").replace(/[$,]/g, ""));
    const lastTrend = (trends.body || [])[trends.body.length - 1] || {};
    const cat = (name) => ((summary.body || []).find((c) => c.name === name) || {}).value || 0;
    return {
      spending: dash.body.monthlySummary.totalSpending,
      income: dash.body.monthlySummary.totalIncome,
      sumInterest: parseFloat(cat("Interest")) || 0,
      sumAdjustment: parseFloat(cat("Adjustment")) || 0,
      trendSpending: lastTrend.spending,
      trendIncome: lastTrend.income,
      feedSpending: overview("Month Cleared Spending"),
      feedIncome: overview("Month Cleared Income"),
      feedInterest: monthCat("Interest"),
      feedAdjustment: monthCat("Adjustment"),
      payees: csv.filter((r) => r[0] === "PAYEES").map((r) => r[1]),
      net: (await getBalancesSummary()).netWorth,
    };
  };
  const s39Debt2 = await s33("POST", "/api/debts", { name: "Suite 39 Spend Loan", total_amount: 1000, next_due_date: getTorontoOffsetDate(180) });
  const s39Card2 = await s33("POST", "/api/credit-cards", { name: "Suite 39 Spend Card", creditLimit: 2000, currentBalance: 100 });
  const s39T0 = await s39Totals();
  const s39Adj = [
    await s39Reconcile(s39Debt2.body.id, { actualBalance: 1050, reason: "adjustment" }),
    await s39Reconcile(s39Card2.body.id, { actualBalance: 175, reason: "adjustment" }),
    await s39Reconcile(s39Checking.id, { actualBalance: Math.round(((await s39CheckingBal(await s39GetChecking(), s39Today)) + 40) * 100) / 100, reason: "adjustment" }),
    await s39Reconcile(s39Card2.body.id, { actualBalance: 160, reason: "adjustment" }),
  ];
  assert(s39Adj.every((r) => r.status === 201), "Four adjustments recorded (debt +$50, card +$75, Checking +$40, card -$15)");
  const s39AdjRows = await Transaction.findAll({ where: { id: s39Adj.map((r) => r.body.transactionId) } });
  assert(s39AdjRows.every((r) => r.type === "TRANSFER" && r.category === "Adjustment"), "Every Adjustment row is a TRANSFER, never an EXPENSE or INCOME");
  const s39T1 = await s39Totals();
  const s39Same = (k) => Math.round((s39T1[k] - s39T0[k]) * 100) / 100 === 0;
  assert(s39Same("spending") && s39Same("income"), "Dashboard monthly spending and income ignore adjustments");
  assert(s39T1.sumAdjustment === 0, "Spending summary (budgets) has no Adjustment category");
  assert(s39Same("trendSpending") && s39Same("trendIncome"), "Trends ignore adjustments");
  assert(s39Same("feedSpending") && s39Same("feedIncome") && s39T1.feedAdjustment === 0, "Gem feed month totals and MONTHLY_CATEGORIES ignore adjustments");
  assert(!s39T1.payees.some((p) => /statement sync/i.test(p)), "Gem feed PAYEES leave out statement-sync rows");
  assert((await s39Tool("getCategorySpending", { category: "Adjustment", months: 1 }, s39Today)).totalSpent === 0, "Gemini chat category totals ignore adjustments");
  assert(
    Math.round((s39T1.net - s39T0.net) * 100) / 100 === Math.round((-50 - 60 + 40) * 100) / 100,
    `Adjustments still change net worth (-$50 debt, -$60 card, +$40 Checking = -$70; got ${Math.round((s39T1.net - s39T0.net) * 100) / 100})`
  );
  assert((await s39Bal(s39Debt2.body.id)) === 1050 && (await s39Bal(s39Card2.body.id)) === 160, "Adjustments still change the debt and card balances");

  const s39Int = await s39Reconcile(s39Debt2.body.id, { actualBalance: 1062.5, reason: "interest" });
  assert(s39Int.status === 201, "Interest of $12.50 recorded on the debt");
  const s39T2 = await s39Totals();
  const s39D = (k) => Math.round((s39T2[k] - s39T1[k]) * 100) / 100;
  assert(s39D("spending") === 12.5 && s39D("income") === 0, `Dashboard monthly spending includes the $12.50 interest (got +${s39D("spending")})`);
  assert(s39D("sumInterest") === 12.5, "Spending summary shows it under Interest");
  assert(s39D("trendSpending") === 12.5, "Trends count the interest as spending");
  assert(s39D("feedSpending") === 12.5 && s39D("feedInterest") === 12.5, "Gem feed counts the interest in month spending and the Interest category");
  assert((await s39Tool("getCategorySpending", { category: "Interest", months: 1 }, s39Today)).totalSpent >= 12.5, "Gemini chat category totals include interest");
  await Budget.bulkCreate([
    { category: "Interest", monthlyLimit: 1 },
    { category: "Adjustment", monthlyLimit: 1 },
  ]);
  const s39DigestMsg = (await s39Digest())?.message || "";
  assert(/Interest: \$[\d.]+ spent of \$1\.00/.test(s39DigestMsg), "Digest flags the Interest budget as over");
  assert(!/Adjustment: \$/.test(s39DigestMsg), "Digest never counts adjustments against a budget");
  await Budget.destroy({ where: { category: ["Interest", "Adjustment"] } });

  // 39.8 A past statement date on Checking, and a double submit
  const s39Past = getTorontoOffsetDate(-60);
  const { getBalanceAsOf: s39AsOf } = require("../services/reconcileService");
  const s39ThenBefore = await s39AsOf(await s39GetChecking(), s39Past, s39Today);
  const s39CNow = await s39CheckingBal(await s39GetChecking(), s39Today);
  const s39Later = await Transaction.create({ title: "Suite 39 later spend", amount: 30, date: s39Today, type: "EXPENSE", category: "Groceries", isCleared: true, fromAccountId: s39Checking.id });
  const s39LaterIncome = await Transaction.create({ title: "Suite 39 later pay", amount: 200, date: s39Today, type: "INCOME", category: "Salary", isCleared: true, toAccountId: null });
  assert((await s39CheckingBal(await s39GetChecking(), s39Today)) === Math.round((s39CNow + 170) * 100) / 100, "Today's spend and pay change today's Checking balance");
  const s39ThenAfter = await s39AsOf(await s39GetChecking(), s39Past, s39Today);
  assert(s39ThenAfter === s39ThenBefore, `Checking balance on ${s39Past} leaves out today's $30 spend and $200 pay (got ${s39ThenAfter}, expected ${s39ThenBefore})`);
  const s39CPast = await s39Reconcile(s39Checking.id, { actualBalance: Math.round((s39ThenBefore + 5) * 100) / 100, date: s39Past });
  assert(s39CPast.status === 201 && s39CPast.body.difference === 5 && s39CPast.body.balanceOnDate === s39ThenBefore, `Checking statement from ${s39Past} records only the $5 difference back then (got ${s39CPast.body.difference})`);
  assert((await s39CheckingBal(await s39GetChecking(), s39Today)) === Math.round((s39CNow + 170 + 5) * 100) / 100, "Today's Checking balance moves by that $5 and keeps the later rows");
  await s39Later.destroy();
  await s39LaterIncome.destroy();
  s39Before = await s39Count();
  const s39Twice = await Promise.all([
    s39Reconcile(s39CardId, { actualBalance: 199.99, reason: "adjustment" }),
    s39Reconcile(s39CardId, { actualBalance: 199.99, reason: "adjustment" }),
  ]);
  const s39TwiceCodes = s39Twice.map((r) => r.status).sort();
  // Postgres: the row lock makes the second wait and get 409. SQLite (tests) may refuse it as busy instead.
  assert(
    s39TwiceCodes[0] === 201 && s39TwiceCodes[1] !== 201 && (await s39Count()) === s39Before + 1 && (await s39Bal(s39CardId)) === 199.99,
    `A double submit records one row (got ${s39TwiceCodes})`
  );

  // 39.6 PUT /checking stays for compatibility
  const s39Put = await s33("PUT", "/api/checking", { balance: 4321.09 });
  assert(s39Put.status === 200 && s39Put.body.currentBalance === 4321.09, "PUT /checking still sets the balance");

  const s39Ids = (await Account.findAll({ where: { name: { [Op.like]: "Suite 39 %" } } })).map((a) => a.id);
  await Transaction.destroy({ where: { [Op.or]: [{ fromAccountId: [...s39Ids, s39Checking.id] }, { toAccountId: [...s39Ids, s39Checking.id] }], category: { [Op.in]: ["Interest", "Adjustment"] } } });
  await Account.destroy({ where: { id: s39Ids } });

  // --- Suite 40: Undo and Trash for deletes ---
  console.log("\n--- Suite 40: Undo and Trash for deletes ---");
  const { getPrimaryCheckingAccount: s40GetChecking, getCalculatedCheckingBalance: s40CheckingCalc } = require("../services/checkingService");
  const { createRecurringExpenses: s40Generate } = require("../routes/recurring");
  const { purgeDeletedTransactions: s40Purge } = require("../services/trashService");
  const { runDailySweep: s40Sweep } = require("../services/dailySweepService");
  const { interestClientRef: s40InterestRef } = require("../services/debtInterestService");
  const { executeTool: s40Tool } = require("../routes/gemini");
  const s40Today = getTorontoToday();
  const s40Bal = async (id) => Math.round(parseFloat((await Account.findByPk(id)).initialBalance) * 100) / 100;
  const s40CheckingBal = async () => s40CheckingCalc(await s40GetChecking(), s40Today);
  const s40Balances = async () => ({
    checking: await s40CheckingBal(),
    card: await s40Bal(s40CardId),
    goal: await s40Bal(s40GoalId),
  });
  const s40Ledger = async () => ((await s33("GET", "/api/expenses/all")).body?.rows || []).map((r) => r.id);
  const s40Trash = async () => (await s33("GET", "/api/expenses/trash")).body || [];
  const s40Live = (where) => Transaction.count({ where });
  const s40All = (where) => Transaction.count({ where, paranoid: false });

  const s40Card = await s33("POST", "/api/credit-cards", { name: "Suite 40 Visa", creditLimit: 2000, currentBalance: 500 });
  const s40CardId = s40Card.body.id;
  const s40Goal = await s33("POST", "/api/savings-goals", { name: "Suite 40 Trip", target_amount: 1000, current_amount: 100 });
  const s40GoalId = s40Goal.body.id;
  assert(s40Card.status === 201 && s40Goal.status === 201, "Creates the Suite 40 card ($500 owed) and goal ($100 saved)");

  // 40.1 Delete -> restore leaves Checking, the card and the goal exactly as before
  const s40Before = await s40Balances();
  const s40Rows = [
    await s33("POST", "/api/expenses", { name: "Suite 40 Card Lunch", amount: 23.45, category: "Food & Drink", creditCardId: s40CardId, due_date: s40Today, is_paid: true }),
    await s33("POST", "/api/expenses", { name: "Payment for Suite 40 Visa", amount: 120.1, category: "Debt", targetAccountId: s40CardId, due_date: s40Today, is_paid: true }),
    await s33("POST", "/api/expenses", { name: "Suite 40 Trip Saving", amount: 75.55, category: "Savings Transfer", targetAccountId: s40GoalId, due_date: s40Today, is_paid: true }),
    await s33("POST", "/api/expenses", { name: "Suite 40 Groceries", amount: 41.2, category: "Food & Drink", due_date: s40Today, is_paid: true }),
  ];
  assert(s40Rows.every((r) => r.status === 201), "Records a card purchase, a card payment, a goal contribution and a Checking expense");
  // A past-dated card purchase entered after the fact never touched the card balance
  const s40Historic = await s33("POST", "/api/expenses", { name: "Suite 40 Old Card Charge", amount: 9.99, category: "Shopping", creditCardId: s40CardId, due_date: getTorontoOffsetDate(-40), is_paid: true });
  const s40Ids = [...s40Rows.map((r) => r.body.id), s40Historic.body.id];
  const s40After = await s40Balances();
  assert(
    s40After.card === Math.round((s40Before.card + 23.45 - 120.1) * 100) / 100 &&
      s40After.goal === Math.round((s40Before.goal + 75.55) * 100) / 100 &&
      s40After.checking === Math.round((s40Before.checking - 120.1 - 75.55 - 41.2) * 100) / 100,
    `The rows move the balances (card ${s40After.card}, goal ${s40After.goal}, checking ${s40After.checking})`
  );

  const s40Bulk = await s33("POST", "/api/expenses/bulk-delete", { ids: s40Ids });
  assert(s40Bulk.status === 200 && s40Bulk.body.deletedCount === 5 && s40Bulk.body.ids.length === 5, `Bulk delete removes 5 rows (got ${JSON.stringify(s40Bulk.body)})`);
  const s40Deleted = await s40Balances();
  assert(
    s40Deleted.card === s40Before.card && s40Deleted.goal === s40Before.goal && s40Deleted.checking === s40Before.checking,
    `After delete every balance is back where it started (card ${s40Deleted.card}, goal ${s40Deleted.goal}, checking ${s40Deleted.checking})`
  );
  assert(
    (await s40Live({ id: s40Ids })) === 0 && (await s40All({ id: s40Ids })) === 5,
    "Deleted rows are soft-deleted: gone from normal queries, kept in the table"
  );
  const s40LedgerIds = await s40Ledger();
  assert(!s40Ids.some((id) => s40LedgerIds.includes(id)), "The Ledger leaves out deleted rows");
  const s40TrashRows = await s40Trash();
  const s40TrashLunch = s40TrashRows.find((r) => r.id === s40Rows[0].body.id);
  assert(
    s40Ids.every((id) => s40TrashRows.some((r) => r.id === id)) &&
      s40TrashLunch && s40TrashLunch.name === "Suite 40 Card Lunch" && s40TrashLunch.amount === 23.45 && s40TrashLunch.fromAccount === "Suite 40 Visa" &&
      s40TrashLunch.deletedAt && new Date(s40TrashLunch.purgeAfter) - new Date(s40TrashLunch.deletedAt) === 30 * 24 * 60 * 60 * 1000,
    "GET /expenses/trash lists the deleted rows with their account and a purge date 30 days after the delete"
  );

  const s40Restore = await s33("POST", "/api/expenses/restore", { ids: s40Ids });
  assert(s40Restore.status === 200 && s40Restore.body.restoredCount === 5, `Restore brings back 5 rows (got ${JSON.stringify(s40Restore.body)})`);
  const s40Restored = await s40Balances();
  assert(
    s40Restored.card === s40After.card && s40Restored.goal === s40After.goal && s40Restored.checking === s40After.checking,
    `After restore the card, goal and Checking match exactly (card ${s40Restored.card}/${s40After.card}, goal ${s40Restored.goal}/${s40After.goal}, checking ${s40Restored.checking}/${s40After.checking})`
  );
  const s40HistoricRow = await Transaction.findByPk(s40Historic.body.id);
  assert(s40HistoricRow && s40HistoricRow.balanceApplied === false, "Restoring a row that never touched the card does not apply it now");
  assert((await s40Trash()).every((r) => !s40Ids.includes(r.id)) && (await s40Live({ id: s40Ids })) === 5, "Restored rows leave the Trash and are back in the Ledger");
  const s40Again = await s33("POST", "/api/expenses/restore", { ids: s40Ids });
  assert(s40Again.status === 200 && s40Again.body.restoredCount === 0 && (await s40Balances()).card === s40After.card, "Restoring rows that are not deleted changes nothing (a double Undo)");
  const s40BadRestore = await s33("POST", "/api/expenses/restore", { ids: ["nope"] });
  const s40EmptyRestore = await s33("POST", "/api/expenses/restore", { ids: [] });
  assert(s40BadRestore.status === 400 && s40EmptyRestore.status === 400, "Restore validates its ids (400)");

  // Single DELETE then restore
  const s40One = await s33("DELETE", `/api/expenses/${s40Rows[1].body.id}`);
  assert(s40One.status === 204 && (await s40Bal(s40CardId)) === Math.round((s40After.card + 120.1) * 100) / 100, "DELETE /expenses/:id reverses the card payment");
  await s33("POST", "/api/expenses/restore", { ids: [s40Rows[1].body.id] });
  assert((await s40Bal(s40CardId)) === s40After.card && (await s40CheckingBal()) === s40After.checking, "Restoring it puts the payment back on the card and Checking");

  // 40.2 Deleted rows are left out of the forecast, subscriptions, export feed, Gemini context and backup
  const s40Bill = await s33("POST", "/api/expenses", { name: "Suite 40 Upcoming Bill", amount: 66.6, category: "Essentials", due_date: getTorontoOffsetDate(4), is_paid: false });
  const s40Sub = await s33("POST", "/api/expenses", { name: "Suite 40 Streamflix", amount: 13.13, category: "Subscription", due_date: s40Today, is_paid: true, recurrence: "monthly" });
  const s40SubGroup = s40Sub.body.recurringGroupId;
  // A category no other row uses, so Gemini's spending total counts only this series (set in the
  // table: POST /expenses accepts only the app's categories)
  await Transaction.update({ category: "Suite40Cat" }, { where: { recurringGroupId: s40SubGroup } });
  const s40Forecast = async () => ((await s33("GET", "/api/forecast?days=30")).body.days || []).flatMap((d) => (d.items || []).map((i) => i.title));
  const s40Subs = async () => ((await s33("GET", "/api/subscriptions")).body.subscriptions || []).map((s) => s.name || s.title);
  const s40Config = await s33("GET", "/api/export/gemini-config");
  const s40Feed = async () => (await request({ hostname: "localhost", port: 8000, path: `/api/export/financial-feed.md?key=${s40Config.body.feedKey}`, method: "GET" })).raw || "";
  const s40Backup = async () => ((await s33("GET", "/api/cron/backup")).body.transactions || []).map((t) => t.id);
  const s40Spend = async () => (await s40Tool("getCategorySpending", { category: "Suite40Cat", months: 1 }, s40Today)).totalSpent;
  assert(
    (await s40Forecast()).includes("Suite 40 Upcoming Bill") && (await s40Subs()).includes("Suite 40 Streamflix") &&
      (await s40Feed()).includes("Suite 40 Streamflix") && (await s40Backup()).includes(s40Sub.body.id) && (await s40Spend()) === 13.13,
    "Before delete: the bill is in the forecast, the series in subscriptions, the feed, the backup and Gemini's spending"
  );
  const s40SubRows = await Transaction.findAll({ where: { recurringGroupId: s40SubGroup } });
  await s33("POST", "/api/expenses/bulk-delete", { ids: [s40Bill.body.id, ...s40SubRows.map((r) => r.id)] });
  assert(!(await s40Forecast()).includes("Suite 40 Upcoming Bill"), "The forecast leaves out a deleted bill");
  assert(!(await s40Subs()).includes("Suite 40 Streamflix"), "Subscriptions leave out a deleted series");
  assert(!(await s40Feed()).includes("Suite 40 Streamflix"), "The export feed leaves out deleted rows");
  assert((await s40Spend()) === 0, "Gemini's spending tool leaves out deleted rows");
  const s40BackupIds = await s40Backup();
  assert(!s40BackupIds.includes(s40Sub.body.id) && !s40BackupIds.includes(s40Bill.body.id), "The backup leaves out deleted rows");
  // A deleted unpaid bill is not paid by the nightly sweep when its date comes
  await s40Sweep({ todayStr: getTorontoOffsetDate(4) });
  const s40BillRow = await Transaction.findByPk(s40Bill.body.id, { paranoid: false });
  assert(s40BillRow.isCleared === false && s40BillRow.deletedAt, "The nightly sweep does not pay a deleted bill");
  await s40Generate();
  assert((await s40Live({ recurringGroupId: s40SubGroup })) === 0, "The generator does not bring back a series whose rows were all deleted");

  // 40.3 A deleted recurring row is not re-created by the generator
  const s40Weekly = await s33("POST", "/api/expenses", { name: "Suite 40 Weekly Gym", amount: 10, category: "Other", due_date: s40Today, is_paid: true, recurrence: "weekly" });
  const s40WGroup = s40Weekly.body.recurringGroupId;
  const s40WRows = await Transaction.findAll({ where: { recurringGroupId: s40WGroup }, order: [["date", "ASC"]] });
  assert(s40WRows.length === 5, `A weekly series from today has 5 rows within 30 days (got ${s40WRows.length})`);
  const s40Newest = s40WRows[s40WRows.length - 1];
  const s40Middle = s40WRows[2];
  await s33("POST", "/api/expenses/bulk-delete", { ids: [s40Newest.id, s40Middle.id] });
  await s40Generate();
  assert(
    (await s40Live({ recurringGroupId: s40WGroup })) === 3 && (await s40All({ recurringGroupId: s40WGroup })) === 5,
    "After deleting the newest and a middle row, the generator re-creates neither"
  );
  await s40Generate({}.transaction, { todayStr: getTorontoOffsetDate(7) });
  const s40WDates = (await Transaction.findAll({ where: { recurringGroupId: s40WGroup }, order: [["date", "ASC"]] })).map((r) => r.date);
  assert(
    s40WDates.length === 4 && s40WDates[3] === getTorontoOffsetDate(35) && !s40WDates.includes(s40Newest.date),
    `A week later the series carries on past the deleted row (got ${s40WDates.join(",")})`
  );

  // 40.4 Purge after 30 days
  const s40Old = await Transaction.create({ title: "Suite 40 Old Delete", amount: 5, date: s40Today, type: "EXPENSE", category: "Other", isCleared: true });
  const s40Recent = await Transaction.create({ title: "Suite 40 Recent Delete", amount: 5, date: s40Today, type: "EXPENSE", category: "Other", isCleared: true });
  // A placeholder: the deleted row after the newest live row of an active series
  const s40PGroup = require("crypto").randomUUID();
  await Transaction.bulkCreate([
    { title: "Suite 40 Yearly Fee", amount: 99, date: s40Today, type: "EXPENSE", category: "Other", isCleared: true, recurrence: "yearly", recurringGroupId: s40PGroup },
  ]);
  const s40Placeholder = await Transaction.create({ title: "Suite 40 Yearly Fee", amount: 99, date: getTorontoOffsetDate(20), type: "EXPENSE", category: "Other", isCleared: false, recurrence: "yearly", recurringGroupId: s40PGroup });
  await s33("POST", "/api/expenses/bulk-delete", { ids: [s40Old.id, s40Recent.id, s40Placeholder.id] });
  const s40DaysAgo = (days) => new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  await Transaction.update({ deletedAt: s40DaysAgo(31) }, { where: { id: [s40Old.id, s40Placeholder.id] }, paranoid: false });
  await Transaction.update({ deletedAt: s40DaysAgo(29) }, { where: { id: s40Recent.id }, paranoid: false });
  const s40Sweep2 = await request({ hostname: "localhost", port: 8000, path: "/api/daily-check", method: "GET", headers: authHeaders });
  assert(s40Sweep2.status === 200 && s40Sweep2.body.result?.purgedFromTrash >= 1, `The nightly sweep reports what it purged (got ${JSON.stringify(s40Sweep2.body.result)})`);
  assert((await Transaction.findByPk(s40Old.id, { paranoid: false })) === null, "A row deleted 31 days ago is purged for good");
  assert((await Transaction.findByPk(s40Recent.id, { paranoid: false }))?.deletedAt, "A row deleted 29 days ago stays in the Trash");
  assert(
    (await Transaction.findByPk(s40Placeholder.id, { paranoid: false }))?.deletedAt,
    "A deleted next occurrence of an active series is kept, so the generator cannot re-create it"
  );
  // Once the series has a newer live row the placeholder is no longer needed
  await Transaction.create({ title: "Suite 40 Yearly Fee", amount: 99, date: getTorontoOffsetDate(385), type: "EXPENSE", category: "Other", isCleared: false, recurrence: "yearly", recurringGroupId: s40PGroup });
  assert((await s40Purge()) >= 1 && (await Transaction.findByPk(s40Placeholder.id, { paranoid: false })) === null, "It is purged once the series has moved past it");

  // 40.5 A deleted interest row is not charged again and does not break the sweep
  const s40Loan = await s33("POST", "/api/debts", { name: "Suite 40 Loan", total_amount: 1200, monthly_payment: 0, next_due_date: `${FUTURE_YEAR}-06-15`, interest_rate: 12 });
  const s40LoanId = s40Loan.body.id;
  const s40StartSetting = await Setting.findByPk("debt_interest_start_date");
  await Setting.upsert({ key: "debt_interest_start_date", value: `${FUTURE_YEAR}-01-01` });
  await s40Sweep({ todayStr: `${FUTURE_YEAR}-06-15` });
  const s40Interest = await Transaction.findOne({ where: { clientRef: s40InterestRef(s40LoanId, `${FUTURE_YEAR}-06-15`) } });
  assert(s40Interest && parseFloat(s40Interest.amount) === 12 && (await s40Bal(s40LoanId)) === 1212, "The sweep charges $12.00 interest on the loan");
  await s33("DELETE", `/api/expenses/${s40Interest.id}`);
  assert((await s40Bal(s40LoanId)) === 1200, "Deleting the interest row takes it off the loan");
  await Account.update({ dueDate: `${FUTURE_YEAR}-06-15` }, { where: { id: s40LoanId } });
  let s40SweepErr = null;
  try {
    await s40Sweep({ todayStr: `${FUTURE_YEAR}-06-15` });
  } catch (err) {
    s40SweepErr = err;
  }
  assert(
    s40SweepErr === null && (await s40Live({ fromAccountId: s40LoanId, category: "Interest" })) === 0 && (await s40Bal(s40LoanId)) === 1200,
    `Re-running that due date neither charges the deleted interest again nor fails on its clientRef (${s40SweepErr?.message || "ok"})`
  );
  await s33("POST", "/api/expenses/restore", { ids: [s40Interest.id] });
  assert((await s40Bal(s40LoanId)) === 1212, "Restoring the interest row puts the $12.00 back on the loan");
  if (s40StartSetting) await Setting.upsert({ key: "debt_interest_start_date", value: s40StartSetting.value });
  else await Setting.destroy({ where: { key: "debt_interest_start_date" } });

  // 40.6 A Quick Add retry with the clientRef of a deleted row
  const s40Ref = require("crypto").randomUUID();
  const s40Quick = await s33("POST", "/api/expenses", { name: "Suite 40 Quick", amount: 4, category: "Other", due_date: s40Today, is_paid: true, clientRef: s40Ref });
  await s33("DELETE", `/api/expenses/${s40Quick.body.id}`);
  const s40Retry = await s33("POST", "/api/expenses", { name: "Suite 40 Quick", amount: 4, category: "Other", due_date: s40Today, is_paid: true, clientRef: s40Ref });
  assert(s40Retry.status === 200 && s40Retry.body.isDuplicate === true && (await s40Live({ clientRef: s40Ref })) === 0, `A retry of a deleted row answers 200 duplicate, not 500, and does not bring it back (got ${s40Retry.status})`);

  // 40.7 Restore onto an archived account
  const s40Card2 = await s33("POST", "/api/credit-cards", { name: "Suite 40 Store Card", creditLimit: 500, currentBalance: 0 });
  const s40Card2Id = s40Card2.body.id;
  const s40Charge = await s33("POST", "/api/expenses", { name: "Suite 40 Store Charge", amount: 20, category: "Shopping", creditCardId: s40Card2Id, due_date: s40Today, is_paid: true });
  const s40Pending = await s33("POST", "/api/expenses", { name: "Suite 40 Store Pending", amount: 7, category: "Shopping", creditCardId: s40Card2Id, due_date: getTorontoOffsetDate(-1), is_paid: false });
  const s40PendingPay = await s33("POST", "/api/expenses", { name: "Payment for Suite 40 Store Card", amount: 15, category: "Debt", targetAccountId: s40Card2Id, due_date: getTorontoOffsetDate(5), is_paid: false });
  const s40Pending2 = await s33("POST", "/api/expenses", { name: "Suite 40 Store Pending Two", amount: 3, category: "Shopping", creditCardId: s40Card2Id, due_date: getTorontoOffsetDate(2), is_paid: false });
  await s33("POST", "/api/expenses/bulk-delete", { ids: [s40Charge.body.id, s40Pending.body.id, s40PendingPay.body.id, s40Pending2.body.id] });
  const s40Archive = await s33("DELETE", `/api/credit-cards/${s40Card2Id}`, { mode: "archive", series: "end" });
  assert(s40Archive.status === 204 && (await s40Bal(s40Card2Id)) === 0, "Archives the store card at $0 after its charge was deleted");
  const s40ArchTrash = await s40Trash();
  const s40ArchCharge = s40ArchTrash.find((r) => r.id === s40Charge.body.id);
  const s40ArchPending = s40ArchTrash.find((r) => r.id === s40Pending.body.id);
  const s40ArchPay = s40ArchTrash.find((r) => r.id === s40PendingPay.body.id);
  assert(
    s40ArchCharge?.archivedAccount === "Suite 40 Store Card" && s40ArchCharge.restoreAction === "refuse" && s40ArchCharge.refuseReason === "balance" &&
      s40ArchPending?.archivedAccount === "Suite 40 Store Card" && s40ArchPending.restoreAction === "moveToChecking" &&
      s40ArchPay?.archivedAccount === "Suite 40 Store Card" && s40ArchPay.restoreAction === "refuse" && s40ArchPay.refuseReason === "nothingToPay",
    "The Trash labels each kind: paid charge refused (balance), unpaid charge moves to Checking, unpaid payment refused (nothing to pay)"
  );
  const s40RestoreArchived = await s33("POST", "/api/expenses/restore", { ids: [s40Charge.body.id] });
  assert(
    s40RestoreArchived.status === 409 && (await s40Bal(s40Card2Id)) === 0 && (await Transaction.findByPk(s40Charge.body.id, { paranoid: false })).deletedAt,
    `Restoring a paid charge onto the archived card is refused (409) and it stays in the Trash (got ${s40RestoreArchived.status})`
  );
  assert(
    /Suite 40 Store Card is archived/.test(s40RestoreArchived.body.error || "") && s40RestoreArchived.body.error.includes("Suite 40 Store Charge"),
    `The refusal names the row and the archived account (got "${s40RestoreArchived.body.error}")`
  );
  const s40Checking = await s40GetChecking();
  const s40CheckingBefore = await s40CheckingBal();
  const s40RestoreUnpaid = await s33("POST", "/api/expenses/restore", { ids: [s40Pending.body.id] });
  const s40PendingRow = await Transaction.findByPk(s40Pending.body.id);
  assert(
    s40RestoreUnpaid.status === 200 && s40RestoreUnpaid.body.restoredCount === 1 &&
      s40RestoreUnpaid.body.moved?.[0]?.archivedAccount === "Suite 40 Store Card" &&
      s40PendingRow.fromAccountId === s40Checking.id && s40PendingRow.isCleared === false && (await s40Bal(s40Card2Id)) === 0,
    "An unpaid charge on the archived card is restored onto Primary Checking, still unpaid, and says why"
  );
  assert((await s40CheckingBal()) === s40CheckingBefore, "Restoring the unpaid bill leaves Checking's balance alone until it is paid");
  // An unpaid payment TO the archived card: archiving ended it, so there is nothing left to pay
  const s40CheckingRowsBefore = await s40Live({ fromAccountId: s40Checking.id });
  const s40PayRestore = await s33("POST", "/api/expenses/restore", { ids: [s40PendingPay.body.id] });
  assert(
    s40PayRestore.status === 409 &&
      s40PayRestore.body.error === "Can't restore 'Payment for Suite 40 Store Card': Suite 40 Store Card is archived, so there's nothing left to pay.",
    `Restoring "Payment for <archived card>" is refused with a plain message (got ${s40PayRestore.status} "${s40PayRestore.body.error}")`
  );
  assert(
    (await s40Live({ fromAccountId: s40Checking.id })) === s40CheckingRowsBefore &&
      (await Transaction.findByPk(s40PendingPay.body.id, { paranoid: false })).deletedAt &&
      (await s40Live({ title: "Payment for Suite 40 Store Card" })) === 0,
    "The refused payment creates no Checking row and stays in the Trash"
  );
  // A mixed Undo: the unpaid charge comes back on Checking, the paid charge and the payment are listed as refused
  const s40Mixed = await s33("POST", "/api/expenses/restore", { ids: [s40Charge.body.id, s40PendingPay.body.id, s40Pending2.body.id] });
  const s40Pend2Row = await Transaction.findByPk(s40Pending2.body.id);
  assert(
    s40Mixed.status === 200 && s40Mixed.body.restoredCount === 1 && s40Mixed.body.moved?.[0]?.id === s40Pending2.body.id &&
      s40Mixed.body.refused?.length === 2 && s40Mixed.body.refused.every((r) => r.archivedAccount === "Suite 40 Store Card") &&
      s40Pend2Row.fromAccountId === s40Checking.id && s40Pend2Row.isCleared === false,
    `A mixed restore brings back what it can and lists the refused rows (got ${JSON.stringify(s40Mixed.body.refused?.map((r) => r.reason))})`
  );
  assert((await s40Bal(s40Card2Id)) === 0, "The archived card's balance never changed");
  const s40Upcoming = await s33("GET", "/api/dashboard");
  assert(
    !(s40Upcoming.body.creditCardSummary || []).some((c) => c.id === s40Card2Id) &&
      (s40Upcoming.body.upcomingBills || []).every((b) => b.fromAccountId !== s40Card2Id),
    "No bill shows on the archived card again"
  );

  // 40.7c Editing a series row onto a date a trashed occurrence holds explains why
  const s40Clash = await s33("POST", "/api/expenses", { name: "Suite 40 Weekly Clash", amount: 5, category: "Other", due_date: s40Today, is_paid: true, recurrence: "weekly" });
  const s40ClashRows = await Transaction.findAll({ where: { recurringGroupId: s40Clash.body.recurringGroupId }, order: [["date", "ASC"]] });
  await s33("DELETE", `/api/expenses/${s40ClashRows[1].id}`);
  const s40ClashPut = await s33("PUT", `/api/expenses/${s40ClashRows[2].id}`, { due_date: s40ClashRows[1].date });
  assert(
    s40ClashPut.status === 409 && s40ClashPut.body.error === `A deleted occurrence of this series in the Trash holds ${s40ClashRows[1].date}. Restore it, or pick another date.`,
    `Moving a row onto a date held by a Trash row says so (got ${s40ClashPut.status} "${s40ClashPut.body.error}")`
  );

  // 40.7b Trash the newest row of a running series, restore it: the series continues with no duplicate date
  const s40Series = await s33("POST", "/api/expenses", { name: "Suite 40 Weekly Class", amount: 9, category: "Other", due_date: s40Today, is_paid: true, recurrence: "weekly" });
  const s40SGroup = s40Series.body.recurringGroupId;
  const s40SRows = await Transaction.findAll({ where: { recurringGroupId: s40SGroup }, order: [["date", "ASC"]] });
  const s40SNewest = s40SRows[s40SRows.length - 1];
  await s33("DELETE", `/api/expenses/${s40SNewest.id}`);
  await s40Generate();
  const s40SRestore = await s33("POST", "/api/expenses/restore", { ids: [s40SNewest.id] });
  await s40Generate({}.transaction, { todayStr: getTorontoOffsetDate(14) });
  const s40SDates = (await Transaction.findAll({ where: { recurringGroupId: s40SGroup }, paranoid: false, order: [["date", "ASC"]] })).map((r) => r.date);
  const s40SUnique = new Set(s40SDates);
  assert(
    s40SRestore.status === 200 && s40SDates.length === s40SUnique.size && s40SDates.includes(s40SNewest.date) &&
      s40SDates[s40SDates.length - 1] === getTorontoOffsetDate(42) && (await s40Live({ recurringGroupId: s40SGroup })) === s40SDates.length,
    `After restoring the newest row the series carries on from it with no duplicate date (got ${s40SDates.join(",")})`
  );

  // 40.8 PUT ?dryRun=1 reports what ending a series would remove, and saves nothing (R4)
  const s40Rent = await s33("POST", "/api/expenses", { name: "Suite 40 Weekly Rent", amount: 12, category: "Essentials", due_date: s40Today, is_paid: true, recurrence: "weekly" });
  const s40RentGroup = s40Rent.body.recurringGroupId;
  const s40Dry = await s33("PUT", `/api/expenses/${s40Rent.body.id}?dryRun=1`, { recurrence: "none" });
  assert(
    s40Dry.status === 200 && s40Dry.body.dryRun === true && s40Dry.body.seriesEnded === true &&
      s40Dry.body.removedUpcomingCount === 4 && s40Dry.body.removedUpcomingTotal === 48,
    `Dry run: ending the series removes 4 upcoming charges ($48.00) (got ${JSON.stringify({ e: s40Dry.body.seriesEnded, n: s40Dry.body.removedUpcomingCount, t: s40Dry.body.removedUpcomingTotal })})`
  );
  const s40RentAfterDry = await Transaction.findAll({ where: { recurringGroupId: s40RentGroup } });
  assert(s40RentAfterDry.length === 5 && s40RentAfterDry.every((r) => r.recurrence === "weekly"), "The dry run changed nothing");
  const s40Future = await s33("POST", "/api/expenses", { name: "Suite 40 Future Lessons", amount: 8, category: "Other", due_date: getTorontoOffsetDate(3), is_paid: false, recurrence: "weekly" });
  const s40FutureDry = await s33("PUT", `/api/expenses/${s40Future.body.id}?dryRun=1`, { recurrence: "none" });
  assert(
    s40FutureDry.body.seriesEnded === true && s40FutureDry.body.removedUpcomingCount === 3 && s40FutureDry.body.removedUpcomingTotal === 24,
    `Dry run on the first row of a series that has not started yet also ends it (got ${s40FutureDry.body.removedUpcomingCount})`
  );
  const s40RentRows = s40RentAfterDry.sort((a, b) => (a.date < b.date ? -1 : 1));
  const s40LaterDry = await s33("PUT", `/api/expenses/${s40RentRows[2].id}?dryRun=1`, { recurrence: "none" });
  assert(s40LaterDry.body.seriesEnded === false && s40LaterDry.body.removedUpcomingCount === 0, "Dry run on a later occurrence reports that only that row changes");
  const s40BadDry = await s33("PUT", `/api/expenses/${s40Rent.body.id}?dryRun=maybe`, { recurrence: "none" });
  assert(s40BadDry.status === 400, "dryRun only accepts 0/1/true/false (400)");
  // Ending for real: the 4 upcoming rows are removed for good, and a Trash row of the series stops recurring
  await s33("DELETE", `/api/expenses/${s40RentRows[4].id}`);
  const s40End = await s33("PUT", `/api/expenses/${s40Rent.body.id}`, { recurrence: "none" });
  assert(s40End.status === 200 && s40End.body.seriesEnded === true && s40End.body.removedUpcomingCount === 3 && s40End.body.removedUpcomingTotal === 36, `Ending the series removes the 3 live upcoming rows (got ${s40End.body.removedUpcomingCount})`);
  const s40TrashedRent = await Transaction.findByPk(s40RentRows[4].id, { paranoid: false });
  assert(s40TrashedRent.recurrence === "none" && !(await s40Trash()).some((r) => [s40RentRows[1].id, s40RentRows[2].id].includes(r.id)), "Removed upcoming rows skip the Trash, and the trashed one stops recurring");
  await s33("POST", "/api/expenses/restore", { ids: [s40RentRows[4].id] });
  await s40Generate();
  assert((await s40Live({ recurringGroupId: s40RentGroup })) === 2, "Restoring a row of an ended series does not restart it");

  // Cleanup
  const s40AccountIds = [s40CardId, s40GoalId, s40LoanId, s40Card2Id];
  await Transaction.destroy({ where: { [Op.or]: [{ title: { [Op.like]: "Suite 40 %" } }, { title: { [Op.like]: "%Suite 40 %" } }, { fromAccountId: s40AccountIds }, { toAccountId: s40AccountIds }] }, force: true });
  await Account.destroy({ where: { id: s40AccountIds } });

  // --- Suite 41: A One-time edit to a later row does not end its series ---
  console.log("\n--- Suite 41: A One-time edit to a later row does not end its series ---");
  const { createRecurringExpenses: s41Generate, endSeriesStoppedByNewestRow: s41EndStopped } = require("../routes/recurring");
  const { getForecast: s41Forecast } = require("../services/forecastService");
  const s41Rows = (groupId) =>
    Transaction.findAll({ where: { recurringGroupId: groupId }, paranoid: false, order: [["date", "ASC"]] });
  const s41Subs = async () => (await s33("GET", "/api/subscriptions")).body.subscriptions || [];

  // 41.1 Weekly series: the newest upcoming row set to One-time changes only itself
  const s41Gym = await s33("POST", "/api/expenses", { name: "Suite 41 Weekly Gym", amount: 9, category: "Other", due_date: getTorontoOffsetDate(0), is_paid: true, recurrence: "weekly" });
  const s41GymGroup = s41Gym.body.recurringGroupId;
  const s41GymBefore = await s41Rows(s41GymGroup);
  const s41GymNewest = s41GymBefore[s41GymBefore.length - 1];
  assert(s41GymNewest.date === getTorontoOffsetDate(28), `The series has generated up to ${getTorontoOffsetDate(28)} (got ${s41GymNewest.date})`);
  const s41GymDry = await s33("PUT", `/api/expenses/${s41GymNewest.id}?dryRun=1`, { recurrence: "none", amount: 15 });
  assert(
    s41GymDry.status === 200 && s41GymDry.body.seriesEnded === false && s41GymDry.body.removedUpcomingCount === 0,
    `Dry run on the newest upcoming row reports that the series continues (got ${JSON.stringify({ e: s41GymDry.body.seriesEnded, n: s41GymDry.body.removedUpcomingCount })})`
  );
  const s41GymPut = await s33("PUT", `/api/expenses/${s41GymNewest.id}`, { recurrence: "none", amount: 15 });
  assert(s41GymPut.status === 200 && s41GymPut.body.seriesEnded === false && s41GymPut.body.removedUpcomingCount === 0, "Saving it changes only that row");
  assert(
    (await s41Subs()).some((sub) => sub.recurringGroupId === s41GymGroup && sub.cadence === "weekly" && sub.latestAmount === 9),
    "Subscriptions still lists the series as weekly at $9.00"
  );
  const s41Fc = await s41Forecast(60);
  assert(
    s41Fc.days.some((d) => d.date === getTorontoOffsetDate(35) && d.items.some((i) => i.title === "Suite 41 Weekly Gym")),
    "The forecast still projects the series past the One-time row"
  );
  await s41Generate(null, { todayStr: getTorontoOffsetDate(14) });
  const s41GymAfter = await s41Rows(s41GymGroup);
  const s41GymDates = s41GymAfter.map((r) => r.date);
  const s41GymEdited = s41GymAfter.find((r) => r.id === s41GymNewest.id);
  assert(
    s41GymDates.includes(getTorontoOffsetDate(35)) && s41GymDates.includes(getTorontoOffsetDate(42)) &&
      s41GymAfter.filter((r) => r.date > getTorontoOffsetDate(28)).every((r) => r.recurrence === "weekly" && parseFloat(r.amount) === 9),
    `Later weekly rows keep coming at the series amount (got ${s41GymDates.join(",")})`
  );
  assert(
    s41GymEdited.recurrence === "none" && parseFloat(s41GymEdited.amount) === 15 &&
      s41GymDates.filter((d) => d === getTorontoOffsetDate(28)).length === 1 && new Set(s41GymDates).size === s41GymDates.length,
    "The edited row stays One-time at $15.00, with no duplicate on its date"
  );

  // 41.2 Ending the series through its current occurrence: nothing more is generated
  const s41Club = await s33("POST", "/api/expenses", { name: "Suite 41 Weekly Club", amount: 6, category: "Other", due_date: getTorontoOffsetDate(0), is_paid: true, recurrence: "weekly" });
  const s41ClubGroup = s41Club.body.recurringGroupId;
  const s41ClubRows = await s41Rows(s41ClubGroup);
  // A later row was set to One-time first, and another one is in the Trash
  await s33("PUT", `/api/expenses/${s41ClubRows[2].id}`, { recurrence: "none" });
  await s33("DELETE", `/api/expenses/${s41ClubRows[3].id}`);
  const s41ClubEnd = await s33("PUT", `/api/expenses/${s41Club.body.id}`, { recurrence: "none" });
  await s41Generate(null, { todayStr: getTorontoOffsetDate(14) });
  const s41ClubAfter = await s41Rows(s41ClubGroup);
  assert(
    s41ClubEnd.body.seriesEnded === true && s41ClubAfter.every((r) => r.recurrence === "none") &&
      (await Transaction.count({ where: { recurringGroupId: s41ClubGroup } })) === 1,
    `Ending the series through its current occurrence stops every row, Trash included, and nothing more is generated (got ${s41ClubAfter.map((r) => `${r.date}:${r.recurrence}`).join(",")})`
  );

  // 41.3 Cancelling a subscription whose newest row is One-time: nothing more
  const s41Stream = await s33("POST", "/api/expenses", { name: "Suite 41 Streaming", amount: 20, category: "Subscription", due_date: getTorontoOffsetDate(0), is_paid: true, recurrence: "weekly" });
  const s41StreamGroup = s41Stream.body.recurringGroupId;
  const s41StreamRows = await s41Rows(s41StreamGroup);
  await s33("PUT", `/api/expenses/${s41StreamRows[s41StreamRows.length - 1].id}`, { recurrence: "none" });
  const s41Cancel = await s33("POST", `/api/subscriptions/${s41StreamGroup}/cancel`);
  await s41Generate(null, { todayStr: getTorontoOffsetDate(14) });
  assert(
    s41Cancel.status === 200 && (await Transaction.count({ where: { recurringGroupId: s41StreamGroup } })) === 1 &&
      (await s41Rows(s41StreamGroup)).every((r) => r.recurrence === "none") &&
      !(await s41Subs()).some((sub) => sub.recurringGroupId === s41StreamGroup),
    "A cancelled subscription generates nothing more and is no longer listed"
  );

  // 41.3b Archiving a card with "end": every row of its series stops recurring, Trash included
  const s41Card = await s33("POST", "/api/credit-cards", { name: "Suite 41 Card", creditLimit: 500, currentBalance: 0 });
  const s41CardId = s41Card.body.id;
  const s41OnCard = await s33("POST", "/api/expenses", { name: "Suite 41 Card Plan", amount: 4, category: "Other", creditCardId: s41CardId, due_date: getTorontoOffsetDate(1), is_paid: false, recurrence: "weekly" });
  const s41OnCardGroup = s41OnCard.body.recurringGroupId;
  const s41OnCardRows = await s41Rows(s41OnCardGroup);
  await s33("DELETE", `/api/expenses/${s41OnCardRows[1].id}`);
  const s41Archive = await s33("DELETE", `/api/credit-cards/${s41CardId}`, { mode: "archive", series: "end" });
  const s41Trashed = await Transaction.findByPk(s41OnCardRows[1].id, { paranoid: false });
  assert(
    [200, 204].includes(s41Archive.status) && s41Trashed?.recurrence === "none",
    `Archiving the card ends its series, including the row in the Trash (got ${s41Archive.status}, ${s41Trashed?.recurrence})`
  );

  // 41.4 The anchor day is kept: a month-end series whose newest row is One-time
  const s41RentGroup = require("crypto").randomUUID();
  await Transaction.bulkCreate([
    { title: "Suite 41 Month-End Rent", amount: 100, date: `${FUTURE_YEAR}-01-31`, type: "EXPENSE", category: "Essentials", isCleared: true, recurrence: "monthly", recurringGroupId: s41RentGroup },
    { title: "Suite 41 Month-End Rent", amount: 130, date: `${FUTURE_YEAR}-02-28`, type: "EXPENSE", category: "Essentials", isCleared: false, recurrence: "none", recurringGroupId: s41RentGroup },
  ]);
  await s41Generate(null, { todayStr: `${FUTURE_YEAR}-03-05` });
  const s41RentRows = await s41Rows(s41RentGroup);
  assert(
    s41RentRows.length === 3 && s41RentRows[2].date === `${FUTURE_YEAR}-03-31` && parseFloat(s41RentRows[2].amount) === 100 &&
      s41RentRows[2].recurrence === "monthly" && s41RentRows[1].recurrence === "none",
    `After a One-time Feb 28 row the series continues on Mar 31 at $100.00 (got ${s41RentRows.map((r) => `${r.date}:${r.amount}:${r.recurrence}`).join(",")})`
  );

  // 41.5 One-off migration: series that stopped under the old rule (newest row One-time) end for good
  // Deliberately in the past: an old series that stopped under the old rule
  const s41OldGroup = require("crypto").randomUUID();
  const [, , s41OldTrashed] = await Transaction.bulkCreate([
    { title: "Suite 41 Old Stopped", amount: 5, date: "2026-01-01", type: "EXPENSE", category: "Other", isCleared: true, recurrence: "weekly", recurringGroupId: s41OldGroup },
    { title: "Suite 41 Old Stopped", amount: 5, date: "2026-01-08", type: "EXPENSE", category: "Other", isCleared: true, recurrence: "none", recurringGroupId: s41OldGroup },
    { title: "Suite 41 Old Stopped", amount: 5, date: "2026-01-15", type: "EXPENSE", category: "Other", isCleared: true, recurrence: "weekly", recurringGroupId: s41OldGroup, deletedAt: new Date() },
  ]);
  const s41Ended = await s41EndStopped();
  await s41Generate(null, { todayStr: getTorontoOffsetDate(0) });
  const s41OldRows = await s41Rows(s41OldGroup);
  assert(
    s41Ended.includes("Suite 41 Old Stopped") && s41OldRows.length === 3 && s41OldRows.every((r) => r.recurrence === "none") &&
      (await Transaction.findByPk(s41OldTrashed.id, { paranoid: false })).deletedAt,
    `The migration ends it (Trash row included) so no missed weeks are backfilled (got ${s41OldRows.length} rows)`
  );
  assert(
    (await s41Rows(s41GymGroup)).filter((r) => r.recurrence === "weekly").length >= 4,
    "The migration leaves a running series alone"
  );

  // 41.6 The migration runs in one transaction; until it has, the generator creates nothing
  const { runSeriesEndMigration: s41RunMigration, SERIES_END_MIGRATION_KEY: s41MigKey } = require("../routes/recurring");
  const s41MigGroup = require("crypto").randomUUID();
  const s41MigRow = await Transaction.create({ title: "Suite 41 Migration Probe", amount: 3, date: getTorontoOffsetDate(0), type: "EXPENSE", category: "Other", isCleared: true, recurrence: "weekly", recurringGroupId: s41MigGroup });
  await Setting.destroy({ where: { key: s41MigKey } });
  let s41MigErr = null;
  try {
    await s41RunMigration(async (dbTx) => {
      await Transaction.update({ recurrence: "none" }, { where: { id: s41MigRow.id }, transaction: dbTx });
      throw new Error("Suite 41 migration failure");
    });
  } catch (err) {
    s41MigErr = err;
  }
  await s41Generate(null);
  assert(
    s41MigErr?.message === "Suite 41 migration failure" && (await Setting.findByPk(s41MigKey)) === null &&
      (await Transaction.findByPk(s41MigRow.id)).recurrence === "weekly",
    "A migration that throws rolls back its changes and leaves the flag unset"
  );
  assert((await Transaction.count({ where: { recurringGroupId: s41MigGroup } })) === 1, "Until the migration has run, the generator creates nothing");
  const s41Trigger = await s33("POST", "/api/recurring/trigger-recurring");
  assert(s41Trigger.status === 503 && s41Trigger.body.skipped === true, `The cron trigger reports the skip instead of success (got ${s41Trigger.status})`);
  const s41MigCount = await s41RunMigration();
  await s41Generate(null);
  assert(
    Array.isArray(s41MigCount) && (await Setting.findByPk(s41MigKey))?.value === "true" &&
      (await Transaction.count({ where: { recurringGroupId: s41MigGroup } })) > 1,
    `Once it has run, the flag is set and generation resumes (ended ${s41MigCount?.length})`
  );
  assert((await s41RunMigration()) === null, "The migration runs only once");

  // 41.7 Restarting an ended series (a row set back to recurring) does not backfill
  const { getPrimaryCheckingAccount: s41GetChecking, getCalculatedCheckingBalance: s41CheckingCalc } = require("../services/checkingService");
  const s41CheckingBal = async () => s41CheckingCalc(await s41GetChecking(), getTorontoOffsetDate(0));
  const s41FirstOnOrAfterToday = (fromDate, recurrence) => {
    const anchor = Number(fromDate.split("-")[2]);
    let step = 1;
    let next = getNextOccurrenceDate(fromDate, recurrence, step, anchor);
    while (next < getTorontoOffsetDate(0)) next = getNextOccurrenceDate(fromDate, recurrence, ++step, anchor);
    return next;
  };
  // Monthly income stopped about two months ago, set back to monthly today
  const s41PayGroup = require("crypto").randomUUID();
  const s41PayChecking = await s41GetChecking();
  const [, s41PayLast] = await Transaction.bulkCreate([
    { title: "Suite 41 Side Pay", amount: 500, date: getTorontoOffsetDate(-100), type: "INCOME", category: "Income", isCleared: true, recurrence: "none", recurringGroupId: s41PayGroup, toAccountId: s41PayChecking.id },
    { title: "Suite 41 Side Pay", amount: 500, date: getTorontoOffsetDate(-70), type: "INCOME", category: "Income", isCleared: true, recurrence: "none", recurringGroupId: s41PayGroup, toAccountId: s41PayChecking.id },
  ]);
  const s41PayBalBefore = await s41CheckingBal();
  const s41PayPut = await s33("PUT", `/api/expenses/${s41PayLast.id}`, { recurrence: "monthly" });
  const s41PayRows = await s41Rows(s41PayGroup);
  const s41PayNext = s41FirstOnOrAfterToday(getTorontoOffsetDate(-70), "monthly");
  assert(
    s41PayPut.status === 200 && s41PayRows.length === 3 && s41PayRows[2].date === s41PayNext &&
      !s41PayRows.some((r) => r.date > getTorontoOffsetDate(-70) && r.date < getTorontoOffsetDate(0)),
    `A restarted monthly income series starts at ${s41PayNext}, with no missed months (got ${s41PayRows.map((r) => r.date).join(",")})`
  );
  assert(
    s41PayRows.filter((r) => r.date < getTorontoOffsetDate(0)).length === 2 && (await s41CheckingBal()) === s41PayBalBefore,
    "No past income is generated as received, and Checking is unchanged"
  );
  // Weekly expense stopped three weeks ago, set back to weekly: no overdue bills
  const s41BillGroup = require("crypto").randomUUID();
  const [, s41BillLast] = await Transaction.bulkCreate([
    { title: "Suite 41 Cleaner", amount: 40, date: getTorontoOffsetDate(-30), type: "EXPENSE", category: "Other", isCleared: true, recurrence: "none", recurringGroupId: s41BillGroup },
    { title: "Suite 41 Cleaner", amount: 40, date: getTorontoOffsetDate(-23), type: "EXPENSE", category: "Other", isCleared: true, recurrence: "none", recurringGroupId: s41BillGroup },
  ]);
  await s33("PUT", `/api/expenses/${s41BillLast.id}`, { recurrence: "weekly" });
  const s41BillRows = await s41Rows(s41BillGroup);
  assert(
    s41BillRows[2]?.date === s41FirstOnOrAfterToday(getTorontoOffsetDate(-23), "weekly") &&
      !s41BillRows.some((r) => !r.isCleared && r.date < getTorontoOffsetDate(0)),
    `A restarted weekly expense series has no overdue backfill (got ${s41BillRows.map((r) => r.date).join(",")})`
  );
  // A One-time row set back to recurring while the series still runs is not a restart
  await s33("PUT", `/api/expenses/${s41GymNewest.id}`, { recurrence: "weekly" });
  assert(
    (await Setting.findByPk(`recurring_restart_from:${s41GymGroup}`)) === null &&
      (await Setting.findByPk(`recurring_restart_from:${s41BillGroup}`))?.value === getTorontoOffsetDate(0),
    "Only a series with no recurring row left is marked as restarted"
  );
  await Setting.destroy({ where: { key: [`recurring_restart_from:${s41PayGroup}`, `recurring_restart_from:${s41BillGroup}`] } });

  // Cleanup
  await Transaction.destroy({ where: { [Op.or]: [{ title: { [Op.like]: "Suite 41 %" } }, { fromAccountId: s41CardId }, { toAccountId: s41CardId }] }, force: true });
  await Account.destroy({ where: { id: s41CardId } });

  // --- Suite 42: End series for any recurring series ---
  console.log("\n--- Suite 42: End series for any recurring series ---");
  const { createRecurringExpenses: s42Generate } = require("../routes/recurring");
  const { getPrimaryCheckingAccount: s42GetChecking, getCalculatedCheckingBalance: s42CheckingCalc } = require("../services/checkingService");
  const s42Today = getTorontoOffsetDate(0);
  const s42Rows = (where) => Transaction.findAll({ where, paranoid: false, order: [["date", "ASC"]] });
  const s42Count = (where) => Transaction.count({ where });
  const s42End = (id, body = {}) => s33("POST", `/api/recurring/${id}/end`, body);
  const s42CheckingBal = async () => s42CheckingCalc(await s42GetChecking(), s42Today);

  // 42.1 An income series (paycheque) ends: no more paycheques, Checking unchanged
  const s42Pay = await s33("POST", "/api/paycheques", { name: "Suite 42 Paycheque", amount: 1000, payment_date: getTorontoOffsetDate(-14), recurrence: "bi-weekly" });
  const s42PayGroup = (await Transaction.findByPk(s42Pay.body.id)).recurringGroupId;
  const s42PayFuture = (await s42Rows({ recurringGroupId: s42PayGroup })).filter((r) => r.date > s42Today);
  const s42BalBefore = await s42CheckingBal();
  const s42PayEnd = await s42End(s42PayGroup);
  await s42Generate(null, { todayStr: getTorontoOffsetDate(45) });
  const s42PayAfter = await s42Rows({ recurringGroupId: s42PayGroup });
  assert(
    s42Pay.status === 201 && s42PayGroup && s42PayFuture.length > 0 && s42PayEnd.status === 200 &&
      s42PayEnd.body.seriesEnded === true && s42PayEnd.body.removedUpcomingCount === s42PayFuture.length &&
      s42PayEnd.body.removedUpcomingTotal === 1000 * s42PayFuture.length,
    `Ending a paycheque series removes its ${s42PayFuture.length} upcoming paycheques (got ${JSON.stringify(s42PayEnd.body)})`
  );
  assert(
    s42PayAfter.every((r) => r.recurrence === "none" && r.date <= s42Today) && (await s42CheckingBal()) === s42BalBefore,
    `No more paycheques are generated and Checking is unchanged (got ${s42PayAfter.map((r) => r.date).join(",")})`
  );

  // 42.2 Transfer series: a goal contribution and a card payment
  const s42Goal = await s33("POST", "/api/savings-goals", { name: "Suite 42 Fund", target_amount: 1000, current_amount: 0 });
  const s42Card = await s33("POST", "/api/credit-cards", { name: "Suite 42 Card", creditLimit: 1000, currentBalance: 0 });
  const s42GoalId = s42Goal.body.id;
  const s42CardId = s42Card.body.id;
  // A recurring goal contribution is a TRANSFER from Checking to the goal
  const s42ContribGroup = require("crypto").randomUUID();
  await Transaction.create({ title: "Suite 42 Weekly Saving", amount: 50, date: getTorontoOffsetDate(3), type: "TRANSFER", category: "Savings Transfer", isCleared: false, recurrence: "weekly", recurringGroupId: s42ContribGroup, fromAccountId: (await s42GetChecking()).id, toAccountId: s42GoalId });
  await s42Generate(null);
  const s42Contrib = { body: { recurringGroupId: s42ContribGroup } };
  const s42CardPay = await s33("POST", "/api/expenses", { name: "Payment for Suite 42 Card", amount: 25, category: "Debt", targetAccountId: s42CardId, due_date: getTorontoOffsetDate(2), is_paid: false, recurrence: "weekly" });
  const s42GoalCard = async () => ((await s33("GET", "/api/savings-goals")).body || []).find((g) => g.id === s42GoalId);
  const s42GoalBefore = await s42GoalCard();
  assert(
    s42GoalBefore?.recurringContribution?.recurringGroupId === s42ContribGroup &&
      s42GoalBefore.recurringContribution.amount === 50 && s42GoalBefore.recurringContribution.recurrence === "weekly",
    `The goal lists its running contribution series ($50 weekly) (got ${JSON.stringify(s42GoalBefore?.recurringContribution)})`
  );
  for (const [label, created] of [["goal contribution", s42Contrib], ["card payment", s42CardPay]]) {
    const groupId = created.body.recurringGroupId;
    const before = await s42Rows({ recurringGroupId: groupId });
    const ended = await s42End(groupId);
    await s42Generate(null, { todayStr: getTorontoOffsetDate(30) });
    const after = await s42Rows({ recurringGroupId: groupId });
    assert(
      before.length > 1 && before[0].type === "TRANSFER" && ended.status === 200 &&
        ended.body.removedUpcomingCount === before.length && after.length === 0,
      `Ending a ${label} series removes its ${before.length} upcoming transfers and nothing more is generated (got ${before[0]?.type}, ${JSON.stringify(ended.body)}, ${after.length} rows)`
    );
  }

  assert((await s42GoalCard())?.recurringContribution === null, "Once ended, the goal no longer lists it");

  // 42.3 A series whose current row is already One-time can still be ended
  const s42OddGroup = require("crypto").randomUUID();
  await Transaction.bulkCreate([
    { title: "Suite 42 Odd Current", amount: 7, date: getTorontoOffsetDate(-7), type: "EXPENSE", category: "Other", isCleared: true, recurrence: "weekly", recurringGroupId: s42OddGroup },
    { title: "Suite 42 Odd Current", amount: 7, date: s42Today, type: "EXPENSE", category: "Other", isCleared: true, recurrence: "none", recurringGroupId: s42OddGroup },
    { title: "Suite 42 Odd Current", amount: 7, date: getTorontoOffsetDate(7), type: "EXPENSE", category: "Other", isCleared: false, recurrence: "weekly", recurringGroupId: s42OddGroup },
  ]);
  // 42.4 The dry run reports and changes nothing
  const s42Dry = await s42End(s42OddGroup, { dryRun: true });
  const s42OddDry = await s42Rows({ recurringGroupId: s42OddGroup });
  assert(
    s42Dry.status === 200 && s42Dry.body.dryRun === true && s42Dry.body.seriesEnded === true &&
      s42Dry.body.removedUpcomingCount === 1 && s42Dry.body.removedUpcomingTotal === 7 &&
      s42OddDry.length === 3 && s42OddDry.filter((r) => r.recurrence === "weekly").length === 2,
    `Dry run: removes 1 upcoming charge ($7.00) and changes nothing (got ${JSON.stringify(s42Dry.body)})`
  );
  const s42Odd = await s42End(s42OddGroup);
  await s42Generate(null, { todayStr: getTorontoOffsetDate(14) });
  const s42OddAfter = await s42Rows({ recurringGroupId: s42OddGroup });
  assert(
    s42Odd.status === 200 && s42OddAfter.length === 2 && s42OddAfter.every((r) => r.recurrence === "none" && r.date <= s42Today),
    "A series whose current row is already One-time ends: past and paid rows stay, nothing more is generated"
  );
  assert((await s42End("not-a-uuid")).status === 400 && (await s42End(require("crypto").randomUUID())).status === 404, "A bad id is 400 and an unknown series is 404");

  // 42.5 Subscriptions cancel still works, now through the shared path
  const s42Sub = await s33("POST", "/api/expenses", { name: "Suite 42 Music", amount: 11, category: "Subscription", due_date: s42Today, is_paid: true, recurrence: "weekly" });
  const s42SubGroup = s42Sub.body.recurringGroupId;
  const s42SubUpcoming = (await s42Rows({ recurringGroupId: s42SubGroup })).filter((r) => r.date > s42Today).length;
  const s42Cancel = await s33("POST", `/api/subscriptions/${s42SubGroup}/cancel`);
  assert(
    s42Cancel.status === 200 && s42Cancel.body.deletedRows === s42SubUpcoming && s42Cancel.body.cancelledRows === 1 &&
      (await s42Rows({ recurringGroupId: s42SubGroup })).every((r) => r.recurrence === "none"),
    `Cancelling a subscription removes its ${s42SubUpcoming} upcoming charges and stops the rest (got ${JSON.stringify(s42Cancel.body)})`
  );

  // 42.6 Restoring a trashed row of an ended series does not restart it
  const s42Gym = await s33("POST", "/api/expenses", { name: "Suite 42 Gym", amount: 9, category: "Other", due_date: s42Today, is_paid: true, recurrence: "weekly" });
  const s42GymGroup = s42Gym.body.recurringGroupId;
  await s33("DELETE", `/api/expenses/${s42Gym.body.id}`);
  await s42End(s42GymGroup);
  const s42GymRestore = await s33("POST", "/api/expenses/restore", { ids: [s42Gym.body.id] });
  await s42Generate(null, { todayStr: getTorontoOffsetDate(14) });
  const s42GymAfter = await s42Rows({ recurringGroupId: s42GymGroup });
  assert(
    s42GymRestore.status === 200 && s42GymAfter.length === 1 && s42GymAfter[0].recurrence === "none",
    `Restoring a Trash row of an ended series does not restart it (got ${s42GymAfter.length} rows)`
  );

  // 42.7 An older series (saved without a group id, given one at boot by legacy_series_ids_v1) ends
  // when its current row is set to One-time (review R1)
  const { assignLegacySeriesIds: s42AssignLegacy } = require("../routes/recurring");
  const s42Legacy = await Transaction.bulkCreate([
    { title: "Suite 42 Legacy Gym", amount: 5, date: getTorontoOffsetDate(-14), type: "EXPENSE", category: "Other", isCleared: true, recurrence: "weekly" },
    { title: "Suite 42 Legacy Gym", amount: 5, date: getTorontoOffsetDate(-7), type: "EXPENSE", category: "Other", isCleared: true, recurrence: "weekly" },
    { title: "Suite 42 Legacy Gym", amount: 5, date: s42Today, type: "EXPENSE", category: "Other", isCleared: true, recurrence: "weekly" },
  ]);
  await s42AssignLegacy();
  const s42LegacyPut = await s33("PUT", `/api/expenses/${s42Legacy[2].id}`, { recurrence: "none" });
  await s42Generate(null, { todayStr: s42Today });
  const s42LegacyAfter = await s42Rows({ title: "Suite 42 Legacy Gym" });
  assert(
    s42LegacyPut.body.seriesEnded === true && s42LegacyAfter.length === 3 && s42LegacyAfter.every((r) => r.recurrence === "none"),
    `A series without a group id ends through its current row (got ${s42LegacyAfter.map((r) => `${r.date}:${r.recurrence}`).join(",")})`
  );

  // 42.8 The newest row moved earlier and set to One-time: its old date is not charged again
  const s42Week = await s33("POST", "/api/expenses", { name: "Suite 42 Weekly Box", amount: 9, category: "Other", due_date: s42Today, is_paid: true, recurrence: "weekly" });
  const s42WeekGroup = s42Week.body.recurringGroupId;
  const s42WeekRows = await s42Rows({ recurringGroupId: s42WeekGroup });
  const s42WeekNewest = s42WeekRows[s42WeekRows.length - 1];
  const s42Moved = getTorontoOffsetDate(26);
  const s42MovePut = await s33("PUT", `/api/expenses/${s42WeekNewest.id}`, { recurrence: "none", due_date: s42Moved });
  await s42Generate(null, { todayStr: getTorontoOffsetDate(7) });
  const s42WeekDates = (await s42Rows({ recurringGroupId: s42WeekGroup })).map((r) => r.date);
  assert(
    s42MovePut.status === 200 && s42WeekNewest.date === getTorontoOffsetDate(28) &&
      !s42WeekDates.includes(getTorontoOffsetDate(28)) && s42WeekDates.includes(s42Moved) && s42WeekDates.includes(getTorontoOffsetDate(35)),
    `Moving the newest row to ${s42Moved} as One-time leaves its old date empty, and the series continues a week later (got ${s42WeekDates.join(",")})`
  );
  const { getForecast: s42Forecast } = require("../services/forecastService");
  const s42Fc = await s42Forecast(60);
  assert(
    !s42Fc.days.some((d) => d.date === getTorontoOffsetDate(28) && d.items.some((i) => i.title === "Suite 42 Weekly Box")),
    "The forecast does not project the vacated date either"
  );

  // 42.9 Correcting a mistyped date (move away and back) drops no occurrence (review R2)
  const s42Fix = await s33("POST", "/api/expenses", { name: "Suite 42 Weekly Fix", amount: 9, category: "Other", due_date: s42Today, is_paid: true, recurrence: "weekly" });
  const s42FixGroup = s42Fix.body.recurringGroupId;
  const s42FixRows = await s42Rows({ recurringGroupId: s42FixGroup });
  const s42FixNewest = s42FixRows[s42FixRows.length - 1];
  await s33("PUT", `/api/expenses/${s42FixNewest.id}`, { due_date: getTorontoOffsetDate(45) });
  await s33("PUT", `/api/expenses/${s42FixNewest.id}`, { due_date: getTorontoOffsetDate(28) });
  // A second row moved onto a future slot and back as well
  await s33("PUT", `/api/expenses/${s42FixRows[3].id}`, { due_date: getTorontoOffsetDate(35) });
  await s33("PUT", `/api/expenses/${s42FixRows[3].id}`, { due_date: getTorontoOffsetDate(21) });
  await s42Generate(null, { todayStr: getTorontoOffsetDate(20) });
  const s42FixDates = (await s42Rows({ recurringGroupId: s42FixGroup })).map((r) => r.date);
  assert(
    [21, 28, 35, 42, 49].every((d) => s42FixDates.includes(getTorontoOffsetDate(d))) &&
      (await Setting.findByPk(`recurring_vacated:${s42FixGroup}`)) === null,
    `Moving rows away and back leaves every weekly slot (got ${s42FixDates.join(",")})`
  );

  // 42.10 A plain one-off row is not a series: End series and Subscriptions cancel touch nothing
  const s42Plain = await Transaction.bulkCreate([
    { title: "Suite 42 Probe Rent", amount: 50, date: getTorontoOffsetDate(-3), type: "EXPENSE", category: "Other", isCleared: true, recurrence: "none" },
    { title: "Suite 42 Probe Rent", amount: 50, date: getTorontoOffsetDate(10), type: "EXPENSE", category: "Other", isCleared: false, recurrence: "none" },
    { title: "Suite 42 Probe Rent", amount: 50, date: getTorontoOffsetDate(40), type: "EXPENSE", category: "Other", isCleared: false, recurrence: "none" },
  ]);
  const s42PlainEnd = await s42End(s42Plain[0].id);
  const s42PlainCancel = await s33("POST", `/api/subscriptions/${s42Plain[0].id}/cancel`);
  assert(
    s42PlainEnd.status === 404 && s42PlainCancel.status === 404 && (await s42Count({ title: "Suite 42 Probe Rent" })) === 3,
    `Ending a plain one-off row is 404 and removes no same-titled bill (got ${s42PlainEnd.status}/${s42PlainCancel.status})`
  );
  // A one-off row without a group id is a single row, even next to a same-titled series that has one
  const s42Club = await s33("POST", "/api/expenses", { name: "Suite 42 Club", amount: 6, category: "Other", due_date: getTorontoOffsetDate(-7), is_paid: true, recurrence: "weekly" });
  const s42ClubOneOff = await Transaction.create({ title: "Suite 42 Club", amount: 60, date: getTorontoOffsetDate(12), type: "EXPENSE", category: "Other", isCleared: false, recurrence: "none" });
  const s42ClubOneOffEnd = await s42End(s42ClubOneOff.id);
  const s42ClubEnd = await s42End(s42Club.body.recurringGroupId);
  assert(
    s42ClubOneOffEnd.status === 404 && s42ClubEnd.status === 200 && s42ClubEnd.body.removedUpcomingCount >= 1 &&
      (await Transaction.findByPk(s42ClubOneOff.id)) !== null,
    `Ending the series keeps the same-titled one-off bill, which is not part of it (got ${s42ClubOneOffEnd.status}, ${s42ClubEnd.body.removedUpcomingCount})`
  );

  // 42.11 Ending a series that has already ended changes nothing and says so
  const s42Done = await s33("POST", "/api/expenses", { name: "Suite 42 Done", amount: 4, category: "Other", due_date: s42Today, is_paid: true, recurrence: "weekly" });
  const s42DoneGroup = s42Done.body.recurringGroupId;
  await s42End(s42DoneGroup);
  const s42DoneLater = await Transaction.create({ title: "Suite 42 Done", amount: 4, date: getTorontoOffsetDate(9), type: "EXPENSE", category: "Other", isCleared: false, recurrence: "none", recurringGroupId: s42DoneGroup });
  const s42Again = await s42End(s42DoneGroup);
  assert(
    s42Again.status === 200 && s42Again.body.alreadyEnded === true && s42Again.body.seriesEnded === false &&
      (await Transaction.findByPk(s42DoneLater.id)) !== null,
    `Ending it again reports alreadyEnded and keeps its later One-time row (got ${JSON.stringify(s42Again.body)})`
  );

  // Cleanup
  const s42AccountIds = [s42GoalId, s42CardId];
  await Transaction.destroy({ where: { [Op.or]: [{ title: { [Op.like]: "Suite 42 %" } }, { title: { [Op.like]: "%Suite 42 %" } }, { fromAccountId: s42AccountIds }, { toAccountId: s42AccountIds }] }, force: true });
  await Account.destroy({ where: { id: s42AccountIds } });
  await Setting.destroy({ where: { key: { [Op.like]: "recurring_%:%" } } });

  // --- Suite 43: Older series (no group id) get a series id at boot ---
  console.log("\n--- Suite 43: Older series (no group id) get a series id at boot ---");
  const {
    createRecurringExpenses: s43Generate,
    runLegacySeriesIdMigration: s43RunMigration,
    LEGACY_SERIES_IDS_KEY: s43MigKey,
    getNextOccurrenceDate: s43Next,
    getSeriesAnchorDay: s43Anchor,
  } = require("../routes/recurring");
  const s43Rows = (where) => Transaction.findAll({ where, paranoid: false, order: [["date", "ASC"], ["createdAt", "ASC"]] });
  const s43Today = getTorontoOffsetDate(0);

  // Older data, saved before every recurring row had a group id (bulkCreate skips the model hook).
  // A monthly bill: two paid rows, a deleted one in the Trash, and its upcoming row
  const s43Base = getTorontoOffsetDate(-10);
  const s43Prev = s43Next(s43Base, "monthly", -1);
  const s43PrevPrev = s43Next(s43Base, "monthly", -2);
  const s43AnchorDay = s43Anchor([s43Base, s43Prev, s43PrevPrev]);
  const s43Slot1 = s43Next(s43Base, "monthly", 1, s43AnchorDay);
  const s43Slot2 = s43Next(s43Base, "monthly", 2, s43AnchorDay);
  // A same-titled One-time row on the date of one of the series' rows (an old duplicate), saved first so
  // it is the oldest row on that date
  const s43RentDup = await Transaction.bulkCreate([
    { title: "Suite 43 Old Rent", amount: 50, date: s43Prev, type: "EXPENSE", category: "Essentials", isCleared: true, recurrence: "none" },
  ]);
  await new Promise((r) => setTimeout(r, 20));
  const s43Rent = await Transaction.bulkCreate([
    { title: "Suite 43 Old Rent", amount: 900, date: s43PrevPrev, type: "EXPENSE", category: "Essentials", isCleared: true, recurrence: "monthly", deletedAt: new Date() },
    { title: "Suite 43 Old Rent", amount: 900, date: s43Prev, type: "EXPENSE", category: "Essentials", isCleared: true, recurrence: "monthly" },
    { title: "suite 43 old rent ", amount: 900, date: s43Base, type: "EXPENSE", category: "Essentials", isCleared: true, recurrence: "monthly" },
    { title: "Suite 43 Old Rent", amount: 900, date: s43Slot1, type: "EXPENSE", category: "Essentials", isCleared: false, recurrence: "monthly" },
  ]);
  // Two One-time rows on one date of a weekly series: the unpaid one saved first, the paid one second
  await Transaction.bulkCreate([
    { title: "Suite 43 Gym", amount: 10, date: getTorontoOffsetDate(-21), type: "EXPENSE", category: "Other", isCleared: true, recurrence: "weekly" },
  ]);
  const [s43GymUnpaid] = await Transaction.bulkCreate([
    { title: "Suite 43 Gym", amount: 11, date: getTorontoOffsetDate(-14), type: "EXPENSE", category: "Other", isCleared: false, recurrence: "none" },
  ]);
  await new Promise((r) => setTimeout(r, 20));
  const [s43GymPaid] = await Transaction.bulkCreate([
    { title: "Suite 43 Gym", amount: 12, date: getTorontoOffsetDate(-14), type: "EXPENSE", category: "Other", isCleared: true, recurrence: "none" },
  ]);
  // An old monthly series with same-titled old one-off rows: past paid, past unpaid, future paid, future unpaid
  const s43Club = await Transaction.bulkCreate([
    { title: "Suite 43 Old Club", amount: 30, date: s43Prev, type: "EXPENSE", category: "Other", isCleared: true, recurrence: "monthly" },
    { title: "Suite 43 Old Club", amount: 30, date: s43Base, type: "EXPENSE", category: "Other", isCleared: true, recurrence: "monthly" },
    { title: "Suite 43 Old Club", amount: 30, date: s43Slot1, type: "EXPENSE", category: "Other", isCleared: false, recurrence: "monthly" },
  ]);
  const [s43ClubPastPaid, s43ClubPastUnpaid, s43ClubFuturePaid, s43ClubFutureUnpaid] = await Transaction.bulkCreate([
    { title: "Suite 43 Old Club", amount: 75, date: getTorontoOffsetDate(-3), type: "EXPENSE", category: "Other", isCleared: true, recurrence: "none" },
    { title: "Suite 43 Old Club", amount: 76, date: getTorontoOffsetDate(-4), type: "EXPENSE", category: "Other", isCleared: false, recurrence: "none" },
    { title: "Suite 43 Old Club", amount: 77, date: getTorontoOffsetDate(6), type: "EXPENSE", category: "Other", isCleared: true, recurrence: "none" },
    { title: "Suite 43 Old Club", amount: 78, date: getTorontoOffsetDate(5), type: "EXPENSE", category: "Other", isCleared: false, recurrence: "none" },
  ]);
  // Two recurring rows of an old series on the same date (an old duplicate)
  const [s43TwinA, s43TwinB] = await Transaction.bulkCreate([
    { title: "Suite 43 Twin Gym", amount: 40, date: s43Base, type: "EXPENSE", category: "Other", isCleared: true, recurrence: "monthly" },
    { title: "Suite 43 Twin Gym", amount: 40, date: s43Base, type: "EXPENSE", category: "Other", isCleared: true, recurrence: "monthly" },
  ]);
  // An old series that the previous code already split: its template row got its own id as the
  // series id (as the old generator did), its older rows kept none. One older row shares the
  // template's date.
  const [s43SplitTemplate] = await Transaction.bulkCreate([
    { title: "Suite 43 Split Water", amount: 45, date: getTorontoOffsetDate(-10), type: "EXPENSE", category: "Utilities", isCleared: true, recurrence: "bi-weekly" },
  ]);
  await Transaction.update({ recurringGroupId: s43SplitTemplate.id }, { where: { id: s43SplitTemplate.id } });
  const [s43SplitOld, s43SplitSameDate] = await Transaction.bulkCreate([
    { title: "Suite 43 Split Water", amount: 45, date: getTorontoOffsetDate(-24), type: "EXPENSE", category: "Utilities", isCleared: true, recurrence: "bi-weekly" },
    { title: "Suite 43 Split Water", amount: 45, date: getTorontoOffsetDate(-10), type: "EXPENSE", category: "Utilities", isCleared: true, recurrence: "bi-weekly" },
  ]);
  // An old row still monthly whose title's series (with an id) has already ended: every row One-time
  const s43EndedGroup = require("crypto").randomUUID();
  await Transaction.bulkCreate([
    { title: "Suite 43 Ended Box", amount: 15, date: getTorontoOffsetDate(-20), type: "EXPENSE", category: "Other", isCleared: true, recurrence: "none", recurringGroupId: s43EndedGroup },
  ]);
  const [s43EndedOld] = await Transaction.bulkCreate([
    { title: "Suite 43 Ended Box", amount: 15, date: getTorontoOffsetDate(-80), type: "EXPENSE", category: "Other", isCleared: true, recurrence: "monthly" },
  ]);
  // Rows that never recurred: same title among themselves, and an income with the rent's title
  const s43Dentist = await Transaction.bulkCreate([
    { title: "Suite 43 Dentist", amount: 120, date: getTorontoOffsetDate(-90), type: "EXPENSE", category: "Health", isCleared: true, recurrence: "none" },
    { title: "Suite 43 Dentist", amount: 120, date: getTorontoOffsetDate(-30), type: "EXPENSE", category: "Health", isCleared: true, recurrence: "none" },
    { title: "Suite 43 Old Rent", amount: 900, date: getTorontoOffsetDate(-5), type: "INCOME", category: "Income", isCleared: true, recurrence: "none" },
  ]);
  // A running series that already has an id, to show the generator waits
  const s43ProbeGroup = require("crypto").randomUUID();
  await Transaction.create({ title: "Suite 43 Probe", amount: 3, date: s43Today, type: "EXPENSE", category: "Other", isCleared: true, recurrence: "weekly", recurringGroupId: s43ProbeGroup });

  // 43.1 Until the migration has run, the generator creates nothing and the cron trigger says why
  await Setting.destroy({ where: { key: s43MigKey } });
  const s43Skipped = await s43Generate(null, { todayStr: s43Today });
  const s43Trigger = await s33("POST", "/api/recurring/trigger-recurring");
  assert(
    s43Skipped?.skipped === true && s43Skipped.pending.includes(s43MigKey) &&
      (await Transaction.count({ where: { recurringGroupId: s43ProbeGroup } })) === 1,
    `The generator is blocked until ${s43MigKey} is set (got ${JSON.stringify(s43Skipped)})`
  );
  assert(
    s43Trigger.status === 503 && String(s43Trigger.body.error).includes(s43MigKey),
    `The cron trigger reports the pending migration (got ${s43Trigger.status} ${s43Trigger.body.error})`
  );

  // 43.2 A migration that throws rolls back and leaves the flag unset
  let s43Err = null;
  try {
    await s43RunMigration(async (dbTx) => {
      await Transaction.update({ recurringGroupId: s43ProbeGroup }, { where: { id: s43Rent[1].id }, transaction: dbTx });
      throw new Error("Suite 43 migration failure");
    });
  } catch (err) {
    s43Err = err;
  }
  assert(
    s43Err?.message === "Suite 43 migration failure" && (await Setting.findByPk(s43MigKey)) === null &&
      (await Transaction.findByPk(s43Rent[1].id)).recurringGroupId === null,
    "A failed series-id migration changes nothing"
  );

  // 43.3 The migration: one id across the old series' rows (Trash and title case/spaces included)
  const s43Result = await s43RunMigration();
  const s43RentAfter = await s43Rows({ id: s43Rent.map((r) => r.id) });
  const s43RentGroup = s43RentAfter[0].recurringGroupId;
  assert(
    s43Result && s43Result.seriesCount >= 1 && s43RentGroup &&
      s43RentAfter.length === 4 && s43RentAfter.every((r) => r.recurringGroupId === s43RentGroup) &&
      (await Setting.findByPk(s43MigKey))?.value === "true",
    `An old monthly series gets one id on all of its rows, Trash included (got ${s43RentAfter.map((r) => r.recurringGroupId).join(",")})`
  );
  const { groupSeries: s43GroupSeries } = require("../routes/recurring");
  const s43Template = Object.values(s43GroupSeries(
    (await Transaction.findAll({ where: { recurringGroupId: s43RentGroup }, order: [["date", "DESC"], ["createdAt", "DESC"]] }))
  ).seriesTemplates)[0];
  assert(
    (await Transaction.findByPk(s43RentDup[0].id)).recurringGroupId === null &&
      s43Result.leftOut.some((r) => r.title === "Suite 43 Old Rent" && r.date === s43Prev && r.amount === 50),
    `On a shared date the recurring row joins over an older One-time row, which stays single and is reported (got ${JSON.stringify(s43Result.leftOut)})`
  );
  assert(
    s43Template?.template.id === s43Rent[3].id && s43Template.newestDate === s43Slot1 && s43Template.anchorDay === s43AnchorDay &&
      parseFloat(s43Template.template.amount) === 900,
    "The series template is unchanged by the excluded row"
  );
  const s43GymGroup = (await Transaction.findByPk(s43GymPaid.id)).recurringGroupId;
  assert(
    Boolean(s43GymGroup) && (await Transaction.findByPk(s43GymUnpaid.id)).recurringGroupId === null,
    "Between two One-time rows on one date, the paid one joins even when the unpaid one is older"
  );

  // The old series' same-titled one-off rows join it; End series keeps the past or paid ones and
  // removes only the unpaid one after today
  const s43ClubIds = [...s43Club, s43ClubPastPaid, s43ClubPastUnpaid, s43ClubFuturePaid, s43ClubFutureUnpaid].map((r) => r.id);
  const s43ClubGroup = (await Transaction.findByPk(s43Club[0].id)).recurringGroupId;
  assert(
    Boolean(s43ClubGroup) && (await s43Rows({ id: s43ClubIds })).every((r) => r.recurringGroupId === s43ClubGroup),
    "Same-titled old one-off rows get the old series' id"
  );
  const s43ClubEnd = await s33("POST", `/api/recurring/${s43ClubGroup}/end`, {});
  const s43ClubLeft = new Set((await Transaction.findAll({ where: { id: s43ClubIds } })).map((r) => r.id));
  assert(
    s43ClubEnd.status === 200 && s43ClubEnd.body.removedUpcomingCount === 2 &&
      s43ClubLeft.has(s43ClubPastPaid.id) && s43ClubLeft.has(s43ClubPastUnpaid.id) && s43ClubLeft.has(s43ClubFuturePaid.id) &&
      !s43ClubLeft.has(s43ClubFutureUnpaid.id) && !s43ClubLeft.has(s43Club[2].id),
    `End series keeps the past or paid one-offs and removes the unpaid ones after today (got ${s43ClubEnd.status}, ${s43ClubEnd.body.removedUpcomingCount})`
  );
  const s43DentistAfter = await s43Rows({ id: s43Dentist.map((r) => r.id) });
  assert(
    s43DentistAfter.every((r) => r.recurringGroupId === null),
    "Rows that never recurred are left alone, even an income with a series' title"
  );

  // Two recurring rows on one date: one joins, the other is set to One-time, and the bill is generated once
  const s43Twins = await s43Rows({ id: [s43TwinA.id, s43TwinB.id] });
  const s43TwinJoined = s43Twins.find((r) => r.recurringGroupId);
  const s43TwinLeft = s43Twins.find((r) => !r.recurringGroupId);
  assert(
    s43TwinJoined?.recurrence === "monthly" && s43TwinLeft?.recurrence === "none" &&
      s43Result.leftOut.some((r) => r.title === "Suite 43 Twin Gym" && r.setToOneTime === true),
    `A left-out same-date recurring row is set to One-time and reported (got ${s43Twins.map((r) => `${r.recurringGroupId ? "joined" : "single"}:${r.recurrence}`).join(",")})`
  );

  // An old row of a series that already has an id joins that id; one on a date the series has is left out
  const s43SplitOldAfter = await Transaction.findByPk(s43SplitOld.id);
  const s43SplitSameAfter = await Transaction.findByPk(s43SplitSameDate.id);
  assert(
    s43SplitOldAfter.recurringGroupId === s43SplitTemplate.id && s43SplitSameAfter.recurringGroupId === null &&
      s43SplitSameAfter.recurrence === "none" && s43Result.joinedExistingCount >= 1,
    `Old rows join the existing series id of the same title (got ${s43SplitOldAfter.recurringGroupId === s43SplitTemplate.id ? "joined" : s43SplitOldAfter.recurringGroupId}, same-date ${s43SplitSameAfter.recurringGroupId}:${s43SplitSameAfter.recurrence})`
  );

  const s43EndedOldAfter = await Transaction.findByPk(s43EndedOld.id);
  assert(
    s43EndedOldAfter.recurringGroupId === s43EndedGroup && s43EndedOldAfter.recurrence === "none" && s43Result.joinedEndedCount >= 1,
    `An old row joining an ended series is set to One-time (got ${s43EndedOldAfter.recurringGroupId === s43EndedGroup ? "joined" : "not joined"}:${s43EndedOldAfter.recurrence})`
  );

  // 43.4 The migration runs only once
  assert((await s43RunMigration()) === null, "The series-id migration runs only once");
  await s43Generate(null, { todayStr: s43Today });
  assert(
    (await Transaction.count({ where: { recurringGroupId: s43ProbeGroup } })) > 1 &&
      (await Transaction.count({ where: { title: "Suite 43 Dentist" } })) === 2,
    "Once it has run, generation resumes, and the one-off rows generate nothing"
  );
  assert(
    (await Transaction.count({ where: { title: "Suite 43 Ended Box" } })) === 2,
    "The ended series is not restarted, so no overdue rows are backfilled"
  );
  const s43SplitAll = await Transaction.findAll({ where: { title: "Suite 43 Split Water" } });
  const s43SplitDates = s43SplitAll.filter((r) => r.id !== s43SplitSameDate.id).map((r) => r.date);
  assert(
    s43SplitDates.length === new Set(s43SplitDates).size && s43SplitDates.includes(getTorontoOffsetDate(4)) &&
      s43SplitAll.every((r) => r.id === s43SplitSameDate.id || r.recurringGroupId === s43SplitTemplate.id),
    `A split old series is generated once per date, all in one series (got ${[...s43SplitDates].sort().join(",")})`
  );
  assert(
    (await Transaction.count({ where: { title: "Suite 43 Twin Gym", date: s43Slot1 } })) === 1,
    `The same-date recurring duplicate is generated once on ${s43Slot1}, not twice`
  );

  // 43.5 The old series' newest row moved earlier and set to One-time: its old date is not charged twice
  const s43Day = (dateStr) => Math.round((Date.parse(dateStr) - Date.parse(s43Today)) / 86400000);
  const s43Moved = getTorontoOffsetDate(s43Day(s43Slot1) - 6);
  const s43MovePut = await s33("PUT", `/api/expenses/${s43Rent[3].id}`, { recurrence: "none", due_date: s43Moved });
  await s43Generate(null, { todayStr: getTorontoOffsetDate(10) });
  const s43AfterMove = await s43Rows({ recurringGroupId: s43RentGroup });
  assert(
    s43MovePut.status === 200 && s43MovePut.body.seriesEnded === false && !s43AfterMove.some((r) => r.date === s43Slot1) &&
      s43AfterMove.length === 4,
    `No duplicate on ${s43Slot1} after the newest row moved to ${s43Moved} (got ${s43AfterMove.map((r) => `${r.date}:${r.recurrence}`).join(",")})`
  );
  await s43Generate(null, { todayStr: getTorontoOffsetDate(s43Day(s43Slot2) - 5) });
  const s43Later = await s43Rows({ recurringGroupId: s43RentGroup });
  assert(
    s43Later.filter((r) => r.date === s43Slot2).length === 1 && !s43Later.some((r) => r.date === s43Slot1),
    `The series continues on ${s43Slot2} (got ${s43Later.map((r) => r.date).join(",")})`
  );

  // 43.6 A row saved as recurring without an id always gets one
  const s43Pay = await s33("POST", "/api/paycheques", { name: "Suite 43 Side Pay", amount: 100, payment_date: getTorontoOffsetDate(5), recurrence: "monthly" });
  assert(s43Pay.status === 201 && Boolean(s43Pay.body.recurringGroupId), `A recurring paycheque gets a series id (got ${s43Pay.body.recurringGroupId})`);
  const [s43Single] = await Transaction.bulkCreate([
    { title: "Suite 43 Single", amount: 8, date: getTorontoOffsetDate(2), type: "EXPENSE", category: "Other", isCleared: false, recurrence: "none" },
  ]);
  const s43SinglePut = await s33("PUT", `/api/expenses/${s43Single.id}`, { recurrence: "monthly", recurringGroupId: null });
  assert(
    s43SinglePut.status === 200 && Boolean((await Transaction.findByPk(s43Single.id)).recurringGroupId),
    "Editing a row to a recurrence gives it a series id, even when the request clears it"
  );
  const s43Direct = await Transaction.create({ title: "Suite 43 Direct", amount: 1, date: getTorontoOffsetDate(3), type: "EXPENSE", category: "Other", isCleared: false, recurrence: "weekly" });
  const s43DirectRow = await Transaction.findByPk(s43Direct.id);
  await s43DirectRow.update({ recurrence: "none" });
  const s43Reload = await Transaction.findByPk(s43Direct.id);
  await s43Reload.update({ recurringGroupId: null, recurrence: "yearly" });
  assert(
    Boolean(s43Direct.recurringGroupId) && Boolean((await Transaction.findByPk(s43Direct.id)).recurringGroupId),
    "Creating or updating a recurring row through the model fills in the series id"
  );

  // The hook does not run for bulk writes (bulkCreate, Model.update), so none in the app may set a
  // recurrence other than "none"
  const s43Fs = require("fs");
  const s43Path = require("path");
  const s43Sources = ["routes", "services"].flatMap((dir) =>
    s43Fs.readdirSync(s43Path.join(__dirname, "..", dir)).filter((f) => f.endsWith(".js")).map((f) => s43Path.join(__dirname, "..", dir, f))
  );
  const s43BulkWrites = [];
  for (const file of s43Sources) {
    const src = s43Fs.readFileSync(file, "utf8");
    if (/Transaction\.bulkCreate\(/.test(src)) s43BulkWrites.push(`${s43Path.basename(file)}: bulkCreate`);
    for (const m of src.matchAll(/Transaction\.update\(\s*\{([^}]*)\}/g)) {
      if (/recurrence/.test(m[1]) && !/recurrence:\s*"none"/.test(m[1])) s43BulkWrites.push(`${s43Path.basename(file)}: ${m[1].trim()}`);
    }
  }
  assert(
    s43BulkWrites.length === 0,
    `No bulk write sets a recurrence the model hook would miss (got ${s43BulkWrites.join("; ")})`
  );

  // Cleanup
  await Transaction.destroy({ where: { [Op.or]: [{ title: { [Op.like]: "Suite 43 %" } }, { title: "suite 43 old rent " }] }, force: true });
  await Setting.destroy({ where: { key: { [Op.like]: "recurring_%:%" } } });

  // 44. Ask FinTrack tools (AI1-AI4) and the daily AI cap (AI8)
  console.log("\n--- Suite 44: Ask FinTrack tools and the daily AI cap ---");
  const s44Gemini = require("../routes/gemini");
  const { AiUsage } = require("../models");
  const s44Today = getTorontoToday();
  const s44Card = await Account.create({ name: "Suite44 Visa", type: "CREDIT_CARD", initialBalance: 0, creditLimit: 1000 });
  const s44Checking = await Account.findOne({ where: { type: "CHECKING" } });

  // AI2 searchTransactions: 22 hydro bills, one in the Trash, one on the card
  const s44Hydro = [];
  for (let i = 0; i < 22; i++) {
    const d = new Date(Date.UTC(2019, 0, 1 + i * 3, 12));
    s44Hydro.push({
      title: i % 2 ? "Suite44 HYDRO bill" : "suite44 hydro bill",
      amount: 50 + i,
      date: d.toISOString().slice(0, 10),
      type: "EXPENSE",
      category: "Essentials",
      isCleared: true,
      fromAccountId: i === 21 ? s44Card.id : s44Checking.id,
    });
  }
  const s44Rows = [];
  for (const row of s44Hydro) s44Rows.push(await Transaction.create(row));
  const s44Deleted = await Transaction.create({ title: "Suite44 Hydro bill", amount: 999, date: "2019-02-20", type: "EXPENSE", category: "Essentials", isCleared: true });
  await s44Deleted.destroy();
  const s44Wild = await Transaction.create({ title: "Suite44 100% juice", amount: 4, date: "2019-02-21", type: "EXPENSE", category: "Food & Drink", isCleared: true });

  const s44Search = await s44Gemini.executeTool("searchTransactions", { text: "suite44 hydro" }, s44Today);
  const s44HydroTotal = s44Hydro.reduce((s, r) => s + r.amount, 0);
  assert(
    s44Search.count === 22 && s44Search.rows.length === 20 && s44Search.spentTotal === s44HydroTotal,
    `searchTransactions returns 20 rows plus the count and total of all 22 matches, any case, Trash left out (got ${s44Search.count}, ${s44Search.rows.length} rows, $${s44Search.spentTotal})`
  );
  assert(
    s44Search.rows[0].date === s44Hydro[21].date && s44Search.rows[0].from === "Suite44 Visa" && s44Search.rows[0].paid === true,
    "searchTransactions lists the newest first with its account and paid state"
  );
  const s44ByCard = await s44Gemini.executeTool("searchTransactions", { text: "hydro", account: "suite44 visa" }, s44Today);
  assert(s44ByCard.count === 1 && s44ByCard.rows[0].amount === 71, `searchTransactions filters by account name (got ${s44ByCard.count})`);
  // A card payment (TRANSFER) and a refund (INCOME) are not spending: separate totals, never one sum
  await Transaction.create({ title: "Suite44 Visa payment", amount: 100, date: "2019-03-10", type: "TRANSFER", category: "Debt", isCleared: true, fromAccountId: s44Checking.id, toAccountId: s44Card.id });
  await Transaction.create({ title: "Suite44 Visa refund", amount: 30, date: "2019-03-11", type: "INCOME", category: "Income", isCleared: true, toAccountId: s44Card.id });
  const s44CardAll = await s44Gemini.executeTool("searchTransactions", { account: "suite44 visa" }, s44Today);
  assert(
    s44CardAll.count === 3 && s44CardAll.spentTotal === 71 && s44CardAll.transferTotal === 100 && s44CardAll.incomeTotal === 30 && !("total" in s44CardAll),
    `searchTransactions keeps spending, card payments and refunds in separate totals (got ${JSON.stringify({ c: s44CardAll.count, s: s44CardAll.spentTotal, t: s44CardAll.transferTotal, i: s44CardAll.incomeTotal })})`
  );
  const s44Range = await s44Gemini.executeTool(
    "searchTransactions",
    { text: "Suite44", from: "2019-01-04", to: "2019-01-31", minAmount: 52, maxAmount: 58, category: "essentials" },
    s44Today
  );
  assert(
    s44Range.count === 7 && s44Range.rows.every((r) => r.amount >= 52 && r.amount <= 58 && r.date >= "2019-01-04"),
    `searchTransactions applies the date, amount and category filters together (got ${s44Range.count})`
  );
  const s44Pct = await s44Gemini.executeTool("searchTransactions", { text: "suite44 100%" }, s44Today);
  assert(s44Pct.count === 1 && s44Pct.rows[0].title === "Suite44 100% juice", "A % typed by the model is not a wildcard");
  const s44NoAcct = await s44Gemini.executeTool("searchTransactions", { account: "no such card zz" }, s44Today);
  assert(s44NoAcct.count === 0 && /No account matches/.test(s44NoAcct.note), "An unknown account returns no rows and says so");

  // AI3 compareMonths: Jan vs Feb 2019, from the same query as /api/trends
  const s44Compare = await s44Gemini.executeTool("compareMonths", { monthA: "2019-01", monthB: "2019-02" }, s44Today);
  const s44JanEss = s44Hydro.filter((r) => r.date.startsWith("2019-01")).reduce((s, r) => s + r.amount, 0);
  const s44FebEss = s44Hydro.filter((r) => r.date.startsWith("2019-02")).reduce((s, r) => s + r.amount, 0);
  const s44EssRow = s44Compare.categories.find((c) => c.category === "Essentials");
  const s44FoodRow = s44Compare.categories.find((c) => c.category === "Food & Drink");
  assert(
    s44EssRow && s44EssRow["2019-01"] === s44JanEss && s44EssRow["2019-02"] === s44FebEss && s44EssRow.difference === s44FebEss - s44JanEss,
    `compareMonths gives each category's totals and difference, Trash left out (got ${JSON.stringify(s44EssRow)})`
  );
  assert(
    s44FoodRow && s44FoodRow["2019-01"] === 0 && s44FoodRow.difference === 4 && s44Compare.spending.difference === s44FebEss + 4 - s44JanEss,
    "compareMonths includes categories found in only one month and the overall spending change"
  );
  const s44BadMonth = await s44Gemini.executeTool("compareMonths", { monthA: "2019-13", monthB: "Feb" }, s44Today);
  assert(Boolean(s44BadMonth.error), "compareMonths refuses months not in YYYY-MM");

  // AI4 getSubscriptions matches the Subscriptions page
  const s44SubGroup = require("crypto").randomUUID();
  await Transaction.create({ title: "Suite44 Streamio", amount: 12, date: getTorontoOffsetDate(-20), type: "EXPENSE", category: "Subscription", isCleared: true, recurrence: "monthly", recurringGroupId: s44SubGroup });
  await Transaction.create({ title: "Suite44 Streamio", amount: 12, date: getTorontoOffsetDate(10), type: "EXPENSE", category: "Subscription", isCleared: false, recurrence: "monthly", recurringGroupId: s44SubGroup });
  const s44Subs = await s44Gemini.executeTool("getSubscriptions", {}, s44Today);
  const s44SubsPage = await request({ hostname: "localhost", port: 8000, path: "/api/subscriptions", method: "GET", headers: authHeaders });
  const s44Sub = s44Subs.subscriptions.find((x) => x.name === "Suite44 Streamio");
  assert(
    s44Sub && s44Sub.monthlyCost === 12 && s44Sub.yearlyCost === 144 && s44Sub.nextChargeDate === getTorontoOffsetDate(10) && s44Sub.cadence === "monthly",
    `getSubscriptions gives monthly and yearly cost and the next charge date (got ${JSON.stringify(s44Sub)})`
  );
  assert(
    s44Subs.totalMonthly === s44SubsPage.body.totalMonthly && s44Subs.totalYearly === s44SubsPage.body.totalAnnual && s44Subs.count === s44SubsPage.body.count,
    "getSubscriptions totals match the Subscriptions page"
  );

  // AI1 proposeTransaction writes nothing
  const s44CountBefore = await Transaction.count({ paranoid: false });
  const s44Draft = await s44Gemini.executeTool("proposeTransaction", { amount: 12.5, title: "lunch", account: "suite44 visa" }, s44Today);
  assert(
    /^12\.50 lunch (visa|suite44)$/.test(s44Draft.quickAddText) && s44Draft.saved === false && (await Transaction.count({ paranoid: false })) === s44CountBefore,
    `proposeTransaction returns Quick Add text and saves nothing (got ${s44Draft.quickAddText})`
  );

  // AI8 daily cap across the three AI endpoints, with a mocked model client
  const s44Usage = { promptTokenCount: 100, candidatesTokenCount: 15, thoughtsTokenCount: 5, totalTokenCount: 120 };
  let s44ProposeNext = false;
  s44Gemini.setAiClientForTests({
    models: {
      generateContent: async (params) => {
        const last = params.contents[params.contents.length - 1];
        if (s44ProposeNext && Array.isArray(last.parts) && !last.parts.some((p) => p.functionResponse)) {
          s44ProposeNext = false;
          const call = { name: "proposeTransaction", args: { amount: 8, title: "coffee" } };
          return { functionCalls: [call], candidates: [{ content: { role: "model", parts: [{ functionCall: call }] } }], usageMetadata: s44Usage };
        }
        return { text: '{"headline":"h","summary":"s","tacticalActions":[]}', usageMetadata: s44Usage };
      },
    },
  });
  const s44Handler = (routePath) => {
    const layer = s44Gemini.stack.find((l) => l.route && l.route.path === routePath);
    return layer.route.stack[layer.route.stack.length - 1].handle;
  };
  const s44Call = (routePath, body) =>
    new Promise((resolve, reject) => {
      const res = {
        statusCode: 200,
        status(code) {
          this.statusCode = code;
          return this;
        },
        json(payload) {
          resolve({ status: this.statusCode, body: payload });
          return this;
        },
      };
      Promise.resolve(s44Handler(routePath)({ body }, res)).catch(reject);
    });

  await Setting.upsert({ key: "ai_daily_cap", value: "3" });
  await AiUsage.destroy({ where: { date: s44Today } });
  const s44Chat1 = await s44Call("/chat-advisor", { message: "hi", history: [] });
  s44ProposeNext = true;
  const s44CountBeforeChat = await Transaction.count({ paranoid: false });
  const s44Chat2 = await s44Call("/chat-advisor", { message: "add 8 coffee", history: [] });
  assert(
    s44Chat1.status === 200 && s44Chat2.status === 200 && s44Chat2.body.proposals?.[0]?.quickAddText === "8 coffee" &&
      (await Transaction.count({ paranoid: false })) === s44CountBeforeChat,
    `Chat returns the draft as a proposal card and saves nothing (got ${JSON.stringify(s44Chat2.body.proposals)})`
  );
  const s44Cat1 = await s44Call("/categorize-expense", { name: "Suite44 Qzxv Merchant" });
  const s44Chat3 = await s44Call("/chat-advisor", { message: "hi again", history: [] });
  assert(
    s44Cat1.status === 200 && s44Chat3.status === 429 && s44Chat3.body.code === "AI_DAILY_CAP" && /limit of 3 AI requests/.test(s44Chat3.body.error),
    `The 4th AI request of the day gets a friendly 429 (got ${s44Chat3.status}: ${s44Chat3.body.error})`
  );
  const s44Cat2 = await s44Call("/categorize-expense", { name: "Suite44 Wxyq Other" });
  const s44CatHistory = await s44Call("/categorize-expense", { name: "suite44 hydro bill" });
  const s44Advice = await s44Call("/financial-advice", { force: true });
  assert(
    s44Cat2.status === 429 && s44Advice.status === 429 && s44CatHistory.status === 200 && s44CatHistory.body.source === "history",
    "Category suggestions and the advice card share the cap; a suggestion from history needs no AI call"
  );
  const s44UsageRes = await request({ hostname: "localhost", port: 8000, path: "/api/settings/ai-usage", method: "GET", headers: authHeaders });
  // Calls: chat, chat, categorize. Model calls: 1 + 2 (tool round) + 1 = 4, 120 tokens each
  assert(
    s44UsageRes.status === 200 && s44UsageRes.body.calls === 3 && s44UsageRes.body.cap === 3 && s44UsageRes.body.remaining === 0 &&
      s44UsageRes.body.totalTokens === 480 && s44UsageRes.body.promptTokens === 400 && s44UsageRes.body.outputTokens === 80,
    `GET /api/settings/ai-usage shows today's calls and tokens (got ${JSON.stringify(s44UsageRes.body)})`
  );
  // Requests arriving together can't push the count past the cap
  const { reserveCall: s44Reserve } = require("../services/aiUsageService");
  await AiUsage.destroy({ where: { date: s44Today } });
  await Setting.upsert({ key: "ai_daily_cap", value: "2" });
  const s44Burst = await Promise.all(Array.from({ length: 6 }, () => s44Reserve(s44Today)));
  const s44BurstRow = await AiUsage.findByPk(s44Today);
  assert(
    s44Burst.filter((r) => r.allowed).length === 2 && s44BurstRow.calls === 2,
    `Six requests at once with a cap of 2: exactly 2 go through (got ${s44Burst.filter((r) => r.allowed).length}, count ${s44BurstRow.calls})`
  );
  // A call Gemini never answered (timeout, outage) gives its count back
  await AiUsage.destroy({ where: { date: s44Today } });
  await Setting.upsert({ key: "ai_daily_cap", value: "5" });
  s44Gemini.setAiClientForTests({
    models: {
      generateContent: async () => {
        throw new Error("UNAVAILABLE: model overloaded");
      },
    },
  });
  const s44Failed = await s44Call("/chat-advisor", { message: "hi", history: [] });
  const s44FailedCat = await s44Call("/categorize-expense", { name: "Suite44 Failzq Shop" });
  const s44AfterFail = await AiUsage.findByPk(s44Today);
  assert(
    s44Failed.status === 500 && s44FailedCat.body.source === "fallback" && s44AfterFail.calls === 0,
    `A request Gemini never answered doesn't use up the limit (got ${s44Failed.status}, count ${s44AfterFail.calls})`
  );
  s44Gemini.setAiClientForTests(null);

  // The limit can be changed from the app
  const s44Put = (body) =>
    request({ hostname: "localhost", port: 8000, path: "/api/settings/ai-daily-cap", method: "PUT", headers: authHeaders }, body);
  const s44SetCap = await s44Put({ cap: 250 });
  const s44AfterSet = await request({ hostname: "localhost", port: 8000, path: "/api/settings/ai-usage", method: "GET", headers: authHeaders });
  const s44BadCaps = await Promise.all([s44Put({ cap: -1 }), s44Put({ cap: 2.5 }), s44Put({ cap: 10001 }), s44Put({})]);
  assert(
    s44SetCap.status === 200 && s44AfterSet.body.cap === 250 && s44BadCaps.every((r) => r.status === 400),
    `PUT /api/settings/ai-daily-cap sets the limit and refuses bad values (got ${s44SetCap.status}, cap ${s44AfterSet.body.cap}, ${s44BadCaps.map((r) => r.status)})`
  );
  await Setting.destroy({ where: { key: "ai_daily_cap" } });
  const s44Default = await request({ hostname: "localhost", port: 8000, path: "/api/settings/ai-usage", method: "GET", headers: authHeaders });
  assert(s44Default.body.cap === 100, "The daily cap defaults to 100");

  // Cleanup
  s44Gemini.setAiClientForTests(null);
  await AiUsage.destroy({ where: { date: s44Today } });
  await Transaction.destroy({ where: { title: { [Op.like]: "Suite44 %" } }, force: true });
  await s44Card.destroy();

  // 46. Variable (hourly) pay in the forecast
  console.log("\n--- Suite 46: Variable-pay forecast ---");
  const s46Checking = await Account.findOne({ where: { type: "CHECKING", name: "Primary Checking" } });
  const s46OrigBalance = s46Checking.initialBalance;
  const s46OrigBuffer = await Setting.findByPk("forecast_buffer");
  await Setting.upsert({ key: "forecast_buffer", value: "200" });
  await Setting.destroy({ where: { key: ["pay_title", "expected_pay", "forecast_estimate_income"] } });
  // Earlier suites leave income behind (Suite 25.1's recurring paycheque rows); park it as TRANSFER so this
  // suite starts with no income at all, and put it back in Cleanup
  const s46Parked = await Transaction.findAll({ where: { type: "INCOME" } });
  await Transaction.update({ type: "TRANSFER" }, { where: { id: s46Parked.map((t) => t.id) } });
  const s46Forecast = async () => (await s33("GET", "/api/forecast?days=60")).body;
  const s46Income = (title, amount, offset) =>
    Transaction.create({ title, amount, date: getTorontoOffsetDate(offset), type: "INCOME", category: "Income", isCleared: true, toAccountId: s46Checking.id });
  const s46Clear = () => Transaction.destroy({ where: { title: { [Op.like]: "Suite46 %" } }, force: true });

  // 46.1 Bi-weekly pay with varying amounts (8 rows): cadence bi-weekly, planning = 25th percentile
  // Sorted 1200 1300 1400 1450 1550 1650 1700 1800 -> 25th percentile 1300 + 0.75 x 100 = 1375, median 1500
  const s46Amounts = [1400, 1650, 1200, 1800, 1550, 1300, 1700, 1450];
  for (let i = 0; i < s46Amounts.length; i++) await s46Income(`Suite46 Acme Payroll ${["Oct 24", "10/10", "Sep 26", "", "", "", "", ""][i]}`.trim(), s46Amounts[i], -14 * i);
  const s46F1 = await s46Forecast();
  assert(
    s46F1.incomeSource === "estimated" && s46F1.estimatedIncome?.cadence === "bi-weekly" && s46F1.paySeries?.title === "suite46 acme payroll" && s46F1.estimatedIncome?.basedOn === 8,
    `Bi-weekly pay with dates in the titles is one pay series (got ${s46F1.incomeSource}, ${s46F1.estimatedIncome?.cadence}, ${s46F1.paySeries?.title}, ${s46F1.estimatedIncome?.basedOn})`
  );
  assert(
    s46F1.planningAmount === 1375 && s46F1.typicalAmount === 1500 && s46F1.payRange?.min === 1200 && s46F1.payRange?.max === 1800,
    `Planning amount is the 25th percentile ($1375), typical the median ($1500), range $1200-$1800 (got ${s46F1.planningAmount}, ${s46F1.typicalAmount}, ${JSON.stringify(s46F1.payRange)})`
  );
  const s46Pay14 = s46F1.days.find((d) => d.date === getTorontoOffsetDate(14));
  assert(
    s46Pay14?.items.some((it) => it.title === "Estimated paycheque" && it.amount === 1375) && s46F1.nextPayday === getTorontoOffsetDate(14),
    "Projected paydays follow the newest pay date by the cadence and use the planning amount"
  );

  // 46.2 A $40 refund and an e-transfer between paydays don't change the cadence or the amount
  await s46Income("Suite46 Amazon refund", 40, -7);
  await s46Income("Suite46 E-transfer from Sam", 25, -3);
  const s46F2 = await s46Forecast();
  assert(
    s46F2.estimatedIncome?.cadence === "bi-weekly" && s46F2.planningAmount === 1375 && s46F2.typicalAmount === 1500 &&
      JSON.stringify(s46F2.estimatedIncome?.dates) === JSON.stringify(s46F1.estimatedIncome?.dates),
    `Other income never affects the pay cadence, amount or dates (got ${s46F2.estimatedIncome?.cadence}, ${s46F2.planningAmount}, ${s46F2.typicalAmount})`
  );

  // 46.3 Fewer than 4 paycheques: planning = the lowest
  await s46Clear();
  await s46Income("Suite46 Shifts", 1100, -28);
  await s46Income("Suite46 Shifts", 900, -14);
  await s46Income("Suite46 Shifts", 1200, 0);
  const s46F3 = await s46Forecast();
  assert(
    s46F3.incomeSource === "estimated" && s46F3.planningAmount === 900 && s46F3.typicalAmount === 1100,
    `With 3 paycheques the planning amount is the lowest, $900 (got ${s46F3.planningAmount}, typical ${s46F3.typicalAmount})`
  );

  // 46.4 pay_title override wins over the series with the most rows
  for (let i = 0; i < 5; i++) await s46Income("Suite46 Acme Payroll", 2000, -7 * i - 1);
  const s46Auto = await s46Forecast();
  const s46Override = await s33("PUT", "/api/settings/pay-title", { title: "Suite46 Shifts" });
  const s46F4 = await s46Forecast();
  const s46PayInfo = await s33("GET", "/api/settings/pay");
  assert(
    s46Auto.paySeries?.title === "suite46 acme payroll" && s46Auto.estimatedIncome?.cadence === "weekly" &&
      s46Override.status === 200 && s46F4.paySeries?.title === "suite46 shifts" && s46F4.paySeries?.override === true && s46F4.planningAmount === 900,
    `pay_title picks the pay series (auto ${s46Auto.paySeries?.title}, override ${s46F4.paySeries?.title}, $${s46F4.planningAmount})`
  );
  assert(
    s46PayInfo.body.payTitle === "suite46 shifts" &&
      ["suite46 shifts", "suite46 acme payroll"].every((t) => s46PayInfo.body.incomeNames.some((n) => n.title === t)),
    "GET /api/settings/pay lists the income names to choose from and the chosen one"
  );
  const s46BadTitle = await s33("PUT", "/api/settings/pay-title", { title: "" });
  await s33("PUT", "/api/settings/pay-title", { title: null });
  const s46Cleared = await s33("GET", "/api/settings/pay");
  assert(s46BadTitle.status === 400 && s46Cleared.body.payTitle === null, "An empty pay title is refused; null goes back to automatic");

  // 46.4b A pay_title that isn't a valid series is ignored for now: automatic detection runs instead
  await s46Clear();
  const { buildMorningDigest: s46OvDigest } = require("../services/notificationService");
  await Setting.destroy({ where: { key: "pay_title_ignored_notified" } });
  await s46Income("Suite46 Paycheque", 1500, -28);
  await s46Income("Suite46 Paycheque", 1300, -14);
  await s46Income("Suite46 Paycheque", 1400, 0);
  await s46Income("Suite46 Refund", 40, -5);
  const s46NoOverride = await s46Forecast();
  const s46BadPick = await s33("PUT", "/api/settings/pay-title", { title: "Suite46 Refund" });
  const s46OvF = await s46Forecast();
  assert(
    s46BadPick.status === 200 && s46OvF.paySeries?.title === "suite46 paycheque" && s46OvF.paySeries?.override === false &&
      s46OvF.payOverrideIgnored?.title === "suite46 refund" && s46OvF.payOverrideIgnored?.reason === "1 entry" &&
      s46OvF.payOverrideIgnored?.label === "Suite46 Refund",
    `An override on a single refund is ignored and the detected Paycheque is used (got ${s46OvF.paySeries?.title}, ${JSON.stringify(s46OvF.payOverrideIgnored)})`
  );
  assert(
    s46OvF.incomeSource === "estimated" && s46OvF.safeToSpend === s46NoOverride.safeToSpend && s46OvF.planningAmount === s46NoOverride.planningAmount &&
      s46NoOverride.payOverrideIgnored === null,
    `Safe to Spend is the same as with no override (${s46OvF.safeToSpend} vs ${s46NoOverride.safeToSpend})`
  );
  const s46OvSettings = await s33("GET", "/api/settings/pay");
  assert(
    s46OvSettings.body.payTitle === "suite46 refund" && s46OvSettings.body.payOverrideIgnored?.reason === "1 entry" &&
      s46OvSettings.body.incomeNames.map((n) => n.title).join(",") === "suite46 paycheque" &&
      s46OvSettings.body.incomeNames[0].count === 3 && s46OvSettings.body.incomeNames[0].cadence === "bi-weekly",
    `The override is kept, and the picker lists only names that form a valid series (got ${JSON.stringify(s46OvSettings.body.incomeNames)})`
  );
  const s46OvD1 = await s46OvDigest();
  const s46OvD2 = await s46OvDigest();
  const s46OvLine = "Your chosen pay 'Suite46 Refund' doesn't look like regular pay (1 entry) — using 'Suite46 Paycheque' instead.";
  assert(
    (s46OvD1?.message || "").includes(s46OvLine) && !(s46OvD2?.message || "").includes("doesn't look like regular pay"),
    `The digest mentions the ignored override once, not daily (first: ${s46OvD1?.message})`
  );
  // The override becomes valid later (a bi-weekly series): it's used again automatically
  await s46Income("Suite46 Refund", 45, -19);
  await s46Income("Suite46 Refund", 50, -33);
  const s46OvValid = await s46Forecast();
  assert(
    s46OvValid.paySeries?.title === "suite46 refund" && s46OvValid.paySeries?.override === true && s46OvValid.payOverrideIgnored === null &&
      s46OvValid.planningAmount === 40,
    `Once the chosen name forms a series, the saved override is used (got ${s46OvValid.paySeries?.title}, $${s46OvValid.planningAmount})`
  );
  // Both invalid: no pay series at all, and the note names the override's problem
  await s46Clear();
  await s46Income("Suite46 Paycheque", 1400, -3);
  await s46Income("Suite46 Refund", 40, -5);
  const s46OvNone = await s46Forecast();
  const s46OvD3 = await s46OvDigest();
  assert(
    s46OvNone.incomeSource === "none" && s46OvNone.paySeries === null && s46OvNone.payOverrideIgnored?.reason === "1 entry" &&
      (s46OvD3?.message || "").includes("No income in your forecast — 'Suite46 Refund' doesn't look like regular pay (1 entry). Log your paycheques or set Expected pay"),
    `With no valid series either, incomeSource is "none" and the note names the reason (got ${s46OvNone.incomeSource}: ${s46OvD3?.message})`
  );
  await s33("PUT", "/api/settings/pay-title", { title: null });
  await Setting.destroy({ where: { key: "pay_title_ignored_notified" } });

  // 46.5 Expected pay: used only with no pay history, ignored after 2 paycheques
  await s46Clear();
  const s46BadExpected = await Promise.all([
    s33("PUT", "/api/settings/expected-pay", { nextDate: "2026-02-30", amount: 1000 }),
    s33("PUT", "/api/settings/expected-pay", { nextDate: getTorontoOffsetDate(5), amount: 0 }),
    s33("PUT", "/api/settings/expected-pay", { nextDate: getTorontoOffsetDate(5), amount: 1000, cadence: "daily" }),
  ]);
  assert(s46BadExpected.every((r) => r.status === 400), `Expected pay refuses a bad date, a zero amount and an unknown cadence (got ${s46BadExpected.map((r) => r.status)})`);
  const s46Expected = await s33("PUT", "/api/settings/expected-pay", { nextDate: getTorontoOffsetDate(5), amount: "1000" });
  const s46F5 = await s46Forecast();
  const s46ExpDays = s46F5.days.filter((d) => d.items.some((it) => it.title === "Expected pay")).map((d) => d.date);
  assert(
    s46Expected.status === 200 && s46Expected.body.expectedPay?.cadence === "bi-weekly" && s46Expected.body.expectedPayActive === true &&
      s46F5.incomeSource === "expected-pay" && s46F5.planningAmount === 1000 && s46F5.nextPayday === getTorontoOffsetDate(5) &&
      JSON.stringify(s46ExpDays) === JSON.stringify([5, 19, 33, 47].map(getTorontoOffsetDate)),
    `With no pay history the forecast uses Expected pay, bi-weekly by default (got ${s46F5.incomeSource}, ${s46ExpDays.join(" ")})`
  );
  assert((await Transaction.count({ where: { type: "INCOME" } })) === 0, "Expected pay creates no transactions");
  await s46Income("Suite46 Payroll", 1300, -24);
  const s46F6 = await s46Forecast();
  await s46Income("Suite46 Payroll", 1250, -10);
  const s46F7 = await s46Forecast();
  const s46PayAfter = await s33("GET", "/api/settings/pay");
  assert(
    s46F6.incomeSource === "expected-pay",
    `One paycheque isn't a pay series yet, so Expected pay still applies (got ${s46F6.incomeSource})`
  );
  assert(
    s46F7.incomeSource === "estimated" && !s46F7.days.some((d) => d.items.some((it) => it.title === "Expected pay")) &&
      s46PayAfter.body.expectedPayActive === false && s46PayAfter.body.expectedPay !== null,
    `After 2 paycheques Expected pay is ignored automatically, but kept (got ${s46F7.incomeSource})`
  );
  await s33("DELETE", "/api/settings/expected-pay");

  // 46.6 No income at all: the digest has the note and no low-balance alert
  await s46Clear();
  const { buildMorningDigest: s46Digest, NO_INCOME_NOTE: s46Note } = require("../services/notificationService");
  await s33("PUT", "/api/checking", { balance: 50 });
  const s46F8 = await s46Forecast();
  const s46D1 = await s46Digest();
  assert(
    s46F8.incomeSource === "none" && s46F8.planningAmount === null && s46D1?.message.includes(s46Note) && !s46D1.message.includes("Low Balance Alert"),
    `incomeSource "none": the digest says to log paycheques instead of a low-balance alert (got ${s46F8.incomeSource}: ${s46D1?.message})`
  );

  // 46.7 With income, only a dip soon alerts: one 40 days out doesn't, one in 5 days does
  await s33("PUT", "/api/settings/expected-pay", { nextDate: getTorontoOffsetDate(10), amount: 100 });
  const s46Base = await s46Forecast();
  const s46Deficit = Math.max(0, ...s46Base.days.map((d) => s46Base.startBalance - d.balance));
  const s46Start = Math.round((200 + s46Deficit + 500) * 100) / 100;
  await s33("PUT", "/api/checking", { balance: s46Start });
  const s46Bill = (title, amount, offset) =>
    Transaction.create({ title, amount, date: getTorontoOffsetDate(offset), type: "EXPENSE", category: "Other", isCleared: false });
  await s46Bill("Suite46 Far Bill", s46Start + 10000, 40);
  const s46F9 = await s46Forecast();
  const s46D2 = await s46Digest();
  assert(
    s46F9.lowestPoint.date === getTorontoOffsetDate(40) && s46F9.lowestPoint.balance < 0 && !(s46D2?.message || "").includes("Low Balance Alert"),
    `A dip 40 days out raises no alert (lowest ${s46F9.lowestPoint.balance} on ${s46F9.lowestPoint.date})`
  );
  const { shortDate: s46ShortDate } = require("../utils/shortDate");
  await s46Bill("Suite46 Near Bill", 600, 5);
  const s46D3 = await s46Digest();
  assert(
    s46D3?.priority === "high" && s46D3.message.includes(`Low Balance Alert: Lowest projected balance is`) && s46D3.message.includes(`on ${s46ShortDate(getTorontoOffsetDate(5))} (below`),
    `A dip in 5 days, before the next payday, raises the alert (got ${s46D3?.message})`
  );
  await s46Clear();
  await s33("DELETE", "/api/settings/expected-pay");

  // 46.8 Gem feed: INCOME_SOURCE, PLANNING_PAY, TYPICAL_PAY, NEXT_PAYDAY match GET /forecast
  for (let i = 0; i < s46Amounts.length; i++) await s46Income("Suite46 Acme Payroll", s46Amounts[i], -14 * i);
  const [s46Feed, s46Md, s46Api] = await Promise.all([
    s36(`/api/export/financial-feed.csv?key=${s36Key}`),
    s36(`/api/export/financial-feed.md?key=${s36Key}`),
    s46Forecast(),
  ]);
  const s46Rows = Object.fromEntries(s36ParseCsv(s46Feed.raw).filter((r) => r[0] === "FORECAST").map((r) => [r[1], r[2]]));
  assert(
    s46Rows.INCOME_SOURCE === "estimated" && s46Api.incomeSource === "estimated" &&
      parseFloat(s46Rows.PLANNING_PAY) === s46Api.planningAmount && s46Api.planningAmount === 1375 &&
      parseFloat(s46Rows.TYPICAL_PAY) === s46Api.typicalAmount && s46Rows.NEXT_PAYDAY === s46Api.nextPayday,
    `CSV FORECAST has INCOME_SOURCE, PLANNING_PAY, TYPICAL_PAY, NEXT_PAYDAY matching GET /forecast (got ${JSON.stringify(s46Rows)})`
  );
  assert(
    s46Md.raw.includes("**INCOME_SOURCE:** estimated") && s46Md.raw.includes("**PLANNING_PAY:** $1375.00") && s46Md.raw.includes("**TYPICAL_PAY:** $1500.00"),
    "Markdown feed has the same pay fields"
  );
  const s46Gem = await s33("GET", "/api/export/gemini-config");
  const s46GemText = JSON.stringify(s46Gem.body || {});
  assert(s46GemText.includes("Pay varies; Safe to Spend already uses a cautious paycheque."), "Gem instructions say pay varies and Safe to Spend is already cautious");

  // Cleanup
  await s46Clear();
  await Setting.destroy({ where: { key: ["pay_title", "expected_pay", "pay_title_ignored_notified"] } });
  if (s46OrigBuffer) await Setting.upsert({ key: "forecast_buffer", value: s46OrigBuffer.value });
  else await Setting.destroy({ where: { key: "forecast_buffer" } });
  await Account.update({ initialBalance: s46OrigBalance }, { where: { id: s46Checking.id } });
  await Transaction.update({ type: "INCOME" }, { where: { id: s46Parked.map((t) => t.id) } });

  // --- Suites 45, 47-50 (46 is taken by the variable-pay forecast branch): Bank CSV import, rules and the Review inbox (batch 7) ---
  const { Rule, ImportRef } = require("../models");
  const { getPrimaryCheckingAccount: s45GetChecking, getCalculatedCheckingBalance: s45CheckingBalance } = require("../services/checkingService");
  await Rule.destroy({ where: {} });
  await ImportRef.destroy({ where: {} });
  await Setting.destroy({ where: { key: { [Op.like]: "import_mapping:%" } } });
  const api = (method, apiPath, body) =>
    request({ hostname: "localhost", port: 8000, path: apiPath, method, headers: authHeaders }, body);
  // multipart/form-data upload, like the browser's FormData
  const uploadCsv = ({ accountId, mapping, csv, filename = "statement.csv", contentType = "text/csv", omitFile = false }) => {
    const boundary = `----fintrack${Date.now()}`;
    const parts = [];
    const field = (name, value) =>
      parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
    if (accountId) field("accountId", accountId);
    if (mapping) field("mapping", JSON.stringify(mapping));
    if (!omitFile) {
      parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${contentType}\r\n\r\n`));
      parts.push(Buffer.isBuffer(csv) ? csv : Buffer.from(csv));
      parts.push(Buffer.from("\r\n"));
    }
    parts.push(Buffer.from(`--${boundary}--\r\n`));
    const payload = Buffer.concat(parts);
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: "localhost",
          port: 8000,
          path: "/api/import/preview",
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": `multipart/form-data; boundary=${boundary}`,
            "Content-Length": payload.length,
          },
        },
        (res) => {
          let data = "";
          res.on("data", (c) => (data += c));
          res.on("end", () => {
            let parsed = {};
            try {
              parsed = data ? JSON.parse(data) : {};
            } catch {
              parsed = { raw: data };
            }
            resolve({ status: res.statusCode, body: parsed });
          });
        }
      );
      // The server may answer (413) before reading the whole body
      req.on("error", (err) => (err.code === "EPIPE" || err.code === "ECONNRESET" ? null : reject(err)));
      req.write(payload);
      req.end();
    });
  };
  const fixtureCsv = (name) => fs.readFileSync(path.join(__dirname, "fixtures", name), "utf8");
  // What the Import page sends to commit: the preview's rows, as previewed
  const commitRows = (preview, edits = {}) =>
    preview.rows.map((r, i) => ({
      date: r.date,
      description: r.description,
      amount: r.amount,
      direction: r.direction,
      occurrence: r.occurrence,
      category: r.category,
      ...(edits[i] || {}),
    }));

  // Bank imports treat rows dated on or before an account's balance anchor (created, balance typed,
  // synced) as history. These suites import old statements into accounts made today, so they date the
  // accounts back and clear anchors earlier suites stored; Suite 52 covers the anchor itself.
  const s45Opened = async (account, date = "2025-01-01") => {
    await sequelize.query(`UPDATE "${Account.getTableName()}" SET "createdAt" = :at WHERE "id" = :id`, {
      replacements: { at: `${date} 12:00:00.000 +00:00`, id: account.id },
    });
    await account.reload();
    return account;
  };
  await Setting.destroy({ where: { key: { [Op.like]: "balance_anchor:%" } } });
  await Transaction.destroy({ where: { title: { [Op.like]: "Statement sync – %" } }, force: true });
  await s45Opened(await s45GetChecking());

  console.log("\n--- Suite 45: Rules (CRUD, priority order, POST /expenses, categorize) ---");
  const s45Card = await s45Opened(await Account.create({ name: "Suite45 Visa", type: "CREDIT_CARD", initialBalance: 0, creditLimit: 5000 }));
  const s45Goal = await Account.create({ name: "Suite45 Goal", type: "SAVINGS_GOAL", initialBalance: 0 });
  const s45Bad = await Promise.all([
    api("POST", "/api/rules", { match: "uber" }),
    api("POST", "/api/rules", { match: "", category: "Shopping" }),
    api("POST", "/api/rules", { match: "uber", category: "Groceries" }),
    api("POST", "/api/rules", { match: "uber", accountId: s45Goal.id }),
    api("POST", "/api/rules", { match: "uber", accountId: (await s45GetChecking()).id }),
    api("POST", "/api/rules", { match: "uber", accountId: "not-a-uuid" }),
  ]);
  assert(
    s45Bad.every((r) => r.status === 400),
    `Rules need a match and a category or account; bad categories and accounts other than a card (Checking included) are refused (got ${s45Bad.map((r) => r.status)})`
  );
  const s45R1 = await api("POST", "/api/rules", { match: "Suite45 Uber", category: "Transportation", priority: 20 });
  const s45R2 = await api("POST", "/api/rules", { match: "suite45 uber eats", category: "Food & Drink", accountId: s45Card.id, priority: 10 });
  const s45List = await api("GET", "/api/rules");
  assert(
    s45R1.status === 201 && s45R2.status === 201 && s45List.body.map((r) => r.id).join() === [s45R2.body.id, s45R1.body.id].join() &&
      s45List.body[0].accountName === "Suite45 Visa",
    "Rules are created and listed in priority order (lowest number first) with the account's name"
  );
  // Fixed past dates: rules match on the payee name only
  const s45Eats = await api("POST", "/api/expenses", { name: "SUITE45 UBER EATS order", amount: 20, due_date: "2026-09-01", is_paid: true });
  const s45Ride = await api("POST", "/api/expenses", { name: "Suite45 Uber trip", amount: 15, due_date: "2026-09-01", is_paid: true });
  const s45EatsRow = await Transaction.findByPk(s45Eats.body.id);
  const s45RideRow = await Transaction.findByPk(s45Ride.body.id);
  const s45Checking = await s45GetChecking();
  assert(
    s45EatsRow.category === "Food & Drink" && s45EatsRow.fromAccountId === s45Card.id &&
      s45RideRow.category === "Transportation" && s45RideRow.fromAccountId === s45Checking.id,
    `POST /expenses without a category or account takes both from the matching rule, case-insensitive (got ${s45EatsRow.category}/${s45EatsRow.fromAccountId === s45Card.id}, ${s45RideRow.category})`
  );
  // Swap priorities: the "uber" rule now comes first and wins the category; the account still comes from the other rule
  await api("PUT", `/api/rules/${s45R1.body.id}`, { priority: 1 });
  const s45Eats2 = await api("POST", "/api/expenses", { name: "Suite45 Uber Eats lunch", amount: 12, due_date: "2026-09-01", is_paid: true });
  const s45Eats2Row = await Transaction.findByPk(s45Eats2.body.id);
  assert(
    s45Eats2Row.category === "Transportation" && s45Eats2Row.fromAccountId === s45Card.id,
    `Rules apply in priority order: after the swap the lower number wins the category (got ${s45Eats2Row.category})`
  );
  const s45Explicit = await api("POST", "/api/expenses", {
    name: "Suite45 Uber Eats dinner", amount: 30, due_date: "2026-09-01", is_paid: true, category: "Shopping", creditCardId: null,
  });
  const s45ExplicitRow = await Transaction.findByPk(s45Explicit.body.id);
  assert(
    s45ExplicitRow.category === "Shopping" && s45ExplicitRow.fromAccountId === s45Checking.id,
    "A category or account the client sends wins over the rules (creditCardId: null keeps Checking)"
  );
  const s45Cat = await api("POST", "/api/categorize-expense", { name: "suite45 uber eats" });
  assert(
    s45Cat.status === 200 && s45Cat.body.source === "rule" && s45Cat.body.category === "Transportation",
    `Category suggestions check the rules before history and AI (got ${JSON.stringify(s45Cat.body)})`
  );
  const s45Del = await api("DELETE", `/api/rules/${s45R1.body.id}`);
  const s45Del404 = await api("DELETE", `/api/rules/${s45R1.body.id}`);
  const s45ClearBoth = await api("PUT", `/api/rules/${s45R2.body.id}`, { category: null, accountId: null });
  assert(
    s45Del.status === 204 && s45Del404.status === 404 && s45ClearBoth.status === 400 && (await Rule.count()) === 1,
    "Rules can be deleted; an edit that leaves a rule with nothing to set is refused"
  );
  await Rule.destroy({ where: {} });
  await Transaction.destroy({ where: { title: { [Op.like]: "suite45 %" } }, force: true });

  console.log("\n--- Suite 47: Checking import (RBC format): match, new, re-import ---");
  // Suites 47-53 use fixed past dates: test/fixtures/*.csv hold Sep 2026 rows, the rows created here are
  // meant to match them, and an import only compares rows with each other. Past dates stay past, so this is
  // safe on any run date (the Ledger checks pass an explicit from=, since its default window is 3 months).
  const s47Checking = await s45GetChecking();
  const s47Accounts = await api("GET", "/api/import/accounts");
  assert(
    s47Accounts.status === 200 && s47Accounts.body[0].id === s47Checking.id &&
      s47Accounts.body.some((a) => a.id === s45Card.id) && !s47Accounts.body.some((a) => a.id === s45Goal.id),
    "GET /api/import/accounts lists Primary Checking and active cards only"
  );
  await Rule.create({ match: "grocery mart", category: "Essentials", priority: 5 });
  const s47Bill = await Transaction.create({
    title: "Sample Hydro", amount: 85.4, date: "2026-09-05", type: "EXPENSE", category: "Essentials",
    isCleared: false, fromAccountId: s47Checking.id,
  });
  // Same amount but nothing like the title, and a similar title 5 days off: neither matches
  const s47Decoy1 = await Transaction.create({
    title: "Gym", amount: 16.49, date: "2026-09-12", type: "EXPENSE", category: "Other", isCleared: false, fromAccountId: s47Checking.id,
  });
  const s47Decoy2 = await Transaction.create({
    title: "Pharmacy Plus", amount: 23.1, date: "2026-09-20", type: "EXPENSE", category: "Other", isCleared: false, fromAccountId: s47Checking.id,
  });
  const s47Today = getTorontoToday();
  const s47Before = await s45CheckingBalance(s47Checking, s47Today);
  const s47Count0 = await Transaction.count({ paranoid: false });
  const s47Preview = await uploadCsv({ accountId: s47Checking.id, csv: fixtureCsv("rbc-chequing.csv") });
  const s47ByLine = (line) => s47Preview.body.rows?.find((r) => r.line === line);
  assert(
    s47Preview.status === 200 && s47Preview.body.mappingSource === "suggested" &&
      s47Preview.body.counts.matched === 1 && s47Preview.body.counts.new === 7 && s47Preview.body.counts.skipped === 0,
    `Preview of the RBC file: 1 matched, 7 new, 0 skipped (got ${s47Preview.status} ${JSON.stringify(s47Preview.body.counts || s47Preview.body)})`
  );
  assert(
    s47ByLine(6).status === "match" && s47ByLine(6).match.id === s47Bill.id &&
      s47ByLine(8).status === "new" && s47ByLine(9).status === "new" &&
      s47ByLine(5).category === "Essentials" && s47ByLine(5).ruleId &&
      s47ByLine(2).category === "Income" && s47ByLine(3).status === "new" && s47ByLine(4).status === "new" &&
      s47ByLine(3).occurrence === 1 && s47ByLine(4).occurrence === 2,
    "The hydro bill 2 days off matches; same amount with another title, or 5+ days off, doesn't; rules set categories; repeated rows both import"
  );
  assert((await Transaction.count({ paranoid: false })) === s47Count0, "Preview saves nothing");
  const s47Commit = await api("POST", "/api/import/commit", {
    accountId: s47Checking.id,
    mapping: s47Preview.body.mapping,
    rows: commitRows(s47Preview.body, { 6: { category: "Entertainment" } }),
  });
  const s47BillAfter = await Transaction.findByPk(s47Bill.id);
  const s47Hydro = await Transaction.count({ where: { amount: 85.4 } });
  const s47After = await s45CheckingBalance(s47Checking, s47Today);
  const s47Expected = Math.round((s47Before + 2100 - 4.5 - 4.5 - 86.23 - 85.4 - 50 - 16.49 - 23.1) * 100) / 100;
  assert(
    s47Commit.status === 200 && s47Commit.body.created === 7 && s47Commit.body.matched === 1 && s47Commit.body.skipped === 0,
    `Commit creates 7 rows and marks 1 bill paid (got ${s47Commit.status} ${JSON.stringify(s47Commit.body)})`
  );
  assert(
    s47BillAfter.isCleared === true && s47Hydro === 1 && !s47BillAfter.needsReview,
    "The matched bill is marked paid, with no duplicate row for it"
  );
  assert(
    Math.abs(s47After - s47Expected) < 0.005,
    `Checking balance after the import: ${s47Before} + 2,100 in - 270.22 out = ${s47Expected} (got ${s47After})`
  );
  const s47New = await Transaction.findAll({ where: { id: { [Op.in]: s47Commit.body.ids } } });
  const s47Streaming = s47New.find((t) => t.title === "STREAMFLIX.COM");
  const s47Pay = s47New.find((t) => t.type === "INCOME");
  assert(
    s47New.length === 7 && s47New.every((t) => t.needsReview && t.isCleared && t.clientRef) &&
      s47Streaming.category === "Entertainment" && s47Pay.toAccountId === s47Checking.id && s47Pay.category === "Income" &&
      (await Transaction.findByPk(s47Decoy1.id)).isCleared === false && (await Transaction.findByPk(s47Decoy2.id)).isCleared === false,
    "New rows are paid, need review, carry a clientRef and keep the category edited in the preview; the decoy bills stay unpaid"
  );
  const s47Mapping = await api("GET", `/api/import/mapping/${s47Checking.id}`);
  assert(
    s47Mapping.status === 200 && s47Mapping.body.mapping?.amount === 6 && s47Mapping.body.mapping?.description.join() === "4,5",
    "The mapping is saved for the account"
  );
  // Re-import the same file: everything is skipped and nothing changes
  const s47Count1 = await Transaction.count({ paranoid: false });
  const s47Again = await uploadCsv({ accountId: s47Checking.id, csv: fixtureCsv("rbc-chequing.csv") });
  const s47AgainCommit = await api("POST", "/api/import/commit", { accountId: s47Checking.id, rows: commitRows(s47Again.body) });
  assert(
    s47Again.body.mappingSource === "saved" && s47Again.body.counts.skipped === 8 && s47Again.body.counts.new === 0 &&
      s47Again.body.counts.matched === 0 && s47AgainCommit.body.created === 0 && s47AgainCommit.body.matched === 0 &&
      (await Transaction.count({ paranoid: false })) === s47Count1 &&
      Math.abs((await s45CheckingBalance(s47Checking, s47Today)) - s47After) < 0.005,
    `Re-importing the same file creates nothing (got ${JSON.stringify(s47Again.body.counts)}, created ${s47AgainCommit.body.created})`
  );
  // A deleted imported row stays a duplicate while it's in the Trash
  await api("DELETE", `/api/expenses/${s47Streaming.id}`);
  const s47Trash = await uploadCsv({ accountId: s47Checking.id, csv: fixtureCsv("rbc-chequing.csv") });
  const s47TrashRow = s47Trash.body.rows.find((r) => r.description === "STREAMFLIX.COM");
  assert(
    s47TrashRow.status === "duplicate" && s47TrashRow.inTrash === true,
    "A row deleted to the Trash is still skipped on re-import"
  );

  console.log("\n--- Suite 48: Card import (TD format): charges, payment match, refund ---");
  const s48Card = await s45Opened(await Account.create({ name: "Suite48 TD Visa", type: "CREDIT_CARD", initialBalance: 1000, creditLimit: 5000 }));
  const s48Checking = await s45GetChecking();
  const s48Payment = await Transaction.create({
    title: "Payment for Suite48 TD Visa", amount: 200, date: "2026-09-09", type: "TRANSFER", category: "Credit Card Payment",
    isCleared: false, fromAccountId: s48Checking.id, toAccountId: s48Card.id,
  });
  // A bill on Checking that the card statement shows was charged to the card
  const s48Gas = await Transaction.create({
    title: "Gas-n-Go", amount: 61.2, date: "2026-09-13", type: "EXPENSE", category: "Transportation",
    isCleared: false, fromAccountId: s48Checking.id,
  });
  const s48Today = getTorontoToday();
  const s48CheckingBefore = await s45CheckingBalance(s48Checking, s48Today);
  const s48Preview = await uploadCsv({ accountId: s48Card.id, csv: fixtureCsv("td-visa.csv"), contentType: "application/vnd.ms-excel" });
  assert(
    s48Preview.status === 200 && s48Preview.body.mapping.hasHeader === false && s48Preview.body.mapping.debit === 2 &&
      s48Preview.body.counts.matched === 2 && s48Preview.body.counts.new === 3,
    `TD Visa preview (Windows' CSV type): debit/credit columns found, payment and gas bill matched, 3 new (got ${s48Preview.status} ${JSON.stringify(s48Preview.body.counts || s48Preview.body)})`
  );
  const s48Commit = await api("POST", "/api/import/commit", { accountId: s48Card.id, mapping: s48Preview.body.mapping, rows: commitRows(s48Preview.body) });
  await s48Card.reload();
  const s48CheckingAfter = await s45CheckingBalance(s48Checking, s48Today);
  const s48Refund = await Transaction.findOne({ where: { title: "ONLINESHOP.CA REFUND" } });
  const s48GasAfter = await Transaction.findByPk(s48Gas.id);
  assert(
    s48Commit.status === 200 && s48Commit.body.created === 3 && s48Commit.body.matched === 2,
    `Card commit: 3 created, 2 matched (got ${JSON.stringify(s48Commit.body)})`
  );
  assert(
    Math.abs(parseFloat(s48Card.initialBalance) - 933.35) < 0.005,
    `Card balance: 1,000 + 32.15 + 59.99 + 61.20 charges - 200 payment - 19.99 refund = 933.35, the statement's balance (got ${s48Card.initialBalance})`
  );
  assert(
    Math.abs(s48CheckingAfter - (s48CheckingBefore - 200)) < 0.005 && (await Transaction.findByPk(s48Payment.id)).isCleared === true,
    `The matched card payment is paid from Checking: Checking goes down by 200 (got ${s48CheckingBefore} -> ${s48CheckingAfter})`
  );
  const s48Purchase = await Transaction.findOne({ where: { title: "ONLINESHOP.CA*XY12AB" } });
  assert(
    s48Refund.type === "EXPENSE" && Math.abs(parseFloat(s48Refund.amount) + 19.99) < 0.005 && s48Refund.fromAccountId === s48Card.id &&
      s48Refund.category === s48Purchase.category && s48GasAfter.isCleared && s48GasAfter.fromAccountId === s48Card.id,
    `A refund is negative spending in its purchase's category (${s48Purchase.category}) and lowers the card; the matched gas bill moves to the card ` +
      `(got ${s48Refund.type} ${s48Refund.amount} ${s48Refund.category})`
  );
  const s48Again = await uploadCsv({ accountId: s48Card.id, csv: fixtureCsv("td-visa.csv") });
  const s48AgainCommit = await api("POST", "/api/import/commit", { accountId: s48Card.id, rows: commitRows(s48Again.body) });
  await s48Card.reload();
  assert(
    s48Again.body.counts.skipped === 5 && s48AgainCommit.body.created === 0 && s48AgainCommit.body.matched === 0 &&
      Math.abs(parseFloat(s48Card.initialBalance) - 933.35) < 0.005,
    `Re-importing the card file (matched rows included) creates nothing and leaves the balance (got ${JSON.stringify(s48Again.body.counts)})`
  );
  // Skip and "import as new instead of matching" are honoured
  const s48Bill = await Transaction.create({
    title: "Suite48 Streaming", amount: 9.99, date: "2026-10-01", type: "EXPENSE", category: "Subscription", isCleared: false, fromAccountId: s48Card.id,
  });
  const s48Csv = "10/01/2026,SUITE48 STREAMING,9.99,,\n10/02/2026,SUITE48 SKIPPED,5.00,,\n";
  const s48Edit = await uploadCsv({ accountId: s48Card.id, csv: s48Csv, mapping: { ...s48Preview.body.mapping } });
  const s48EditCommit = await api("POST", "/api/import/commit", {
    accountId: s48Card.id,
    rows: commitRows(s48Edit.body, { 0: { matchId: null }, 1: { skip: true } }),
  });
  assert(
    s48Edit.body.rows[0].status === "match" && s48EditCommit.body.created === 1 && s48EditCommit.body.skipped === 1 &&
      (await Transaction.findByPk(s48Bill.id)).isCleared === false,
    `A row unlinked from its match is imported as new and the bill stays unpaid; a skipped row isn't imported (got ${JSON.stringify(s48EditCommit.body)})`
  );

  console.log("\n--- Suite 49: Bad files are refused ---");
  const s49Map = { hasHeader: false, date: 0, description: [1], amount: 2, dateFormat: "YYYY-MM-DD" };
  const s49Bad = {
    pdf: await uploadCsv({ accountId: s48Card.id, csv: "2026-09-01,A,-1\n", filename: "statement.pdf", contentType: "application/pdf" }),
    xlsx: await uploadCsv({ accountId: s48Card.id, csv: "2026-09-01,A,-1\n", filename: "statement.xlsx", contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }),
    binary: await uploadCsv({ accountId: s48Card.id, csv: Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00, 0x08]) }),
    quote: await uploadCsv({ accountId: s48Card.id, csv: '2026-09-01,"unclosed,-1\n' }),
    noRows: await uploadCsv({ accountId: s48Card.id, csv: "hello,world\nfoo,bar\n", mapping: s49Map }),
    column: await uploadCsv({ accountId: s48Card.id, csv: "2026-09-01,A,-1\n", mapping: { ...s49Map, amount: 7 } }),
    mapping: await uploadCsv({ accountId: s48Card.id, csv: "2026-09-01,A,-1\n", mapping: { ...s49Map, dateFormat: "YY" } }),
    empty: await uploadCsv({ accountId: s48Card.id, csv: "\n\n" }),
    noFile: await uploadCsv({ accountId: s48Card.id, csv: "", omitFile: true }),
    goal: await uploadCsv({ accountId: s45Goal.id, csv: "2026-09-01,A,-1\n" }),
    tooMany: await uploadCsv({ accountId: s48Card.id, csv: Array.from({ length: 2001 }, (_, i) => `2026-09-01,ROW ${i},-1`).join("\n") }),
  };
  const s49Big = await uploadCsv({ accountId: s48Card.id, csv: "2026-09-01,A,-1\n" + "x".repeat(2 * 1024 * 1024) });
  const s49Statuses = Object.entries(s49Bad).map(([k, r]) => `${k}:${r.status}`);
  assert(
    Object.values(s49Bad).every((r) => r.status === 400 && typeof r.body.error === "string"),
    `Bad CSVs get a 400 with a message: other file types, binary, unclosed quote, no readable rows, bad mapping, empty, no file, a savings goal, over 2,000 rows (got ${s49Statuses})`
  );
  assert(s49Bad.noRows.body.details?.columns?.length === 2, "A mapping that reads nothing returns the columns so the user can fix it");
  assert(s49Big.status === 413, `A file over 2 MB is refused with 413 (got ${s49Big.status})`);
  const s49Commits = await Promise.all([
    api("POST", "/api/import/commit", { accountId: s48Card.id, rows: [] }),
    api("POST", "/api/import/commit", { accountId: s48Card.id, rows: [{ date: "09/01/2026", description: "A", amount: 1, direction: "out" }] }),
    api("POST", "/api/import/commit", { accountId: s48Card.id, rows: [{ date: "2026-09-01", description: "A", amount: -1, direction: "out" }] }),
  ]);
  assert(s49Commits.every((r) => r.status === 400), `Commit validates its rows (got ${s49Commits.map((r) => r.status)})`);
  // One transaction: a commit that fails part-way saves nothing
  const s49Count = await Transaction.count({ paranoid: false });
  await s48Card.update({ isActive: false });
  const s49Archived = await api("POST", "/api/import/commit", {
    accountId: s48Card.id, rows: [{ date: "2026-09-20", description: "SUITE49 X", amount: 3, direction: "out" }],
  });
  await s48Card.update({ isActive: true });
  assert(
    s49Archived.status === 400 && (await Transaction.count({ paranoid: false })) === s49Count,
    "An archived card can't be imported into, and nothing is saved"
  );

  console.log("\n--- Suite 50: Review inbox ---");
  const s50Inbox = await api("GET", "/api/import/review");
  // The imported rows carry the CSV fixtures' fixed past dates, so ask the Ledger from before them
  // (its default window is only the last 3 months)
  const s50All = await api("GET", "/api/expenses/all?from=2025-01-01");
  const s50Imported = [...s47Commit.body.ids, ...s48Commit.body.ids, ...s48EditCommit.body.ids].filter((id) => id !== s47Streaming.id);
  assert(
    s50Inbox.status === 200 && s50Imported.every((id) => s50Inbox.body.some((r) => r.id === id)) &&
      !s50Inbox.body.some((r) => r.id === s47Bill.id) &&
      s50All.body.rows.find((r) => r.id === s50Imported[0])?.needsReview === true &&
      s50All.body.rows.find((r) => r.id === s47Bill.id)?.needsReview === false,
    `GET /api/import/review lists imported rows only, and the Ledger rows say whether they need review (got ${s50Inbox.body.length})`
  );
  const s50Confirm = await api("POST", "/api/import/review/confirm", { ids: s50Imported.slice(0, 2) });
  const s50After = await api("GET", "/api/import/review");
  const s50BadConfirm = await api("POST", "/api/import/review/confirm", { ids: ["nope"] });
  assert(
    s50Confirm.body.confirmed === 2 && s50After.body.length === s50Inbox.body.length - 2 && s50BadConfirm.status === 400,
    "Confirm takes rows out of the inbox; bad ids are refused"
  );

  console.log("\n--- Suite 51: Both statements of one card payment, and edits that keep a row off Checking ---");
  const s51Map = { hasHeader: false, date: 0, description: [1], amount: 2, dateFormat: "YYYY-MM-DD" };
  const s51Checking = await s45GetChecking();
  const s51Today = getTorontoToday();
  // One $200 payment: "<BANK> CARD PAYMENT" leaves chequing on the 8th, "PAYMENT - THANK YOU" reaches the card on the 9th.
  // Each scenario's card has its own bank name, so the chequing line names exactly one card.
  const s51Run = async (label, month, { scheduled, cardFirst }) => {
    const name = `${label} (${scheduled ? "scheduled payment" : "no scheduled payment"}, ${cardFirst ? "card file first" : "chequing file first"})`;
    const card = await s45Opened(await Account.create({ name: `${label} Card`, type: "CREDIT_CARD", initialBalance: 500, creditLimit: 2000 }));
    const chequingCsv = `2026-${month}-08,${label.toUpperCase()} CARD PAYMENT,-200.00\n`;
    const cardCsv = `2026-${month}-09,PAYMENT - THANK YOU,200.00\n`;
    if (scheduled) {
      await Transaction.create({
        title: `Payment for ${label} Card`, amount: 200, date: `2026-${month}-08`, type: "TRANSFER", category: "Credit Card Payment",
        isCleared: false, fromAccountId: s51Checking.id, toAccountId: card.id,
      });
    }
    const before = await s45CheckingBalance(s51Checking, s51Today);
    const importInto = async (accountId, csv) => {
      const preview = await uploadCsv({ accountId, csv, mapping: s51Map });
      const commit = await api("POST", "/api/import/commit", { accountId, rows: commitRows(preview.body) });
      return { preview: preview.body, commit: commit.body };
    };
    const steps = cardFirst
      ? [await importInto(card.id, cardCsv), await importInto(s51Checking.id, chequingCsv)]
      : [await importInto(s51Checking.id, chequingCsv), await importInto(card.id, cardCsv)];
    await card.reload();
    const after = await s45CheckingBalance(s51Checking, s51Today);
    const rows = await Transaction.findAll({ where: { date: { [Op.between]: [`2026-${month}-01`, `2026-${month}-28`] } } });
    const spending = rows.filter((t) => t.type === "EXPENSE").length;
    const transfers = rows.filter((t) => t.type === "TRANSFER" && t.toAccountId === card.id);
    assert(
      Math.abs(parseFloat(card.initialBalance) - 300) < 0.005 && Math.abs(after - (before - 200)) < 0.005 &&
        spending === 0 && transfers.length === 1 && transfers[0].fromAccountId === s51Checking.id && transfers[0].isCleared,
      `${name}: card 500 -> 300, chequing down 200 once, one TRANSFER from chequing, no spending ` +
        `(got card ${card.initialBalance}, chequing ${before} -> ${after}, ${spending} expenses, ${transfers.length} transfers, ` +
        `second import ${JSON.stringify(steps[1].preview.counts)})`
    );
    // Importing both files again changes nothing
    const again = [await importInto(s51Checking.id, chequingCsv), await importInto(card.id, cardCsv)];
    await card.reload();
    assert(
      again.every((r) => r.preview.counts.skipped === 1 && r.commit.created === 0 && r.commit.matched === 0) &&
        Math.abs(parseFloat(card.initialBalance) - 300) < 0.005 && Math.abs((await s45CheckingBalance(s51Checking, s51Today)) - after) < 0.005,
      `${name}: importing both files again changes nothing`
    );
    return card;
  };
  const s51Cards = [
    await s51Run("Zorbex", "05", { scheduled: true, cardFirst: false }),
    await s51Run("Quillon", "06", { scheduled: true, cardFirst: true }),
    await s51Run("Marvex", "07", { scheduled: false, cardFirst: false }),
    await s51Run("Tolbin", "08", { scheduled: false, cardFirst: true }),
  ];

  // A no-op Save from Review on a card statement's payment keeps it off Checking
  const s51RefundCsv = "2026-04-10,PAYMENT RECEIVED,25.00\n";
  const s51RefundPreview = await uploadCsv({ accountId: s51Cards[3].id, csv: s51RefundCsv, mapping: s51Map });
  const s51RefundCommit = await api("POST", "/api/import/commit", { accountId: s51Cards[3].id, rows: commitRows(s51RefundPreview.body) });
  const s51RefundId = s51RefundCommit.body.ids[0];
  const s51BeforeSave = await s45CheckingBalance(s51Checking, s51Today);
  await s51Cards[3].reload();
  const s51CardBeforeSave = parseFloat(s51Cards[3].initialBalance);
  const s51Save = await api("PUT", `/api/expenses/${s51RefundId}`, {
    name: "PAYMENT RECEIVED", amount: 25, due_date: "2026-04-10", category: "Credit Card Payment", is_paid: true, creditCardId: null, recurrence: "none",
  });
  const s51RefundAfter = await Transaction.findByPk(s51RefundId);
  await s51Cards[3].reload();
  assert(
    s51Save.status === 200 && s51RefundAfter.fromAccountId === null &&
      Math.abs((await s45CheckingBalance(s51Checking, s51Today)) - s51BeforeSave) < 0.005 &&
      Math.abs(parseFloat(s51Cards[3].initialBalance) - s51CardBeforeSave) < 0.005,
    `Saving an imported card payment unchanged keeps it with no from-account; chequing and card don't move (from ${s51RefundAfter.fromAccountId})`
  );

  // A saved mapping that doesn't fit a new file falls back to the guess from the file
  await Setting.upsert({ key: `import_mapping:${s51Checking.id}`, value: JSON.stringify({ ...s51Map, date: 2, amount: 0 }) });
  const s51Fallback = await uploadCsv({ accountId: s51Checking.id, csv: "Date,Description,Amount\n2026-04-11,ZORBEX COFFEE,-4.00\n" });
  assert(
    s51Fallback.status === 200 && s51Fallback.body.mappingSource === "savedDidNotFit" && s51Fallback.body.counts.new === 1,
    `Saved columns that read nothing fall back to the file's own guess (got ${s51Fallback.status} ${s51Fallback.body.mappingSource})`
  );
  // Two cards paid the same amount the same week; both chequing lines say a card word ("visa", "mastercard").
  // Mastercard statement first, then chequing, then Visa: each chequing line links only to the card it names.
  const s51Visa = await s45Opened(await Account.create({ name: "Pemwick Visa", type: "CREDIT_CARD", initialBalance: 500, creditLimit: 2000 }));
  const s51Mc = await s45Opened(await Account.create({ name: "Drossel Mastercard", type: "CREDIT_CARD", initialBalance: 500, creditLimit: 2000 }));
  s51Cards.push(s51Visa, s51Mc);
  const s51TwoBefore = await s45CheckingBalance(s51Checking, s51Today);
  const s51Import = async (accountId, csv) => {
    const preview = await uploadCsv({ accountId, csv, mapping: s51Map });
    await api("POST", "/api/import/commit", { accountId, rows: commitRows(preview.body) });
    return preview.body;
  };
  await s51Import(s51Mc.id, "2026-09-09,PAYMENT - THANK YOU,317.45\n");
  const s51TwoChequing = await s51Import(
    s51Checking.id,
    "2026-09-07,PEMWICK VISA PAYMENT,-317.45\n2026-09-08,DROSSEL MASTERCARD PAYMENT,-317.45\n"
  );
  await s51Import(s51Visa.id, "2026-09-08,PAYMENT - THANK YOU,317.45\n");
  await s51Visa.reload();
  await s51Mc.reload();
  const s51TwoAfter = await s45CheckingBalance(s51Checking, s51Today);
  const s51VisaRow = s51TwoChequing.rows.find((r) => r.description.includes("VISA"));
  assert(
    Math.abs(parseFloat(s51Visa.initialBalance) - 182.55) < 0.005 && Math.abs(parseFloat(s51Mc.initialBalance) - 182.55) < 0.005 &&
      Math.abs(s51TwoAfter - (s51TwoBefore - 634.9)) < 0.005 && s51VisaRow.status === "new" && s51VisaRow.toCard?.id === s51Visa.id,
    `Two cards paid the same amount: each chequing line pays the card it names ` +
      `(Visa ${s51Visa.initialBalance}, Mastercard ${s51Mc.initialBalance}, chequing ${s51TwoBefore} -> ${s51TwoAfter}, Visa line ${s51VisaRow.status})`
  );

  await Transaction.destroy({ where: { toAccountId: { [Op.in]: s51Cards.map((c) => c.id) } }, force: true });
  await Account.destroy({ where: { id: { [Op.in]: s51Cards.map((c) => c.id) } } });

  console.log("\n--- Suite 52: Imports and the balance anchor, payments in both files, refunds as negative spending ---");
  const { getClearedMonthTotals: s52MonthTotals } = require("../services/trendsService");
  const s52Map = { hasHeader: false, date: 0, description: [1], amount: 2, dateFormat: "YYYY-MM-DD" };
  const s52Import = async (accountId, csv) => {
    const preview = await uploadCsv({ accountId, csv, mapping: s52Map });
    const commit = await api("POST", "/api/import/commit", { accountId, rows: commitRows(preview.body) });
    return { preview: preview.body, commit: commit.body };
  };
  const s52Checking = await s45GetChecking();
  const s52Today = getTorontoToday();

  // A card synced with its statement on Feb 28: February's rows are already in that balance
  const s52Card = await s45Opened(await Account.create({ name: "Brindle Card", type: "CREDIT_CARD", initialBalance: 300, creditLimit: 2000 }));
  const s52Sync = await api("POST", `/api/accounts/${s52Card.id}/reconcile`, { actualBalance: 400, date: "2026-02-28", reason: "adjustment" });
  await s52Card.reload();
  const s52CardSynced = parseFloat(s52Card.initialBalance);
  const s52CardImport = await s52Import(
    s52Card.id,
    "2026-02-10,BRINDLE HARDWARE,-80.00\n2026-02-20,BRINDLE HARDWARE REFUND,30.00\n2026-02-28,CORNER GROCER,-15.00\n2026-03-03,CORNER GROCER,-12.50\n"
  );
  await s52Card.reload();
  assert(
    s52Sync.status === 201 && Math.abs(s52CardSynced - 400) < 0.005 &&
      s52CardImport.preview.counts.history === 3 && s52CardImport.preview.counts.balanceChanging === 1 &&
      s52CardImport.preview.anchorDate === "2026-02-28" && Math.abs(s52CardImport.preview.balanceNow - 400) < 0.005 &&
      Math.abs(s52CardImport.preview.balanceAfter - 412.5) < 0.005,
    `Preview after a Feb 28 sync: 3 history rows, 1 that changes the balance, balance 400 -> 412.50 ` +
      `(got ${JSON.stringify(s52CardImport.preview.counts)}, anchor ${s52CardImport.preview.anchorDate}, ${s52CardImport.preview.balanceNow} -> ${s52CardImport.preview.balanceAfter})`
  );
  assert(
    s52CardImport.commit.created === 4 && s52CardImport.commit.history === 3 && Math.abs(parseFloat(s52Card.initialBalance) - 412.5) < 0.005 &&
      Math.abs(s52CardImport.commit.balance - 412.5) < 0.005,
    `Rows on or before the sync are saved as history: only March's 12.50 moves the card (got ${s52Card.initialBalance}, ${JSON.stringify(s52CardImport.commit)})`
  );
  const s52History = await Transaction.findAll({ where: { type: "EXPENSE", fromAccountId: s52Card.id, date: { [Op.lte]: "2026-02-28" } } });
  assert(
    s52History.length === 3 && s52History.every((t) => t.balanceApplied && t.isCleared),
    "History rows are cleared and marked applied, so editing or deleting them later works like any other row"
  );

  // Checking with its balance typed today: last month's statement is all history
  const s52CheckingSet = await api("PUT", "/api/checking", { balance: 2500 });
  const s52CheckingImport = await s52Import(
    s52Checking.id,
    "2026-01-05,PAYROLL DEPOSIT,1800.00\n2026-01-07,CORNER GROCER,-64.10\n2026-01-12,BRINDLE CARD PAYMENT,-150.00\n"
  );
  const s52CheckingAfter = await s45CheckingBalance(await s45GetChecking(), s52Today);
  await s52Card.reload();
  assert(
    s52CheckingSet.status === 200 && s52CheckingImport.preview.counts.history === 3 && s52CheckingImport.preview.counts.balanceChanging === 0 &&
      Math.abs(s52CheckingImport.preview.balanceAfter - 2500) < 0.005 && Math.abs(s52CheckingAfter - 2500) < 0.005 &&
      Math.abs(parseFloat(s52Card.initialBalance) - 412.5) < 0.005,
    `Importing a checking statement older than the typed balance leaves Checking at 2,500 and the card alone ` +
      `(got Checking ${s52CheckingAfter}, card ${s52Card.initialBalance}, ${JSON.stringify(s52CheckingImport.preview.counts)})`
  );

  // A card payment the app already has ("Payment for <card>", paid) and both statements: one transfer
  const s52Card2 = await s45Opened(await Account.create({ name: "Quorra Card", type: "CREDIT_CARD", initialBalance: 600, creditLimit: 2000 }));
  const s52Paid = await api("POST", "/api/expenses", {
    name: "Payment for Quorra Card", amount: 175, due_date: s52Today, category: "Credit Card Payment", is_paid: true,
    targetAccountId: s52Card2.id, recurrence: "none",
  });
  await s52Card2.reload();
  const s52Card2Paid = parseFloat(s52Card2.initialBalance);
  const s52CheckingPaid = await s45CheckingBalance(await s45GetChecking(), s52Today);
  // Both statements are newer than the anchors, so only links (no balance change) are expected
  await s45Opened(s52Card2, "2025-01-01");
  await Setting.destroy({ where: { key: { [Op.like]: "balance_anchor:%" } } });
  const s52Chq2 = await s52Import(s52Checking.id, `${s52Today},QUORRA CARD PAYMENT,-175.00\n`);
  const s52Card2Import = await s52Import(s52Card2.id, `${s52Today},PAYMENT - THANK YOU,175.00\n`);
  await s52Card2.reload();
  const s52Transfers = await Transaction.findAll({ where: { type: "TRANSFER", toAccountId: s52Card2.id } });
  assert(
    s52Paid.status === 201 && Math.abs(s52Card2Paid - 425) < 0.005 && s52Transfers.length === 1 &&
      s52Chq2.preview.rows[0].status === "match" && s52Card2Import.preview.rows[0].status === "match" &&
      Math.abs(parseFloat(s52Card2.initialBalance) - 425) < 0.005 &&
      Math.abs((await s45CheckingBalance(await s45GetChecking(), s52Today)) - s52CheckingPaid) < 0.005,
    `A paid "Payment for" row is the one transfer for both statements (got ${s52Transfers.length} transfers, card ${s52Card2.initialBalance}, ` +
      `rows ${s52Chq2.preview.rows[0]?.status}/${s52Card2Import.preview.rows[0]?.status})`
  );

  // History is decided per side of a card payment: Checking's side by Checking's anchor, the card's by its own
  const s52SetAnchor = async (accountId, date) => {
    await Setting.destroy({ where: { key: `balance_anchor:${accountId}` } });
    if (date) await Setting.create({ key: `balance_anchor:${accountId}`, value: date });
  };
  const s52Sides = async (label, { checkingAnchor, cardAnchor, cardFirst, expectCardDrop, expectCheckingDrop }) => {
    const card = await s45Opened(await Account.create({ name: `${label} Card`, type: "CREDIT_CARD", initialBalance: 900, creditLimit: 5000 }));
    await s52SetAnchor(s52Checking.id, checkingAnchor);
    await s52SetAnchor(card.id, cardAnchor);
    const checkingBefore = await s45CheckingBalance(await s45GetChecking(), s52Today);
    const files = [
      [s52Checking.id, `2026-01-20,${label.toUpperCase()} CARD PAYMENT,-251.37\n`],
      [card.id, "2026-01-21,PAYMENT - THANK YOU,251.37\n"],
    ];
    if (cardFirst) files.reverse();
    for (const [id, csv] of files) await s52Import(id, csv);
    await card.reload();
    const checkingAfter = await s45CheckingBalance(await s45GetChecking(), s52Today);
    const transfers = await Transaction.findAll({ where: { type: "TRANSFER", toAccountId: card.id } });
    const wantCard = expectCardDrop ? 648.63 : 900;
    const wantChecking = expectCheckingDrop ? checkingBefore - 251.37 : checkingBefore;
    assert(
      transfers.length === 1 && transfers[0].fromAccountId === s52Checking.id &&
        Math.abs(parseFloat(card.initialBalance) - wantCard) < 0.005 && Math.abs(checkingAfter - wantChecking) < 0.005,
      `${label} (${cardFirst ? "card file first" : "chequing file first"}): one transfer; card 900 -> ${wantCard}, ` +
        `chequing ${expectCheckingDrop ? "down 251.37" : "unchanged"} (got card ${card.initialBalance}, chequing ${checkingBefore} -> ${checkingAfter}, ${transfers.length} transfers)`
    );
    return card;
  };
  // Repro A: Checking's balance typed after the payment, the card's set before it
  const s52SideCards = [
    await s52Sides("Harbour", { checkingAnchor: "2026-01-25", cardAnchor: "2026-01-01", cardFirst: false, expectCardDrop: true, expectCheckingDrop: false }),
    await s52Sides("Halyard", { checkingAnchor: "2026-01-25", cardAnchor: "2026-01-01", cardFirst: true, expectCardDrop: true, expectCheckingDrop: false }),
    // Repro B: the card synced after the payment, Checking set before it
    await s52Sides("Lantern", { checkingAnchor: "2026-01-01", cardAnchor: "2026-01-25", cardFirst: false, expectCardDrop: false, expectCheckingDrop: true }),
    await s52Sides("Lumen", { checkingAnchor: "2026-01-01", cardAnchor: "2026-01-25", cardFirst: true, expectCardDrop: false, expectCheckingDrop: true }),
  ];
  // A scheduled "Payment for" matched by one statement: each side by its own anchor too
  const s52Sched = await s45Opened(await Account.create({ name: "Mooring Card", type: "CREDIT_CARD", initialBalance: 900, creditLimit: 5000 }));
  await s52SetAnchor(s52Checking.id, "2026-01-01");
  await s52SetAnchor(s52Sched.id, "2026-01-25");
  await Transaction.create({
    title: "Payment for Mooring Card", amount: 251.37, date: "2026-01-20", type: "TRANSFER", category: "Credit Card Payment",
    isCleared: false, fromAccountId: s52Checking.id, toAccountId: s52Sched.id,
  });
  const s52SchedBefore = await s45CheckingBalance(await s45GetChecking(), s52Today);
  const s52SchedImport = await s52Import(s52Checking.id, "2026-01-20,MOORING CARD PAYMENT,-251.37\n");
  await s52Sched.reload();
  assert(
    s52SchedImport.preview.rows[0].status === "match" && Math.abs(parseFloat(s52Sched.initialBalance) - 900) < 0.005 &&
      Math.abs((await s45CheckingBalance(await s45GetChecking(), s52Today)) - (s52SchedBefore - 251.37)) < 0.005,
    `A scheduled payment matched from chequing: Checking pays it, the card synced after it stays at 900 (got card ${s52Sched.initialBalance})`
  );
  s52SideCards.push(s52Sched);
  await Setting.destroy({ where: { key: { [Op.like]: "balance_anchor:%" } } });

  // Refunds: negative spending in the purchase's category, or "Refund" when there's no purchase
  const s52Card3 = await s45Opened(await Account.create({ name: "Vellum Card", type: "CREDIT_CARD", initialBalance: 0, creditLimit: 2000 }));
  await api("POST", "/api/rules", { match: "lumen outfitters", category: "Shopping", priority: 5 });
  const s52Refunds = await s52Import(
    s52Card3.id,
    "2026-03-04,LUMEN OUTFITTERS 0042,-60.00\n2026-03-11,LUMEN OUTFITTERS REFUND,20.00\n2026-03-15,MYSTERY STORE CREDIT,5.00\n"
  );
  await s52Card3.reload();
  const s52March = (await s52MonthTotals("2026-03-01", "2026-03-31"))["2026-03"] || { byCategory: {} };
  const s52RefundRows = s52Refunds.preview.rows.filter((r) => r.refund);
  assert(
    s52RefundRows.length === 2 && s52RefundRows[0].category === "Shopping" && s52RefundRows[1].category === "Refund" &&
      Math.abs((s52March.byCategory.Shopping || 0) - 40) < 0.005 && Math.abs((s52March.byCategory.Refund || 0) + 5) < 0.005 &&
      Math.abs(parseFloat(s52Card3.initialBalance) - 35) < 0.005,
    `A refund lowers its purchase's category (Shopping 60 - 20 = 40); one with no purchase is Refund (-5); the card owes 35 ` +
      `(got ${JSON.stringify(s52March.byCategory)}, card ${s52Card3.initialBalance}, ${s52RefundRows.map((r) => r.category)})`
  );
  // Editing a refund keeps it negative
  const s52RefundRow = await Transaction.findOne({ where: { title: "LUMEN OUTFITTERS REFUND" } });
  const s52RefundSave = await api("PUT", `/api/expenses/${s52RefundRow.id}`, {
    name: "LUMEN OUTFITTERS REFUND", amount: 20, due_date: "2026-03-11", category: "Shopping", is_paid: true, creditCardId: s52Card3.id, recurrence: "none",
  });
  await s52RefundRow.reload();
  await s52Card3.reload();
  assert(
    s52RefundSave.status === 200 && Math.abs(parseFloat(s52RefundRow.amount) + 20) < 0.005 && Math.abs(parseFloat(s52Card3.initialBalance) - 35) < 0.005,
    `Saving a refund unchanged keeps it -20 and the card at 35 (got ${s52RefundRow.amount}, card ${s52Card3.initialBalance})`
  );
  const s52Cards = [s52Card, s52Card2, s52Card3, ...s52SideCards].map((c) => c.id);
  await Transaction.destroy({
    where: { [Op.or]: [{ toAccountId: { [Op.in]: s52Cards } }, { fromAccountId: { [Op.in]: s52Cards } }] },
    force: true,
  });
  await Account.destroy({ where: { id: { [Op.in]: s52Cards } } });

  console.log("\n--- Suite 53: Imports match rows already paid in the app ---");
  const s53Map = { hasHeader: false, date: 0, description: [1], amount: 2, dateFormat: "YYYY-MM-DD" };
  const s53Checking = await s45GetChecking();
  const s53Today = getTorontoToday();
  const s53Add = async (body) => {
    const res = await api("POST", "/api/expenses", { category: "Food & Drink", is_paid: true, recurrence: "none", creditCardId: null, ...body });
    return Transaction.findByPk(res.body.id || res.body.transaction?.id);
  };
  const s53Preview = async (csv) => (await uploadCsv({ accountId: s53Checking.id, csv, mapping: s53Map })).body;
  const s53Commit = async (preview, edits) =>
    (await api("POST", "/api/import/commit", { accountId: s53Checking.id, rows: commitRows(preview, edits) })).body;

  // A Quick Add coffee, then the bank's line 2 days later: one row, no balance change, the user's title kept
  const s53Coffee = await s53Add({ name: "Coffee", amount: 4.5, due_date: "2025-11-03" });
  const s53Before = await s45CheckingBalance(s53Checking, s53Today);
  const s53Csv = "2025-11-05,TIM HORTONS #0001,-4.50\n";
  const s53P1 = await s53Preview(s53Csv);
  const s53C1 = await s53Commit(s53P1);
  await s53Coffee.reload();
  assert(
    s53Coffee && s53P1.rows[0].status === "match" && s53P1.rows[0].match.kind === "recorded" && s53P1.rows[0].match.id === s53Coffee.id &&
      s53P1.counts.recorded === 1 && s53C1.created === 0 && s53C1.matched === 1 &&
      Math.abs((await s45CheckingBalance(s53Checking, s53Today)) - s53Before) < 0.005 &&
      s53Coffee.title === "Coffee" && s53Coffee.category === "Food & Drink" &&
      (await Transaction.count({ where: { date: { [Op.between]: ["2025-11-01", "2025-11-30"] } } })) === 1,
    `A Quick Add 4.50 and the bank's charge 2 days later are one row; balance and title unchanged (got ${s53P1.rows[0].status} ${s53P1.rows[0].match?.kind}, ${JSON.stringify(s53C1)})`
  );
  const s53Again = await s53Preview(s53Csv);
  assert(
    s53Again.rows[0].status === "duplicate" && (await s53Commit(s53Again)).created === 0,
    "Re-importing the file after a match to a paid row adds nothing"
  );

  // Two equal coffees on different days pair by date
  const s53A = await s53Add({ name: "Latte", amount: 5.25, due_date: "2025-11-10" });
  const s53B = await s53Add({ name: "Latte", amount: 5.25, due_date: "2025-11-13" });
  const s53P2 = await s53Preview("2025-11-14,BEAN COUNTER CAFE,-5.25\n2025-11-11,BEAN COUNTER CAFE,-5.25\n");
  const s53C2 = await s53Commit(s53P2);
  assert(
    s53P2.rows[0].match?.id === s53B.id && s53P2.rows[1].match?.id === s53A.id && s53C2.created === 0 && s53C2.matched === 2,
    `Two equal coffees pair by date: Nov 14 with Nov 13, Nov 11 with Nov 10 (got ${s53P2.rows.map((r) => r.match?.date)})`
  );

  // A tax-exclusive Quick Add matches on its total with tax
  const s53Taxed = await s53Add({ name: "Hardware", amount: 40, due_date: "2025-11-17", category: "Shopping", isTaxExclusive: true, taxRate: 13 });
  const s53P3 = await s53Preview("2025-11-18,HOME DEPOT 7012,-45.20\n");
  assert(
    s53Taxed && Math.abs(parseFloat(s53Taxed.amount) - 45.2) < 0.005 && s53P3.rows[0].match?.id === s53Taxed.id && s53P3.rows[0].match.kind === "recorded",
    `A tax-exclusive 40 + 13% (45.20) matches the bank's 45.20 (got ${s53Taxed?.amount}, ${s53P3.rows[0].status})`
  );
  await s53Commit(s53P3);

  // A 20% tip: Possible match only, never automatic; "Same" links it and takes the bank amount
  const s53Dinner = await s53Add({ name: "Dinner", amount: 25, due_date: "2025-11-20" });
  const s53P4 = await s53Preview("2025-11-21,THE KEG 0218,-30.00\n");
  assert(
    s53P4.rows[0].status === "new" && s53P4.rows[0].possible?.id === s53Dinner.id && s53P4.rows[0].possible.reason === "tip" &&
      s53P4.counts.possible === 1 && s53P4.counts.recorded === 0,
    `A 20% tip is a Possible match, not automatic (got ${s53P4.rows[0].status}, ${JSON.stringify(s53P4.rows[0].possible)})`
  );
  const s53BeforeSame = await s45CheckingBalance(s53Checking, s53Today);
  const s53C4 = await s53Commit(s53P4, { 0: { linkId: s53Dinner.id } });
  await s53Dinner.reload();
  assert(
    s53C4.created === 0 && s53C4.matched === 1 && Math.abs(parseFloat(s53Dinner.amount) - 30) < 0.005 && s53Dinner.title === "Dinner" &&
      Math.abs((await s45CheckingBalance(s53Checking, s53Today)) - (s53BeforeSame - 5)) < 0.005 &&
      (await s53Preview("2025-11-21,THE KEG 0218,-30.00\n")).rows[0].status === "duplicate",
    `"Same" links the dinner, which takes the bank's 30.00 (chequing down the 5 tip only); re-import skips it (got ${JSON.stringify(s53C4)}, ${s53Dinner.amount})`
  );
  // Different (no linkId): a new row, the app row untouched
  const s53Lunch = await s53Add({ name: "Lunch", amount: 10, due_date: "2025-11-24" });
  const s53P5 = await s53Preview("2025-11-24,FOOD COURT,-12.00\n");
  const s53C5 = await s53Commit(s53P5);
  await s53Lunch.reload();
  assert(
    s53P5.rows[0].possible?.id === s53Lunch.id && s53C5.created === 1 && Math.abs(parseFloat(s53Lunch.amount) - 10) < 0.005,
    "Different: the bank row is added and the app row stays as it was"
  );
  // "Same" on a row Checking's balance already includes: the amount changes, the balance doesn't
  const s53Lunch2 = await s53Add({ name: "Team lunch", amount: 20, due_date: "2025-11-26" });
  await Setting.upsert({ key: `balance_anchor:${s53Checking.id}`, value: s53Today });
  const s53BeforeHist = await s45CheckingBalance(await s45GetChecking(), s53Today);
  const s53P6 = await s53Preview("2025-11-27,PHO HOUSE 12,-24.00\n");
  const s53C6 = await s53Commit(s53P6, { 0: { linkId: s53Lunch2.id } });
  await s53Lunch2.reload();
  assert(
    s53P6.rows[0].possible?.id === s53Lunch2.id && s53P6.rows[0].history && s53C6.created === 0 &&
      Math.abs(parseFloat(s53Lunch2.amount) - 24) < 0.005 &&
      Math.abs((await s45CheckingBalance(await s45GetChecking(), s53Today)) - s53BeforeHist) < 0.005,
    `Same on a tip older than Checking's typed balance: the lunch becomes 24.00, Checking stays put ` +
      `(got ${s53Lunch2.amount}, ${s53BeforeHist} -> ${await s45CheckingBalance(await s45GetChecking(), s53Today)})`
  );
  await Setting.destroy({ where: { key: `balance_anchor:${s53Checking.id}` } });

  // A line that names a card never pairs with a same-amount payment that isn't to that card
  const s53Ember = await s45Opened(await Account.create({ name: "Ember Visa", type: "CREDIT_CARD", initialBalance: 500, creditLimit: 2000 }));
  const s53Etransfer = await s53Add({ name: "Rent share", amount: 157.31, due_date: "2025-11-28", category: "Essentials" });
  await api("POST", "/api/import/commit", {
    accountId: s53Ember.id,
    rows: commitRows((await uploadCsv({ accountId: s53Ember.id, csv: "2025-11-29,PAYMENT - THANK YOU,157.31\n", mapping: s53Map })).body),
  });
  const s53P7 = await s53Preview("2025-11-28,EMBER VISA PAYMENT,-157.31\n2025-11-28,E-TRANSFER JOHN,-157.31\n");
  const s53C7 = await s53Commit(s53P7);
  const s53EmberPay = await Transaction.findOne({ where: { type: "TRANSFER", toAccountId: s53Ember.id } });
  await s53Ember.reload();
  assert(
    s53P7.rows[0].match?.id === s53EmberPay.id && s53P7.rows[1].match?.id === s53Etransfer.id && s53C7.created === 0 &&
      s53EmberPay.fromAccountId === s53Checking.id && Math.abs(parseFloat(s53Ember.initialBalance) - 342.69) < 0.005 &&
      (await Transaction.count({ where: { type: "EXPENSE", date: { [Op.between]: ["2025-11-28", "2025-11-29"] } } })) === 1,
    `"EMBER VISA PAYMENT" links to the card's payment and the e-transfer to the hand-entered row; nothing counted twice ` +
      `(got ${s53P7.rows.map((r) => r.match?.title)}, from ${s53EmberPay.fromAccountId === s53Checking.id ? "Checking" : s53EmberPay.fromAccountId}, created ${s53C7.created})`
  );
  await Transaction.destroy({ where: { [Op.or]: [{ toAccountId: s53Ember.id }, { fromAccountId: s53Ember.id }] }, force: true });
  await Account.destroy({ where: { id: s53Ember.id } });
  await Transaction.destroy({ where: { date: { [Op.between]: ["2025-11-01", "2025-11-30"] } }, force: true });

  // Cleanup Suites 45, 47-53
  await Rule.destroy({ where: {} });
  await ImportRef.destroy({ where: {} });
  await Setting.destroy({ where: { key: { [Op.like]: "import_mapping:%" } } });
  await Transaction.destroy({ where: {}, force: true });
  await Account.destroy({ where: { id: { [Op.in]: [s45Card.id, s45Goal.id, s48Card.id] } } });


  // ===================================================================================================
  // Batch 8: card statement cycles, sinking funds, price-change alerts, subscription suggestions
  // ===================================================================================================
  const { getStatementDate: s54Stmt, getStatementDueDate: s54Due, getCardStatement: s54CardStatement } =
    require("../services/statementService");
  const { getForecast: s54Forecast } = require("../services/forecastService");
  const s54ItemsOn = (forecast, date) => (forecast.days.find((d) => d.date === date) || { items: [] }).items;

  console.log("\n--- Suite 54: Card statement cycles (statement balance, new charges, forecast) ---");
  const s54Dates = [
    [s54Stmt("2026-03-01", 31), "2026-02-28", "statement day 31 closes Feb 28 in February"],
    [s54Stmt("2024-03-01", 31), "2024-02-29", "and Feb 29 in a leap year"],
    [s54Stmt("2026-03-31", 31), "2026-03-31", "a statement closing today is the latest statement"],
    [s54Stmt("2026-03-30", 31), "2026-02-28", "the day before a 31st closing, the last statement is February's"],
    [s54Stmt("2026-05-01", 31), "2026-04-30", "statement day 31 closes Apr 30"],
    [s54Stmt("2026-01-10", 15), "2025-12-15", "January before the 15th goes back to December"],
    [s54Due("2026-10-15", 10), "2026-11-10", "due day before the statement day: due next month"],
    [s54Due("2026-10-05", 28), "2026-10-28", "due day after the statement day: due the same month"],
    [s54Due("2026-01-31", 31), "2026-02-28", "a 31st due day after a Jan 31 statement is Feb 28"],
    [s54Due("2026-02-28", 31), "2026-03-31", "and after a Feb 28 statement it is Mar 31"],
  ];
  for (const [got, want, label] of s54Dates) assert(got === want, `Statement dates: ${label} (got ${got})`);

  const s54Bad = await Promise.all([
    s33("POST", "/api/credit-cards", { name: "Suite54 Bad", creditLimit: 1000, statementDay: 0 }),
    s33("POST", "/api/credit-cards", { name: "Suite54 Bad", creditLimit: 1000, statementDay: 32 }),
    s33("POST", "/api/credit-cards", { name: "Suite54 Bad", creditLimit: 1000, statementDay: 2.5 }),
  ]);
  assert(s54Bad.every((r) => r.status === 400), `statementDay must be a whole day 1-31 (got ${s54Bad.map((r) => r.status)})`);
  const s54Created = await s33("POST", "/api/credit-cards", {
    name: "Suite54 Visa", creditLimit: 5000, currentBalance: 0, dueDate: "2026-01-25", statementDay: 31,
  });
  const s54Card = await Account.findByPk(s54Created.body.id);
  const s54List = (await s33("GET", "/api/credit-cards")).body.find((c) => c.id === s54Card.id);
  const s54Expected = await s54CardStatement(s54Card, getTorontoToday());
  assert(
    s54Created.status === 201 && s54Card.statementDay === 31 && s54List.statement &&
      s54List.statement.statementDate === s54Expected.statementDate && s54List.statement.dueDate === s54Expected.dueDate,
    `A card saves its statement day and GET /credit-cards returns its statement (got ${JSON.stringify(s54List.statement)})`
  );

  // A fixed "today" of Mar 5, 2026: the last statement closed Feb 28 (statement day 31), due Mar 25
  const s54Today = "2026-03-05"; // fixed: every statement and forecast call below passes s54Today
  await s54Card.update({ initialBalance: 700 });
  const s54Row = (title, amount, date, extra = {}) =>
    Transaction.create({
      title, amount, date, type: "EXPENSE", category: "Shopping", isCleared: true, balanceApplied: true,
      fromAccountId: s54Card.id, ...extra,
    });
  await s54Row("Suite54 Feb 27", 100, "2026-02-27");
  await s54Row("Suite54 Feb 28", 50, "2026-02-28");
  await s54Row("Suite54 Mar 1", 120, "2026-03-01");
  await s54Row("Suite54 refund", -20, "2026-03-03");
  await s54Row("Suite54 interest up", 5, "2026-03-04", { type: "TRANSFER", category: "Adjustment" });
  await s54Row("Suite54 pending", 999, "2026-03-04", { isCleared: false, balanceApplied: false });
  await s54Row("Suite54 tomorrow", 300, "2026-03-06");
  await (await s54Row("Suite54 deleted", 500, "2026-03-02")).destroy();
  await Transaction.create({
    title: "Suite54 payment", amount: 200, date: "2026-03-02", type: "TRANSFER", category: "Credit Card Payment",
    isCleared: true, balanceApplied: true, toAccountId: s54Card.id,
  });
  const s54Split = await s54CardStatement(s54Card, s54Today);
  assert(
    s54Split.statementDate === "2026-02-28" && s54Split.dueDate === "2026-03-25" && s54Split.newCharges === 105 &&
      s54Split.statementBalance === 595 && s54Split.nextStatementDate === "2026-03-31",
    `Balance $700 splits at Feb 28: new charges $105 (Mar 1 $120, refund -$20, adjustment $5; the Feb 28 charge is ` +
      `on the statement; pending, future, deleted rows and payments are not charges), statement balance $595 due Mar 25 ` +
      `(got ${JSON.stringify(s54Split)})`
  );
  const s54OnClose = await s54CardStatement(s54Card, "2026-03-31");
  assert(
    s54OnClose.statementDate === "2026-03-31" && s54OnClose.newCharges === 0 && s54OnClose.statementBalance === 700,
    `On the closing day (Mar 31) everything is on the new statement (got ${JSON.stringify(s54OnClose)})`
  );
  await s54Card.update({ initialBalance: 60 });
  const s54Paid = await s54CardStatement(s54Card, s54Today);
  assert(
    s54Paid.statementBalance === 0,
    `A statement paid off (balance below the new charges) is $0, never negative (got ${s54Paid.statementBalance})`
  );

  // Forecast: a $1,000 scheduled payment on Mar 20 (a monthly series) keeps its amount even though the
  // statement is $595 (the rest pays new charges); it is capped only at the full balance projected for
  // its date: $700 + the $999 pending charge = $1,699. The Apr 20 payment after the due date stays.
  await s54Card.update({ initialBalance: 700 });
  const s54Checking = await s45GetChecking();
  const s54Series = await Transaction.create({
    title: "Suite54 Visa autopay", amount: 1000, date: "2026-03-20", type: "TRANSFER", category: "Credit Card Payment",
    isCleared: false, recurrence: "monthly", fromAccountId: s54Checking.id, toAccountId: s54Card.id,
  });
  await s54Row("Suite54 after the payment", 400, "2026-03-22", { isCleared: false, balanceApplied: false });
  const s54F1 = await s54Forecast(60, null, [], { todayStr: s54Today });
  const s54Mar20 = s54ItemsOn(s54F1, "2026-03-20");
  const s54Apr20 = s54ItemsOn(s54F1, "2026-04-20");
  assert(
    s54Mar20.length === 1 && s54Mar20[0].amount === -1000 && !s54Mar20[0].capped && !s54Mar20[0].statement &&
      s54Apr20.some((it) => it.title === "Suite54 Visa autopay" && it.amount === -1000) &&
      s54F1.cardPayments.some(
        (c) => c.id === s54Card.id && c.statementBalance === 595 && c.paymentDate === "2026-03-20" &&
          c.scheduled.length === 1 && c.scheduled[0].amount === 1000
      ),
    `A scheduled $1,000 payment above the $595 statement keeps its amount on Mar 20; later payments stay ` +
      `(got Mar 20 ${JSON.stringify(s54Mar20)}, Apr 20 ${JSON.stringify(s54Apr20)})`
  );
  await s54Series.update({ amount: 2500 });
  const s54FCap = await s54Forecast(60, null, [], { todayStr: s54Today });
  const s54Capped = s54ItemsOn(s54FCap, "2026-03-20");
  assert(
    s54Capped.length === 1 && s54Capped[0].amount === -1699 && s54Capped[0].capped && s54Capped[0].scheduledAmount === 2500 &&
      parseFloat((await Transaction.findByPk(s54Series.id)).amount) === 2500,
    `A $2,500 payment is capped at the full balance projected for Mar 20 ($700 + $999 pending; the Mar 22 charge ` +
      `comes later), and the scheduled row keeps $2,500 (got ${JSON.stringify(s54Capped)})`
  );
  const s54Sched = (await s54CardStatement(s54Card, s54Today)).scheduledPayment;
  assert(
    s54Sched && s54Sched.id === s54Series.id && s54Sched.amount === 2500 && s54Sched.projectedBalance === 1699 &&
      s54Sched.toNewCharges === 1104 && s54Sched.excess === 801,
    `The statement reports the next scheduled payment: $2,500 vs statement $595 and owed $1,699 -> $1,104 to new ` +
      `charges, $801 more than owed (got ${JSON.stringify(s54Sched)})`
  );
  await s54Series.update({ amount: 1000 });
  await s54Series.update({ date: "2026-04-02" });
  const s54F2 = await s54Forecast(60, null, [], { todayStr: s54Today });
  assert(
    s54ItemsOn(s54F2, "2026-03-25").some((it) => it.amount === -595 && it.statement) &&
      s54ItemsOn(s54F2, "2026-04-02").some((it) => it.amount === -1000),
    "With no payment scheduled before the due date, the statement balance is paid on the due date (Mar 25)"
  );
  await s54Card.update({ statementDay: null });
  const s54F3 = await s54Forecast(60, null, [], { todayStr: s54Today });
  assert(
    !s54F3.days.some((d) => d.items.some((it) => it.statement)) && s54ItemsOn(s54F3, "2026-04-02").some((it) => it.amount === -1000) &&
      !s54F3.cardPayments.some((c) => c.id === s54Card.id),
    "Without a statement day the forecast is unchanged: no statement payment, scheduled payments as entered"
  );
  const s54Clear = await s33("PUT", `/api/credit-cards/${s54Card.id}`, { statementDay: 15 });
  const s54Clear2 = await s33("PUT", `/api/credit-cards/${s54Card.id}`, { statementDay: "" });
  assert(
    s54Clear.status === 200 && s54Clear.body.statementDay === 15 && s54Clear.body.statement?.statementDay === 15 &&
      s54Clear2.status === 200 && s54Clear2.body.statementDay === null && s54Clear2.body.statement === null,
    "PUT /credit-cards sets and clears the statement day"
  );
  await Transaction.destroy({ where: { [Op.or]: [{ fromAccountId: s54Card.id }, { toAccountId: s54Card.id }] }, force: true });
  await Account.destroy({ where: { id: s54Card.id } });

  console.log("\n--- Suite 55: Sinking funds (linked bill, monthly amount, Safe to Spend, monthly transfer) ---");
  const { computeSinkingFund: s55Compute } = require("../services/sinkingFundService");
  const s55A = s55Compute({ current: 100, target: 1200, dueDate: "2027-03-01", todayStr: "2026-10-28" });
  const s55B = s55Compute({ current: 100, target: 1200, dueDate: "2027-03-01", todayStr: "2026-10-28", contributedThisMonth: true });
  const s55C = s55Compute({ current: 0, target: 1000, dueDate: "2027-01-15", todayStr: "2026-10-28" });
  const s55D = s55Compute({ current: 0, target: 100, dueDate: "2026-10-01", todayStr: "2026-10-28" });
  const s55E = s55Compute({ current: 500, target: 500, dueDate: "2027-01-01", todayStr: "2026-10-28" });
  const s55F = s55Compute({ current: 0, target: 310, dueDate: "2026-12-31", todayStr: "2026-10-31" });
  assert(
    s55A.monthly === 220 && s55A.dates.join() === "2026-10-28,2026-11-28,2026-12-28,2027-01-28,2027-02-28",
    `$1,100 left by Mar 1 from Oct 28: 5 monthly contributions of $220 starting today (got ${s55A.monthly}, ${s55A.dates})`
  );
  assert(
    s55B.monthly === 220 && s55B.dates[0] === "2026-11-01" && s55B.dates.length === 5,
    `Already contributed this month: contributions start Nov 1 (Nov-Mar, 5 of $220) (got ${s55B.dates})`
  );
  assert(s55C.monthly === 333.34 && s55C.dates.length === 3, `$1,000 over 3 months rounds up to $333.34 (got ${s55C.monthly})`);
  assert(s55D.monthly === 100 && s55D.overdue && s55D.dates.join() === "2026-10-28", "A due date that passed needs the rest today");
  assert(s55E.ready && s55E.monthly === 0, "A goal with enough saved needs nothing more");
  assert(
    s55F.dates.join() === "2026-10-31,2026-11-30,2026-12-31" && s55F.monthly === 103.34,
    `Month-end: from Oct 31, contributions fall on Nov 30 and Dec 31 (got ${s55F.dates})`
  );

  const s55Today = getTorontoToday();
  const s55Due = getTorontoOffsetDate(100);
  const s55Bill = await Transaction.create({
    title: "Suite55 Car Insurance", amount: 1200, date: s55Due, type: "EXPENSE", category: "Insurance",
    isCleared: false, recurrence: "yearly",
  });
  const s55Pay = await Transaction.create({
    title: "Suite55 Pay", amount: 2000, date: getTorontoOffsetDate(-20), type: "INCOME", category: "Income",
    isCleared: true, recurrence: "monthly", toAccountId: s54Checking.id,
  });
  const s55BadLinks = await Promise.all([
    s33("POST", "/api/savings-goals", { name: "Suite55 Bad", linkedRecurringGroupId: s55Pay.recurringGroupId }),
    s33("POST", "/api/savings-goals", { name: "Suite55 Bad", linkedRecurringGroupId: "00000000-0000-4000-8000-000000000000" }),
    s33("POST", "/api/savings-goals", { name: "Suite55 Bad", linkedRecurringGroupId: "nope" }),
  ]);
  assert(
    s55BadLinks.every((r) => r.status === 400) && (await Account.count({ where: { name: "Suite55 Bad" } })) === 0,
    `Only an expense series can be linked (income series, unknown and malformed ids refused) (got ${s55BadLinks.map((r) => r.status)})`
  );
  const s55Created = await s33("POST", "/api/savings-goals", { name: "Suite55 Fund", linkedRecurringGroupId: s55Bill.recurringGroupId });
  const s55Goal = await Account.findByPk(s55Created.body.id);
  const s55Expect = s55Compute({ current: 0, target: 1200, dueDate: s55Due, todayStr: s55Today });
  const s55Get = async () => (await s33("GET", "/api/savings-goals")).body.find((g) => g.id === s55Goal.id);
  const s55G1 = await s55Get();
  assert(
    s55Created.status === 201 && s55G1.linkedRecurringGroupId === s55Bill.recurringGroupId &&
      s55G1.sinkingFund?.linkedBill?.title === "Suite55 Car Insurance" && s55G1.sinkingFund.linkedBill.nextDate === s55Due &&
      s55G1.sinkingFund.targetAmount === 1200 && s55G1.sinkingFund.dueDate === s55Due &&
      s55G1.sinkingFund.monthly === s55Expect.monthly && s55G1.sinkingFund.firstDate === s55Today &&
      s55G1.sinkingFund.monthlyTransfer === null,
    `A goal linked to a $1,200 bill due in 100 days saves $${s55Expect.monthly}/month from today, using the bill's ` +
      `amount and date (got ${JSON.stringify(s55G1.sinkingFund)})`
  );
  const s55Own = await s33("PUT", `/api/savings-goals/${s55Goal.id}`, { target_amount: 900 });
  assert(
    s55Own.status === 200 && s55Own.body.sinkingFund.targetAmount === 900,
    "The goal's own target amount wins over the bill's"
  );
  await s33("PUT", `/api/savings-goals/${s55Goal.id}`, { target_amount: 1200 });

  // Safe to Spend: the monthly amount is planned today (Checking raised so the buffer never hides it)
  await s54Checking.update({ initialBalance: parseFloat(s54Checking.initialBalance) + 100000 });
  const s55WithFund = await s54Forecast(60);
  await s33("PUT", `/api/savings-goals/${s55Goal.id}`, { linkedRecurringGroupId: null });
  const s55Unlinked = await s54Forecast(60);
  await s33("PUT", `/api/savings-goals/${s55Goal.id}`, { linkedRecurringGroupId: s55Bill.recurringGroupId });
  const s55Planned = s54ItemsOn(s55WithFund, s55Today).find((it) => it.planned);
  assert(
    s55Planned && s55Planned.title === "Set aside for Suite55 Fund" && s55Planned.amount === -s55Expect.monthly &&
      Math.abs(s55Unlinked.safeToSpend - s55WithFund.safeToSpend - s55Expect.monthly * s55WithFund.sinkingFunds[0].plannedDates.filter((d) => !s55WithFund.nextPayday || d < s55WithFund.nextPayday).length) < 0.005 &&
      !s55Unlinked.days.some((d) => d.items.some((it) => it.planned)),
    `Safe to Spend sets the monthly amount aside on each contribution date before payday ` +
      `(got ${s55WithFund.safeToSpend} vs ${s55Unlinked.safeToSpend} unlinked, planned ${JSON.stringify(s55Planned)})`
  );

  // A bill already inside Safe to Spend's window is counted on its date, so nothing is set aside for it too
  const s55SoonBill = await Transaction.create({
    title: "Suite55 Registration", amount: 400, date: getTorontoOffsetDate(10), type: "EXPENSE", category: "Transportation",
    isCleared: false, recurrence: "yearly",
  });
  const s55NoSoon = await s54Forecast(60);
  const s55Soon = await s33("POST", "/api/savings-goals", { name: "Suite55 Soon", linkedRecurringGroupId: s55SoonBill.recurringGroupId });
  const s55WithSoon = await s54Forecast(60);
  const s55SoonGoal = (await s33("GET", "/api/savings-goals")).body.find((g) => g.id === s55Soon.body.id);
  assert(
    s55Soon.status === 201 && Math.abs(s55WithSoon.safeToSpend - s55NoSoon.safeToSpend) < 0.005 &&
      !s54ItemsOn(s55WithSoon, s55Today).some((it) => it.title === "Set aside for Suite55 Soon") &&
      s55WithSoon.sinkingFunds.some((f) => f.id === s55Soon.body.id && f.billInWindow) &&
      s55SoonGoal.sinkingFund.billInForecast === true && s55G1.sinkingFund.billInForecast === false,
    `A $400 bill due in 10 days: linking a goal to it leaves Safe to Spend as it was (got ${s55NoSoon.safeToSpend} -> ${s55WithSoon.safeToSpend})`
  );
  await Account.destroy({ where: { id: s55Soon.body.id } });
  await Transaction.destroy({ where: { recurringGroupId: s55SoonBill.recurringGroupId }, force: true });

  const s55NoLink = await s33("POST", "/api/savings-goals", { name: "Suite55 Plain", target_amount: 500, target_date: s55Due });
  const s55NoLinkSetup = await s33("POST", `/api/savings-goals/${s55NoLink.body.id}/monthly-transfer`, {});
  const s55Setup = await s33("POST", `/api/savings-goals/${s55Goal.id}/monthly-transfer`, {});
  const s55Again = await s33("POST", `/api/savings-goals/${s55Goal.id}/monthly-transfer`, {});
  const s55Transfers = await Transaction.findAll({ where: { toAccountId: s55Goal.id }, order: [["date", "ASC"]] });
  const s55Transfer = s55Transfers[0];
  const s55G2 = await s55Get();
  const s55WithTransfer = await s54Forecast(60);
  const s55TodayItems = s54ItemsOn(s55WithTransfer, s55Today);
  assert(
    s55NoLinkSetup.status === 409 && s55Setup.status === 201 && s55Again.status === 409 &&
      s55Transfers.map((t) => t.date).join() === s55Expect.dates.join() &&
      s55Transfers.every(
        (t) => t.type === "TRANSFER" && t.recurrence === "none" && t.recurringGroupId === s55Transfer.recurringGroupId &&
          t.fromAccountId === s54Checking.id && !t.isCleared
      ) &&
      Math.abs(s55Transfers.reduce((sum, t) => sum + parseFloat(t.amount), 0) - 1200) < 0.005 &&
      parseFloat(s55Transfer.amount) === s55Expect.monthly && s55Transfer.date === s55Today &&
      s55Setup.body.until === s55Expect.dates[s55Expect.dates.length - 1],
    `"Set up monthly transfer" schedules a $${s55Expect.monthly} transfer from Checking on each contribution date up to the ` +
      `due date (${s55Expect.dates.length}, adding up to $1,200); a second tap or a goal with no bill is refused ` +
      `(got ${s55NoLinkSetup.status}/${s55Setup.status}/${s55Again.status}, ${s55Transfers.map((t) => `${t.date}/${t.amount}/${t.recurrence}`)})`
  );
  // The transfers end with the due date: the generator adds none and the forecast shows none after it
  const { createRecurringExpenses: s55Generate } = require("../routes/recurring");
  await s55Generate();
  const s55Long = await s54Forecast(200);
  assert(
    (await Transaction.count({ where: { toAccountId: s55Goal.id } })) === s55Expect.dates.length &&
      !s55Long.days.some((d) => d.date > s55Due && d.items.some((it) => it.title === "Contribution to Suite55 Fund")),
    "No contribution is generated or projected after the due date"
  );
  assert(
    s55G2.sinkingFund.monthlyTransfer?.amount === s55Expect.monthly &&
      s55G2.sinkingFund.monthlyTransfer?.until === s55Expect.dates[s55Expect.dates.length - 1] &&
      !s55WithTransfer.days.some((d) => d.items.some((it) => it.planned)) &&
      s55TodayItems.some((it) => it.title === "Contribution to Suite55 Fund" && it.amount === -s55Expect.monthly) &&
      Math.abs(s55WithTransfer.safeToSpend - s55WithFund.safeToSpend) < 0.005,
    `With the transfer set up the forecast projects the transfer instead of the planned amount: Safe to Spend is unchanged ` +
      `(got ${s55WithTransfer.safeToSpend} vs ${s55WithFund.safeToSpend})`
  );
  // This month's scheduled transfer counts as saved: the monthly amount stays the same once it's set up
  const { getSinkingFunds: s55Funds } = require("../services/sinkingFundService");
  // Fixed dates: every s55Funds call below passes "2026-10-28" as today
  const s55Jan = await Account.create({
    name: "Suite55 Jan Fund", type: "SAVINGS_GOAL", initialBalance: 0, targetAmount: 1050, dueDate: "2027-01-30",
    linkedRecurringGroupId: s55Bill.recurringGroupId,
  });
  const s55Before = (await s55Funds("2026-10-28", null, [s55Jan])).get(s55Jan.id);
  await Transaction.create({
    title: "Contribution to Suite55 Jan Fund", amount: 262.5, date: "2026-10-28", type: "TRANSFER", category: "Savings Transfer",
    isCleared: false, recurrence: "monthly", fromAccountId: s54Checking.id, toAccountId: s55Jan.id,
  });
  const s55After = (await s55Funds("2026-10-28", null, [s55Jan])).get(s55Jan.id);
  assert(
    s55Before.monthly === 262.5 && s55Before.dates.length === 4 && s55After.monthly === 262.5 &&
      s55After.dates.join() === "2026-11-01,2026-12-01,2027-01-01" && s55After.monthlyTransfer?.amount === 262.5,
    `$1,050 by Jan 30 from Oct 28 is $262.50 x 4; with Oct's $262.50 scheduled it stays $262.50 for Nov-Jan ` +
      `(got ${s55Before.monthly} -> ${s55After.monthly}, ${s55After.dates})`
  );
  await Transaction.destroy({ where: { toAccountId: s55Jan.id }, force: true });
  await Account.destroy({ where: { id: s55Jan.id } });
  await s54Checking.reload();
  await s54Checking.update({ initialBalance: parseFloat(s54Checking.initialBalance) - 100000 });
  await Transaction.destroy({
    where: { [Op.or]: [{ toAccountId: { [Op.in]: [s55Goal.id, s55NoLink.body.id] } }, { title: { [Op.like]: "Suite55 %" } }] },
    force: true,
  });
  await Account.destroy({ where: { id: { [Op.in]: [s55Goal.id, s55NoLink.body.id] } } });

  console.log("\n--- Suite 56: Price-change alerts (nightly job and digest, once per change) ---");
  const { runDailySweep: s56Sweep } = require("../services/dailySweepService");
  const { buildMorningDigest: s56Digest } = require("../services/notificationService");
  const s56Today = getTorontoToday();
  // A monthly series: the paid amounts before the change (oldest first), then the new amount
  const s56Series = async (title, priorAmounts, newAmount, newDaysAgo) => {
    let groupId = null;
    const amounts = [...priorAmounts, newAmount];
    for (let k = 0; k < amounts.length; k++) {
      const row = await Transaction.create({
        title, amount: amounts[k], date: getTorontoOffsetDate(newDaysAgo - 30 * (amounts.length - 1 - k)),
        type: "EXPENSE", category: "Subscriptions", isCleared: true, recurrence: "monthly",
        ...(groupId ? { recurringGroupId: groupId } : {}),
      });
      groupId = groupId || row.recurringGroupId;
    }
    return { groupId };
  };
  const s56Netflix = await s56Series("Suite56 Netflix", [16.49, 16.49, 16.49], 18.99, -3);
  await s56Series("Suite56 Spotify", [11.99, 11.99, 11.99], 12.99, -4); // +8%, steady before: an alert
  await s56Series("Suite56 Hydro", [100, 100, 100], 104, -3); // 4%: not an alert
  await s56Series("Suite56 Hydro Varies", [100, 120, 90], 130, -3); // +44%, but it varies: not an alert
  await s56Series("Suite56 New Plan", [25, 25], 35, -3); // only two amounts before it: not an alert yet
  await s56Series("Suite56 Old Gym", [40, 40, 40], 60, -50); // changed 50 days ago: history, not news
  await Setting.destroy({ where: { key: "price_alerts_pending" } });
  const s56Run1 = await s56Sweep({ todayStr: s56Today });
  const s56Pending = JSON.parse((await Setting.findByPk("price_alerts_pending"))?.value || "[]");
  const s56PendingNetflix = s56Pending.find((p) => p.title === "Suite56 Netflix");
  const s56PendingSpotify = s56Pending.find((p) => p.title === "Suite56 Spotify");
  assert(
    s56Run1.priceAlerts === 2 && s56Pending.length === 2 &&
      s56PendingNetflix?.from === 16.49 && s56PendingNetflix?.to === 18.99 &&
      s56PendingSpotify?.from === 11.99 && s56PendingSpotify?.to === 12.99,
    `The nightly job finds Netflix $16.49 -> $18.99 and Spotify $11.99 -> $12.99 (steady before), not a 4% change, ` +
      `a hydro bill that varies, a series with only two amounts, or a change from 50 days ago (got ${JSON.stringify(s56Pending)})`
  );
  const s56Tomorrow = getTorontoOffsetDate(1);
  // Read the digest without the month close, which on the 1st lists the month's price rises too
  const s56Msg = (digest) => withoutMonthClose(digest?.message);
  const s56D1 = await s56Digest(null, { todayStr: s56Today });
  const s56D2 = await s56Digest(null, { todayStr: s56Today });
  const s56D2b = await s56Digest(null, { todayStr: s56Tomorrow });
  assert(
    s56Msg(s56D1).includes("Suite56 Netflix $16.49 → $18.99") && !s56Msg(s56D1).includes("Hydro") &&
      s56Msg(s56D2).includes("Suite56 Netflix $16.49 → $18.99") &&
      !s56Msg(s56D2b).includes("Suite56 Netflix"),
    `The digest says "Suite56 Netflix $16.49 → $18.99" on one day: a retry that day repeats it, ` +
      `the next day's digest doesn't (got ${JSON.stringify(s56D1?.message)})`
  );
  const s56Run2 = await s56Sweep({ todayStr: s56Today });
  const s56D3 = await s56Digest(null, { todayStr: s56Tomorrow });
  assert(
    s56Run2.priceAlerts === 0 && !s56Msg(s56D3).includes("Suite56 Netflix"),
    `The next night the same change is not alerted again (got ${s56Run2.priceAlerts})`
  );
  // The next charges at the new price are not a change; once the new price is steady, a later rise is a new alert
  for (const daysAgo of [-2, -1]) {
    await Transaction.create({
      title: "Suite56 Netflix", amount: 18.99, date: getTorontoOffsetDate(daysAgo), type: "EXPENSE", category: "Subscriptions",
      isCleared: true, recurrence: "monthly", recurringGroupId: s56Netflix.groupId,
    });
  }
  const s56Run3 = await s56Sweep({ todayStr: s56Today });
  await Transaction.create({
    title: "Suite56 Netflix", amount: 20.99, date: s56Today, type: "EXPENSE", category: "Subscriptions",
    isCleared: true, recurrence: "monthly", recurringGroupId: s56Netflix.groupId,
  });
  const s56Run4 = await s56Sweep({ todayStr: s56Today });
  const s56D4 = await s56Digest(null, { todayStr: s56Today });
  assert(
    s56Run3.priceAlerts === 0 && s56Run4.priceAlerts === 1 && s56Msg(s56D4).includes("Suite56 Netflix $18.99 → $20.99") &&
      !s56Msg(s56D4).includes("$16.49"),
    `Same price again: no alert; a new rise ($18.99 -> $20.99) alerts once more (got ${s56Run3.priceAlerts}/${s56Run4.priceAlerts})`
  );
  await Transaction.destroy({ where: { title: { [Op.like]: "Suite56 %" } }, force: true });
  await Setting.destroy({ where: { key: { [Op.or]: [{ [Op.like]: "price_alert:%" }, "price_alerts_pending"] } } });

  console.log("\n--- Suite 57: \"Make this a subscription?\" suggestions (accept, dismiss) ---");
  const s57Add = (title, amount, daysAgo, extra = {}) =>
    Transaction.create({
      title, amount, date: getTorontoOffsetDate(-daysAgo), type: "EXPENSE", category: "Subscriptions", isCleared: true, ...extra,
    });
  const { displayPayeeTitle: s57Display } = require("../utils/payeeNormalizer");
  const s57Names = [
    ["Spotify 10/22", "Spotify"], ["NETFLIX.COM 866-579-7172", "NETFLIX.COM"], ["Hydro #4521 Oct 2026", "Hydro"],
    ["Rogers (416) 555-1234", "Rogers"], ["7-Eleven", "7-Eleven"], ["Apple iCloud+", "Apple iCloud+"], ["10/22", "10/22"],
  ];
  assert(
    s57Names.every(([raw, want]) => s57Display(raw) === want),
    `Series names drop one charge's date, reference and phone number but keep the rest as typed ` +
      `(got ${s57Names.map(([raw]) => s57Display(raw))})`
  );
  const s57Spotify = [await s57Add("Spotify 10/22", 11.99, 5), await s57Add("SPOTIFY 09/22", 11.99, 35), await s57Add("Spotify", 12.3, 65)];
  await s57Add("Suite57 Gym", 50, 3); await s57Add("Suite57 Gym", 50, 33); await s57Add("Suite57 Gym", 80, 63); // amount differs
  await s57Add("Suite57 Coffee", 5, 2); await s57Add("Suite57 Coffee", 5, 7); await s57Add("Suite57 Coffee", 5, 12); // weekly-ish
  await s57Add("Suite57 Old", 9, 70); await s57Add("Suite57 Old", 9, 100); await s57Add("Suite57 Old", 9, 130); // stopped
  const s57Cloud = [await s57Add("Suite57 Cloud", 2.99, 1), await s57Add("Suite57 Cloud", 2.99, 31), await s57Add("Suite57 Cloud", 2.99, 61)];
  const s57Get = async () => (await s33("GET", "/api/alerts/subscription-suggestions")).body.suggestions || [];
  const s57L1 = await s57Get();
  const s57Sp = s57L1.find((s) => s.key === "spotify");
  assert(
    s57Sp && s57Sp.id === s57Spotify[0].id && s57Sp.dates.length === 3 && s57Sp.amount === 11.99 &&
      s57L1.some((s) => s.key === "suite57 cloud") && s57L1.length === 2,
    `Three monthly charges with the same title (dates removed) and amount within 5% are suggested; a different amount, ` +
      `weekly charges and a pattern that stopped are not (got ${JSON.stringify(s57L1.map((s) => s.key))})`
  );
  const s57Dismiss = await s33("POST", `/api/alerts/subscription-suggestions/${s57Cloud[0].id}/dismiss`, {});
  await s57Add("Suite57 Cloud", 2.99, 0);
  const s57L2 = await s57Get();
  const s57Dismissed = JSON.parse((await Setting.findByPk("subscription_suggestions_dismissed"))?.value || "[]");
  const s57Dismiss2 = await s33("POST", `/api/alerts/subscription-suggestions/${s57Cloud[0].id}/dismiss`, {});
  assert(
    s57Dismiss.status === 204 && s57Dismissed.includes("suite57 cloud") && !s57L2.some((s) => s.key === "suite57 cloud") &&
      s57Dismiss2.status === 404,
    `Dismiss is remembered in a Setting, also after a new charge (got ${s57Dismiss.status}, ${JSON.stringify(s57Dismissed)})`
  );
  const s57BadName = await s33("POST", `/api/alerts/subscription-suggestions/${s57Spotify[0].id}/accept`, { title: "  " });
  const s57Accept = await s33("POST", `/api/alerts/subscription-suggestions/${s57Spotify[0].id}/accept`, {});
  const s57Rows = await Transaction.findAll({ where: { recurringGroupId: s57Accept.body.recurringGroupId }, order: [["date", "ASC"]] });
  const s57Next = getNextOccurrenceDate(s57Spotify[0].date, "monthly", 1);
  assert(
    s57BadName.status === 400 && s57Accept.status === 201 && s57Accept.body.title === "Spotify" && s57Sp.title === "Spotify" &&
      s57Rows.slice(2).every((r) => r.title === "Spotify") && s57Rows[0].title === "Spotify" && s57Rows[1].title === "SPOTIFY 09/22" &&
      s57Rows.length === 4 &&
      s57Rows.filter((r) => r.recurrence === "monthly").map((r) => r.date).join() === [s57Spotify[0].date, s57Next].join() &&
      s57Rows.slice(0, 2).every((r) => r.recurrence === "none") && s57Rows[3].date === s57Next && !s57Rows[3].isCleared &&
      parseFloat(s57Rows[3].amount) === 11.99,
    `Accept makes the newest charge a monthly series named "Spotify" (no date from one charge; older charges join it as ` +
      `history) and the next "Spotify" charge is generated for ${s57Next} (got ${s57Rows.map((r) => `${r.date}/${r.recurrence}/${r.title}`)})`
  );
  const s57L3 = await s57Get();
  const s57Again = await s33("POST", `/api/alerts/subscription-suggestions/${s57Spotify[0].id}/accept`, {});
  assert(
    !s57L3.some((s) => s.key === "spotify") && s57Again.status === 404,
    "An accepted suggestion is gone and can't be accepted twice"
  );
  await Transaction.destroy({ where: { [Op.or]: [{ title: { [Op.like]: "Suite57 %" } }, { title: { [Op.like]: "spotify%" } }] }, force: true });
  await Setting.destroy({ where: { key: { [Op.or]: ["subscription_suggestions_dismissed", { [Op.like]: "recurring_restart_from:%" }] } } });

  console.log("\n--- Suite 58: Paying a bill from its sinking fund; scheduled card payments above the statement ---");
  const { computeSinkingFund: s58Compute } = require("../services/sinkingFundService");
  const s58Today = getTorontoToday();
  const s58Checking = await s45GetChecking();
  const s58CheckingBal = async () => (await getBalancesSummary()).checking;
  const s58Bill = (title, amount, days, recurrence = "yearly") =>
    Transaction.create({
      title, amount, date: getTorontoOffsetDate(days), type: "EXPENSE", category: "Insurance",
      isCleared: false, recurrence, fromAccountId: s58Checking.id,
    });
  const s58Goal = (name, balance, bill, extra = {}) =>
    Account.create({
      name, type: "SAVINGS_GOAL", initialBalance: balance, targetAmount: parseFloat(bill.amount), dueDate: bill.date,
      linkedRecurringGroupId: bill.recurringGroupId, isActive: true, ...extra,
    });
  const s58Goals = async () => (await s33("GET", "/api/savings-goals")).body;

  // Safe to Spend with a linked bill inside its window: the fund covers min(bill, balance + contributions
  // dated before the bill); only the shortfall leaves Checking, on one line that says so
  await s58Checking.update({ initialBalance: parseFloat(s58Checking.initialBalance) + 100000 });
  const s58NoBill = (await s54Forecast(60)).safeToSpend;
  const s58Full = await s58Bill("Suite58 Insurance", 600, 5);
  const s58Unlinked = (await s54Forecast(60)).safeToSpend;
  const s58FullGoal = await s58Goal("Suite58 Insurance Fund", 600, s58Full);
  const s58F = await s54Forecast(60);
  const s58Line = s54ItemsOn(s58F, s58Full.date).find((it) => it.title.startsWith("Suite58 Insurance"));
  assert(
    Math.abs(s58NoBill - s58Unlinked - 600) < 0.005 && Math.abs(s58F.safeToSpend - s58NoBill) < 0.005 &&
      s58Line?.title === "Suite58 Insurance $600 (fund covers $600)" && s58Line.amount === 0 && s58Line.fundCovers === 600 &&
      s58F.sinkingFunds.some((f) => f.id === s58FullGoal.id && f.fundCovers === 600 && f.billInWindow) &&
      !s58F.days.some((d) => d.items.some((it) => it.planned)),
    `A fully funded $600 bill leaves Safe to Spend as it was without the bill (${s58NoBill}; got ${s58F.safeToSpend}, ` +
      `unlinked ${s58Unlinked}), on one line: ${JSON.stringify(s58Line)}`
  );
  await s58FullGoal.update({ initialBalance: 450 });
  const s58Partial = await s54Forecast(60);
  const s58PartLine = s54ItemsOn(s58Partial, s58Full.date).find((it) => it.title.startsWith("Suite58 Insurance"));
  assert(
    Math.abs(s58NoBill - s58Partial.safeToSpend - 150) < 0.005 &&
      s58PartLine?.title === "Suite58 Insurance $600 (fund covers $450)" && s58PartLine.amount === -150,
    `A partly funded bill ($450 of $600): only the $150 shortfall counts (got ${s58NoBill} -> ${s58Partial.safeToSpend}, ` +
      `${JSON.stringify(s58PartLine)})`
  );
  const s58Contribution = await Transaction.create({
    title: "Suite58 contribution", amount: 150, date: getTorontoOffsetDate(2), type: "TRANSFER", category: "Savings Transfer",
    isCleared: false, fromAccountId: s58Checking.id, toAccountId: s58FullGoal.id,
  });
  const s58WithContribution = await s54Forecast(60);
  const s58ContLine = s54ItemsOn(s58WithContribution, s58Full.date).find((it) => it.title.startsWith("Suite58 Insurance"));
  assert(
    Math.abs(s58NoBill - s58WithContribution.safeToSpend - 150) < 0.005 && s58ContLine?.amount === 0 &&
      s58ContLine.fundCovers === 600 &&
      s54ItemsOn(s58WithContribution, getTorontoOffsetDate(2)).some((it) => it.title === "Suite58 contribution" && it.amount === -150),
    `A $150 contribution before the bill counts once: it leaves Checking on its date and the fund then covers all $600 ` +
      `(got ${s58NoBill} -> ${s58WithContribution.safeToSpend}, ${JSON.stringify(s58ContLine)})`
  );
  // The dashboard (GET /forecast), the AI tools and the Gem feed show the same Safe to Spend
  const { executeTool: s58Tool } = require("../routes/gemini");
  const [s58Api, s58Ai, s58Feed] = await Promise.all([
    s33("GET", "/api/forecast?days=60"),
    s58Tool("simulatePurchase", { amount: 1, account: "checking" }, s58Today),
    s36(`/api/export/financial-feed.csv?key=${s36Key}`),
  ]);
  const s58FeedSafe = parseFloat(
    (s36ParseCsv(s58Feed.raw).find((r) => r[0] === "FORECAST" && r[1] === "SAFE_TO_SPEND") || [])[2]
  );
  assert(
    Math.abs(s58Api.body.safeToSpend - s58WithContribution.safeToSpend) < 0.005 &&
      Math.abs(s58Ai.currentSafeToSpend - s58Api.body.safeToSpend) < 0.005 &&
      Math.abs(s58FeedSafe - s58Api.body.safeToSpend) < 0.005,
    `Dashboard, AI tools and Gem feed agree on Safe to Spend with the fund covering the bill ` +
      `(got ${s58Api.body.safeToSpend} / ${s58Ai.currentSafeToSpend} / ${s58FeedSafe})`
  );
  await s58Contribution.destroy({ force: true });
  await s58FullGoal.update({ initialBalance: 600 });
  const s58Before = await s58CheckingBal();
  const s58Paid = await s33("PUT", `/api/expenses/${s58Full.id}`, { is_paid: true, payFromGoalId: s58FullGoal.id });
  const s58After = await s58CheckingBal();
  await s58FullGoal.reload();
  const s58FromFund = await Transaction.findAll({ where: { fromAccountId: s58FullGoal.id } });
  assert(
    s58Paid.status === 200 && s58Paid.body.sinkingFund?.paidFromFund?.amount === 600 &&
      s58Paid.body.sinkingFund.paidFromFund.shortfall === 0 && Math.abs(s58After - s58Before) < 0.005 &&
      parseFloat(s58FullGoal.initialBalance) === 0 && s58FromFund.length === 1 &&
      s58FromFund[0].type === "TRANSFER" && s58FromFund[0].toAccountId === s58Checking.id && s58FromFund[0].isCleared &&
      s58FromFund[0].date === s58Today,
    `Paying the $600 bill (due in 5 days) from its fund moves $600 fund -> Checking in one transfer dated today: Checking is unchanged ` +
      `(got ${s58Before} -> ${s58After}, fund ${s58FullGoal.initialBalance}, ${JSON.stringify(s58Paid.body.sinkingFund)})`
  );
  // The yearly bill rolls the fund on to next year, with a new pace
  const s58NextYear = getNextOccurrenceDate(s58Full.date, "yearly", 1);
  const s58Rolled = (await s58Goals()).find((g) => g.id === s58FullGoal.id);
  const s58Pace = s58Compute({ current: 0, target: 600, dueDate: s58NextYear, todayStr: s58Today });
  assert(
    s58Rolled.target_date === s58NextYear && parseFloat(s58Rolled.goal_amount) === 600 &&
      s58Rolled.sinkingFund.dueDate === s58NextYear && s58Rolled.sinkingFund.monthly === s58Pace.monthly &&
      s58Rolled.sinkingFund.monthlyTransfer === null && s58Rolled.sinkingFund.done === false &&
      s58Paid.body.sinkingFund.rolledOver.some((r) => r.goalId === s58FullGoal.id && r.dueDate === s58NextYear),
    `A yearly bill rolls the fund to ${s58NextYear} at $${s58Pace.monthly}/month, and the transfer can be set up again ` +
      `(got ${s58Rolled.target_date}, ${JSON.stringify(s58Rolled.sinkingFund)})`
  );

  // Partial: $200 saved for a $500 bill. The fund pays $200; the $300 shortfall stays on Checking.
  const s58Part = await s58Bill("Suite58 Tires", 500, 7);
  const s58PartGoal = await s58Goal("Suite58 Tires Fund", 200, s58Part);
  const s58PB = await s58CheckingBal();
  const s58PartPaid = await s33("PUT", `/api/expenses/${s58Part.id}`, { is_paid: true, payFromGoalId: s58PartGoal.id });
  const s58PA = await s58CheckingBal();
  await s58PartGoal.reload();
  assert(
    s58PartPaid.status === 200 && s58PartPaid.body.sinkingFund.paidFromFund.amount === 200 &&
      s58PartPaid.body.sinkingFund.paidFromFund.shortfall === 300 && Math.abs(s58PB - s58PA - 300) < 0.005 &&
      parseFloat(s58PartGoal.initialBalance) === 0,
    `A partly funded bill: the fund pays $200 and Checking the $300 shortfall (got Checking ${s58PB} -> ${s58PA})`
  );

  // Unchecked: no transfer; the fund keeps its money and still rolls over
  const s58Un = await s58Bill("Suite58 Licence", 300, 9);
  const s58UnGoal = await s58Goal("Suite58 Licence Fund", 300, s58Un);
  const s58UB = await s58CheckingBal();
  const s58UnPaid = await s33("PUT", `/api/expenses/${s58Un.id}`, { is_paid: true });
  const s58UA = await s58CheckingBal();
  await s58UnGoal.reload();
  assert(
    s58UnPaid.status === 200 && s58UnPaid.body.sinkingFund?.paidFromFund === null &&
      (await Transaction.count({ where: { fromAccountId: s58UnGoal.id } })) === 0 &&
      parseFloat(s58UnGoal.initialBalance) === 300 && Math.abs(s58UB - s58UA - 300) < 0.005 &&
      s58UnGoal.dueDate === getNextOccurrenceDate(s58Un.date, "yearly", 1),
    `Unchecking "Pay from fund" pays the bill from Checking with no transfer; the fund keeps $300 and rolls over ` +
      `(got Checking ${s58UB} -> ${s58UA}, fund ${s58UnGoal.initialBalance}, due ${s58UnGoal.dueDate})`
  );

  // A goal saving for another bill can't pay this one, and the bill stays unpaid
  const s58Other = await s58Bill("Suite58 Other", 80, 11);
  const s58Wrong = await s33("PUT", `/api/expenses/${s58Other.id}`, { is_paid: true, payFromGoalId: s58UnGoal.id });
  const s58NotPaidAgain = await s33("PUT", `/api/expenses/${s58Un.id}`, { name: "Suite58 Licence", payFromGoalId: s58UnGoal.id });
  assert(
    s58Wrong.status === 400 && !(await Transaction.findByPk(s58Other.id)).isCleared && s58NotPaidAgain.status === 400,
    `Paying from a goal that isn't saving for the bill, or outside marking it paid, is refused (got ${s58Wrong.status}/${s58NotPaidAgain.status})`
  );

  // One-time bill: linked through linkedBillId; once paid, the goal is Done
  const s58Once = await s58Bill("Suite58 Roof repair", 250, 15, "none");
  const s58OneOffs = (await s33("GET", "/api/savings-goals/one-off-bills")).body;
  const s58OnceGoalRes = await s33("POST", "/api/savings-goals", { name: "Suite58 Roof Fund", linkedBillId: s58Once.id });
  const s58OnceGoal = await Account.findByPk(s58OnceGoalRes.body.id);
  await s58OnceGoal.update({ initialBalance: 250 });
  await s58Once.reload();
  const s58OnceBefore = (await s58Goals()).find((g) => g.id === s58OnceGoal.id);
  const s58OncePaid = await s33("PUT", `/api/expenses/${s58Once.id}`, { is_paid: true, payFromGoalId: s58OnceGoal.id });
  const s58Done = (await s58Goals()).find((g) => g.id === s58OnceGoal.id);
  const s58DoneSetup = await s33("POST", `/api/savings-goals/${s58OnceGoal.id}/monthly-transfer`, {});
  assert(
    s58OneOffs.some((b) => b.id === s58Once.id) && !s58OneOffs.some((b) => b.id === s58Other.id) &&
      s58OnceGoalRes.status === 201 && s58OnceGoal.linkedRecurringGroupId === s58Once.recurringGroupId &&
      s58OnceBefore.sinkingFund.linkedBill.oneOff && s58OnceBefore.sinkingFund.targetAmount === 250 &&
      s58OnceBefore.sinkingFund.dueDate === s58Once.date &&
      s58OncePaid.body.sinkingFund.paidFromFund.amount === 250 && s58Done.sinkingFund.done === true &&
      s58Done.sinkingFund.paidOn === s58Today && parseFloat(s58Done.current_amount) === 0 && s58DoneSetup.status === 409,
    `A one-time bill can be saved for; once paid from the fund the goal is Done ` +
      `(got ${JSON.stringify(s58Done.sinkingFund)}, setup ${s58DoneSetup.status})`
  );
  // The nightly sweep clears a linked bill on its date: the fund pays it (the default), Checking is
  // unchanged and the goal rolls over
  const { runDailySweep: s58Sweep } = require("../services/dailySweepService");
  const s58Due = await s58Bill("Suite58 Sweep insurance", 1200, 0);
  const s58SweepGoal = await s58Goal("Suite58 Sweep Fund", 1200, s58Due);
  const s58SB = await s58CheckingBal();
  const s58SweepRes = await s58Sweep({ todayStr: s58Today });
  const s58SA = await s58CheckingBal();
  await s58SweepGoal.reload();
  await s58Due.reload();
  assert(
    s58Due.isCleared && s58SweepRes.paidFromFunds >= 1 && Math.abs(s58SA - s58SB) < 0.005 &&
      parseFloat(s58SweepGoal.initialBalance) === 0 &&
      (await Transaction.count({ where: { fromAccountId: s58SweepGoal.id, type: "TRANSFER", isCleared: true } })) === 1 &&
      s58SweepGoal.dueDate === getNextOccurrenceDate(s58Due.date, "yearly", 1),
    `The sweep clears a $1,200 linked bill due today, pays it from the fund (Checking ${s58SB} -> ${s58SA}) and rolls ` +
      `the goal to ${s58SweepGoal.dueDate}`
  );

  await s58Checking.reload();
  await s58Checking.update({ initialBalance: parseFloat(s58Checking.initialBalance) - 100000 });
  const s58GoalIds = [s58FullGoal.id, s58PartGoal.id, s58UnGoal.id, s58OnceGoal.id, s58SweepGoal.id];
  await Transaction.destroy({
    where: { [Op.or]: [{ title: { [Op.like]: "Suite58 %" } }, { fromAccountId: { [Op.in]: s58GoalIds } }] },
    force: true,
  });
  await Account.destroy({ where: { id: { [Op.in]: s58GoalIds } } });

  // Scheduled card payment above the statement balance (real today): statement $600, owed $900 by the payment date
  const s58Day = (d) => Number(d.split("-")[2]);
  const s58Card = await Account.create({
    name: "Suite58 Visa", type: "CREDIT_CARD", initialBalance: 800, creditLimit: 5000, isActive: true,
    statementDay: s58Day(getTorontoOffsetDate(-5)), dueDate: getTorontoOffsetDate(10),
  });
  await Transaction.create({
    title: "Suite58 groceries", amount: 200, date: getTorontoOffsetDate(-2), type: "EXPENSE", category: "Groceries",
    isCleared: true, balanceApplied: true, fromAccountId: s58Card.id,
  });
  await Transaction.create({
    title: "Suite58 pending", amount: 100, date: getTorontoOffsetDate(1), type: "EXPENSE", category: "Shopping",
    isCleared: false, fromAccountId: s58Card.id,
  });
  const s58Pay = await Transaction.create({
    title: "Suite58 Visa payment", amount: 900, date: getTorontoOffsetDate(3), type: "TRANSFER", category: "Credit Card Payment",
    isCleared: false, recurrence: "monthly", fromAccountId: s58Checking.id, toAccountId: s58Card.id,
  });
  const s58CardGet = async () => (await s33("GET", "/api/credit-cards")).body.find((c) => c.id === s58Card.id);
  const s58C1 = await s58CardGet();
  assert(
    s58C1.statement.statementBalance === 600 && s58C1.statement.newCharges === 200 &&
      s58C1.statement.scheduledPayment?.id === s58Pay.id && s58C1.statement.scheduledPayment.amount === 900 &&
      s58C1.statement.scheduledPayment.toNewCharges === 300 && s58C1.statement.scheduledPayment.excess === 0,
    `Scheduled $900 vs statement $600: $300 goes to new charges, nothing more than owed ` +
      `(got ${JSON.stringify(s58C1.statement)})`
  );
  await s58Pay.update({ amount: 1500 });
  const s58C2 = await s58CardGet();
  const s58FC = await s54Forecast(60);
  const s58PayItem = s54ItemsOn(s58FC, s58Pay.date).find((it) => it.title === "Suite58 Visa payment");
  assert(
    s58C2.statement.scheduledPayment.excess === 600 && s58C2.statement.scheduledPayment.projectedBalance === 900 &&
      s58PayItem && s58PayItem.amount === -900 && s58PayItem.capped && s58PayItem.scheduledAmount === 1500,
    `A $1,500 payment is $600 more than the $900 owed: the card warns, and the forecast caps it at $900 ` +
      `(got ${JSON.stringify(s58C2.statement.scheduledPayment)}, ${JSON.stringify(s58PayItem)})`
  );
  const s58Bad = await Promise.all([
    s33("POST", `/api/credit-cards/${s58Card.id}/scheduled-payment`, { transactionId: s58Pay.id, pay: "most" }),
    s33("POST", `/api/credit-cards/${s58Card.id}/scheduled-payment`, { transactionId: s58Card.id, pay: "full" }),
  ]);
  const s58Stmt = await s33("POST", `/api/credit-cards/${s58Card.id}/scheduled-payment`, { transactionId: s58Pay.id, pay: "statement" });
  const s58Rows1 = await Transaction.findAll({ where: { recurringGroupId: s58Pay.recurringGroupId }, order: [["date", "ASC"]] });
  const s58Next = getNextOccurrenceDate(s58Pay.date, "monthly", 1);
  assert(
    s58Bad[0].status === 400 && s58Bad[1].status === 409 && s58Stmt.status === 200 &&
      s58Stmt.body.statement.scheduledPayment.amount === 600 && s58Stmt.body.statement.scheduledPayment.excess === 0 &&
      s58Rows1.length === 2 && s58Rows1[0].id === s58Pay.id && parseFloat(s58Rows1[0].amount) === 600 &&
      s58Rows1[1].date === s58Next && parseFloat(s58Rows1[1].amount) === 1500 && s58Rows1[1].recurrence === "monthly",
    `"Pay statement balance" sets only that payment to $600; the series' next payment (${s58Next}) keeps $1,500 ` +
      `(got ${s58Bad.map((r) => r.status)}, ${s58Rows1.map((r) => `${r.date}/${r.amount}/${r.recurrence}`)})`
  );
  const s58FullPay = await s33("POST", `/api/credit-cards/${s58Card.id}/scheduled-payment`, { transactionId: s58Pay.id, pay: "full" });
  const s58Rows2 = await Transaction.findAll({ where: { recurringGroupId: s58Pay.recurringGroupId }, order: [["date", "ASC"]] });
  assert(
    s58FullPay.status === 200 && s58Rows2.length === 2 && parseFloat(s58Rows2[0].amount) === 900 &&
      parseFloat(s58Rows2[1].amount) === 1500,
    `"Pay full balance" sets only that payment to the $900 owed (got ${s58Rows2.map((r) => `${r.date}/${r.amount}`)})`
  );
  await Transaction.destroy({ where: { [Op.or]: [{ fromAccountId: s58Card.id }, { toAccountId: s58Card.id }] }, force: true });
  await Account.destroy({ where: { id: s58Card.id } });

  console.log("\n--- Suite 59: Card-charged bills paid from their fund with the card; every card payment capped; un-marking undoes a fund payment ---");
  const { runDailySweep: s59Sweep } = require("../services/dailySweepService");
  const s59Today = getTorontoToday();
  const s59Checking = await s45GetChecking();
  const s59CheckingBal = async () => (await getBalancesSummary()).checking;
  await s59Checking.update({ initialBalance: parseFloat(s59Checking.initialBalance) + 100000 });

  // Ruling 2: every scheduled card payment is capped at the card's balance projected for its date, running
  // (after earlier payments, plus charges up to that date, including projected recurring ones)
  const s59Visa = await Account.create({ name: "Suite59 Visa", type: "CREDIT_CARD", initialBalance: 500, creditLimit: 5000, isActive: true });
  await Transaction.create({
    title: "Suite59 Visa streaming", amount: 40, date: getTorontoOffsetDate(-20), type: "EXPENSE", category: "Subscriptions",
    isCleared: true, balanceApplied: true, recurrence: "monthly", fromAccountId: s59Visa.id,
  });
  const s59VisaPay = await Transaction.create({
    title: "Suite59 Visa payment", amount: 500, date: getTorontoOffsetDate(3), type: "TRANSFER", category: "Credit Card Payment",
    isCleared: false, recurrence: "monthly", fromAccountId: s59Checking.id, toAccountId: s59Visa.id,
  });
  const s59NextPay = getNextOccurrenceDate(s59VisaPay.date, "monthly", 1);
  const s59R2 = await s54Forecast(60);
  const s59First = s54ItemsOn(s59R2, s59VisaPay.date).find((it) => it.title === "Suite59 Visa payment");
  const s59Later = s54ItemsOn(s59R2, s59NextPay).find((it) => it.title === "Suite59 Visa payment");
  assert(
    s59First?.amount === -500 && !s59First.capped && s59Later?.amount === -40 && s59Later.capped && s59Later.scheduledAmount === 500,
    `A $500 monthly payment clears the $500 card; next month's ${s59NextPay} payment is capped at the $40 of new ` +
      `(projected) charges (got ${JSON.stringify(s59First)}, ${JSON.stringify(s59Later)})`
  );
  await Transaction.destroy({ where: { [Op.or]: [{ fromAccountId: s59Visa.id }, { toAccountId: s59Visa.id }] }, force: true });
  await Account.destroy({ where: { id: s59Visa.id } });

  // Ruling 1: a bill charged to a card is paid from its fund when the card is paid, not when the charge clears
  const s59Amex = await Account.create({ name: "Suite59 Amex", type: "CREDIT_CARD", initialBalance: 0, creditLimit: 5000, isActive: true });
  const s59Charge = await Transaction.create({
    title: "Suite59 Car insurance", amount: 1200, date: s59Today, type: "EXPENSE", category: "Insurance",
    isCleared: false, recurrence: "yearly", fromAccountId: s59Amex.id,
  });
  const s59Goal = await Account.create({
    name: "Suite59 Car Fund", type: "SAVINGS_GOAL", initialBalance: 1200, targetAmount: 1200, dueDate: s59Today,
    linkedRecurringGroupId: s59Charge.recurringGroupId, isActive: true,
  });
  const s59NextYear = getNextOccurrenceDate(s59Today, "yearly", 1);
  const s59B0 = await s59CheckingBal();
  await s59Sweep({ todayStr: s59Today });
  const s59B1 = await s59CheckingBal();
  await s59Goal.reload();
  await s59Charge.reload();
  assert(
    s59Charge.isCleared && Math.abs(s59B1 - s59B0) < 0.005 && parseFloat(s59Goal.initialBalance) === 1200 &&
      s59Goal.dueDate === s59Today && (await Transaction.count({ where: { fromAccountId: s59Goal.id } })) === 0,
    `The sweep clears a $1,200 card charge but leaves Checking (${s59B0} -> ${s59B1}) and the fund ` +
      `(${s59Goal.initialBalance}, due ${s59Goal.dueDate}) alone`
  );
  const s59Gym = await Transaction.create({
    title: "Suite59 Card gym", amount: 50, date: getTorontoOffsetDate(5), type: "EXPENSE", category: "Fitness",
    isCleared: false, recurrence: "monthly", fromAccountId: s59Amex.id,
  });
  const s59GymGoal = await Account.create({
    name: "Suite59 Gym Fund", type: "SAVINGS_GOAL", initialBalance: 50, linkedRecurringGroupId: s59Gym.recurringGroupId, isActive: true,
  });
  const s59GymPaid = await s33("PUT", `/api/expenses/${s59Gym.id}`, { is_paid: true, payFromGoalId: s59GymGoal.id });
  await s59Gym.reload();
  assert(
    s59GymPaid.status === 400 && !s59Gym.isCleared,
    `"Pay from fund" on a bill charged to a card is refused (got ${s59GymPaid.status} ${JSON.stringify(s59GymPaid.body)})`
  );
  await Transaction.destroy({ where: { id: s59Gym.id }, force: true });
  await Account.destroy({ where: { id: s59GymGoal.id } });

  const s59CardGet = async () => (await s33("GET", "/api/credit-cards")).body.find((c) => c.id === s59Amex.id);
  const s59C1 = await s59CardGet();
  assert(
    s59C1.fundBills.length === 1 && s59C1.fundBills[0].billId === s59Charge.id && s59C1.fundBills[0].goalId === s59Goal.id &&
      s59C1.fundBills[0].use === 1200 && s59C1.fundBills[0].saved === 1200,
    `The card's Pay dialog offers "Use $1,200 from Suite59 Car Fund" (got ${JSON.stringify(s59C1.fundBills)})`
  );

  // Safe to Spend: the fund covers the card payment that pays the charge
  const s59NoPayment = (await s54Forecast(60)).safeToSpend;
  const s59Scheduled = await Transaction.create({
    title: "Suite59 Amex payment", amount: 1200, date: getTorontoOffsetDate(3), type: "TRANSFER", category: "Credit Card Payment",
    isCleared: false, fromAccountId: s59Checking.id, toAccountId: s59Amex.id,
  });
  const s59F1 = await s54Forecast(60);
  const s59PayLine = s54ItemsOn(s59F1, s59Scheduled.date).find((it) => it.title.startsWith("Suite59 Amex payment"));
  assert(
    Math.abs(s59F1.safeToSpend - s59NoPayment) < 0.005 && s59PayLine?.amount === 0 && s59PayLine.fundCovers === 1200 &&
      s59PayLine.title === "Suite59 Amex payment $1,200 (fund covers $1,200)" &&
      s59F1.sinkingFunds.some((f) => f.id === s59Goal.id && f.fundCovers === 1200 && f.cardPayment?.date === s59Scheduled.date),
    `The fund covers the $1,200 card payment, so Safe to Spend is as without it (${s59NoPayment}; got ${s59F1.safeToSpend}, ` +
      `${JSON.stringify(s59PayLine)})`
  );
  await s59Goal.update({ initialBalance: 1000 });
  const s59F2 = await s54Forecast(60);
  const s59PartLine = s54ItemsOn(s59F2, s59Scheduled.date).find((it) => it.title.startsWith("Suite59 Amex payment"));
  const { executeTool: s59Tool } = require("../routes/gemini");
  const [s59Api, s59Ai, s59Feed] = await Promise.all([
    s33("GET", "/api/forecast?days=60"),
    s59Tool("simulatePurchase", { amount: 1, account: "checking" }, s59Today),
    s36(`/api/export/financial-feed.csv?key=${s36Key}`),
  ]);
  const s59FeedSafe = parseFloat((s36ParseCsv(s59Feed.raw).find((r) => r[0] === "FORECAST" && r[1] === "SAFE_TO_SPEND") || [])[2]);
  assert(
    Math.abs(s59NoPayment - s59F2.safeToSpend - 200) < 0.005 && s59PartLine?.amount === -200 &&
      s59PartLine.title === "Suite59 Amex payment $1,200 (fund covers $1,000)" &&
      Math.abs(s59Api.body.safeToSpend - s59F2.safeToSpend) < 0.005 && Math.abs(s59Ai.currentSafeToSpend - s59F2.safeToSpend) < 0.005 &&
      Math.abs(s59FeedSafe - s59F2.safeToSpend) < 0.005,
    `$1,000 saved: only $200 of the card payment leaves Checking, and the dashboard, AI tools and Gem feed agree ` +
      `(got ${s59F2.safeToSpend} / ${s59Api.body.safeToSpend} / ${s59Ai.currentSafeToSpend} / ${s59FeedSafe}, ${JSON.stringify(s59PartLine)})`
  );
  await Transaction.destroy({ where: { id: s59Scheduled.id }, force: true });
  await s59Goal.update({ initialBalance: 1200 });

  // Paying the card with "Use fund": min(saved, bill) moves fund -> Checking, and the goal rolls over
  const s59PB = await s59CheckingBal();
  const s59Paid = await s33("POST", `/api/credit-cards/${s59Amex.id}/pay`, {
    amount: 1200, fundBills: [{ billId: s59Charge.id, useFund: true }],
  });
  const s59PA = await s59CheckingBal();
  await s59Goal.reload();
  const s59Moved = await Transaction.findAll({ where: { fromAccountId: s59Goal.id } });
  const s59C2 = await s59CardGet();
  assert(
    s59Paid.status === 200 && s59Paid.body.cardFunds?.[0]?.amount === 1200 && Math.abs(s59PA - s59PB) < 0.005 &&
      parseFloat(s59Goal.initialBalance) === 0 && s59Goal.dueDate === s59NextYear && parseFloat(s59Goal.targetAmount) === 1200 &&
      s59Moved.length === 1 && s59Moved[0].toAccountId === s59Checking.id && s59Moved[0].isCleared &&
      s59Moved[0].date === s59Today && parseFloat(s59C2.currentBalance) === 0 && s59C2.fundBills.length === 0,
    `Paying the $1,200 card with "Use fund" moves $1,200 fund -> Checking (Checking ${s59PB} -> ${s59PA}), clears the card ` +
      `and rolls the fund to ${s59NextYear} (got fund ${s59Goal.initialBalance}, due ${s59Goal.dueDate}, ${JSON.stringify(s59Paid.body.cardFunds)})`
  );
  const s59Again = await s33("POST", `/api/credit-cards/${s59Amex.id}/pay`, {
    amount: 10, fundBills: [{ billId: s59Charge.id, useFund: true }],
  });
  assert(
    s59Again.status === 400 && (await Transaction.count({ where: { fromAccountId: s59Goal.id } })) === 1,
    `A fund can't pay the same charge twice (got ${s59Again.status})`
  );

  // Ruling 3: un-marking the card payment undoes the fund payment and the roll-over, in one go
  const s59PaymentId = s59Paid.body.paymentId;
  const s59Unmark = await s33("PUT", `/api/expenses/${s59PaymentId}`, { is_paid: false });
  const s59UA = await s59CheckingBal();
  await s59Goal.reload();
  assert(
    s59Unmark.status === 200 && s59Unmark.body.fundReversed === 1200 && Math.abs(s59UA - s59PB) < 0.005 &&
      parseFloat(s59Goal.initialBalance) === 1200 && s59Goal.dueDate === s59Today &&
      (await Transaction.count({ where: { fromAccountId: s59Goal.id } })) === 0 &&
      !(await Setting.findByPk(`fund_paid:${s59Charge.id}`)) && (await s59CardGet()).fundBills.length === 1,
    `Un-marking the card payment puts $1,200 back in the fund and its due date back to ${s59Today} ` +
      `(got ${JSON.stringify(s59Unmark.body.fundReversed)}, fund ${s59Goal.initialBalance}, due ${s59Goal.dueDate}, Checking ${s59UA})`
  );
  // Marking it paid again with the box unchecked: the fund keeps its money and rolls over
  const s59Remark = await s33("PUT", `/api/expenses/${s59PaymentId}`, {
    is_paid: true, fundBills: [{ billId: s59Charge.id, useFund: false }],
  });
  await s59Goal.reload();
  assert(
    s59Remark.status === 200 && s59Remark.body.cardFunds?.[0]?.amount === 0 && parseFloat(s59Goal.initialBalance) === 1200 &&
      s59Goal.dueDate === s59NextYear && (await Transaction.count({ where: { fromAccountId: s59Goal.id } })) === 0,
    `Marking the card payment paid with "Use fund" unchecked keeps $1,200 in the fund and rolls it over ` +
      `(got ${JSON.stringify(s59Remark.body.cardFunds)}, fund ${s59Goal.initialBalance}, due ${s59Goal.dueDate})`
  );
  await s33("PUT", `/api/expenses/${s59PaymentId}`, { is_paid: false });
  await s59Goal.reload();
  // The sweep marks the (today) card payment paid on its own: the fund pays, as the box defaults
  const s59SB = await s59CheckingBal();
  const s59SweepRes = await s59Sweep({ todayStr: s59Today });
  const s59SA = await s59CheckingBal();
  const s59GoalAfterSweep = await Account.findByPk(s59Goal.id);
  assert(
    s59Goal.dueDate === s59Today && (await Transaction.findByPk(s59PaymentId)).isCleared && s59SweepRes.paidFromFunds >= 1 &&
      Math.abs(s59SA - s59SB) < 0.005 && parseFloat(s59GoalAfterSweep.initialBalance) === 0 &&
      s59GoalAfterSweep.dueDate === s59NextYear,
    `The sweep pays a scheduled card payment and its fund pays the $1,200 charge on it (Checking ${s59SB} -> ${s59SA}, ` +
      `fund ${s59GoalAfterSweep.initialBalance}, due ${s59GoalAfterSweep.dueDate})`
  );

  // Ruling 3 for a bill paid from Checking: un-marking it reverses the fund transfer and the roll-over
  const s59Bill = await Transaction.create({
    title: "Suite59 Home insurance", amount: 500, date: getTorontoOffsetDate(2), type: "EXPENSE", category: "Insurance",
    isCleared: false, recurrence: "yearly", fromAccountId: s59Checking.id,
  });
  const s59HomeGoal = await Account.create({
    name: "Suite59 Home Fund", type: "SAVINGS_GOAL", initialBalance: 500, targetAmount: 500, dueDate: s59Bill.date,
    linkedRecurringGroupId: s59Bill.recurringGroupId, isActive: true,
  });
  const s59HB = await s59CheckingBal();
  const s59HomePaid = await s33("PUT", `/api/expenses/${s59Bill.id}`, { is_paid: true, payFromGoalId: s59HomeGoal.id });
  await s59HomeGoal.reload();
  const s59HomeRolled = s59HomeGoal.dueDate;
  const s59HomeUnpaid = await s33("PUT", `/api/expenses/${s59Bill.id}`, { is_paid: false });
  const s59HA = await s59CheckingBal();
  await s59HomeGoal.reload();
  assert(
    s59HomePaid.body.sinkingFund?.paidFromFund?.amount === 500 && s59HomeRolled === getNextOccurrenceDate(s59Bill.date, "yearly", 1) &&
      s59HomeUnpaid.status === 200 && s59HomeUnpaid.body.fundReversed === 500 && Math.abs(s59HA - s59HB) < 0.005 &&
      parseFloat(s59HomeGoal.initialBalance) === 500 && s59HomeGoal.dueDate === s59Bill.date &&
      parseFloat(s59HomeGoal.targetAmount) === 500 && (await Transaction.count({ where: { fromAccountId: s59HomeGoal.id } })) === 0,
    `Un-marking a bill paid from its fund puts $500 back, removes the transfer and returns the goal to ${s59Bill.date} ` +
      `(got Checking ${s59HB} -> ${s59HA}, fund ${s59HomeGoal.initialBalance}, due ${s59HomeGoal.dueDate})`
  );

  await s59Checking.reload();
  await s59Checking.update({ initialBalance: parseFloat(s59Checking.initialBalance) - 100000 });
  const s59GoalIds = [s59Goal.id, s59HomeGoal.id];
  await Transaction.destroy({
    where: {
      [Op.or]: [
        { title: { [Op.like]: "Suite59 %" } },
        { fromAccountId: { [Op.in]: [...s59GoalIds, s59Amex.id] } },
        { toAccountId: s59Amex.id },
      ],
    },
    force: true,
  });
  await Account.destroy({ where: { id: { [Op.in]: [...s59GoalIds, s59Amex.id] } } });
  await Setting.destroy({ where: { key: { [Op.or]: [{ [Op.like]: "fund_paid:%" }, { [Op.like]: "fund_paid_by:%" }] } } });

  console.log("\n--- Suite 60: Review fixes: a fund never moves more than the card payment; delete undoes a fund payment; early payment dated today ---");
  const { runDailySweep: s60Sweep } = require("../services/dailySweepService");
  const s60Today = getTorontoToday();
  const s60Checking = await s45GetChecking();
  const s60CheckingBal = async () => (await getBalancesSummary()).checking;
  await s60Checking.update({ initialBalance: parseFloat(s60Checking.initialBalance) + 100000 });
  // The card owes $1,700: a $1,200 insurance charge its fund saves for, and $500 of other spending
  const s60Card = await Account.create({ name: "Suite60 Visa", type: "CREDIT_CARD", initialBalance: 1700, creditLimit: 5000, isActive: true });
  const s60Charge = await Transaction.create({
    title: "Suite60 Car insurance", amount: 1200, date: getTorontoOffsetDate(-1), type: "EXPENSE", category: "Insurance",
    isCleared: true, balanceApplied: true, recurrence: "yearly", fromAccountId: s60Card.id,
  });
  const s60Goal = await Account.create({
    name: "Suite60 Car Fund", type: "SAVINGS_GOAL", initialBalance: 1200, targetAmount: 1200, dueDate: s60Charge.date,
    linkedRecurringGroupId: s60Charge.recurringGroupId, isActive: true,
  });
  const s60FundBills = async () => (await s33("GET", "/api/credit-cards")).body.find((c) => c.id === s60Card.id).fundBills;

  // Forecast: a $100 payment can't pay the $1,200 bill, so the fund covers the later $1,200 payment
  const s60Small = await Transaction.create({
    title: "Suite60 small payment", amount: 100, date: getTorontoOffsetDate(3), type: "TRANSFER", category: "Credit Card Payment",
    isCleared: false, fromAccountId: s60Checking.id, toAccountId: s60Card.id,
  });
  const s60Big = await Transaction.create({
    title: "Suite60 big payment", amount: 1200, date: getTorontoOffsetDate(10), type: "TRANSFER", category: "Credit Card Payment",
    isCleared: false, fromAccountId: s60Checking.id, toAccountId: s60Card.id,
  });
  const s60F = await s54Forecast(60);
  const s60SmallLine = s54ItemsOn(s60F, s60Small.date).find((it) => it.title.startsWith("Suite60 small payment"));
  const s60BigLine = s54ItemsOn(s60F, s60Big.date).find((it) => it.title.startsWith("Suite60 big payment"));
  assert(
    s60SmallLine?.amount === -100 && !s60SmallLine.fundCovers && s60BigLine?.amount === 0 && s60BigLine.fundCovers === 1200,
    `The forecast puts the fund on the payment that covers the $1,200 bill, not the $100 one ` +
      `(got ${JSON.stringify(s60SmallLine)}, ${JSON.stringify(s60BigLine)})`
  );
  await Transaction.destroy({ where: { id: [s60Small.id, s60Big.id] }, force: true });

  // Paying $100 with the box checked moves nothing; Checking pays the $100 and the bill stays offered
  const s60B0 = await s60CheckingBal();
  const s60Pay100 = await s33("POST", `/api/credit-cards/${s60Card.id}/pay`, {
    amount: 100, fundBills: [{ billId: s60Charge.id, useFund: true }],
  });
  const s60B1 = await s60CheckingBal();
  await s60Goal.reload();
  assert(
    s60Pay100.status === 200 && s60Pay100.body.cardFunds.length === 0 && Math.abs(s60B0 - s60B1 - 100) < 0.005 &&
      parseFloat(s60Goal.initialBalance) === 1200 && s60Goal.dueDate === s60Charge.date &&
      (await s60FundBills()).some((b) => b.billId === s60Charge.id),
    `A $100 payment with "Use fund" checked moves nothing from the $1,200 fund: Checking pays $100 ` +
      `(got ${s60B0} -> ${s60B1}, fund ${s60Goal.initialBalance}, ${JSON.stringify(s60Pay100.body.cardFunds)})`
  );
  // The sweep clearing a $50 scheduled payment leaves the fund alone too
  await Transaction.create({
    title: "Suite60 sweep payment", amount: 50, date: s60Today, type: "TRANSFER", category: "Credit Card Payment",
    isCleared: false, fromAccountId: s60Checking.id, toAccountId: s60Card.id,
  });
  const s60S0 = await s60CheckingBal();
  await s60Sweep({ todayStr: s60Today });
  const s60S1 = await s60CheckingBal();
  await s60Goal.reload();
  assert(
    Math.abs(s60S0 - s60S1 - 50) < 0.005 && parseFloat(s60Goal.initialBalance) === 1200 &&
      (await Transaction.count({ where: { fromAccountId: s60Goal.id } })) === 0,
    `The sweep clears a $50 card payment without touching the $1,200 fund (Checking ${s60S0} -> ${s60S1}, fund ${s60Goal.initialBalance})`
  );
  // A payment that covers the bill uses the fund; deleting that payment puts it all back
  const s60Pay = await s33("POST", `/api/credit-cards/${s60Card.id}/pay`, {
    amount: 1300, fundBills: [{ billId: s60Charge.id, useFund: true }],
  });
  await s60Goal.reload();
  const s60Paid = parseFloat(s60Goal.initialBalance);
  const s60D0 = await s60CheckingBal();
  const s60Del = await s33("DELETE", `/api/expenses/${s60Pay.body.paymentId}`);
  const s60D1 = await s60CheckingBal();
  await s60Goal.reload();
  assert(
    s60Pay.body.cardFunds?.[0]?.amount === 1200 && s60Paid === 0 && s60Del.status === 204 &&
      Math.abs(s60D1 - s60D0 - 100) < 0.005 && parseFloat(s60Goal.initialBalance) === 1200 && s60Goal.dueDate === s60Charge.date &&
      (await Transaction.count({ where: { fromAccountId: s60Goal.id } })) === 0 &&
      (await s60FundBills()).some((b) => b.billId === s60Charge.id),
    `Deleting the $1,300 card payment the fund paid $1,200 of puts $1,200 back in the fund and its due date back; Checking gets back only its own $100 ` +
      `(got Checking ${s60D0} -> ${s60D1}, fund ${s60Goal.initialBalance}, due ${s60Goal.dueDate})`
  );

  // Deleting a Checking bill paid from its fund reverses it as well
  const s60Bill = await Transaction.create({
    title: "Suite60 Home insurance", amount: 400, date: getTorontoOffsetDate(-2), type: "EXPENSE", category: "Insurance",
    isCleared: false, recurrence: "yearly", fromAccountId: s60Checking.id,
  });
  const s60HomeGoal = await Account.create({
    name: "Suite60 Home Fund", type: "SAVINGS_GOAL", initialBalance: 400, targetAmount: 400, dueDate: s60Bill.date,
    linkedRecurringGroupId: s60Bill.recurringGroupId, isActive: true,
  });
  await s33("PUT", `/api/expenses/${s60Bill.id}`, { is_paid: true, payFromGoalId: s60HomeGoal.id });
  const s60HomeDel = await s33("DELETE", `/api/expenses/${s60Bill.id}`);
  await s60HomeGoal.reload();
  assert(
    s60HomeDel.status === 204 && parseFloat(s60HomeGoal.initialBalance) === 400 && s60HomeGoal.dueDate === s60Bill.date &&
      (await Transaction.count({ where: { fromAccountId: s60HomeGoal.id } })) === 0,
    `Deleting a bill paid from its fund puts $400 back and the goal back on ${s60Bill.date} ` +
      `(got ${s60HomeGoal.initialBalance}, due ${s60HomeGoal.dueDate})`
  );

  // A one-time bill paid early from its fund: the transfer and "paid on" are today, not the bill's date
  const s60Repair = await Transaction.create({
    title: "Suite60 Laptop repair", amount: 250, date: getTorontoOffsetDate(10), type: "EXPENSE", category: "Shopping",
    isCleared: false, recurrence: "none", fromAccountId: s60Checking.id,
  });
  const s60RepairGoalRes = await s33("POST", "/api/savings-goals", { name: "Suite60 Repair Fund", linkedBillId: s60Repair.id });
  const s60RepairGoal = await Account.findByPk(s60RepairGoalRes.body.id);
  await s60RepairGoal.update({ initialBalance: 250 });
  await s33("PUT", `/api/expenses/${s60Repair.id}`, { is_paid: true, payFromGoalId: s60RepairGoal.id });
  const s60RepairMoved = await Transaction.findOne({ where: { fromAccountId: s60RepairGoal.id } });
  const s60RepairFund = (await s33("GET", "/api/savings-goals")).body.find((g) => g.id === s60RepairGoal.id);
  assert(
    s60RepairMoved?.date === s60Today && s60RepairFund.sinkingFund?.done === true && s60RepairFund.sinkingFund.paidOn === s60Today,
    `A bill due ${s60Repair.date} paid today from its fund: the transfer and "paid" date are today ` +
      `(got ${s60RepairMoved?.date}, ${JSON.stringify(s60RepairFund.sinkingFund?.paidOn)})`
  );

  await s60Checking.reload();
  await s60Checking.update({ initialBalance: parseFloat(s60Checking.initialBalance) - 100000 });
  const s60GoalIds = [s60Goal.id, s60HomeGoal.id, s60RepairGoal.id];
  await Transaction.destroy({
    where: {
      [Op.or]: [
        { title: { [Op.like]: "Suite60 %" } },
        { fromAccountId: { [Op.in]: [...s60GoalIds, s60Card.id] } },
        { toAccountId: s60Card.id },
      ],
    },
    force: true,
  });
  await Account.destroy({ where: { id: { [Op.in]: [...s60GoalIds, s60Card.id] } } });
  await Setting.destroy({ where: { key: { [Op.or]: [{ [Op.like]: "fund_paid:%" }, { [Op.like]: "fund_paid_by:%" }] } } });

  console.log("\n--- Suite 61: Restoring a deleted fund-paid bill or card payment pays from the fund again ---");
  const s61Checking = await s45GetChecking();
  const s61CheckingBal = async () => (await getBalancesSummary()).checking;
  await s61Checking.update({ initialBalance: parseFloat(s61Checking.initialBalance) + 100000 });
  const s61Restore = (id) => s33("POST", "/api/expenses/restore", { ids: [id] });
  const s61Moved = (goalId) => Transaction.count({ where: { fromAccountId: goalId } });

  // A card payment of $1,300 the fund paid $1,200 of: delete, then restore
  const s61Card = await Account.create({ name: "Suite61 Visa", type: "CREDIT_CARD", initialBalance: 1700, creditLimit: 5000, isActive: true });
  const s61Charge = await Transaction.create({
    title: "Suite61 Car insurance", amount: 1200, date: getTorontoOffsetDate(-1), type: "EXPENSE", category: "Insurance",
    isCleared: true, balanceApplied: true, recurrence: "yearly", fromAccountId: s61Card.id,
  });
  const s61Goal = await Account.create({
    name: "Suite61 Car Fund", type: "SAVINGS_GOAL", initialBalance: 1200, targetAmount: 1200, dueDate: s61Charge.date,
    linkedRecurringGroupId: s61Charge.recurringGroupId, isActive: true,
  });
  const s61Pay = await s33("POST", `/api/credit-cards/${s61Card.id}/pay`, {
    amount: 1300, fundBills: [{ billId: s61Charge.id, useFund: true }],
  });
  await s61Goal.reload();
  const s61PaidDue = s61Goal.dueDate;
  const s61C0 = await s61CheckingBal();
  await s33("DELETE", `/api/expenses/${s61Pay.body.paymentId}`);
  const s61Res = await s61Restore(s61Pay.body.paymentId);
  const s61C1 = await s61CheckingBal();
  await s61Goal.reload();
  await s61Card.reload();
  assert(
    s61Pay.body.cardFunds?.[0]?.amount === 1200 && s61Res.status === 200 && s61Res.body.restoredCount === 1 &&
      Math.abs(s61C1 - s61C0) < 0.005 && parseFloat(s61Goal.initialBalance) === 0 && s61Goal.dueDate === s61PaidDue &&
      s61PaidDue !== s61Charge.date && (await s61Moved(s61Goal.id)) === 1 && parseFloat(s61Card.initialBalance) === 400,
    `Restoring the deleted $1,300 card payment pays $1,200 from the fund again: Checking ends where it was before the delete ` +
      `(got Checking ${s61C0} -> ${s61C1}, fund ${s61Goal.initialBalance}, due ${s61Goal.dueDate}, card ${s61Card.initialBalance})`
  );
  // Deleting it again still puts the money back (the redo was recorded like the first payment)
  await s33("DELETE", `/api/expenses/${s61Pay.body.paymentId}`);
  await s61Goal.reload();
  assert(
    parseFloat(s61Goal.initialBalance) === 1200 && s61Goal.dueDate === s61Charge.date && (await s61Moved(s61Goal.id)) === 0,
    `Deleting the restored payment puts the $1,200 back again (got ${s61Goal.initialBalance}, due ${s61Goal.dueDate})`
  );

  // A Checking bill paid from its fund: delete, then restore
  const s61Bill = await Transaction.create({
    title: "Suite61 Home insurance", amount: 400, date: getTorontoOffsetDate(-2), type: "EXPENSE", category: "Insurance",
    isCleared: false, recurrence: "yearly", fromAccountId: s61Checking.id,
  });
  const s61HomeGoal = await Account.create({
    name: "Suite61 Home Fund", type: "SAVINGS_GOAL", initialBalance: 400, targetAmount: 400, dueDate: s61Bill.date,
    linkedRecurringGroupId: s61Bill.recurringGroupId, isActive: true,
  });
  await s33("PUT", `/api/expenses/${s61Bill.id}`, { is_paid: true, payFromGoalId: s61HomeGoal.id });
  await s61HomeGoal.reload();
  const s61HomeDue = s61HomeGoal.dueDate;
  const s61H0 = await s61CheckingBal();
  await s33("DELETE", `/api/expenses/${s61Bill.id}`);
  await s61Restore(s61Bill.id);
  const s61H1 = await s61CheckingBal();
  await s61HomeGoal.reload();
  assert(
    Math.abs(s61H1 - s61H0) < 0.005 && parseFloat(s61HomeGoal.initialBalance) === 0 && s61HomeGoal.dueDate === s61HomeDue &&
      s61HomeDue !== s61Bill.date && (await s61Moved(s61HomeGoal.id)) === 1,
    `Restoring a bill paid from its fund pays it from the fund again and rolls the goal over ` +
      `(got Checking ${s61H0} -> ${s61H1}, fund ${s61HomeGoal.initialBalance}, due ${s61HomeGoal.dueDate})`
  );

  // The goal was archived while the bill was in the Trash: restoring pays from Checking, and the fund is left alone
  await s33("DELETE", `/api/expenses/${s61Bill.id}`);
  await s61HomeGoal.reload();
  await s61HomeGoal.update({ isActive: false });
  const s61A0 = await s61CheckingBal();
  await s61Restore(s61Bill.id);
  const s61A1 = await s61CheckingBal();
  await s61HomeGoal.reload();
  assert(
    Math.abs(s61A0 - s61A1 - 400) < 0.005 && parseFloat(s61HomeGoal.initialBalance) === 400 && (await s61Moved(s61HomeGoal.id)) === 0 &&
      (await Setting.count({ where: { key: `fund_undone:${s61Bill.id}` } })) === 0,
    `Restoring after its goal was archived: Checking pays the $400 and the archived fund keeps its money ` +
      `(got Checking ${s61A0} -> ${s61A1}, fund ${s61HomeGoal.initialBalance})`
  );

  // Editing a goal with its target cleared (null): a goal saving for a bill follows the bill's amount;
  // a goal without a bill still needs a target
  await s61HomeGoal.update({ isActive: true, targetAmount: 900 });
  const s61Clear = await s33("PUT", `/api/savings-goals/${s61HomeGoal.id}`, { name: "Suite61 Home Fund", goal_amount: null });
  await s61HomeGoal.reload();
  const s61Fund = (await s33("GET", "/api/savings-goals")).body.find((g) => g.id === s61HomeGoal.id);
  const s61Plain = await Account.create({ name: "Suite61 Plain Goal", type: "SAVINGS_GOAL", initialBalance: 0, targetAmount: 300, isActive: true });
  const s61PlainClear = await s33("PUT", `/api/savings-goals/${s61Plain.id}`, { goal_amount: null });
  const s61PlainKeep = await s33("PUT", `/api/savings-goals/${s61Plain.id}`, { name: "Suite61 Plain Goal", goal_amount: "" });
  await s61Plain.reload();
  assert(
    s61Clear.status === 200 && parseFloat(s61HomeGoal.targetAmount || 0) === 0 && s61Fund?.sinkingFund?.targetAmount === 400 &&
      s61PlainClear.status === 400 && s61PlainKeep.status === 200 && parseFloat(s61Plain.targetAmount) === 300,
    `Clearing a linked goal's target makes it follow the $400 bill; an unlinked goal can't clear it, and "" leaves it ` +
      `(got ${s61Clear.status} ${s61HomeGoal.targetAmount} -> ${s61Fund?.sinkingFund?.targetAmount}, unlinked ${s61PlainClear.status}, ` +
      `"" ${s61PlainKeep.status} ${s61Plain.targetAmount})`
  );
  await s61Plain.destroy();

  await s61Checking.reload();
  await s61Checking.update({ initialBalance: parseFloat(s61Checking.initialBalance) - 100000 });
  const s61GoalIds = [s61Goal.id, s61HomeGoal.id];
  await Transaction.destroy({
    where: {
      [Op.or]: [
        { title: { [Op.like]: "Suite61 %" } },
        { fromAccountId: { [Op.in]: [...s61GoalIds, s61Card.id] } },
        { toAccountId: s61Card.id },
      ],
    },
    force: true,
  });
  await Account.destroy({ where: { id: { [Op.in]: [...s61GoalIds, s61Card.id] } } });
  await Setting.destroy({
    where: { key: { [Op.or]: [{ [Op.like]: "fund_paid:%" }, { [Op.like]: "fund_paid_by:%" }, { [Op.like]: "fund_undone:%" }] } },
  });

  console.log("\n--- Suite 62: Month close review (numbers match /spending-summary, budgets, moves, price rises, goals, net worth, commentary) ---");
  const { generateCommentary: s62Generate, COMMENTARY_KEY_PREFIX: s62CommentaryKey } = require("../services/monthCloseService");
  const s62Gemini = require("../routes/gemini");
  const s62Ai = require("../services/aiUsageService");
  // A month long past, so rows other suites leave behind are unlikely to fall in it
  const s62Month = "2024-05";
  const s62Prev = "2024-04";
  const s62Rows = [
    // Last month
    ["S62 Dining", 50, `${s62Prev}-10`], ["S62 Groceries", 300, `${s62Prev}-12`], ["S62 Fun", 20, `${s62Prev}-20`],
    // This month: Dining up $80 and over its $100 budget, Groceries down $110 (a $10 refund included), Fun the same
    ["S62 Dining", 70, `${s62Month}-03`], ["S62 Dining", 60, `${s62Month}-21`], ["S62 Groceries", 200, `${s62Month}-08`],
    ["S62 Groceries", -10, `${s62Month}-09`], ["S62 Fun", 20, `${s62Month}-30`],
  ];
  for (const [category, amount, date] of s62Rows) {
    await Transaction.create({ title: `Suite62 ${category}`, amount, date, type: "EXPENSE", category, isCleared: true });
  }
  // Unpaid rows aren't spending yet
  await Transaction.create({ title: "Suite62 Unpaid", amount: 999, date: `${s62Month}-25`, type: "EXPENSE", category: "S62 Dining", isCleared: false });
  await Transaction.create({ title: "Suite62 Pay", amount: 2000, date: `${s62Month}-15`, type: "INCOME", category: "Income", isCleared: true });
  await s33("PUT", `/api/budgets/${encodeURIComponent("S62 Dining")}`, { monthlyLimit: 100 });
  await s33("PUT", `/api/budgets/${encodeURIComponent("S62 Groceries")}`, { monthlyLimit: 400 });
  // A subscription whose price rose from $10 to $12 this month
  const s62Series = require("crypto").randomUUID();
  for (const [date, amount] of [["2024-02-05", 10], ["2024-03-05", 10], ["2024-04-05", 10], ["2024-05-05", 12]]) {
    await Transaction.create({
      title: "Suite62 Stream", amount, date, type: "EXPENSE", category: "S62 Subs", isCleared: true,
      recurrence: "monthly", recurringGroupId: s62Series,
    });
  }
  // A goal: $500 saved today, $200 went in during May and $100 after it, so $400 at the end of May
  const s62Goal = await Account.create({ name: "Suite62 Trip", type: "SAVINGS_GOAL", initialBalance: 500, targetAmount: 1000, isActive: true });
  await s45Opened(s62Goal, "2024-01-15");
  // A goal opened after May isn't in May's close
  const s62LaterGoal = await Account.create({ name: "Suite62 Later", type: "SAVINGS_GOAL", initialBalance: 50, targetAmount: 100, isActive: true });
  // The subscription changed again in June: May's close still shows May's rise
  await Transaction.create({
    title: "Suite62 Stream", amount: 13, date: "2024-06-05", type: "EXPENSE", category: "S62 Subs", isCleared: true,
    recurrence: "monthly", recurringGroupId: s62Series,
  });
  await Transaction.create({ title: "Suite62 To Trip", amount: 200, date: `${s62Month}-10`, type: "TRANSFER", category: "Savings", isCleared: true, balanceApplied: true, toAccountId: s62Goal.id });
  await Transaction.create({ title: "Suite62 To Trip later", amount: 100, date: "2024-07-01", type: "TRANSFER", category: "Savings", isCleared: true, balanceApplied: true, toAccountId: s62Goal.id });
  // Net worth: $1,000 at the end of April, $1,350 at the end of May
  const s62Snaps = await Promise.all([
    NetWorthSnapshot.create({ date: "2024-04-30", netWorth: 1000 }),
    NetWorthSnapshot.create({ date: "2024-05-15", netWorth: 1200 }),
    NetWorthSnapshot.create({ date: "2024-05-31", netWorth: 1350 }),
  ]);

  const [s62Res, s62Summary] = await Promise.all([
    s33("GET", `/api/reports/month-close?month=${s62Month}`),
    s33("GET", "/api/spending-summary?year=2024&month=5"),
  ]);
  const s62 = s62Res.body;
  const s62Cat = (name) => (s62.categories || []).find((c) => c.category === name);
  assert(s62Res.status === 200 && s62Summary.status === 200, `GET /reports/month-close and /spending-summary return 200 (got ${s62Res.status})`);
  const s62SummaryTotal = s62Summary.body.reduce((sum, r) => sum + r.value, 0);
  const s62Mismatch = s62Summary.body.filter((r) => Math.abs((s62Cat(r.name || "Other")?.spent ?? NaN) - r.value) > 0.005);
  assert(
    s62Mismatch.length === 0 && Math.abs(s62.totals.spending - s62SummaryTotal) < 0.005 &&
      s62Cat("S62 Dining").spent === 130 && s62Cat("S62 Groceries").spent === 190,
    `Every category's spending and the month total match /spending-summary (total ${s62.totals.spending} vs ${s62SummaryTotal}; ` +
      `mismatched: ${s62Mismatch.map((r) => r.name).join(", ") || "none"})`
  );
  assert(
    s62Cat("S62 Dining").budget === 100 && s62Cat("S62 Dining").overBudget === true && s62Cat("S62 Dining").remaining === -30 &&
      s62Cat("S62 Groceries").budget === 400 && s62Cat("S62 Groceries").overBudget === false && s62Cat("S62 Fun").budget === null,
    `Dining is $30 over its $100 budget, Groceries within $400, Fun has no budget (got ${JSON.stringify(s62Cat("S62 Dining"))})`
  );
  const s62Up = s62.increases.find((m) => m.category === "S62 Dining");
  const s62Down = s62.decreases.find((m) => m.category === "S62 Groceries");
  assert(
    s62Up?.change === 80 && s62Up.previous === 50 && s62Up.percent === 160 && s62Down?.change === -110 &&
      !s62.increases.concat(s62.decreases).some((m) => m.category === "S62 Fun") &&
      s62.increases.length <= 3 && s62.decreases.length <= 3,
    `Biggest increase Dining +$80 (160%), biggest decrease Groceries -$110, unchanged Fun in neither ` +
      `(got ${JSON.stringify(s62.increases)} / ${JSON.stringify(s62.decreases)})`
  );
  const s62Rise = s62.priceRises.find((p) => p.name === "Suite62 Stream");
  assert(
    s62Rise?.from === 10 && s62Rise.to === 12 && s62Rise.percent === 20 && s62Rise.date === "2024-05-05",
    `The $10 -> $12 subscription is listed as a price rise in May (got ${JSON.stringify(s62Rise)})`
  );
  const s62GoalRow = s62.goals.find((g) => g.id === s62Goal.id);
  assert(
    !s62.goals.some((g) => g.id === s62LaterGoal.id) && typeof s62.commentaryKey === "string" && s62.commentaryKey.length === 32,
    `A goal opened after the month is left out; the response carries a commentary key (got ${s62.goals.map((g) => g.name).join(", ")})`
  );
  assert(
    s62GoalRow?.saved === 400 && s62GoalRow.contributed === 200 && s62GoalRow.target === 1000 && s62GoalRow.percent === 40,
    `Goal at the end of May: $400 of $1,000 (40%), $200 put in during May (got ${JSON.stringify(s62GoalRow)})`
  );
  assert(
    s62.netWorth?.start === 1000 && s62.netWorth.end === 1350 && s62.netWorth.change === 350 &&
      s62.netWorth.startDate === "2024-04-30" && s62.netWorth.endDate === "2024-05-31",
    `Net worth went from $1,000 (Apr 30) to $1,350 (May 31), +$350 (got ${JSON.stringify(s62.netWorth)})`
  );
  assert(
    s62.totals.income === 2000 && s62.totals.previousSpending === 380 && s62.isComplete === true && s62.commentary === null &&
      s62.label === "May 2024",
    `Totals: income $2,000, last month $380 (the $10 subscription included); May is over; no commentary written yet (got ${JSON.stringify(s62.totals)})`
  );
  const [s62Future, s62Bad, s62NoKey] = await Promise.all([
    s33("GET", "/api/reports/month-close?month=2099-01"),
    s33("GET", "/api/reports/month-close?month=2024-13"),
    s33("GET", `/api/reports/month-close/commentary?month=${s62Month}`),
  ]);
  assert(
    s62Future.status === 400 && s62Bad.status === 400 && s62NoKey.status === 503,
    `A future month and a bad month are refused (400); commentary without an API key is 503 (got ${s62Future.status}, ${s62Bad.status}, ${s62NoKey.status})`
  );

  // Commentary from a mocked model: at most 3 lines, a line with a made-up figure is dropped, cached per month
  let s62Calls = 0;
  const s62MockAi = {
    models: {
      generateContent: async () => {
        s62Calls++;
        return {
          text: JSON.stringify({
            lines: [
              "- **Dining** rose $80.00 (160%) and went over its budget.",
              "You could save $999.99 by cooking more.",
              "Groceries fell $110.00 from last month.",
              "Net worth grew $350.00.",
              "Suite62 Stream went from $10.00 to $12.00.",
            ],
          }),
        };
      },
    },
  };
  const s62Helpers = {
    ai: s62MockAi, generate: s62Gemini.generate, reserveCall: s62Ai.reserveCall, releaseUnanswered: s62Ai.releaseUnanswered,
    model: "gemini-test", todayStr: getTorontoToday(),
  };
  const s62First = await s62Generate(s62, s62Helpers);
  const s62Again = await s62Generate(s62, s62Helpers);
  const s62WithText = await s33("GET", `/api/reports/month-close?month=${s62Month}`);
  assert(
    s62First.lines.length === 3 && s62First.lines[0] === "Dining rose $80.00 (160%) and went over its budget." &&
      !s62First.lines.some((l) => l.includes("999")) && s62Calls === 1 && s62Again.cached === true &&
      JSON.stringify(s62WithText.body.commentary) === JSON.stringify(s62First.lines),
    `Commentary keeps 3 lines with only the month's numbers, is cached, and GET returns it ` +
      `(got ${JSON.stringify(s62First.lines)}, ${s62Calls} model call(s), GET ${JSON.stringify(s62WithText.body.commentary)})`
  );

  // An answer whose every line is dropped isn't kept, so the next try can still write a note
  const s62Cached = await Setting.findByPk(`${s62CommentaryKey}${s62Month}`);
  await Setting.destroy({ where: { key: `${s62CommentaryKey}${s62Month}` } });
  const s62MadeUp = await s62Generate(s62, { ...s62Helpers, ai: { models: { generateContent: async () => ({ text: JSON.stringify({ lines: ["You saved 999 dollars."] }) }) } } });
  const s62AfterBad = await Setting.findByPk(`${s62CommentaryKey}${s62Month}`);
  assert(
    s62MadeUp.lines.length === 0 && s62AfterBad === null,
    `An answer with only made-up numbers gives no lines and isn't cached (got ${JSON.stringify(s62MadeUp.lines)}, cached ${Boolean(s62AfterBad)})`
  );
  await Setting.create({ key: s62Cached.key, value: s62Cached.value });

  // The digest on the 1st sums up the month that just ended; other days don't
  const { buildMorningDigest: s62Digest } = require("../services/notificationService");
  const s62OnFirst = await s62Digest(null, { todayStr: "2024-06-01" });
  const s62OnSecond = await s62Digest(null, { todayStr: "2024-06-02" });
  assert(
    s62OnFirst?.message.includes("🗓️ May 2024 close:") && s62OnFirst.message.includes("Biggest increase: S62 Dining +$80.00") &&
      s62OnFirst.message.includes("Suite62 Stream $10.00 → $12.00") && s62OnFirst.message.includes("Net worth +$350.00") &&
      s62OnFirst.message.includes("💬 Dining rose $80.00") && !(s62OnSecond?.message || "").includes("close:"),
    `The June 1 digest has the May close with its commentary; June 2 has none (got ${JSON.stringify(s62OnFirst?.message)})`
  );
  await Setting.upsert({ key: "NOTIFY_DETAIL", value: "counts" });
  const s62Counts = await s62Digest(null, { todayStr: "2024-06-01" });
  await Setting.destroy({ where: { key: "NOTIFY_DETAIL" } });
  assert(
    s62Counts?.message.includes("May 2024 close:") && !/\$\d/.test(s62Counts.message.split("May 2024 close:")[1].split("\n").slice(0, 4).join("\n")) &&
      !s62Counts.message.includes("💬"),
    `With amounts off, the month close has counts only and no commentary (got ${JSON.stringify(s62Counts?.message)})`
  );

  await Transaction.destroy({ where: { title: { [Op.like]: "Suite62 %" } }, force: true });
  await Account.destroy({ where: { id: { [Op.in]: [s62Goal.id, s62LaterGoal.id] } } });
  await Budget.destroy({ where: { category: { [Op.in]: ["S62 Dining", "S62 Groceries"] } } });
  await Promise.all(s62Snaps.map((s) => s.destroy()));
  await Setting.destroy({ where: { key: `${s62CommentaryKey}${s62Month}` } });

  console.log("\n--- Suite 63: Notes and tags on transactions (save, edit, Ledger filter, Gem feed) ---");
  const s63Today = getTorontoToday();
  const s63Lunch = await s33("POST", "/api/expenses", {
    name: "Suite63 Lunch", amount: 18.25, due_date: s63Today, category: "Food & Drink", is_paid: true,
    tags: ["#Work", "work", "  Trip   2026 "], notes: "  Client lunch, with Sam\nsplit later  ",
  });
  const s63Pay = await s33("POST", "/api/paycheques", { name: "Suite63 Bonus", amount: 500, payment_date: s63Today, tags: ["Work"] });
  const s63Plain = await s33("POST", "/api/expenses", { name: "Suite63 Plain", amount: 3, due_date: s63Today, category: "Other", is_paid: true });
  assert(
    s63Lunch.status === 201 || s63Lunch.status === 200,
    `POST /expenses with tags and notes saves (got ${s63Lunch.status} ${JSON.stringify(s63Lunch.body).slice(0, 200)})`
  );
  const s63Row = await Transaction.findByPk(s63Lunch.body.id);
  assert(
    JSON.stringify(s63Row.tags) === JSON.stringify(["work", "trip 2026"]) && s63Row.notes === "Client lunch, with Sam\nsplit later" &&
      JSON.stringify((await Transaction.findByPk(s63Pay.body.id)).tags) === JSON.stringify(["work"]) &&
      (await Transaction.findByPk(s63Plain.body.id)).tags === null,
    `Tags are stored lowercase without "#" or repeats, notes trimmed; a paycheque takes tags; no tags is null ` +
      `(got ${JSON.stringify(s63Row.tags)} / ${JSON.stringify(s63Row.notes)})`
  );
  const [s63TooMany, s63TooLong, s63LongNote] = await Promise.all([
    s33("POST", "/api/expenses", { name: "Suite63 Bad", amount: 1, tags: Array.from({ length: 11 }, (_, i) => `t${i}`) }),
    s33("POST", "/api/expenses", { name: "Suite63 Bad", amount: 1, tags: ["x".repeat(31)] }),
    s33("PUT", `/api/expenses/${s63Lunch.body.id}`, { notes: "n".repeat(1001) }),
  ]);
  const s63HashTag = await s33("PUT", `/api/expenses/${s63Plain.body.id}`, { tags: [`#${"y".repeat(30)}`] });
  assert(
    s63HashTag.status === 200 && JSON.stringify((await Transaction.findByPk(s63Plain.body.id)).tags) === JSON.stringify(["y".repeat(30)]),
    `"#" plus 30 characters is a 30-character tag and is saved (got ${s63HashTag.status})`
  );
  await s33("PUT", `/api/expenses/${s63Plain.body.id}`, { tags: [] });
  assert(
    s63TooMany.status === 400 && s63TooLong.status === 400 && s63LongNote.status === 400,
    `11 tags, a 31-character tag and a 1,001-character note are refused (got ${s63TooMany.status}, ${s63TooLong.status}, ${s63LongNote.status})`
  );

  // The Ledger's tag filter, case-insensitive and with or without "#"
  const s63Tagged = await s33("GET", "/api/expenses/all?tag=%23WORK");
  const s63All = await s33("GET", "/api/expenses/all");
  const s63TaggedNames = s63Tagged.body.rows.map((r) => r.name).sort();
  assert(
    JSON.stringify(s63TaggedNames) === JSON.stringify(["Suite63 Bonus", "Suite63 Lunch"]) &&
      s63Tagged.body.rows.every((r) => r.tags.includes("work")) && s63All.body.rows.length > s63Tagged.body.rows.length &&
      s63All.body.rows.find((r) => r.name === "Suite63 Plain")?.tags.length === 0 &&
      s63All.body.rows.find((r) => r.name === "Suite63 Lunch")?.notes === "Client lunch, with Sam\nsplit later",
    `GET /expenses/all?tag=#WORK returns only the two rows tagged "work"; every row has tags and notes ` +
      `(got ${JSON.stringify(s63TaggedNames)})`
  );

  // The Gem feed's recent rows carry the tags and the note on one line
  const s63Key = (await s33("GET", "/api/export/gemini-config")).body.feedKey;
  const [s63CsvRes, s63MdRes] = await Promise.all([
    s36(`/api/export/financial-feed.csv?key=${s63Key}`),
    s36(`/api/export/financial-feed.md?key=${s63Key}`),
  ]);
  const s63Csv = s36ParseCsv(s63CsvRes.raw);
  const s63Header = s63Csv.find((r) => r[0] === "SECTION" && r[1] === "DATE" && r[2] === "TYPE");
  const s63CsvLunch = s63Csv.find((r) => r[0] === "RECENT_TRANSACTIONS" && r[4] === "Suite63 Lunch");
  assert(
    s63Header?.[7] === "TAGS" && s63Header[8] === "NOTES" && s63CsvLunch?.[7] === "work; trip 2026" &&
      s63CsvLunch[8] === "Client lunch, with Sam split later",
    `CSV feed RECENT_TRANSACTIONS has TAGS and NOTES columns (got header ${s63Header?.join(",")}, row ${s63CsvLunch?.join(",")})`
  );
  assert(
    s63MdRes.raw.includes("| Account | Tags | Notes |") && s63MdRes.raw.includes("| work; trip 2026 | Client lunch, with Sam split later |"),
    "Markdown feed's recent rows have Tags and Notes columns"
  );

  // Editing: a body without them keeps them; null and [] clear them
  await s33("PUT", `/api/expenses/${s63Lunch.body.id}`, { name: "Suite63 Lunch", amount: 19 });
  await s63Row.reload();
  const s63Kept = JSON.stringify(s63Row.tags) === JSON.stringify(["work", "trip 2026"]) && Boolean(s63Row.notes);
  await s33("PUT", `/api/expenses/${s63Lunch.body.id}`, { notes: null, tags: [] });
  await s63Row.reload();
  assert(
    s63Kept && s63Row.notes === null && s63Row.tags === null,
    `An edit without tags or notes keeps them; null and [] clear them (got ${JSON.stringify(s63Row.tags)} / ${s63Row.notes})`
  );

  // A recurring bill's next occurrences keep its tags but not its note
  const s63Bill = await s33("POST", "/api/expenses", {
    name: "Suite63 Gym", amount: 40, due_date: getTorontoOffsetDate(-1), category: "Essentials", is_paid: true, recurrence: "monthly",
    tags: ["health"], notes: "Paid in cash this time",
  });
  const s63Next = await Transaction.findAll({ where: { recurringGroupId: s63Bill.body.recurringGroupId, id: { [Op.ne]: s63Bill.body.id } } });
  assert(
    s63Next.length > 0 && s63Next.every((t) => JSON.stringify(t.tags) === JSON.stringify(["health"]) && t.notes === null),
    `Generated occurrences keep the "health" tag and have no note (got ${s63Next.map((t) => `${t.date} ${JSON.stringify(t.tags)} ${t.notes}`).join("; ")})`
  );
  await Transaction.destroy({ where: { title: { [Op.like]: "Suite63 %" } }, force: true });

  console.log("\n--- Suite 64: Ledger CSV download (same filters as the Ledger, formula-safe), feed notes cut to 100 characters ---");
  const s64Today = getTorontoToday();
  const s64Card = await Account.create({ name: "Suite64 Visa", type: "CREDIT_CARD", initialBalance: 0, creditLimit: 1000, isActive: true });
  const s64Long = `Suite64 long note ${"x".repeat(150)}`;
  const s64Made = [
    await s33("POST", "/api/expenses", { name: "=HYPERLINK(\"http://evil.example\",\"Suite64 click\")", amount: 5, due_date: s64Today, category: "Other", is_paid: true, tags: ["s64"] }),
    await s33("POST", "/api/expenses", { name: "Suite64 Work lunch", amount: 21.5, due_date: s64Today, category: "Food & Drink", is_paid: true, tags: ["s64", "work"], notes: "+1 for Sam, \"split\"" }),
    await s33("POST", "/api/expenses", { name: "Suite64 Card gas", amount: 40, due_date: getTorontoOffsetDate(-3), category: "Transportation", is_paid: true, creditCardId: s64Card.id, tags: ["s64"], notes: s64Long }),
    await s33("POST", "/api/paycheques", { name: "Suite64 Pay", amount: 900, payment_date: getTorontoOffsetDate(-2), tags: ["s64"] }),
  ];
  assert(s64Made.every((r) => r.status === 200 || r.status === 201), `Suite 64 rows saved (got ${s64Made.map((r) => r.status).join(",")})`);
  const s64Csv = (q) => s33("GET", `/api/expenses/export.csv?${q}`);
  const s64Rows = (raw) => s36ParseCsv(raw.replace(/^﻿/, "").replace(/\r/g, "").trim());

  // The download holds exactly the rows GET /expenses/all returns for the same filters, in order
  const s64Queries = [
    "tag=s64",
    "tag=%23S64&type=expense",
    `tag=s64&from=${getTorontoOffsetDate(-3)}&to=${getTorontoOffsetDate(-1)}`,
    `tag=s64&accountId=${s64Card.id}`,
    "tag=s64&search=sam",
    "tag=s64&search=suite64%20visa",
    "tag=s64&category=Dining%20Out",
    "tag=s64&sort=amount:asc",
  ];
  const s64Mismatch = [];
  for (const q of s64Queries) {
    const [csv, all] = await Promise.all([s64Csv(q), s33("GET", `/api/expenses/all?${q}`)]);
    const titles = s64Rows(csv.raw).slice(1).map((r) => r[1].replace(/^'/, ""));
    if (csv.status !== 200 || all.status !== 200 || JSON.stringify(titles) !== JSON.stringify(all.body.rows.map((r) => r.name))) {
      s64Mismatch.push(`${q}: csv ${JSON.stringify(titles)} vs ledger ${JSON.stringify(all.body?.rows?.map?.((r) => r.name))}`);
    }
  }
  assert(s64Mismatch.length === 0, `Each filtered download matches the Ledger query (${s64Mismatch.join(" | ") || "all 8 match"})`);
  const s64Counts = await Promise.all(["tag=s64", "tag=s64&type=expense", "tag=work&search=suite64", "tag=s64&accountId=" + s64Card.id].map(async (q) => s64Rows((await s64Csv(q)).raw).length - 1));
  assert(
    JSON.stringify(s64Counts) === JSON.stringify([4, 3, 1, 1]),
    `Tag filters: 4 rows tagged s64, 3 of them expenses, 1 tagged work, 1 on the card (got ${s64Counts.join(",")})`
  );

  const s64Res = await s64Csv("tag=s64&sort=amount:desc");
  const s64Table = s64Rows(s64Res.raw);
  const s64ByTitle = (t) => s64Table.find((r) => r[1].includes(t));
  const s64Evil = s64ByTitle("Suite64 click");
  const s64Lunch = s64ByTitle("Suite64 Work lunch");
  const s64Gas = s64ByTitle("Suite64 Card gas");
  assert(
    s64Res.headers["content-type"].includes("text/csv") && /attachment; filename="fintrack-ledger-\d{4}-\d{2}-\d{2}\.csv"/.test(s64Res.headers["content-disposition"]) &&
      s64Table[0].join(",") === "date,title,type,category,account,amount,paid,tags,notes",
    `CSV download headers and columns (got ${s64Res.headers["content-disposition"]}; ${s64Table[0].join(",")})`
  );
  assert(
    s64Evil?.[1] === "'=HYPERLINK(\"http://evil.example\",\"Suite64 click\")" && s64Lunch?.[8] === "'+1 for Sam, \"split\"",
    `A title starting with = and a note starting with + get a leading ' so a spreadsheet won't run them (got ${s64Evil?.[1]} / ${s64Lunch?.[8]})`
  );
  assert(
    s64Lunch?.[0] === s64Today && s64Lunch[2] === "expense" && s64Lunch[3] === "Food & Drink" && s64Lunch[4] === "Checking" &&
      s64Lunch[5] === "21.50" && s64Lunch[6] === "yes" && s64Lunch[7] === "s64; work" &&
      s64Gas?.[4] === "Suite64 Visa" && s64Gas[8] === s64Long && s64ByTitle("Suite64 Pay")?.[2] === "income",
    `Row cells: date, type, category, the Ledger's account text, amount, paid, tags and the full note (got ${s64Lunch?.join("|")})`
  );
  const [s64BadDate, s64BadType, s64NoAuth] = await Promise.all([
    s64Csv("from=28-10-2026"),
    s64Csv("type=refund"),
    request({ hostname: "localhost", port: 8000, path: "/api/expenses/export.csv", method: "GET" }),
  ]);
  assert(
    s64BadDate.status === 400 && s64BadType.status === 400 && s64NoAuth.status === 401,
    `Bad filters are refused and the download needs a login (got ${s64BadDate.status}, ${s64BadType.status}, ${s64NoAuth.status})`
  );

  // The Gem feed's recent rows show the tags and the note cut to 100 characters
  const s64Feed = s36ParseCsv((await s36(`/api/export/financial-feed.csv?key=${s63Key}`)).raw);
  const s64FeedGas = s64Feed.find((r) => r[0] === "RECENT_TRANSACTIONS" && r[4] === "Suite64 Card gas");
  const s64Md = (await s36(`/api/export/financial-feed.md?key=${s63Key}`)).raw;
  assert(
    s64FeedGas?.[7] === "s64" && s64FeedGas[8].length === 100 && s64FeedGas[8].endsWith("…") && s64FeedGas[8].startsWith("Suite64 long note xxx") &&
      s64Md.includes(`| s64 | ${s64FeedGas[8]} |`),
    `Feed TAGS and NOTES, the note cut to 100 characters in CSV and Markdown (got ${s64FeedGas?.[8]?.length} chars)`
  );

  // --- Suite 65: the Gem feed CSV is formula-safe too (it is loaded into Sheets with IMPORTDATA) ---
  console.log("\n--- Suite 65: Gem feed CSV is formula-safe ---");
  const s65Link = s64Feed.find((r) => r[0] === "RECENT_TRANSACTIONS" && r[4].includes("Suite64 click"));
  const s65Lunch = s64Feed.find((r) => r[0] === "RECENT_TRANSACTIONS" && r[4] === "Suite64 Work lunch");
  assert(
    s65Link?.[4].startsWith("'=HYPERLINK(") && s65Lunch?.[8].startsWith("'+1 for Sam"),
    `A feed title starting with = and a note starting with + become text (got ${s65Link?.[4]}, ${s65Lunch?.[8]})`
  );
  const s65Raw = s64Feed.flat().filter((c) => /^[=+@\t\r]/.test(c) || (/^-/.test(c) && !/^-\$?\d[\d,]*(?:\.\d+)?%?$/.test(c)));
  assert(s65Raw.length === 0, `No feed cell starts like a formula (got ${JSON.stringify(s65Raw.slice(0, 3))})`);
  const s65Amounts = s64Feed.filter((r) => r[0] === "RECENT_TRANSACTIONS" && r[4] !== "TITLE").map((r) => r[5]);
  assert(
    s65Amounts.length > 0 && s65Amounts.every((a) => /^-?\d+\.\d{2}$/.test(a)),
    `Feed amounts, negative ones included, stay plain numbers (got ${s65Amounts.slice(0, 4).join(", ")})`
  );
  const s65Quoted = s64Feed.flat().filter((c) => c.startsWith("'") && !/Suite64/.test(c) && !c.startsWith("'+1 for Sam"));
  assert(s65Quoted.length === 0, `Only formula-like cells get the leading ' (also got ${JSON.stringify(s65Quoted.slice(0, 3))})`);
  const s65Cors = await s33("GET", "/api/expenses/export.csv?tag=s64", null, { ...authHeaders, Origin: "http://localhost:5173" });
  assert(
    /content-disposition/i.test(s65Cors.headers["access-control-expose-headers"] || ""),
    `The app can read the download's file name across origins (got ${s65Cors.headers["access-control-expose-headers"]})`
  );
  const s65Md = s64Md.split("\n").find((l) => l.includes("Suite64 click")) || "";
  assert(s65Md.includes("=HYPERLINK("), "The Markdown feed is not a spreadsheet, so it shows the title as written");

  await Transaction.destroy({ where: { [Op.or]: [{ title: { [Op.like]: "%Suite64%" } }, { fromAccountId: s64Card.id }] }, force: true });
  await s64Card.destroy();

  // --- Suite 66: the Ledger a page at a time (R5) ---
  console.log("\n--- Suite 66: Ledger pages: last 3 months by default, Load older, search across all history ---");
  const { addMonthsToDateStr: s66AddMonths, ledgerWindow: s66Window } = require("../utils/ledgerExport");
  const s66ShiftDays = (dateStr, days) => {
    const [y, m, d] = dateStr.split("-").map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d + days, 12));
    return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}-${String(dt.getUTCDate()).padStart(2, "0")}`;
  };
  assert(
    s66AddMonths("2026-05-31", -3) === "2026-02-28" && s66AddMonths("2024-05-31", -3) === "2024-02-29" &&
      s66AddMonths("2026-01-15", -3) === "2025-10-15" && s66AddMonths("2025-11-30", 3) === "2026-02-28",
    "Months back keep the day, or use the month's last day (May 31 - 3 months = Feb 28; Feb 29 in a leap year)"
  );
  assert(
    s66Window({}, "2026-10-28").from === "2026-07-28" && s66Window({}, "2026-10-28").to === null &&
      s66Window({ to: "2026-03-10" }, "2026-10-28").from === "2025-12-10" &&
      s66Window({ search: "hydro" }, "2026-10-28").from === null && s66Window({ needsReview: true }, "2026-10-28").from === null &&
      s66Window({ search: "hydro", from: "2026-01-01" }, "2026-10-28").from === "2026-01-01" &&
      s66Window({ search: "   " }, "2026-10-28").from === "2026-07-28",
    "The window: 3 months back from today (or from to= when earlier), no end; a search or the Review inbox reads all history"
  );

  const s66Today = getTorontoToday();
  const s66Start = s66AddMonths(s66Today, -3);
  const s66Ancient = s66AddMonths(s66Today, -24);
  const s66Make = (title, date, extra = {}) =>
    Transaction.create({ title, amount: 10, date, type: "EXPENSE", category: "Shopping", isCleared: date <= s66Today, tags: ["s66"], ...extra });
  const s66Rows = {
    edge: await s66Make("Suite66 Edge", s66Start),
    older: await s66Make("Suite66 Older", s66ShiftDays(s66Start, -1)),
    recent: await s66Make("Suite66 Recent zebra", s66ShiftDays(s66Today, -2)),
    upcoming: await s66Make("Suite66 Upcoming", s66ShiftDays(s66Today, 20)),
    ancient: await s66Make("Suite66 Ancient zebra", s66Ancient, { needsReview: true }),
  };
  const s66Names = (res) => (res.body?.rows || []).filter((r) => r.name.startsWith("Suite66")).map((r) => r.name).sort();

  const s66First = await s33("GET", "/api/expenses/all");
  assert(
    s66First.status === 200 && Array.isArray(s66First.body.rows) && s66First.body.from === s66Start && s66First.body.to === null &&
      s66First.body.hasMore === true &&
      JSON.stringify(s66Names(s66First)) === JSON.stringify(["Suite66 Edge", "Suite66 Recent zebra", "Suite66 Upcoming"]),
    `GET /expenses/all returns { rows, hasMore }: the last 3 months from ${s66Start} (that day included) and upcoming rows, ` +
      `with older rows waiting (got ${JSON.stringify(s66Names(s66First))}, hasMore ${s66First.body?.hasMore})`
  );
  assert(
    s66First.body.reviewCount >= 1 && !s66First.body.rows.some((r) => r.name === "Suite66 Ancient zebra"),
    `The header's review count covers all history, even rows outside the page (got ${s66First.body.reviewCount})`
  );

  const s66OlderFrom = s66AddMonths(s66Start, -3);
  const s66Second = await s33("GET", `/api/expenses/all?from=${s66OlderFrom}`);
  assert(
    s66Second.status === 200 && s66Second.body.from === s66OlderFrom && s66Second.body.hasMore === true &&
      JSON.stringify(s66Names(s66Second)) === JSON.stringify(["Suite66 Edge", "Suite66 Older", "Suite66 Recent zebra", "Suite66 Upcoming"]),
    `"Load older" (from=${s66OlderFrom}) adds the day before the first page and keeps everything after it (got ${JSON.stringify(s66Names(s66Second))})`
  );

  const s66OneDay = await s33("GET", `/api/expenses/all?from=${s66Rows.older.date}&to=${s66Rows.older.date}`);
  const s66ToOnly = await s33("GET", `/api/expenses/all?to=${s66Today}`);
  assert(
    JSON.stringify(s66Names(s66OneDay)) === JSON.stringify(["Suite66 Older"]) &&
      !s66Names(s66ToOnly).includes("Suite66 Upcoming") && s66Names(s66ToOnly).includes("Suite66 Edge") && s66ToOnly.body.to === s66Today,
    `from= and to= are both inclusive; to= alone stops at that day (got ${JSON.stringify(s66Names(s66OneDay))}, ${JSON.stringify(s66Names(s66ToOnly))})`
  );

  // hasMore follows the filters: tagged rows older than from=, then none once the oldest is loaded
  const s66TagMore = await s33("GET", `/api/expenses/all?tag=s66&from=${s66ShiftDays(s66Ancient, 1)}`);
  const s66TagAll = await s33("GET", `/api/expenses/all?tag=s66&from=${s66Ancient}`);
  const s66TypeNone = await s33("GET", `/api/expenses/all?type=income&tag=s66`);
  assert(
    s66TagMore.body.hasMore === true && !s66Names(s66TagMore).includes("Suite66 Ancient zebra") &&
      s66TagAll.body.hasMore === false && s66Names(s66TagAll).length === 5 &&
      s66TypeNone.body.hasMore === false && s66TypeNone.body.rows.length === 0,
    `hasMore is true only while a row older than from= passes the same filters (got ${s66TagMore.body.hasMore}, ${s66TagAll.body.hasMore}, ${s66TypeNone.body.hasMore})`
  );

  const s66Search = await s33("GET", "/api/expenses/all?search=ZEBRA");
  assert(
    s66Search.status === 200 && s66Search.body.from === null && s66Search.body.hasMore === false &&
      JSON.stringify(s66Names(s66Search)) === JSON.stringify(["Suite66 Ancient zebra", "Suite66 Recent zebra"]),
    `A search runs on the server across all history, 2 years back included (got ${JSON.stringify(s66Names(s66Search))})`
  );
  const s66Review = await s33("GET", "/api/expenses/all?needsReview=true");
  assert(
    s66Review.status === 200 && s66Review.body.rows.length >= 1 && s66Review.body.rows.every((r) => r.needsReview) &&
      s66Names(s66Review).includes("Suite66 Ancient zebra"),
    "needsReview=true (the Review inbox) lists every row waiting for review, however old"
  );

  const s66Bad = await Promise.all(
    ["from=yesterday", `from=${s66Today}&to=${s66Start}`, "needsReview=maybe"].map((q) => s33("GET", `/api/expenses/all?${q}`))
  );
  assert(s66Bad.every((r) => r.status === 400), `A bad from=, from after to, or a bad needsReview get 400 (got ${s66Bad.map((r) => r.status)})`);

  // The CSV download has no default window: it still holds all history for its filters
  const s66Csv = await s33("GET", "/api/expenses/export.csv?tag=s66");
  const s66CsvWindow = await s33("GET", `/api/expenses/export.csv?tag=s66&from=${s66Start}`);
  assert(
    s66Csv.status === 200 && s66Csv.raw.includes("Suite66 Ancient zebra") && s66Csv.raw.includes("Suite66 Older") &&
      !s66CsvWindow.raw.includes("Suite66 Older") && s66CsvWindow.raw.includes("Suite66 Edge"),
    "The Ledger CSV keeps its filters: all history without from=, the loaded window with it"
  );
  await Transaction.destroy({ where: { title: { [Op.like]: "Suite66 %" } }, force: true });

  // --- Suite 67: an offline Quick Add save replayed from the queue (F10) ---
  console.log("\n--- Suite 67: Replaying a queued offline save twice creates one row ---");
  // The app queues the save with its clientRef and date while offline, then sends it when back online.
  // A replay can happen twice (the first answer lost on a bad network, two tabs, a reload mid-sync).
  const s67Yesterday = getTorontoOffsetDate(-1);
  const s67Ref = "5b9c3e1a-7d2f-4c6b-9a8e-0f1d2c3b4a67";
  const s67Save = { name: "Suite67 Offline coffee", amount: 4.25, due_date: s67Yesterday, category: "Food & Drink", is_paid: true, recurrence: "none", clientRef: s67Ref };
  const s67First = await s33("POST", "/api/expenses", s67Save);
  const s67Again = await s33("POST", "/api/expenses", s67Save);
  assert(
    s67First.status === 201 && s67Again.status === 200 && s67Again.body.isDuplicate === true && s67Again.body.id === s67First.body.id &&
      (await Transaction.count({ where: { clientRef: s67Ref } })) === 1,
    `The same queued save sent twice is stored once; the replay gets the stored row back (got ${s67First.status}, ${s67Again.status})`
  );
  const s67Row = await Transaction.findOne({ where: { clientRef: s67Ref } });
  assert(s67Row.date === s67Yesterday && Number(s67Row.amount) === 4.25, "The replay keeps the date it was queued with (yesterday), not the day it synced");

  const s67PayRef = "5b9c3e1a-7d2f-4c6b-9a8e-0f1d2c3b4a69";
  const s67Pay = { name: "Suite67 Offline tips", amount: 40, payment_date: s67Yesterday, recurrence: "none", clientRef: s67PayRef };
  const s67PayRes = [await s33("POST", "/api/paycheques", s67Pay), await s33("POST", "/api/paycheques", s67Pay)];
  assert(
    s67PayRes[0].status === 201 && s67PayRes[1].body?.isDuplicate === true && (await Transaction.count({ where: { clientRef: s67PayRef } })) === 1,
    `A queued income save replayed twice is stored once too (got ${s67PayRes.map((r) => r.status)})`
  );
  await Transaction.destroy({ where: { title: { [Op.like]: "Suite67 %" } }, force: true });

  // --- Suites 68-69 run the AI routes in this process with a mocked model, over real HTTP ---
  const s68Express = require("express");
  const s68Gemini = require("../routes/gemini");
  const { errorHandler: s68ErrorHandler } = require("../middleware/errorHandler");
  const { aiLimiter: s68AiLimiter } = require("../middleware/rateLimit");
  const { AiUsage: s68AiUsage, Rule: s68Rule } = require("../models");
  const s68App = s68Express();
  s68App.use(s68Express.json());
  s68App.use("/api/categorize-receipt", s68AiLimiter);
  s68App.use("/api/chat-advisor", s68AiLimiter);
  s68App.use("/api", s68Gemini);
  s68App.use(s68ErrorHandler);
  const s68Server = await new Promise((resolve) => {
    const srv = s68App.listen(0, () => resolve(srv));
  });
  const s68Port = s68Server.address().port;
  const s68Today = getTorontoToday();

  // multipart/form-data with one file in the "image" field
  const s68Upload = (bytes, { mime = "image/jpeg", filename = "receipt.jpg", field = "image", auth = true } = {}) => {
    const boundary = "----s68boundary7MA4YWxkTrZu0gW";
    const parts = [];
    if (bytes) {
      parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${field}"; filename="${filename}"\r\nContent-Type: ${mime}\r\n\r\n`));
      parts.push(bytes);
      parts.push(Buffer.from("\r\n"));
    }
    parts.push(Buffer.from(`--${boundary}--\r\n`));
    const body = Buffer.concat(parts);
    return new Promise((resolve, reject) => {
      const headers = { "Content-Type": `multipart/form-data; boundary=${boundary}`, "Content-Length": body.length };
      if (auth) headers.Authorization = authHeaders.Authorization;
      const req = http.request({ hostname: "localhost", port: s68Port, path: "/api/categorize-receipt", method: "POST", headers }, (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => {
          let parsed = null;
          try {
            parsed = JSON.parse(data);
          } catch {
            parsed = null;
          }
          resolve({ status: res.statusCode, body: parsed });
        });
      });
      req.on("error", reject);
      req.end(body);
    });
  };
  const s68Jpeg = (size = 2048) => {
    const b = Buffer.alloc(size, 0x20);
    b[0] = 0xff;
    b[1] = 0xd8;
    b[2] = 0xff;
    b[3] = 0xe0;
    return b;
  };

  // --- Suite 68: receipt photo -> draft (AI5) ---
  console.log("\n--- Suite 68: POST /categorize-receipt: size and type checks, a draft from a mocked model, nothing saved ---");
  let s68Reply = { amount: 23.456, merchant: "Suite68 Corner Store\n#204", date: s68Today, taxAmount: 2.7, category: "Shopping" };
  const s68Calls = [];
  s68Gemini.setAiClientForTests({
    models: {
      generateContent: async (params) => {
        s68Calls.push(params);
        return { text: JSON.stringify(s68Reply), usageMetadata: { promptTokenCount: 300, candidatesTokenCount: 20, totalTokenCount: 320 } };
      },
    },
  });
  await s68AiUsage.destroy({ where: { date: s68Today } });
  await Setting.destroy({ where: { key: "ai_daily_cap" } });
  const s68CountBefore = await Transaction.count({ paranoid: false });

  const s68NoAuth = await s68Upload(s68Jpeg(), { auth: false });
  const s68NoFile = await s68Upload(null);
  const s68WrongField = await s68Upload(s68Jpeg(), { field: "photo" });
  const s68Pdf = await s68Upload(Buffer.from("%PDF-1.7 not a photo at all"), { mime: "application/pdf", filename: "r.pdf" });
  const s68Fake = await s68Upload(Buffer.from("this is text pretending to be a jpeg"), { mime: "image/jpeg" });
  const s68TooBig = await s68Upload(s68Jpeg(5 * 1024 * 1024 + 1));
  assert(
    s68NoAuth.status === 401 && s68NoFile.status === 400 && s68WrongField.status === 400 && s68Pdf.status === 415 &&
      s68Fake.status === 415 && s68TooBig.status === 413 && /5 MB/.test(s68TooBig.body?.error || ""),
    `Needs auth (401), a photo (400), the 'image' field (400), an image type (415 for a PDF or text named .jpg), ` +
      `at most 5 MB (413) (got ${[s68NoAuth, s68NoFile, s68WrongField, s68Pdf, s68Fake, s68TooBig].map((r) => r.status)})`
  );
  assert(s68Calls.length === 0 && !(await s68AiUsage.findByPk(s68Today)), "Refused uploads never reach the model or use the daily AI limit");

  const s68Ok = await s68Upload(s68Jpeg(5 * 1024 * 1024));
  const s68Part = s68Calls[0]?.contents?.[0]?.parts?.[0]?.inlineData;
  assert(
    s68Ok.status === 200 && s68Ok.body.amount === 23.46 && s68Ok.body.merchant === "Suite68 Corner Store #204" &&
      s68Ok.body.date === s68Today && s68Ok.body.taxAmount === 2.7 && s68Ok.body.category === "Shopping" && s68Ok.body.saved === false &&
      s68Part?.mimeType === "image/jpeg" && s68Part.data.length > 0,
    `A 5 MB JPEG gives a draft { amount, merchant, date, taxAmount, category } (got ${s68Ok.status} ${JSON.stringify(s68Ok.body)})`
  );
  assert(
    (await Transaction.count({ paranoid: false })) === s68CountBefore && (await s68AiUsage.findByPk(s68Today))?.calls === 1,
    "Reading a receipt saves nothing and counts as one AI request"
  );
  const s68Png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64)]);
  const s68Mislabeled = await s68Upload(s68Png, { mime: "image/jpeg" });
  const s68Untyped = await s68Upload(s68Jpeg(), { mime: "application/octet-stream", filename: "IMG_2041.HEIC" });
  const s68UntypedText = await s68Upload(Buffer.from("plain text, no photo here at all"), { mime: "application/octet-stream" });
  assert(
    s68Untyped.status === 200 && s68Calls[2]?.contents?.[0]?.parts?.[0]?.inlineData?.mimeType === "image/jpeg" && s68UntypedText.status === 415,
    `A photo sent with no type (application/octet-stream) is judged by its bytes: a JPEG is read, text is 415 (got ${s68Untyped.status}, ${s68UntypedText.status})`
  );
  assert(
    s68Mislabeled.status === 200 && s68Calls[1]?.contents?.[0]?.parts?.[0]?.inlineData?.mimeType === "image/png",
    "The model is told the type the photo's bytes show, not the one the browser claimed"
  );

  // The user's rules beat the model's category; unusable values come back empty
  const s68RuleRow = await s68Rule.create({ match: "suite68 corner", category: "Food & Drink", priority: 1 });
  s68Reply = { amount: -5, merchant: "Suite68 Corner Store", date: getTorontoOffsetDate(3), taxAmount: 99, category: "Not a category" };
  const s68Ruled = await s68Upload(s68Jpeg());
  assert(
    s68Ruled.status === 200 && s68Ruled.body.category === "Food & Drink" && s68Ruled.body.categorySource === "rule" &&
      s68Ruled.body.amount === null && s68Ruled.body.date === null && s68Ruled.body.taxAmount === null,
    `A rule sets the category; a negative total, a future date and a bad category are dropped (got ${JSON.stringify(s68Ruled.body)})`
  );
  await s68RuleRow.destroy();
  s68Reply = { amount: null, merchant: null, date: null, taxAmount: null, category: "Other" };
  const s68Blank = await s68Upload(s68Jpeg());
  assert(s68Blank.status === 422, `A photo with nothing readable gets 422 and a hint (got ${s68Blank.status})`);

  await Setting.upsert({ key: "ai_daily_cap", value: "5" });
  const s68Capped = await s68Upload(s68Jpeg());
  await Setting.destroy({ where: { key: "ai_daily_cap" } });
  s68Gemini.setAiClientForTests(null);
  const s68NoKey = process.env.GEMINI_API_KEY ? { status: 503 } : await s68Upload(s68Jpeg());
  assert(
    s68Capped.status === 429 && s68Capped.body?.code === "AI_DAILY_CAP" && s68NoKey.status === 503,
    `Over the daily AI limit gets 429; no Gemini key gets 503 (got ${s68Capped.status}, ${s68NoKey.status})`
  );
  const { cleanReceiptDraft: s68Clean, sniffImageType: s68Sniff } = require("../utils/receiptDraft");
  const s68Heic = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypheic"), Buffer.alloc(16)]);
  assert(
    s68Sniff(s68Heic) === "image/heic" && s68Sniff(Buffer.from("RIFF0000WEBPVP8 ")) === "image/webp" && s68Sniff(Buffer.from("GIF89a000000")) === null &&
      s68Clean({ amount: "$1,234.5", date: "2026-02-30", taxAmount: "0" }, { todayStr: "2026-10-28" }).amount === 1234.5 &&
      s68Clean({ date: "2026-02-30" }, { todayStr: "2026-10-28" }).date === null &&
      s68Clean({ taxAmount: "0", amount: 3 }, { todayStr: "2026-10-28" }).taxAmount === 0 &&
      s68Clean({ taxAmount: null, amount: 3 }, { todayStr: "2026-10-28" }).taxAmount === null,
    "HEIC and WebP photos are recognised (GIF is not); amounts like $1,234.5 are read, Feb 30 is not a date, no tax read stays empty"
  );

  // --- Suite 69: streamed chat answers (AI6) ---
  console.log("\n--- Suite 69: /chat-advisor streams the answer as Server-Sent Events, with a non-streaming fallback ---");
  const s69Chat = (body, { stream = true } = {}) =>
    new Promise((resolve, reject) => {
      const payload = JSON.stringify(body);
      const headers = { ...authHeaders, "Content-Length": Buffer.byteLength(payload) };
      if (stream) headers.Accept = "text/event-stream";
      const req = http.request({ hostname: "localhost", port: s68Port, path: "/api/chat-advisor", method: "POST", headers }, (res) => {
        let data = "";
        const arrivals = [];
        res.on("data", (c) => {
          data += c;
          arrivals.push(Date.now());
        });
        res.on("end", () => {
          const events = data
            .split("\n\n")
            .filter((block) => block.startsWith("event: "))
            .map((block) => {
              const [eventLine, dataLine] = block.split("\n");
              return { event: eventLine.slice(7), data: JSON.parse(dataLine.slice(6)) };
            });
          let json = null;
          try {
            json = JSON.parse(data);
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, type: res.headers["content-type"] || "", events, json, chunks: arrivals.length });
        });
      });
      req.on("error", reject);
      req.end(payload);
    });
  const s69Usage = { promptTokenCount: 50, candidatesTokenCount: 5, totalTokenCount: 55 };
  const s69Chunk = (parts, last = false) => ({ candidates: [{ content: { role: "model", parts } }], ...(last ? { usageMetadata: s69Usage } : {}) });
  const s69Pause = () => new Promise((r) => setTimeout(r, 20));
  let s69Mode = "tool-then-text";
  const s69StreamCalls = [];
  const s69PlainCalls = [];
  const s69ToolTurn = (params) => !params.contents[params.contents.length - 1].parts.some((p) => p.functionResponse);
  s68Gemini.setAiClientForTests({
    models: {
      generateContent: async (params) => {
        s69PlainCalls.push(params);
        return { text: "Plain answer: **$42**", usageMetadata: s69Usage };
      },
      generateContentStream: async (params) => {
        s69StreamCalls.push(params);
        if (s69Mode === "broken") throw new Error("UNAVAILABLE: streaming is down");
        const call = { name: "getSubscriptions", args: {} };
        const firstCall = s69ToolTurn(params);
        return (async function* () {
          if (s69Mode === "mid-error") {
            yield s69Chunk([{ text: "Half an ans" }]);
            await s69Pause();
            throw new Error("connection reset");
          }
          if (firstCall && s69Mode === "preamble-then-tool") {
            yield s69Chunk([{ text: "Let me check. " }]);
            await s69Pause();
            yield s69Chunk([{ functionCall: call, thoughtSignature: "sig-1" }], true);
            return;
          }
          if (firstCall && s69Mode === "tool-then-text") {
            yield s69Chunk([{ functionCall: call, thoughtSignature: "sig-1" }], true);
            return;
          }
          for (const piece of ["You spend ", "**$15.99**", " a month."]) {
            yield s69Chunk([{ text: piece }]);
            await s69Pause();
          }
          yield s69Chunk([{ text: "" }], true);
        })();
      },
    },
  });
  await s68AiUsage.destroy({ where: { date: s68Today } });
  const s69Deltas = (res) => res.events.filter((e) => e.event === "delta").map((e) => e.data.text);
  const s69Done = (res) => res.events.find((e) => e.event === "done")?.data;

  const s69Tool = await s69Chat({ message: "what do my subscriptions cost?", history: [] });
  const s69ModelTurn = s69StreamCalls[1]?.contents?.find((c) => c.role === "model");
  assert(
    s69Tool.status === 200 && /^text\/event-stream/.test(s69Tool.type) &&
      JSON.stringify(s69Deltas(s69Tool)) === JSON.stringify(["You spend ", "**$15.99**", " a month."]) &&
      s69Done(s69Tool)?.reply === "You spend **$15.99** a month." && s69Tool.chunks >= 3,
    `The answer arrives in pieces (delta events) after the tool ran, then "done" with the whole reply ` +
      `(got ${s69Tool.type}, ${JSON.stringify(s69Deltas(s69Tool))}, ${s69Tool.chunks} chunks)`
  );
  const s69Order = s69Tool.events.map((e) => e.event);
  assert(
    s69Order.indexOf("status") > -1 && s69Order.indexOf("status") < s69Order.indexOf("delta") && s69Order[s69Order.length - 1] === "done" &&
      s69ModelTurn?.parts?.[0]?.thoughtSignature === "sig-1" && s69PlainCalls.length === 0,
    `The tool loop finishes on the server before any text is sent, and the tool call keeps its thought signature (got ${s69Order.join(",")})`
  );

  s69Mode = "preamble-then-tool";
  const s69Preamble = await s69Chat({ message: "subscriptions?", history: [] });
  const s69PreOrder = s69Preamble.events.map((e) => e.event);
  assert(
    s69PreOrder.indexOf("reset") > s69PreOrder.indexOf("delta") && s69Done(s69Preamble)?.reply === "You spend **$15.99** a month.",
    `Text sent before the model asked for a tool is withdrawn with a "reset" event (got ${s69PreOrder.join(",")})`
  );

  s69Mode = "broken";
  const s69PlainBefore = s69PlainCalls.length;
  const s69Fallback = await s69Chat({ message: "hi", history: [] });
  assert(
    s69Fallback.status === 200 && s69Done(s69Fallback)?.reply === "Plain answer: **$42**" && s69Deltas(s69Fallback).length === 0 &&
      s69PlainCalls.length === s69PlainBefore + 1,
    `When the stream fails before any text, the server answers with one ordinary call and sends it as "done" (got ${JSON.stringify(s69Done(s69Fallback))})`
  );
  const s69Json = await s69Chat({ message: "hi", history: [] }, { stream: false });
  assert(
    s69Json.status === 200 && /application\/json/.test(s69Json.type) && s69Json.json?.reply === "Plain answer: **$42**" && Array.isArray(s69Json.json?.proposals),
    `Without Accept: text/event-stream the route answers one JSON { reply, proposals } as before (got ${s69Json.type})`
  );

  s69Mode = "mid-error";
  const s69MidError = await s69Chat({ message: "hi", history: [] });
  const s69Err = s69MidError.events.find((e) => e.event === "error")?.data;
  assert(
    s69MidError.status === 200 && s69Deltas(s69MidError).join("") === "Half an ans" && s69Err?.status === 500 && !s69Done(s69MidError),
    `A stream that breaks after text ends with an "error" event the app can show (got ${JSON.stringify(s69Err)})`
  );

  // Closing the panel mid-answer cancels the model call and runs no more rounds
  s69Mode = "slow";
  let s69SlowSignal = null;
  let s69SlowCalls = 0;
  s68Gemini.setAiClientForTests({
    models: {
      generateContent: async () => ({ text: "unused", usageMetadata: s69Usage }),
      generateContentStream: async (params) => {
        s69SlowCalls++;
        s69SlowSignal = params.config.abortSignal;
        return (async function* () {
          yield s69Chunk([{ text: "Starting… " }]);
          for (let i = 0; i < 40 && !params.config.abortSignal.aborted; i++) await s69Pause();
          yield s69Chunk([{ text: "too late" }], true);
        })();
      },
    },
  });
  await new Promise((resolve, reject) => {
    const payload = JSON.stringify({ message: "hi", history: [] });
    const req = http.request(
      { hostname: "localhost", port: s68Port, path: "/api/chat-advisor", method: "POST", headers: { ...authHeaders, Accept: "text/event-stream", "Content-Length": Buffer.byteLength(payload) } },
      (res) => {
        res.on("data", (c) => {
          if (String(c).includes("event: delta")) req.destroy();
        });
        res.on("close", resolve);
      }
    );
    req.on("error", () => resolve());
    req.end(payload);
    setTimeout(() => reject(new Error("closing the chat timed out")), 5000);
  });
  await new Promise((r) => setTimeout(r, 100));
  assert(
    s69SlowSignal?.aborted === true && s69SlowCalls === 1,
    `Closing Ask FinTrack mid-answer aborts the Gemini call (got aborted ${s69SlowSignal?.aborted}, ${s69SlowCalls} call)`
  );
  s68Gemini.setAiClientForTests({ models: { generateContent: async () => ({ text: "unused", usageMetadata: s69Usage }) } });

  await Setting.upsert({ key: "ai_daily_cap", value: String((await s68AiUsage.findByPk(s68Today))?.calls || 0) });
  const s69Capped = await s69Chat({ message: "hi", history: [] });
  await Setting.destroy({ where: { key: "ai_daily_cap" } });
  assert(
    s69Capped.status === 429 && s69Capped.json?.code === "AI_DAILY_CAP" && s69Capped.events.length === 0,
    `Over the daily limit, a streaming request still gets the plain 429 before any stream starts (got ${s69Capped.status})`
  );

  s68Gemini.setAiClientForTests(null);
  await s68AiUsage.destroy({ where: { date: s68Today } });
  await new Promise((resolve) => s68Server.close(resolve));

  // --- Suite 70: the home-screen widget feed (KWGT) ---
  console.log("\n--- Suite 70: Widget feed: its own key, same Safe to Spend as the forecast, hide amounts, no history ---");
  const s70Get = (path, headers = {}) => request({ hostname: "localhost", port: 8000, path, method: "GET", headers });
  const s70Send = (method, path, body) => request({ hostname: "localhost", port: 8000, path, method, headers: authHeaders }, body);
  const s70Missing = await s70Get("/api/export/widget.json");
  assert(s70Missing.status === 401, `Widget feed without a key is 401 (got ${s70Missing.status})`);
  const s70Wrong = await s70Get("/api/export/widget.json?key=ft_wdg_not-the-key");
  assert(s70Wrong.status === 401, `Widget feed with a wrong key is 401 (got ${s70Wrong.status})`);
  const s70NoLogin = await s70Get("/api/export/widget-config");
  assert(s70NoLogin.status === 401, `Widget settings need a login (got ${s70NoLogin.status})`);

  const s70Config = await s70Send("GET", "/api/export/widget-config");
  const s70Key = s70Config.body?.widgetKey;
  assert(
    s70Config.status === 200 && /^ft_wdg_[0-9a-f]{32}$/.test(s70Key || "") && s70Config.body.widgetUrl.endsWith(`/api/export/widget.json?key=${s70Key}`) && s70Config.body.hideAmounts === false,
    `GET /export/widget-config returns an ft_wdg_ key, its URL and hideAmounts false (got ${JSON.stringify(s70Config.body)})`
  );
  const s70GemKey = (await s70Send("GET", "/api/export/gemini-config")).body?.feedKey;
  const s70GemKeyOnWidget = await s70Get(`/api/export/widget.json?key=${s70GemKey}`);
  const s70WidgetKeyOnGem = await s70Get(`/api/export/financial-feed.csv?key=${s70Key}`);
  assert(
    s70GemKeyOnWidget.status === 401 && s70WidgetKeyOnGem.status === 401,
    `The Gem key and the widget key don't open each other's feed (got ${s70GemKeyOnWidget.status}, ${s70WidgetKeyOnGem.status})`
  );

  // Paid history and five unpaid bills; only the first three bills may appear
  const s70Today = getTorontoToday();
  const s70Made = [];
  for (let i = 0; i < 4; i++) {
    s70Made.push(await Transaction.create({ title: `Suite70 Paid History ${i}`, amount: 11 + i, date: getTorontoOffsetDate(-3 - i), type: "EXPENSE", category: "Shopping", isCleared: true, balanceApplied: true }));
  }
  const s70Earlier = await Transaction.count({ where: { type: { [Op.in]: ["EXPENSE", "TRANSFER"] }, isCleared: false } });
  for (let i = 0; i < 5; i++) {
    s70Made.push(await Transaction.create({ title: `Suite70 Bill ${i}`, amount: 20 + i, date: getTorontoOffsetDate(i === 0 ? -1 : i === 1 ? 0 : 400 + i), type: "EXPENSE", category: "Bills & Utilities", isCleared: false }));
  }
  const s70Feed = await s70Get(`/api/export/widget.json?key=${s70Key}`);
  const s70Forecast = (await s70Send("GET", "/api/forecast?days=60")).body;
  const f70 = s70Feed.body || {};
  assert(
    s70Feed.status === 200 && /application\/json/.test(s70Feed.headers["content-type"]) && /no-store/.test(s70Feed.headers["cache-control"] || ""),
    `Widget feed is JSON with no-cache headers (got ${s70Feed.status}, ${s70Feed.headers["cache-control"]})`
  );
  assert(
    f70.safe_to_spend_raw === s70Forecast.safeToSpend && f70.safe_to_spend === `${s70Forecast.safeToSpend < 0 ? "-" : ""}$${Math.abs(Math.round(s70Forecast.safeToSpend)).toLocaleString("en-US")}`,
    `safe_to_spend matches GET /forecast (feed ${f70.safe_to_spend} / ${f70.safe_to_spend_raw}, forecast ${s70Forecast.safeToSpend})`
  );
  assert(
    f70.below_buffer === (s70Forecast.lowestPoint.balance < s70Forecast.buffer) && ["On track", "Low", "No income"].includes(f70.status),
    `below_buffer and status follow the forecast (got ${f70.below_buffer}, ${f70.status})`
  );
  const s70Values = Object.values(f70);
  const s70Text = JSON.stringify(f70);
  assert(
    s70Values.every((v) => v === null || ["string", "number", "boolean"].includes(typeof v)),
    "Widget feed is flat: no arrays or objects"
  );
  assert(
    !/Suite70 Paid History/.test(s70Text) && !Object.keys(f70).some((k) => /^bill[4-9]/.test(k)),
    "Widget feed has no paid transaction history and no more than 3 bills"
  );
  if (s70Earlier === 0) {
    assert(
      f70.bill1_title === "Suite70 Bill 0" && f70.bill1_flag === "overdue" && f70.bill2_title === "Suite70 Bill 1" && f70.bill2_flag === "today" && f70.bill3_title === "Suite70 Bill 2" && f70.bill3_flag === "" && !/Suite70 Bill [34]/.test(s70Text),
      `Bills: overdue first, then today, then upcoming; only 3 (got ${f70.bill1_title}/${f70.bill1_flag}, ${f70.bill2_title}/${f70.bill2_flag}, ${f70.bill3_title}/${f70.bill3_flag})`
    );
    assert(f70.bill1_amount === "$20" && f70.bill1_amount_raw === 20 && f70.bill1_date !== "", `Bill amount is "$20" with raw 20 (got ${f70.bill1_amount}, ${f70.bill1_amount_raw})`);
  } else {
    assert([f70.bill1_title, f70.bill2_title, f70.bill3_title].filter((t) => /Suite70 Bill/.test(t)).length <= 3, "At most 3 bills listed");
  }
  assert(/^[A-Z][a-z]{2} \d{1,2}, \d{1,2}:\d{2} (am|pm)$/.test(f70.as_of || ""), `as_of reads like "Oct 28, 9:14 am" (got ${f70.as_of})`);

  // Hide amounts: every amount string becomes a word, and no dollar numbers are sent
  const s70BadSetting = await s70Send("PUT", "/api/export/widget-settings", { hideAmounts: "maybe" });
  assert(s70BadSetting.status === 400, `Hide amounts must be true or false (got ${s70BadSetting.status})`);
  const s70Hide = await s70Send("PUT", "/api/export/widget-settings", { hideAmounts: true });
  const s70Hidden = (await s70Get(`/api/export/widget.json?key=${s70Key}`)).body || {};
  const s70HiddenText = JSON.stringify(s70Hidden);
  const s70RawKeys = Object.keys(s70Hidden).filter((k) => k.endsWith("_raw"));
  assert(
    s70Hide.status === 200 && s70Hide.body.hideAmounts === true && s70Hidden.hide_amounts === true &&
      !/\$/.test(s70HiddenText) && s70RawKeys.length > 0 && s70RawKeys.every((k) => s70Hidden[k] === null) &&
      s70Hidden.safe_to_spend === s70Hidden.status,
    `Hide amounts: no $ values, raw amounts null, Safe to Spend shows the status (got ${s70HiddenText.slice(0, 300)})`
  );
  if (s70Earlier === 0) {
    assert(s70Hidden.bill1_amount === "Overdue" && s70Hidden.bill2_amount === "Due today", `Hidden bill amounts are status words (got ${s70Hidden.bill1_amount}, ${s70Hidden.bill2_amount})`);
  }
  await s70Send("PUT", "/api/export/widget-settings", { hideAmounts: false });

  // Regenerate: the old key stops working at once, the new one works
  const s70Regen = await s70Send("POST", "/api/export/regenerate-widget-key");
  const s70OldKey = await s70Get(`/api/export/widget.json?key=${s70Key}`);
  const s70NewKey = await s70Get(`/api/export/widget.json?key=${s70Regen.body?.widgetKey}`);
  assert(
    s70Regen.status === 200 && s70Regen.body.widgetKey !== s70Key && /^ft_wdg_/.test(s70Regen.body.widgetKey) && s70OldKey.status === 401 && s70NewKey.status === 200,
    `Regenerating the widget key revokes the old one (old ${s70OldKey.status}, new ${s70NewKey.status})`
  );
  const s70GemStill = await s70Get(`/api/export/financial-feed.csv?key=${s70GemKey}`);
  assert(s70GemStill.status === 200, `Regenerating the widget key leaves the Gem feed key alone (got ${s70GemStill.status})`);
  for (const t of s70Made) await t.destroy({ force: true });

  // Pure payload: hide-amounts words and empty slots (no database)
  const { buildWidgetPayload } = require("../services/widgetFeedService");
  const s70Facts = {
    forecast: { today: "2026-10-28", safeToSpend: 412.37, buffer: 200, nextPayday: "2026-11-06", lowestPoint: { date: "2026-11-05", balance: 612.37 }, incomeSource: "recurring", days: [] },
    bills: [{ title: "Rent", date: "2026-11-01", amount: 1500 }],
    month: { spent: 950, budget: 1000, topCategory: "Food & Dining" },
    cards: [{ name: "Visa", balance: 1234.5, limit: 5000, due: "2026-11-10" }],
    goals: [{ name: "Trip", saved: 300, target: 1200 }],
    todayStr: "2026-10-28",
    asOf: "Oct 28, 9:14 am",
  };
  const s70Shown = buildWidgetPayload(s70Facts);
  const s70Words = buildWidgetPayload(s70Facts, { hideAmounts: true });
  assert(
    s70Shown.safe_to_spend === "$412" && s70Shown.safe_until === "Nov 6" && s70Shown.status === "On track" && s70Shown.month_pct === 95 &&
      s70Shown.card1_balance === "$1,235" && s70Shown.card1_pct === 25 && s70Shown.card1_due === "Nov 10" && s70Shown.goal1_pct === 25 &&
      s70Shown.bill2_title === "" && s70Shown.bill2_amount_raw === 0 && s70Shown.card3_name === "",
    `Widget payload formats amounts, dates and percentages (got ${JSON.stringify(s70Shown).slice(0, 400)})`
  );
  assert(
    s70Words.safe_to_spend === "On track" && s70Words.month_spent === "Near budget" && s70Words.card1_balance === "Owing" &&
      s70Words.goal1_saved === "Saving" && s70Words.bill1_amount === "Upcoming" && s70Words.month_pct === 95 && !/\$|\d{3}/.test(JSON.stringify(s70Words).replace(/"as_of":"[^"]*"/, "")),
    `Hidden payload uses words and keeps percentages (got ${JSON.stringify(s70Words).slice(0, 400)})`
  );

  // Status order: below the buffer reads "Low" even with no income (review item 6)
  const s70Low = buildWidgetPayload(
    { ...s70Facts, forecast: { ...s70Facts.forecast, incomeSource: "none", nextPayday: null, safeToSpend: 0, lowestPoint: { date: "2026-11-05", balance: 150 } } },
    { hideAmounts: true }
  );
  const s70NoIncome = buildWidgetPayload({ ...s70Facts, forecast: { ...s70Facts.forecast, incomeSource: "none", nextPayday: null } });
  assert(
    s70Low.status === "Low" && s70Low.safe_to_spend === "Low" && s70Low.below_buffer === true && s70NoIncome.status === "No income",
    `Below the buffer with no income reads Low; above it, No income (got ${s70Low.status}, ${s70NoIncome.status})`
  );

  // --- Suite 71: debts on the widget feed ---
  console.log("\n--- Suite 71: Widget feed debts: 3 slots, % paid from the original amount or payments, hide amounts ---");
  const s71Get = (path) => request({ hostname: "localhost", port: 8000, path, method: "GET", headers: {} });
  const s71Key = (await request({ hostname: "localhost", port: 8000, path: "/api/export/widget-config", method: "GET", headers: authHeaders })).body?.widgetKey;
  // Park other active debts so these three take the slots, in createdAt order
  const s71Parked = await Account.findAll({ where: { type: "DEBT", isActive: { [Op.ne]: false } } });
  for (const d of s71Parked) await d.update({ isActive: false });
  // Paid to $0 but not archived (Pay never archives), and older than the rest: it must not take a slot from an owing debt
  const s71Due = getTorontoOffsetDate(20);
  const s71DueLabel = `${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][Number(s71Due.slice(5, 7)) - 1]} ${Number(s71Due.slice(8))}`;
  const s71PaidOff = await Account.create({ name: "Suite71 Old Phone Plan", type: "DEBT", initialBalance: 0, targetAmount: 300, minimumPayment: 50, isActive: true });
  await new Promise((r) => setTimeout(r, 15));
  const s71Loan = await Account.create({ name: "Suite71 Car Loan", type: "DEBT", initialBalance: 7500, targetAmount: 10000, minimumPayment: 350, dueDate: s71Due, interestRate: 8.5, isActive: true });
  await new Promise((r) => setTimeout(r, 15));
  const s71Family = await Account.create({ name: "Suite71 Family Loan", type: "DEBT", initialBalance: 600, targetAmount: null, minimumPayment: null, dueDate: null, interestRate: null, isActive: true });
  await new Promise((r) => setTimeout(r, 15));
  const s71Fresh = await Account.create({ name: "Suite71 Fresh Loan", type: "DEBT", initialBalance: 900, targetAmount: null, isActive: true });
  await new Promise((r) => setTimeout(r, 15));
  const s71Fourth = await Account.create({ name: "Suite71 Fourth Loan", type: "DEBT", initialBalance: 50, targetAmount: 100, isActive: true });
  const s71Checking = await Account.findOne({ where: { name: "Primary Checking" } });
  const s71Rows = [];
  // Family loan: $400 paid in two cleared TRANSFERs; an unpaid one and an EXPENSE don't count
  s71Rows.push(await Transaction.create({ title: "Suite71 Pay 1", amount: 250, date: getTorontoOffsetDate(-20), type: "TRANSFER", fromAccountId: s71Checking.id, toAccountId: s71Family.id, isCleared: true, balanceApplied: true }));
  s71Rows.push(await Transaction.create({ title: "Suite71 Pay 2", amount: 150, date: getTorontoOffsetDate(-5), type: "TRANSFER", fromAccountId: s71Checking.id, toAccountId: s71Family.id, isCleared: true, balanceApplied: true }));
  s71Rows.push(await Transaction.create({ title: "Suite71 Pay later", amount: 999, date: getTorontoOffsetDate(400), type: "TRANSFER", fromAccountId: s71Checking.id, toAccountId: s71Family.id, isCleared: false }));
  s71Rows.push(await Transaction.create({ title: "Suite71 Interest", amount: 30, date: getTorontoOffsetDate(-4), type: "EXPENSE", category: "Interest", fromAccountId: s71Family.id, isCleared: true, balanceApplied: true }));
  const f71 = (await s71Get(`/api/export/widget.json?key=${s71Key}`)).body || {};
  assert(
    f71.debt1_name === "Suite71 Car Loan" && f71.debt1_balance === "$7,500" && f71.debt1_balance_raw === 7500 && f71.debt1_payment === "$350" &&
      f71.debt1_due === s71DueLabel && f71.debt1_rate === "8.5%" && f71.debt1_pct_paid === 25,
    `Debt with an original amount: % paid = (10,000 - 7,500) / 10,000 (got ${JSON.stringify(f71).match(/"debt1_[^}]*?"debt2_/)?.[0]})`
  );
  assert(
    f71.debt2_name === "Suite71 Family Loan" && f71.debt2_pct_paid === 40 && f71.debt2_payment === "" && f71.debt2_due === "" && f71.debt2_rate === "",
    `No original amount: % paid = 400 paid / (600 + 400), blanks for no payment, due date or rate (got ${f71.debt2_pct_paid}, "${f71.debt2_payment}", "${f71.debt2_due}", "${f71.debt2_rate}")`
  );
  assert(
    f71.debt3_name === "Suite71 Fresh Loan" && f71.debt3_pct_paid === 0 && !("debt4_name" in f71),
    `Neither original nor payments: 0% paid; only 3 debt slots (got ${f71.debt3_pct_paid}, debt4 ${"debt4_name" in f71})`
  );
  assert(
    !/Suite71 Old Phone Plan/.test(JSON.stringify(f71)),
    `An older paid-off debt doesn't push an owing debt off the widget (got ${f71.debt1_name}, ${f71.debt2_name}, ${f71.debt3_name})`
  );
  await s71Fourth.update({ isActive: false });
  await s71Fresh.update({ isActive: false });
  const g71 = (await s71Get(`/api/export/widget.json?key=${s71Key}`)).body || {};
  assert(
    g71.debt1_name === "Suite71 Car Loan" && g71.debt2_name === "Suite71 Family Loan" && g71.debt3_name === "Suite71 Old Phone Plan" &&
      g71.debt3_balance === "$0" && g71.debt3_pct_paid === 100 && g71.debt3_payment === "",
    `With fewer than 3 owing, a paid-off debt fills the spare slot at $0, 100%, no payment (got ${g71.debt3_name}, ${g71.debt3_balance}, ${g71.debt3_pct_paid}, "${g71.debt3_payment}")`
  );
  await s71Fresh.update({ isActive: true });
  await s71Fourth.update({ isActive: true });
  assert(
    ["safe_to_spend", "bill1_title", "card1_name", "card1_pct", "goal1_pct", "month_pct", "as_of"].every((k) => k in f71),
    "Existing widget keys are still there"
  );
  await request({ hostname: "localhost", port: 8000, path: "/api/export/widget-settings", method: "PUT", headers: authHeaders }, { hideAmounts: true });
  const h71 = (await s71Get(`/api/export/widget.json?key=${s71Key}`)).body || {};
  await request({ hostname: "localhost", port: 8000, path: "/api/export/widget-settings", method: "PUT", headers: authHeaders }, { hideAmounts: false });
  assert(
    h71.debt1_balance === "Owing" && h71.debt1_balance_raw === null && h71.debt1_payment === "Payment set" && h71.debt1_pct_paid === 25 &&
      h71.debt2_pct_paid === 40 && h71.debt1_rate === "8.5%" && !/\$/.test(JSON.stringify(h71)),
    `Hidden debts: words, null raw, % paid kept, no $ (got ${h71.debt1_balance}, ${h71.debt1_balance_raw}, ${h71.debt1_payment}, ${h71.debt1_pct_paid})`
  );
  const s71Route = await s71Get("/api/export/widget.json");
  assert(s71Route.status === 401, `Widget feed still needs its key (got ${s71Route.status})`);
  for (const t of s71Rows) await t.destroy({ force: true });
  for (const d of [s71PaidOff, s71Loan, s71Family, s71Fresh, s71Fourth]) await d.destroy();
  for (const d of s71Parked) await d.update({ isActive: true });

  // Pure payload: empty slots, paid off, hide mode, fallbacks
  const { buildWidgetPayload: s71Build, debtPctPaid } = require("../services/widgetFeedService");
  const s71Base = {
    forecast: { today: "2026-10-28", safeToSpend: 412.37, buffer: 200, nextPayday: "2026-11-06", lowestPoint: { date: "2026-11-05", balance: 612.37 }, incomeSource: "recurring", days: [] },
    bills: [], month: { spent: 0, budget: 0, topCategory: "" }, cards: [], goals: [], todayStr: "2026-10-28", asOf: "Oct 28, 9:14 am",
  };
  const s71None = s71Build(s71Base);
  const s71NoneHidden = s71Build(s71Base, { hideAmounts: true });
  assert(
    [1, 2, 3].every((n) => s71None[`debt${n}_name`] === "" && s71None[`debt${n}_balance`] === "" && s71None[`debt${n}_payment`] === "" && s71None[`debt${n}_due`] === "" &&
      s71None[`debt${n}_rate`] === "" && s71None[`debt${n}_pct_paid`] === 0 && s71None[`debt${n}_balance_raw`] === 0 && s71NoneHidden[`debt${n}_balance_raw`] === null),
    "Empty debt slots: empty strings, 0% paid, raw 0 (null when hidden), like cards"
  );
  const s71Paid = s71Build({ ...s71Base, debts: [{ name: "Done", balance: 0, original: 2000, paid: 0, payment: 0, due: null, rate: 19.99 }] }, { hideAmounts: true });
  const s71PaidShown = s71Build({ ...s71Base, debts: [{ name: "Done", balance: 0, original: 2000, paid: 0, payment: 50, due: null, rate: 0 }] });
  assert(s71PaidShown.debt1_payment === "" && s71PaidShown.debt1_balance === "$0", `A paid-off debt shows no payment (got "${s71PaidShown.debt1_payment}")`);
  assert(s71Paid.debt1_balance === "Paid off" && s71Paid.debt1_pct_paid === 100 && s71Paid.debt1_rate === "19.99%", `Paid-off debt reads "Paid off" at 100% (got ${s71Paid.debt1_balance}, ${s71Paid.debt1_pct_paid})`);
  assert(
    debtPctPaid({ balance: 12000, original: 10000, paid: 0 }) === 0 && debtPctPaid({ balance: 7500, original: 10000, paid: 9999 }) === 25 &&
      debtPctPaid({ balance: 300, original: 0, paid: 100 }) === 25 && debtPctPaid({ balance: 0, original: 0, paid: 0 }) === 0,
    "% paid: interest above the original is 0, the original beats payments, payments fall back, nothing gives 0"
  );

  // --- Suite 72: debts paid by hand count in the forecast before they happen ---
  console.log("\n--- Suite 72: Manual debt payments: projected from Checking, skipped once paid, never past payoff ---");
  const { getForecast: s72Forecast } = require("../services/forecastService");
  const { DEBT_INTEREST_START_KEY: s72StartKey, DEBT_INTEREST_SETTING_KEY: s72EnabledKey } = require("../services/debtInterestService");
  const s72StartBefore = await Setting.findByPk(s72StartKey);
  const s72EnabledBefore = await Setting.findByPk(s72EnabledKey);
  await Setting.upsert({ key: s72StartKey, value: `${FUTURE_YEAR}-01-01` });
  await Setting.upsert({ key: s72EnabledKey, value: "true" });
  const s72Checking = await Account.findOne({ where: { name: "Primary Checking" } });
  const s72Today = `${FUTURE_YEAR}-06-10`; // fixed calendar in FUTURE_YEAR: the window runs to Aug 8
  const s72Made = [];
  const s72Debt = async (fields) => {
    const d = await Account.create({ type: "DEBT", autoPay: false, isActive: true, paymentFrequency: "monthly", interestRate: 0, ...fields });
    s72Made.push(d);
    return d;
  };
  const s72Rows = [];
  const s72Pay = async (debt, date, amount, isCleared = true) => {
    const row = await Transaction.create({
      title: `Payment for ${debt.name}`, amount, date, type: "TRANSFER", category: "Debt",
      fromAccountId: s72Checking.id, toAccountId: debt.id, isCleared, balanceApplied: isCleared,
    });
    s72Rows.push(row);
    return row;
  };
  const s72Items = (fc, title) => fc.days.flatMap((d) => d.items.filter((i) => i.title === title).map((i) => ({ date: d.date, ...i })));
  const s72Fc = () => s72Forecast(60, null, [], { todayStr: s72Today });

  // 72.1 Monthly debt at 12% APR. The sweep already moved its due date on from May 15, and nothing was paid
  //      in May's cycle, so May's payment is overdue and paid today; then Jun 15 and Jul 15
  const s72Loan = await s72Debt({ name: "Suite72 Loan", initialBalance: 1000, targetAmount: 1000, minimumPayment: 100, interestRate: 12, dueDate: `${FUTURE_YEAR}-06-15`, dueDay: 15 });
  let s72F = await s72Fc();
  let s72LoanItems = s72Items(s72F, "Suite72 Loan payment");
  assert(
    s72LoanItems.map((i) => `${i.date}:${i.amount}${i.overdue ? ":overdue" : ""}`).join(",") ===
      `${FUTURE_YEAR}-06-10:-100:overdue,${FUTURE_YEAR}-06-15:-100,${FUTURE_YEAR}-07-15:-100`,
    `Unpaid May due date is an overdue payment today, then one payment per due date (got ${s72LoanItems.map((i) => `${i.date}:${i.amount}`).join(",")})`
  );
  const s72Next = (s72F.manualDebtPayments || []).find((p) => p.debtId === s72Loan.id);
  assert(
    s72Next && s72Next.dueDate === `${FUTURE_YEAR}-05-15` && s72Next.date === s72Today && s72Next.overdue === true && s72Next.amount === 100 && s72Next.title === "Suite72 Loan payment",
    `manualDebtPayments lists the overdue May 15 payment first (got ${JSON.stringify(s72Next)})`
  );

  // 72.2 A payment in May's cycle (Apr 15, May 15] covers May: counted once, from Jun 15 on, interest included
  await s72Pay(s72Loan, `${FUTURE_YEAR}-05-14`, 100);
  s72F = await s72Fc();
  s72LoanItems = s72Items(s72F, "Suite72 Loan payment");
  assert(
    s72LoanItems.map((i) => `${i.date}:${i.amount}`).join(",") === `${FUTURE_YEAR}-06-15:-100,${FUTURE_YEAR}-07-15:-100`,
    `Paid in May's cycle: nothing overdue, one payment on each of Jun 15 and Jul 15 (got ${s72LoanItems.map((i) => `${i.date}:${i.amount}`).join(",")})`
  );
  const s72LoanProj = (s72F.debts || []).find((d) => d.id === s72Loan.id);
  assert(
    s72LoanProj && s72LoanProj.manual === true && s72LoanProj.schedule.map((s) => `${s.interest}/${s.payment}/${s.balance}`).join(",") === "0/0/1000,10/100/910,9.1/100/819.1",
    `May (already swept) adds nothing; then interest first and the payment, like the sweep (got ${s72LoanProj?.schedule.map((s) => `${s.interest}/${s.payment}/${s.balance}`).join(",")})`
  );

  // 72.3 A payment already scheduled in Jun's cycle (May 15, Jun 15] skips Jun 15; it shows once, as itself
  await s72Pay(s72Loan, `${FUTURE_YEAR}-06-12`, 100, false);
  s72F = await s72Fc();
  s72LoanItems = s72Items(s72F, "Suite72 Loan payment");
  const s72Scheduled = s72Items(s72F, "Payment for Suite72 Loan");
  assert(
    s72LoanItems.map((i) => i.date).join(",") === `${FUTURE_YEAR}-07-15` && s72Scheduled.map((i) => `${i.date}:${i.amount}`).join(",") === `${FUTURE_YEAR}-06-12:-100`,
    `A payment in the cycle skips that due date; Checking pays $100 once (got ${s72LoanItems.map((i) => i.date).join(",")} + ${s72Scheduled.map((i) => i.date).join(",")})`
  );

  // 72.4 A late payment for an overdue due date covers only that due date, not the next one too
  const s72Late = await s72Debt({ name: "Suite72 Late", initialBalance: 600, minimumPayment: 50, dueDate: `${FUTURE_YEAR}-06-20`, dueDay: 20 });
  await s72Pay(s72Late, `${FUTURE_YEAR}-06-08`, 50); // May 20 was due; paid late on Jun 8
  s72F = await s72Fc();
  assert(
    s72Items(s72F, "Suite72 Late payment").map((i) => i.date).join(",") === `${FUTURE_YEAR}-06-20,${FUTURE_YEAR}-07-20`,
    `A late payment covers the overdue May 20 only; Jun 20 and Jul 20 still count (got ${s72Items(s72F, "Suite72 Late payment").map((i) => i.date).join(",")})`
  );

  // 72.5 Never past payoff: $150 left at $100 a month pays $100, then $50, then nothing
  const s72Small = await s72Debt({ name: "Suite72 Small", initialBalance: 150, minimumPayment: 100, dueDate: `${FUTURE_YEAR}-06-20`, dueDay: 20 });
  await s72Pay(s72Small, `${FUTURE_YEAR}-05-20`, 100);
  s72F = await s72Fc();
  assert(
    s72Items(s72F, "Suite72 Small payment").map((i) => `${i.date}:${i.amount}`).join(",") === `${FUTURE_YEAR}-06-20:-100,${FUTURE_YEAR}-07-20:-50`,
    `Last payment capped at the balance, none after $0 (got ${s72Items(s72F, "Suite72 Small payment").map((i) => `${i.date}:${i.amount}`).join(",")})`
  );

  // 72.5b A stored due date several periods back (edited to the past) owes one overdue payment today, not three
  const s72Stale = await s72Debt({ name: "Suite72 Stale", initialBalance: 2000, minimumPayment: 100, dueDate: `${FUTURE_YEAR}-03-20`, dueDay: 20 });
  s72F = await s72Fc();
  assert(
    s72Items(s72F, "Suite72 Stale payment").map((i) => `${i.date}:${i.amount}:${i.dueDate}`).join(",") ===
      `${FUTURE_YEAR}-06-10:-100:${FUTURE_YEAR}-05-20,${FUTURE_YEAR}-06-20:-100:${FUTURE_YEAR}-06-20,${FUTURE_YEAR}-07-20:-100:${FUTURE_YEAR}-07-20`,
    `Only the latest passed due date (May 20) is overdue today (got ${s72Items(s72F, "Suite72 Stale payment").map((i) => `${i.date}:${i.dueDate}`).join(",")})`
  );

  // 72.6 Bi-weekly: every 14 days; the payment on Jun 5 covers the Jun 3 due date
  const s72Bi = await s72Debt({ name: "Suite72 Biweekly", initialBalance: 1000, minimumPayment: 60, paymentFrequency: "bi-weekly", dueDate: `${FUTURE_YEAR}-06-17`, dueDay: 17 });
  await s72Pay(s72Bi, `${FUTURE_YEAR}-06-05`, 60);
  s72F = await s72Fc();
  assert(
    s72Items(s72F, "Suite72 Biweekly payment").map((i) => `${i.date}:${i.amount}`).join(",") ===
      `${FUTURE_YEAR}-06-17:-60,${FUTURE_YEAR}-07-01:-60,${FUTURE_YEAR}-07-15:-60,${FUTURE_YEAR}-07-29:-60`,
    `Bi-weekly debt pays every 14 days (got ${s72Items(s72F, "Suite72 Biweekly payment").map((i) => i.date).join(",")})`
  );

  // 72.7 Not projected: auto-pay debts keep their own line, and a debt with no minimum payment pays nothing
  const s72Auto = await s72Debt({ name: "Suite72 Auto", initialBalance: 500, minimumPayment: 40, autoPay: true, dueDate: `${FUTURE_YEAR}-06-25`, dueDay: 25 });
  const s72NoMin = await s72Debt({ name: "Suite72 NoMin", initialBalance: 500, minimumPayment: null, dueDate: `${FUTURE_YEAR}-06-25`, dueDay: 25 });
  s72F = await s72Fc();
  assert(
    s72Items(s72F, "Auto-Pay for Suite72 Auto").length === 2 && s72Items(s72F, "Suite72 Auto payment").length === 0 &&
      s72F.days.every((d) => d.items.every((i) => !/Suite72 NoMin/.test(i.title))),
    "Auto-pay stays 'Auto-Pay for …'; no minimum payment, no projected payment"
  );

  // 72.8 Safe to Spend and the lowest point drop by the payment. A yearly debt whose due date passed
  //      before the sweep ran pays today, and its next payment is a year away
  const s72Yearly = await s72Debt({ name: "Suite72 Yearly", initialBalance: 900, minimumPayment: 200, paymentFrequency: "yearly", dueDate: `${FUTURE_YEAR}-06-01`, dueDay: 1 });
  const s72Cushion = [{ date: s72Today, amount: 100000, title: "Suite72 cushion" }];
  const s72With = await s72Forecast(60, null, s72Cushion, { todayStr: s72Today });
  await s72Yearly.update({ isActive: false });
  const s72Without = await s72Forecast(60, null, s72Cushion, { todayStr: s72Today });
  await s72Yearly.update({ isActive: true });
  assert(
    Math.round((s72Without.safeToSpend - s72With.safeToSpend) * 100) / 100 === 200 &&
      Math.round((s72Without.lowestPoint.balance - s72With.lowestPoint.balance) * 100) / 100 === 200,
    `Safe to Spend and the lowest point are $200 lower with the yearly payment (got ${s72Without.safeToSpend} vs ${s72With.safeToSpend})`
  );
  const s72YearlyItem = s72Items(s72With, "Suite72 Yearly payment");
  assert(
    s72YearlyItem.length === 1 && s72YearlyItem[0].date === s72Today && s72YearlyItem[0].overdue === true && s72YearlyItem[0].debtId === s72Yearly.id,
    `An overdue payment lands today, flagged overdue, with its debt id (got ${JSON.stringify(s72YearlyItem)})`
  );
  for (const d of s72Made) await d.update({ isActive: false });

  // 72.9 Live: the widget's Safe to Spend matches GET /forecast with a manual debt in it, and the
  //      Dashboard lists the next payment in Upcoming Bills until it is paid
  const s72Send = (method, path, body) => request({ hostname: "localhost", port: 8000, path, method, headers: authHeaders }, body);
  const s72RealToday = getTorontoToday();
  const s72Tomorrow = getTorontoOffsetDate(1);
  const s72Live = await s72Debt({ name: "Suite72 Live", initialBalance: 400, targetAmount: 400, minimumPayment: 75, dueDate: s72Tomorrow, dueDay: parseInt(s72Tomorrow.slice(8), 10) });
  const s72Overdue = await s72Debt({ name: "Suite72 Overdue", initialBalance: 300, targetAmount: 300, minimumPayment: 30, dueDate: getTorontoOffsetDate(-1), dueDay: parseInt(getTorontoOffsetDate(-1).slice(8), 10) });
  const s72LiveFc = (await s72Send("GET", "/api/forecast?days=60")).body;
  const s72LiveItems = s72Items(s72LiveFc, "Suite72 Live payment");
  assert(
    s72LiveItems.length >= 1 && s72LiveItems[0].date === s72Tomorrow && s72LiveItems[0].amount === -75,
    `GET /forecast has the manual payment on its due date (got ${JSON.stringify(s72LiveItems[0])})`
  );
  const s72WidgetKey = (await s72Send("GET", "/api/export/widget-config")).body?.widgetKey;
  const s72Widget = (await request({ hostname: "localhost", port: 8000, path: `/api/export/widget.json?key=${s72WidgetKey}`, method: "GET", headers: {} })).body || {};
  const s72LiveFc2 = (await s72Send("GET", "/api/forecast?days=60")).body;
  assert(
    s72Widget.safe_to_spend_raw === s72LiveFc2.safeToSpend && s72LiveFc.safeToSpend === s72LiveFc2.safeToSpend,
    `Widget safe_to_spend matches GET /forecast with a manual debt (widget ${s72Widget.safe_to_spend_raw}, forecast ${s72LiveFc2.safeToSpend})`
  );
  const [s72Y, s72M] = s72RealToday.split("-").map(Number);
  const s72Dash = (await s72Send("GET", `/api/dashboard?year=${s72Y}&month=${s72M}`)).body || {};
  const s72DashLive = (s72Dash.upcomingDebtPayments || []).find((p) => p.debtId === s72Live.id);
  const s72DashOverdue = (s72Dash.upcomingDebtPayments || []).find((p) => p.debtId === s72Overdue.id);
  // Tomorrow is always inside the window (it ends on the next payday), on the last day of a month too
  assert(
    s72DashLive && s72DashLive.title === "Suite72 Live payment" && s72DashLive.amount === 75 && s72DashLive.date === s72Tomorrow &&
      s72DashLive.overdue === false && s72DashLive.minimumPayment === 75 && s72DashLive.balance === 400,
    `Dashboard Upcoming Bills lists the next manual payment (got ${JSON.stringify(s72DashLive)})`
  );
  assert(
    s72DashOverdue && s72DashOverdue.overdue === true && s72DashOverdue.date === s72RealToday && s72DashOverdue.dueDate === getTorontoOffsetDate(-1),
    `An overdue manual payment is listed for today with the overdue flag (got ${JSON.stringify(s72DashOverdue)})`
  );
  // Pay it from the Dashboard (POST /debts/:id/pay, today): the row leaves Upcoming Bills; the due date isn't touched
  const s72Paid = await s72Send("POST", `/api/debts/${s72Overdue.id}/pay`, { amount: 30 });
  const s72DashAfter = (await s72Send("GET", `/api/dashboard?year=${s72Y}&month=${s72M}`)).body || {};
  const s72FcAfter = (await s72Send("GET", "/api/forecast?days=60")).body;
  assert(
    // Only today's overdue row must go: on the 1st the next due date (the 30th/31st) is in this month's list too
    s72Paid.status === 200 && !(s72DashAfter.upcomingDebtPayments || []).some((p) => p.debtId === s72Overdue.id && (p.overdue || p.date === s72RealToday)) &&
      !s72Items(s72FcAfter, "Suite72 Overdue payment").some((i) => i.date === s72RealToday),
    "After paying, the overdue payment leaves Upcoming Bills and the forecast"
  );
  assert((await Account.findByPk(s72Overdue.id)).dueDate === getTorontoOffsetDate(-1), "Paying doesn't move the due date (the sweep does)");
  // A recurring transfer to the debt in the cycle covers it: neither the forecast nor Upcoming Bills offers it
  const s72Gym = await s72Debt({ name: "Suite72 Gym", initialBalance: 500, targetAmount: 500, minimumPayment: 50, dueDate: getTorontoOffsetDate(12), dueDay: parseInt(getTorontoOffsetDate(12).slice(8), 10) });
  s72Rows.push(await Transaction.create({
    title: "Payment for Suite72 Gym", amount: 50, date: getTorontoOffsetDate(-20), type: "TRANSFER", category: "Debt",
    fromAccountId: s72Checking.id, toAccountId: s72Gym.id, isCleared: true, balanceApplied: true,
    recurrence: "monthly", recurringGroupId: crypto.randomUUID(),
  }));
  const s72GymFc = (await s72Send("GET", "/api/forecast?days=60")).body;
  const s72GymRecurring = s72Items(s72GymFc, "Payment for Suite72 Gym");
  const s72GymManual = s72Items(s72GymFc, "Suite72 Gym payment");
  const s72NextYM = (() => { const d = new Date(Date.UTC(s72Y, s72M, 1)); return [d.getUTCFullYear(), d.getUTCMonth() + 1]; })();
  const s72DashNext = (await s72Send("GET", `/api/dashboard?year=${s72NextYM[0]}&month=${s72NextYM[1]}`)).body || {};
  const s72DashNow = (await s72Send("GET", `/api/dashboard?year=${s72Y}&month=${s72M}`)).body || {};
  assert(
    s72GymRecurring.length >= 1 && s72GymRecurring[0].date <= getTorontoOffsetDate(12) && !s72GymManual.some((i) => i.date <= getTorontoOffsetDate(12)),
    `The recurring payment covers the due date in the forecast (recurring ${s72GymRecurring.map((i) => i.date).join(",")}, manual ${s72GymManual.map((i) => i.date).join(",")})`
  );
  const s72GymRows = [...(s72DashNow.upcomingDebtPayments || []), ...(s72DashNext.upcomingDebtPayments || [])].filter((p) => p.debtId === s72Gym.id);
  assert(
    s72GymRows.every((p) => s72GymManual.some((i) => i.date === p.date)) && !s72GymRows.some((p) => p.dueDate === getTorontoOffsetDate(12)),
    `Upcoming Bills doesn't offer Pay for a due date a recurring transfer covers (got ${JSON.stringify(s72GymRows)})`
  );

  // A future month lists each debt's first payment in that month, the one the forecast counts
  const s72LiveNext = (s72DashNext.upcomingDebtPayments || []).find((p) => p.debtId === s72Live.id);
  const s72LiveFcNext = s72Items(s72GymFc, "Suite72 Live payment").find((i) => i.date.slice(0, 7) === `${s72NextYM[0]}-${String(s72NextYM[1]).padStart(2, "0")}`);
  assert(
    s72LiveFcNext && s72LiveNext && s72LiveNext.date === s72LiveFcNext.date && s72LiveNext.amount === 75,
    `Next month's Dashboard lists the payment due then, even though an earlier one is due first (got ${JSON.stringify(s72LiveNext)}, forecast ${s72LiveFcNext?.date})`
  );

  // A due date stored several periods back: the Debts page flags the same missed due date the Dashboard shows overdue
  const s72OldDue = getTorontoOffsetDate(-75);
  const s72Old = await s72Debt({ name: "Suite72 Old Due", initialBalance: 800, targetAmount: 800, minimumPayment: 40, dueDate: s72OldDue, dueDay: parseInt(s72OldDue.slice(8), 10) });
  await sequelize.query("UPDATE Accounts SET createdAt = :c WHERE id = :id", { replacements: { c: `${getTorontoOffsetDate(-200)} 12:00:00.000 +00:00`, id: s72Old.id } });
  const s72OldRow = ((await s72Send("GET", `/api/dashboard?year=${s72Y}&month=${s72M}`)).body?.upcomingDebtPayments || []).find((p) => p.debtId === s72Old.id);
  const s72OldFlag = ((await s72Send("GET", "/api/debts")).body || []).find((d) => d.id === s72Old.id)?.missed_payment_due_date;
  assert(
    s72OldRow && s72OldRow.dueDate > getTorontoOffsetDate(-45) &&
      (s72OldRow.dueDate === s72RealToday
        ? s72OldRow.overdue === false && s72OldFlag < s72RealToday
        : s72OldRow.overdue === true && s72OldRow.dueDate === s72OldFlag),
    `One overdue payment, and the Debts page flags the same due date (Dashboard ${s72OldRow?.dueDate}, Debts page ${s72OldFlag})`
  );

  const s72PastDash = (await s72Send("GET", `/api/dashboard?year=${s72Y - 1}&month=${s72M}`)).body || {};
  assert(Array.isArray(s72PastDash.upcomingDebtPayments) && s72PastDash.upcomingDebtPayments.length === 0, "A past month lists no manual debt payments");

  await Transaction.destroy({ where: { toAccountId: { [Op.in]: s72Made.map((d) => d.id) } }, force: true });
  for (const d of s72Made) await d.destroy({ force: true });
  if (s72StartBefore) await Setting.upsert({ key: s72StartKey, value: s72StartBefore.value });
  else await Setting.destroy({ where: { key: s72StartKey } });
  if (s72EnabledBefore) await Setting.upsert({ key: s72EnabledKey, value: s72EnabledBefore.value });
  else await Setting.destroy({ where: { key: s72EnabledKey } });

  // --- Suite 73: POST /expenses takes payment_date as the date and only known categories ---
  console.log("\n--- Suite 73: New expenses: payment_date is the date, unknown categories get a 400 ---");
  const s73Send = (method, path, body) => request({ hostname: "localhost", port: 8000, path, method, headers: authHeaders }, body);
  const s73Ids = [];
  const s73Post = async (body) => {
    const res = await s73Send("POST", "/api/expenses", body);
    if (res.body?.id) s73Ids.push(res.body.id);
    return res;
  };
  const s73Date = getTorontoOffsetDate(-3);
  const s73Paid = await s73Post({ name: "Suite73 payment_date only", amount: 12.5, payment_date: s73Date, category: "Shopping", is_paid: false });
  const s73PaidRow = s73Paid.body?.id ? await Transaction.findByPk(s73Paid.body.id) : null;
  assert(
    s73Paid.status === 201 && s73PaidRow?.date === s73Date,
    `An expense sent with only payment_date is saved on that day, not today (status ${s73Paid.status}, date ${s73PaidRow?.date})`
  );
  const s73Both = await s73Post({ name: "Suite73 both dates", amount: 3, due_date: getTorontoOffsetDate(-1), payment_date: s73Date, category: "Other", is_paid: false });
  const s73BothRow = s73Both.body?.id ? await Transaction.findByPk(s73Both.body.id) : null;
  assert(s73BothRow?.date === getTorontoOffsetDate(-1), `due_date wins when both dates are sent (got ${s73BothRow?.date})`);
  const s73None = await s73Post({ name: "Suite73 no date", amount: 3, category: "Other", is_paid: false });
  const s73NoneRow = s73None.body?.id ? await Transaction.findByPk(s73None.body.id) : null;
  assert(s73NoneRow?.date === getTorontoToday(), `With no date the expense is today in Toronto (got ${s73NoneRow?.date})`);

  for (const bad of ["Groceries", "Not a category", "Savings", 42]) {
    const res = await s73Post({ name: "Suite73 bad category", amount: 5, category: bad, is_paid: false });
    assert(
      res.status === 400 && (res.body?.details || []).some((d) => d.field === "category"),
      `Category ${JSON.stringify(bad)} is refused with a 400 on the category field (status ${res.status})`
    );
  }
  // Payment, interest and adjustment rows are posted with their card or debt
  const s73Card = await Account.create({ name: "Suite73 Card", type: "CREDIT_CARD", initialBalance: 0, creditLimit: 1000, isActive: true });
  const s73Debt = await Account.create({ name: "Suite73 Loan", type: "DEBT", initialBalance: 500, targetAmount: 500, isActive: true });
  const s73With = {
    Interest: { creditCardId: s73Card.id },
    Adjustment: { creditCardId: s73Card.id },
    "Credit Card Payment": { targetAccountId: s73Card.id },
    "Debt Payment": { targetAccountId: s73Debt.id },
  };
  const s73Allowed = [
    "Essentials", "Food & Drink", "Shopping", "Subscription", "Transportation", "Entertainment", "Debt", "Other",
    "Income", "Interest", "Adjustment", "Savings Transfer", "Refund", "Credit Card Payment", "Debt Payment",
  ];
  const s73Results = [];
  for (const category of s73Allowed) {
    const res = await s73Post({ name: `Suite73 ${category}`, amount: 1, category, due_date: getTorontoOffsetDate(30), ...(s73With[category] || {}) });
    s73Results.push(`${category}:${res.status}`);
  }
  assert(s73Results.every((r) => r.endsWith(":201")), `Every expense and system category is accepted (${s73Results.join(", ")})`);
  // Without their card or debt they'd be a plain Checking expense counted as spending: refused
  const s73Plain = [];
  for (const category of Object.keys(s73With)) {
    const res = await s73Post({ name: "Suite73 plain", amount: 4, category: category.toLowerCase(), due_date: getTorontoOffsetDate(30) });
    s73Plain.push(`${category}:${res.status}:${(res.body?.details || []).some((d) => d.field === "category")}`);
  }
  assert(
    s73Plain.every((r) => r.endsWith(":400:true")),
    `Card/debt payments, Interest and Adjustment with no card or debt get a 400 on category (${s73Plain.join(", ")})`
  );
  // Interest and Adjustment are charged to a card; sent with a debt or card as the target they'd be
  // a payment that lowers it instead
  const s73DebtBefore = parseFloat((await Account.findByPk(s73Debt.id)).initialBalance);
  const s73Targeted = [];
  for (const [category, extra] of [
    ["Interest", { targetAccountId: s73Debt.id }],
    ["Adjustment", { toAccountId: s73Debt.id }],
    ["Interest", { targetAccountId: s73Card.id }],
    ["Interest", { creditCardId: s73Card.id, targetAccountId: s73Debt.id }],
  ]) {
    const res = await s73Post({ name: "Suite73 targeted", amount: 10, category, is_paid: true, ...extra });
    s73Targeted.push(`${category}:${res.status}:${/creditCardId/.test(res.body?.details?.[0]?.message || "")}`);
  }
  const s73DebtAfter = parseFloat((await Account.findByPk(s73Debt.id)).initialBalance);
  assert(
    s73Targeted.every((r) => r.endsWith(":400:true")) && s73DebtAfter === s73DebtBefore,
    `Interest/Adjustment with a target account get a 400 that asks for creditCardId, and the debt is unchanged (${s73Targeted.join(", ")}; debt ${s73DebtBefore} -> ${s73DebtAfter})`
  );
  const s73CardBefore = parseFloat((await Account.findByPk(s73Card.id)).initialBalance);
  const s73CardInterest = await s73Post({ name: "Suite73 card interest", amount: 10, category: "Interest", creditCardId: s73Card.id, is_paid: true });
  const s73CardAfter = parseFloat((await Account.findByPk(s73Card.id)).initialBalance);
  assert(
    s73CardInterest.status === 201 && Math.round((s73CardAfter - s73CardBefore) * 100) === 1000,
    `Interest charged to a card raises what the card owes by $10 (${s73CardBefore} -> ${s73CardAfter})`
  );
  const s73Case = await s73Post({ name: "Suite73 lower case", amount: 1, category: "  food &  drink ", due_date: getTorontoOffsetDate(30) });
  const s73CaseRow = s73Case.body?.id ? await Transaction.findByPk(s73Case.body.id) : null;
  assert(s73Case.status === 201 && s73CaseRow?.category === "Food & Drink", `Case and spacing are forgiven and saved as "Food & Drink" (got ${s73CaseRow?.category})`);
  const s73Blank = await s73Post({ name: "Suite73 blank category", amount: 1, category: "", due_date: getTorontoOffsetDate(30) });
  const s73BlankRow = s73Blank.body?.id ? await Transaction.findByPk(s73Blank.body.id) : null;
  assert(s73Blank.status === 201 && s73BlankRow?.category === "Other", `A blank category with no matching rule is Other (got ${s73Blank.status} ${s73BlankRow?.category})`);
  const { Rule: s73RuleModel } = require("../models");
  const s73Rule = await s73RuleModel.create({ match: "suite73probe", category: "Entertainment", priority: 0 });
  const s73Ruled = await s73Post({ name: "Suite73Probe tickets", amount: 1, category: "", due_date: getTorontoOffsetDate(30) });
  const s73RuledRow = s73Ruled.body?.id ? await Transaction.findByPk(s73Ruled.body.id) : null;
  const s73Missing = await s73Post({ name: "Suite73Probe again", amount: 1, due_date: getTorontoOffsetDate(30) });
  const s73MissingRow = s73Missing.body?.id ? await Transaction.findByPk(s73Missing.body.id) : null;
  assert(
    s73RuledRow?.category === "Entertainment" && s73MissingRow?.category === "Entertainment",
    `A blank or missing category still lets a rule pick it (got ${s73RuledRow?.category}, ${s73MissingRow?.category})`
  );
  await s73Rule.destroy();
  await Transaction.destroy({ where: { id: { [Op.in]: s73Ids } }, force: true });
  await s73Card.destroy({ force: true });
  await s73Debt.destroy({ force: true });

  // --- Suite 74: security headers on every API response ---
  console.log("\n--- Suite 74: API responses say nosniff and don't name Express ---");
  const s74Health = await request({ hostname: "localhost", port: 8000, path: "/api/health", method: "GET" });
  assert(
    s74Health.status === 200 && s74Health.headers["x-content-type-options"] === "nosniff" && s74Health.headers["x-powered-by"] === undefined,
    `/api/health has X-Content-Type-Options: nosniff and no X-Powered-By (got ${s74Health.headers["x-content-type-options"]}, ${s74Health.headers["x-powered-by"]})`
  );
  const s74Missing = await request({ hostname: "localhost", port: 8000, path: "/api/no-such-route", method: "GET", headers: authHeaders });
  const s74NoLogin = await request({ hostname: "localhost", port: 8000, path: "/api/expenses", method: "GET" });
  assert(
    [s74Missing, s74NoLogin].every((r) => r.headers["x-content-type-options"] === "nosniff" && r.headers["x-powered-by"] === undefined),
    `404 and 401 responses carry the same headers (got ${s74Missing.status}/${s74Missing.headers["x-content-type-options"]}, ${s74NoLogin.status}/${s74NoLogin.headers["x-content-type-options"]})`
  );

  // --- Suite 75: Quick Add's payee list (your spelling and usual category per payee) ---
  console.log("\n--- Suite 75: GET /expenses/payees: one entry per payee, most-used spelling and category, no transfers ---");
  const s75Made = [];
  const s75Row = (title, category, daysAgo, type = "EXPENSE") =>
    Transaction.create({ title, amount: 5, date: getTorontoOffsetDate(-daysAgo), type, category, isCleared: true, balanceApplied: true });
  s75Made.push(await s75Row("suite75 bean co", "Other", 1)); // newest, typed in lowercase once
  s75Made.push(await s75Row("Suite75 Bean Co #4521", "Food & Drink", 5));
  s75Made.push(await s75Row("Suite75 Bean Co", "Food & Drink", 9));
  s75Made.push(await s75Row("Suite75 Payroll Oct", "Income", 3, "INCOME"));
  s75Made.push(await s75Row("Suite75 Old Shop", "Shopping", 400)); // older than 12 months
  s75Made.push(await s75Row("Suite75 Bean Co", "Food & Drink", -20)); // upcoming (a series' next row): not a use yet
  const s75Trashed = await s75Row("Suite75 Trashed Cafe", "Food & Drink", 4);
  await s75Trashed.destroy(); // soft delete: in the Trash
  s75Made.push(s75Trashed);
  s75Made.push(await Transaction.create({ title: "Suite75 Card Payment", amount: 50, date: getTorontoOffsetDate(-2), type: "TRANSFER", category: "Credit Card Payment", isCleared: true }));
  const s75Res = await request({ hostname: "localhost", port: 8000, path: "/api/expenses/payees", method: "GET", headers: authHeaders });
  const s75List = Array.isArray(s75Res.body) ? s75Res.body : [];
  const s75Bean = s75List.find((p) => p.key === "suite75 bean co");
  const s75Pay = s75List.find((p) => p.key === "suite75 payroll");
  assert(
    s75Res.status === 200 && s75Bean?.name === "Suite75 Bean Co" && s75Bean.category === "Food & Drink" && s75Bean.count === 3 && s75Bean.type === "expense",
    `A payee keeps its most-used spelling and category (got ${JSON.stringify(s75Bean)})`
  );
  assert(
    s75Pay?.type === "income" && s75Pay.name === "Suite75 Payroll" &&
      !s75List.some((p) => /suite75 (old shop|card payment|trashed cafe)/.test(p.key)),
    `Income is listed as income; transfers, rows in the Trash and rows over 12 months old are left out (got ${JSON.stringify(s75List.filter((p) => /suite75/.test(p.key)))})`
  );
  const s75NoLogin = await request({ hostname: "localhost", port: 8000, path: "/api/expenses/payees", method: "GET" });
  assert(s75NoLogin.status === 401, `The payee list needs a login (got ${s75NoLogin.status})`);
  await Transaction.destroy({ where: { id: { [Op.in]: s75Made.map((t) => t.id) } }, force: true, paranoid: false });

  // --- Suite 78: cash advances (card -> Checking) ---
  console.log("\n--- Suite 78: a cash advance raises Checking and the card, is not income or spending, and respects each sync date ---");
  const { getPrimaryCheckingAccount: s78GetChecking, getCalculatedCheckingBalance: s78Calc } = require("../services/checkingService");
  const { getCardStatement: s78Statement } = require("../services/statementService");
  const { reconcileAccount: s78Reconcile } = require("../services/reconcileService");
  const s78Today = getTorontoToday();
  const s78Day = (n) => getTorontoOffsetDate(n);
  const s78Checking = await s78GetChecking();
  const s78Card = await Account.create({ name: "Suite78 Card", type: "CREDIT_CARD", initialBalance: 100, creditLimit: 5000 });
  const s78CheckingKey = `balance_anchor:${s78Checking.id}`;
  const s78CardKey = `balance_anchor:${s78Card.id}`;
  const s78SavedAnchor = (await Setting.findByPk(s78CheckingKey))?.value ?? null;
  const s78SavedCreated = s78Checking.createdAt;
  const s78SetCreated = (id, when) =>
    sequelize.query("UPDATE Accounts SET createdAt = :when WHERE id = :id", { replacements: { id, when } });
  // Both accounts as if made long ago and last synced 10 days ago
  const s78Old = "2020-01-01 12:00:00.000 +00:00";
  await s78SetCreated(s78Card.id, s78Old);
  await s78SetCreated(s78Checking.id, s78Old);
  await Setting.upsert({ key: s78CheckingKey, value: s78Day(-10) });
  await Setting.upsert({ key: s78CardKey, value: s78Day(-10) });
  // Earlier suites' sync rows on Checking would count as a later sync
  const s78Syncs = await Transaction.findAll({
    where: { title: { [Op.like]: "Statement sync – %" }, [Op.or]: [{ fromAccountId: s78Checking.id }, { toAccountId: s78Checking.id }] },
  });
  for (const t of s78Syncs) await t.update({ title: `s78 ${t.title}` });

  const s78Call = (method, path, body, headers = authHeaders) =>
    request({ hostname: "localhost", port: 8000, path: `/api${path}`, method, headers: { ...headers, "Content-Type": "application/json" } }, body);
  const s78Advance = (body, id = s78Card.id) => s78Call("POST", `/credit-cards/${id}/cash-advance`, body);
  const s78Bal = async () => ({
    checking: await s78Calc(await Account.findByPk(s78Checking.id), s78Today),
    card: Math.round(parseFloat((await Account.findByPk(s78Card.id)).initialBalance) * 100) / 100,
  });
  const s78Moved = (a, b) => [Math.round((b.checking - a.checking) * 100) / 100, Math.round((b.card - a.card) * 100) / 100].join("/");
  const s78Month = async () => (await s78Call("GET", "/dashboard")).body;
  const s78Start = await s78Bal();
  const s78DashBefore = await s78Month();

  const s78Ref = require("crypto").randomUUID();
  const s78A = await s78Advance({ amount: 300, clientRef: s78Ref });
  const s78AfterA = await s78Bal();
  assert(
    s78A.status === 201 && s78A.body.type === "TRANSFER" && s78A.body.category === "Cash Advance" && s78A.body.title === "Cash advance from Suite78 Card" &&
      s78A.body.date === s78Today && s78Moved(s78Start, s78AfterA) === "300/300",
    `$300 today raises Checking and the card by 300 (got ${s78A.status}, ${s78Moved(s78Start, s78AfterA)})`
  );
  const s78Again = await s78Advance({ amount: 300, clientRef: s78Ref });
  assert(
    s78Again.status === 200 && s78Again.body.id === s78A.body.id && s78Again.body.isDuplicate === true && s78Moved(s78Start, await s78Bal()) === "300/300",
    `A retry with the same clientRef adds nothing (got ${s78Again.status})`
  );
  const s78DashAfter = await s78Month();
  const s78Totals = (d) => JSON.stringify(d.monthlySummary);
  assert(
    typeof s78DashAfter.monthlySummary?.totalIncome === "number" && s78Totals(s78DashBefore) === s78Totals(s78DashAfter),
    `The month's income and spending don't change (got ${s78Totals(s78DashAfter)})`
  );

  // Dates: after both syncs, between them, and before both
  const s78B = await s78Advance({ amount: 50, date: s78Day(-5) });
  const s78AfterB = await s78Bal();
  assert(
    s78B.status === 201 && s78Moved(s78AfterA, s78AfterB) === "50/50" && !s78B.body.alreadyIncluded.checking && !s78B.body.alreadyIncluded.card,
    `A past advance after both syncs raises both (got ${s78Moved(s78AfterA, s78AfterB)})`
  );
  await Setting.upsert({ key: s78CardKey, value: s78Day(-3) });
  const s78C = await s78Advance({ amount: 40, date: s78Day(-5) });
  const s78AfterC = await s78Bal();
  assert(
    s78Moved(s78AfterB, s78AfterC) === "40/0" && s78C.body.alreadyIncluded.card === true && s78C.body.alreadyIncluded.checking === false,
    `A card synced after it already includes it: only Checking goes up (got ${s78Moved(s78AfterB, s78AfterC)})`
  );
  const s78D = await s78Advance({ amount: 30, date: s78Day(-20) });
  const s78AfterD = await s78Bal();
  assert(
    s78Moved(s78AfterC, s78AfterD) === "0/0" && s78D.body.alreadyIncluded.card && s78D.body.alreadyIncluded.checking,
    `One before both syncs is history: no balance changes (got ${s78Moved(s78AfterC, s78AfterD)})`
  );

  // Edit, delete, restore
  const s78Edit = await s78Call("PUT", `/expenses/${s78A.body.id}`, {
    name: "ATM advance", amount: 250, due_date: s78Today, category: "Cash Advance", creditCardId: s78Card.id, targetAccountId: null, recurrence: "none", is_paid: true,
  });
  const s78AfterEdit = await s78Bal();
  assert(
    s78Edit.status === 200 && s78Edit.body.title === "ATM advance" && s78Edit.body.fromAccountId === s78Card.id &&
      s78Edit.body.toAccountId === s78Checking.id && s78Edit.body.type === "TRANSFER" && s78Moved(s78AfterD, s78AfterEdit) === "-50/-50",
    `Editing 300 to 250 lowers both by 50 and keeps the accounts (got ${s78Edit.status}, ${s78Moved(s78AfterD, s78AfterEdit)})`
  );
  const s78Expense = await Transaction.create({ title: "Suite78 Shop", amount: 5, date: s78Today, type: "EXPENSE", category: "Other", isCleared: true, balanceApplied: true, fromAccountId: s78Checking.id });
  const s78WithExpense = await s78Bal();
  const s78BadEdits = [];
  for (const body of [{ category: "Shopping" }, { is_paid: false }, { recurrence: "monthly" }, { creditCardId: null }, { due_date: s78Day(3) }, { targetAccountId: s78Card.id }]) {
    s78BadEdits.push((await s78Call("PUT", `/expenses/${s78A.body.id}`, body)).status);
  }
  const s78Into = await s78Call("PUT", `/expenses/${s78Expense.id}`, { category: "cash advance" });
  assert(
    s78BadEdits.every((st) => st === 400) && s78Into.status === 400 && s78Moved(s78WithExpense, await s78Bal()) === "0/0",
    `Its category, card, paid state and schedule can't change, and no other row can become one (got ${s78BadEdits}, ${s78Into.status})`
  );
  const s78Del = await s78Call("DELETE", `/expenses/${s78A.body.id}`);
  const s78AfterDel = await s78Bal();
  const s78Rest = await s78Call("POST", "/expenses/restore", { ids: [s78A.body.id] });
  assert(
    s78Del.status === 204 && s78Moved(s78WithExpense, s78AfterDel) === "-250/-250" && s78Rest.status === 200 && s78Moved(s78WithExpense, await s78Bal()) === "0/0",
    `Deleting lowers both by 250 and restoring brings it back (got ${s78Moved(s78WithExpense, s78AfterDel)})`
  );

  // An advance a sync already covers: no edit, delete or restore moves a balance (D: before both syncs)
  const s78Put = (id, body) => s78Call("PUT", `/expenses/${id}`, body);
  const s78H0 = await s78Bal();
  await s78Put(s78D.body.id, { amount: 75 });
  const s78HEdit = s78Moved(s78H0, await s78Bal());
  await s78Call("DELETE", `/expenses/${s78D.body.id}`);
  const s78HDel = s78Moved(s78H0, await s78Bal());
  await s78Call("POST", "/expenses/restore", { ids: [s78D.body.id] });
  assert(
    s78HEdit === "0/0" && s78HDel === "0/0" && s78Moved(s78H0, await s78Bal()) === "0/0",
    `Editing, deleting and restoring an advance both syncs cover moves nothing (got ${s78HEdit}, ${s78HDel}, ${s78Moved(s78H0, await s78Bal())})`
  );
  await s78Put(s78C.body.id, { amount: 45 });
  const s78HalfEdit = s78Moved(s78H0, await s78Bal());
  await s78Put(s78C.body.id, { amount: 40 });
  assert(s78HalfEdit === "5/0", `One only the card's sync covers: an edit moves Checking alone (got ${s78HalfEdit})`);
  await s78Put(s78D.body.id, { due_date: s78Today });
  const s78Out = s78Moved(s78H0, await s78Bal());
  await s78Put(s78D.body.id, { due_date: s78Day(-20), amount: 30 });
  assert(
    s78Out === "75/75" && s78Moved(s78H0, await s78Bal()) === "0/0",
    `Moving its date past the syncs counts it, and moving it back takes it off (got ${s78Out}, ${s78Moved(s78H0, await s78Bal())})`
  );
  // Synced, then an advance the same day: it counts, and still does when it is edited
  await Setting.upsert({ key: s78CardKey, value: s78Today });
  await s78Put(s78A.body.id, { amount: 260 });
  const s78SameDay = s78Moved(s78H0, await s78Bal());
  await s78Put(s78A.body.id, { amount: 250 });
  await Setting.upsert({ key: s78CardKey, value: s78Day(-3) });
  assert(s78SameDay === "10/10", `An advance added the day of the sync still counts when edited (got ${s78SameDay})`);

  // A card -> Checking transfer from before cash advances never moved the card; a notes edit must not either
  const s78Older = await Transaction.create({
    title: "Suite78 Older Transfer", amount: 200, date: s78Today, type: "TRANSFER", category: "Transfer", isCleared: true,
    balanceApplied: false, fromAccountId: s78Card.id, toAccountId: s78Checking.id,
  });
  const s78O0 = await s78Bal();
  const s78Note = await s78Put(s78Older.id, { notes: "just a note" });
  const s78OEdit = s78Moved(s78O0, await s78Bal());
  assert(s78Note.status === 200 && s78OEdit === "0/0", `Editing an older transfer's notes moves nothing (got ${s78Note.status}, ${s78OEdit})`);
  await s78Older.destroy({ force: true });

  // A clientRef another transaction holds isn't a saved advance
  const s78OtherRef = require("crypto").randomUUID();
  await s78Expense.update({ clientRef: s78OtherRef });
  const s78Clash = await s78Advance({ amount: 500, clientRef: s78OtherRef });
  assert(
    s78Clash.status === 409 && !/clientRef/i.test(s78Clash.body.error) && s78Moved(s78H0, await s78Bal()) === "0/0",
    `A clientRef used by another transaction is refused, not reported as saved (got ${s78Clash.status} ${s78Clash.body?.error})`
  );

  // Card statement and Sync with statement count it as a new charge
  const s78Dom = Number(s78Day(-1).slice(8));
  const s78CardRow = await Account.findByPk(s78Card.id);
  await s78CardRow.update({ statementDay: s78Dom });
  const s78St = await s78Statement(s78CardRow, s78Today);
  assert(s78St.newCharges === 250, `Today's advance is a new charge after yesterday's statement (got ${s78St.newCharges})`);
  const s78Before = (await s78Bal()).card;
  const s78Tx = await sequelize.transaction();
  await s78Reconcile(await Account.findByPk(s78Card.id, { transaction: s78Tx }), { actualBalance: s78Before - 250 + 10, date: s78Day(-1), reason: "adjustment" }, s78Tx);
  await s78Tx.commit();
  assert(
    (await s78Bal()).card === Math.round((s78Before + 10) * 100) / 100,
    `Syncing yesterday's statement leaves today's advance on top (got ${(await s78Bal()).card}, want ${s78Before + 10})`
  );

  // Importing the Checking statement afterwards links to it
  const { buildPreview: s78Preview } = require("../services/importService");
  const s78P = await s78Preview(s78Checking, [{ line: 1, date: s78Today, description: "INTERNET TRANSFER 78", amount: 250, direction: "in", occurrence: 1 }]);
  assert(
    s78P.rows[0].status === "match" && s78P.rows[0].match.id === s78A.body.id && s78P.rows[0].balanceEffect === 0,
    `The bank's deposit matches the recorded advance instead of becoming income (got ${s78P.rows[0].status})`
  );

  // Refused requests
  const s78Bad = [
    await s78Advance({ amount: 0 }),
    await s78Advance({ amount: -5 }),
    await s78Advance({ amount: 0.001 }),
    await s78Advance({ amount: 10, date: s78Day(1) }),
    await s78Advance({ amount: 10, date: "2026-02-31" }),
    await s78Call("POST", "/expenses", { name: "x", amount: 5, category: "Cash Advance", creditCardId: s78Card.id }),
  ].map((r) => r.status);
  const s78NotCard = await s78Advance({ amount: 10 }, s78Checking.id);
  await Account.update({ isActive: false }, { where: { id: s78Card.id } });
  const s78Archived = await s78Advance({ amount: 10 });
  const s78NoLogin = await s78Call("POST", `/credit-cards/${s78Card.id}/cash-advance`, { amount: 10 }, {});
  assert(
    s78Bad.every((st) => st === 400) && s78NotCard.status === 404 && s78Archived.status === 409 && s78NoLogin.status === 401,
    `Bad amounts, future or impossible dates and POST /expenses are 400, not a card 404, archived 409, no login 401 (got ${s78Bad}, ${s78NotCard.status}, ${s78Archived.status}, ${s78NoLogin.status})`
  );

  // Put Checking back as it was
  await Transaction.destroy({ where: { [Op.or]: [{ fromAccountId: s78Card.id }, { toAccountId: s78Card.id }, { id: s78Expense.id }] }, force: true });
  await Account.update({ initialBalance: s78Checking.initialBalance }, { where: { id: s78Checking.id } });
  for (const t of s78Syncs) await t.update({ title: t.title.replace(/^s78 /, "") });
  if (s78SavedAnchor === null) await Setting.destroy({ where: { key: s78CheckingKey } });
  else await Setting.upsert({ key: s78CheckingKey, value: s78SavedAnchor });
  await s78SetCreated(s78Checking.id, s78SavedCreated);
  await Setting.destroy({ where: { key: s78CardKey } });
  await s78Card.destroy({ force: true });

  // --- Suite 79: the Google Sheets feed counts this month only, matches the forecast, and its script works ---
  console.log("\n--- Suite 79: Google Sheets feed: month totals, forecast month end, sync row accounts, formula and Apps Script ---");
  const s79Config = (await s36("/api/export/gemini-config", authHeaders)).body;
  const s79Today = getTorontoToday();
  const [s79Y, s79M] = s79Today.split("-").map(Number);
  const s79MonthEnd = `${s79Today.slice(0, 7)}-${String(new Date(Date.UTC(s79Y, s79M, 0)).getUTCDate()).padStart(2, "0")}`;
  const s79Load = async () => {
    const [feed, fc] = await Promise.all([
      s36(`/api/export/financial-feed.csv?key=${s79Config.feedKey}`),
      s36("/api/forecast?days=60", authHeaders),
    ]);
    const rows = s36ParseCsv(feed.raw || "");
    const overview = (metric) => parseFloat(((rows.find((r) => r[0] === "OVERVIEW" && r[2] === metric) || [])[3] || "").replace("$", ""));
    return { raw: feed.raw, rows, overview, fc: fc.body };
  };
  const s79Card = await Account.create({ name: "Suite79 Visa", type: "CREDIT_CARD", initialBalance: 100, creditLimit: 1000 });
  const s79Before = await s79Load();
  await Transaction.bulkCreate([
    { title: "Suite79 Month bill", amount: 21, date: s79MonthEnd, type: "EXPENSE", category: "Other", isCleared: false },
    { title: "Suite79 Month card bill", amount: 13, date: s79MonthEnd, type: "EXPENSE", category: "Other", isCleared: false, fromAccountId: s79Card.id },
    { title: "Suite79 Next year bill", amount: 777, date: getTorontoOffsetDate(330), type: "EXPENSE", category: "Other", isCleared: false },
    { title: "Suite79 Cafe", amount: 5, date: s79Today, type: "EXPENSE", category: "Other", isCleared: true },
    // Variable weekly pay, the newest 6 days ago: the forecast estimates a paycheque for tomorrow
    ...[900, 1500, 1100, 1300, 1600, 1000, 1400, 1200].map((amount, i) => ({
      title: "Suite79 Shift Pay", amount, date: getTorontoOffsetDate(-6 - 7 * i), type: "INCOME", category: "Income", isCleared: true,
    })),
    // What "Sync with statement" saves when a card owes more, then less, than the app shows
    { title: "Statement sync – Suite79 up", amount: 24.41, date: s79Today, type: "TRANSFER", category: "Adjustment", isCleared: true, fromAccountId: s79Card.id },
    { title: "Statement sync – Suite79 down", amount: 0.06, date: s79Today, type: "TRANSFER", category: "Adjustment", isCleared: true, toAccountId: s79Card.id },
  ]);
  const s79After = await s79Load();
  const s79Delta = (metric) => Math.round((s79After.overview(metric) - s79Before.overview(metric)) * 100) / 100;
  assert(
    s79Delta("Upcoming Unpaid Bills Total") === 34 && s79Delta("Upcoming Bills (From Checking)") === 21 && s79Delta("Upcoming Bills (On Credit Cards)") === 13,
    `Bill totals count this month only (got +${s79Delta("Upcoming Unpaid Bills Total")}, +${s79Delta("Upcoming Bills (From Checking)")}, +${s79Delta("Upcoming Bills (On Credit Cards)")})`
  );
  const s79IncomeDays = s79After.fc.days.filter((d) => d.date <= s79MonthEnd && d.items.some((it) => it.amount > 0));
  const s79Income = Math.round(s79IncomeDays.reduce((sum, d) => sum + d.items.reduce((x, it) => x + Math.max(it.amount, 0), 0), 0) * 100) / 100;
  const s79EndBalance = s79After.fc.days.find((d) => d.date === s79MonthEnd).balance;
  assert(
    s79After.overview("Projected Upcoming Income") === s79Income && s79After.overview("Projected End-of-Month Float") === s79EndBalance,
    `Projected income and month-end float are the forecast's (got ${s79After.overview("Projected Upcoming Income")} / ${s79Income}, ${s79After.overview("Projected End-of-Month Float")} / ${s79EndBalance})`
  );
  const s79Account = (title) => (s79After.rows.find((r) => r[0] === "RECENT_TRANSACTIONS" && r[4] === title) || [])[6];
  assert(
    s79Account("Statement sync – Suite79 up") === "Suite79 Visa" && s79Account("Statement sync – Suite79 down") === "Suite79 Visa",
    `A statement sync names only the synced account (got ${s79Account("Statement sync – Suite79 up")}, ${s79Account("Statement sync – Suite79 down")})`
  );
  assert(
    s79Config.sheetFormula === `=IMPORTDATA("${s79Config.feedUrl}")`,
    "The IMPORTDATA formula is the plain URL (Sheets refuses NOW() inside it)"
  );

  // Run the generated script against a stand-in for Google's services
  const s79Run = (fn, responses) => {
    const log = { clears: 0, values: null, formats: null, toasts: [], sleeps: 0, fetches: 0, triggers: [], error: null };
    const trigger = (kind) => ({ create: () => log.triggers.push(kind) });
    const range = {
      setNumberFormats: (f) => ((log.formats = f), range),
      setValues: (v) => ((log.values = v), range),
    };
    const sheet = { clearContents: () => log.clears++, getRange: () => range };
    const ss = { getSheetByName: (name) => (name === "FinTrack" ? sheet : null), toast: (m) => log.toasts.push(m) };
    const menu = { createMenu: () => menu, addItem: () => menu, addToUi: () => {} };
    const context = {
      SpreadsheetApp: { getActiveSpreadsheet: () => ss, getUi: () => menu },
      ScriptApp: {
        getProjectTriggers: () => [],
        deleteTrigger: () => {},
        newTrigger: () => ({
          timeBased: () => ({ everyHours: (n) => trigger(`every ${n}h`) }),
          forSpreadsheet: () => ({ onOpen: () => trigger("open") }),
        }),
      },
      Utilities: { sleep: () => log.sleeps++, parseCsv: s36ParseCsv },
      UrlFetchApp: {
        fetch: () => {
          const [code, text] = responses[Math.min(log.fetches++, responses.length - 1)];
          if (code === 0) throw new Error(`Address unavailable: ${s79Config.feedUrl}`);
          return { getResponseCode: () => code, getContentText: () => text };
        },
      },
    };
    try {
      require("vm").runInNewContext(`${s79Config.appsScript}\n${fn}();`, context);
    } catch (err) {
      log.error = err.message;
    }
    return log;
  };
  const s79Feed = [200, s79After.raw];
  const s79Setup = s79Run("installTrigger", [s79Feed]);
  const s79Width = s79Setup.values ? s79Setup.values[0].length : 0;
  assert(
    !s79Setup.error && s79Setup.triggers.join() === "every 1h,open" && s79Setup.clears === 1 && s79Width > 0 &&
      [...s79Setup.values, ...s79Setup.formats].every((r) => r.length === s79Width),
    `installTrigger adds the hourly and on-open refresh and fills the tab (got ${s79Setup.error || s79Setup.triggers.join()})`
  );
  const s79Format = (section, col) => s79Setup.formats[s79Setup.values.findIndex((r) => r[0] === section)][col];
  assert(
    s79Format("MONTHLY_CATEGORIES", 1) === "@" && s79Format("MONTHLY_CATEGORIES", 3) === "0.00" && s79Format("PAYEES", 6) === "0" && s79Format("SNAPSHOT_AT", 1) === "@",
    "Months and dates are written as text, amounts and counts as numbers"
  );
  const s79Waking = s79Run("refreshFinTrack", [[503, "busy"], [0], s79Feed]);
  assert(!s79Waking.error && s79Waking.fetches === 3 && s79Waking.clears === 1, "A server that is waking up is tried again, up to 3 times");
  const s79Down = s79Run("refreshFinTrack", [[0]]);
  const s79Html = s79Run("refreshFinTrack", [[200, "<html>Starting</html>"]]);
  const s79BadKey = s79Run("refreshFinTrack", [[401, "no"]]);
  assert(
    [s79Down, s79Html, s79BadKey].every((l) => l.clears === 0 && l.toasts.length === 1 && /^FinTrack sync failed/.test(l.error || "") && !l.error.includes(s79Config.feedKey)) &&
      s79BadKey.fetches === 1 && s79BadKey.error.includes("feed key"),
    `A failed refresh keeps the old numbers, fails visibly and never shows the key (got ${s79Down.error}; ${s79Html.error}; ${s79BadKey.error})`
  );
  assert(s79Run("onOpen", [s79Feed]).fetches === 0, "onOpen only adds the menu (Google blocks fetches in it)");
  await Transaction.destroy({ where: { title: { [Op.like]: "%Suite79%" } }, force: true });
  await s79Card.destroy({ force: true });

  // --- Suite 80: Upcoming Bills stop at the next payday, even when it is next month ---
  console.log("\n--- Suite 80: Upcoming Bills run from today to the next payday ---");
  const { getUpcomingUntil: s80Until } = require("../services/forecastService");
  assert(s80Until("2026-12-23", "2027-01-07") === "2027-01-07", "The window ends on the payday, into the next month and year");
  assert(s80Until("2026-12-23", null) === "2027-01-06", "No payday known: two weeks");
  assert(
    s80Until("2026-12-23", "2026-12-23") === "2027-01-06" && s80Until("2026-12-23", "2026-12-20") === "2027-01-06",
    "A payday that is today or past doesn't end the window"
  );

  // No income and no pay settings, so the payday is only the one this suite adds; put back in Cleanup
  const s80PayKeys = ["pay_title", "expected_pay", "forecast_estimate_income"];
  const s80Settings = (await Setting.findAll({ where: { key: s80PayKeys } })).map((row) => row.toJSON());
  await Setting.destroy({ where: { key: s80PayKeys } });
  const s80Parked = (await Transaction.findAll({ where: { type: "INCOME" } })).map((t) => t.id);
  await Transaction.update({ type: "TRANSFER" }, { where: { id: s80Parked } });

  const s80Checking = await Account.findOne({ where: { type: "CHECKING", name: "Primary Checking" } });
  const s80Payday = getTorontoOffsetDate(20);
  const s80Add = (title, offset, extra = {}) =>
    Transaction.create({ title: `Suite80 ${title}`, amount: 25, date: getTorontoOffsetDate(offset), type: "EXPENSE", category: "Subscription", isCleared: false, fromAccountId: s80Checking.id, ...extra });
  await s80Add("Today", 0);
  await s80Add("Soon", 13);
  await s80Add("On payday", 20);
  await s80Add("Day after", 21);
  await s80Add("Yearly", 173, { recurrence: "yearly" });
  await s80Add("Paid already", 3, { isCleared: true });
  const s80Debt = (offset, name) =>
    Account.create({ name: `Suite80 ${name}`, type: "DEBT", initialBalance: 400, targetAmount: 400, minimumPayment: 40, dueDate: getTorontoOffsetDate(offset), dueDay: parseInt(getTorontoOffsetDate(offset).slice(8), 10) });
  const s80Debts = [await s80Debt(19, "Loan before payday"), await s80Debt(22, "Loan after payday")];

  const s80Dash = async (query = "") => (await s33("GET", `/api/dashboard${query}`)).body || {};
  const s80Titles = (dash) => (dash.upcomingBills || []).map((b) => b.title).filter((t) => t.startsWith("Suite80 ")).map((t) => t.slice(8)).join(",");
  const s80DebtNames = (dash) => (dash.upcomingDebtPayments || []).map((p) => p.name).filter((n) => n.startsWith("Suite80 ")).map((n) => n.slice(8)).join(",");

  const s80NoPay = await s80Dash();
  assert(
    s80NoPay.upcomingUntil === getTorontoOffsetDate(14) && s80Titles(s80NoPay) === "Today,Soon" && s80DebtNames(s80NoPay) === "",
    `With no payday known the list covers two weeks (got until ${s80NoPay.upcomingUntil}: ${s80Titles(s80NoPay)}; debts ${s80DebtNames(s80NoPay)})`
  );

  await s80Add("Paycheque", 20, { type: "INCOME", category: "Income", amount: 1500, fromAccountId: null, toAccountId: s80Checking.id });
  const s80Now = await s80Dash();
  const s80Forecast = (await s33("GET", "/api/forecast?days=60")).body;
  assert(
    s80Now.upcomingUntil === s80Payday && s80Forecast.nextPayday === s80Payday,
    `The list ends on the payday Safe to Spend uses (got ${s80Now.upcomingUntil}, forecast ${s80Forecast.nextPayday})`
  );
  assert(
    s80Titles(s80Now) === "Today,Soon,On payday",
    `Bills up to and on the payday are listed, soonest first; later and yearly ones aren't (got ${s80Titles(s80Now)})`
  );
  assert(
    s80DebtNames(s80Now) === "Loan before payday",
    `Debt payments follow the same limit (got ${s80DebtNames(s80Now)})`
  );

  // Another month still lists its own bills from start to end
  const [s80Y, s80M] = getTorontoMonthStart(7).split("-").map(Number);
  await s80Add("Other month start", 0, { date: getTorontoMonthStart(7) });
  await s80Add("Other month end", 0, { date: `${getTorontoMonthStart(7).slice(0, 8)}28` });
  const s80Other = await s80Dash(`?year=${s80Y}&month=${s80M}`);
  const s80Past = await s80Dash(`?year=${s80Y - 2}&month=${s80M}`);
  assert(
    s80Other.upcomingUntil === null && /^Other month start,(Yearly,)?Other month end$/.test(s80Titles(s80Other)),
    `A future month lists its whole month (got until ${s80Other.upcomingUntil}: ${s80Titles(s80Other)})`
  );
  assert(s80Past.upcomingUntil === null && s80Past.upcomingBills?.length === 0, "A past month lists no upcoming bills");

  // Cleanup
  await Transaction.destroy({ where: { title: { [Op.like]: "Suite80 %" } }, force: true });
  for (const debt of s80Debts) await debt.destroy();
  await Transaction.update({ type: "INCOME" }, { where: { id: s80Parked } });
  for (const row of s80Settings) await Setting.upsert(row);

  // --- Suite 81: A card's planned payment (Safe to Spend sets it aside instead of the full statement) ---
  console.log("\n--- Suite 81: Card planned payment ---");
  const { getCardStatement: s81Statement, getPaymentWindowEnd: s81WindowEnd } = require("../services/statementService");
  const { getForecast: s81GetForecast } = require("../services/forecastService");
  const s81Bad = await Promise.all(
    [0, -5, "abc"].map((plannedPayment) => s33("POST", "/api/credit-cards", { name: "Suite81 Bad", creditLimit: 1000, plannedPayment }))
  );
  assert(s81Bad.every((r) => r.status === 400), `A planned payment must be an amount above 0 (got ${s81Bad.map((r) => r.status)})`);
  const s81Created = await s33("POST", "/api/credit-cards", {
    name: "Suite81 Visa", creditLimit: 5000, currentBalance: 0, dueDate: "2026-01-20", statementDay: 24, plannedPayment: 300,
  });
  const s81Card = await Account.findByPk(s81Created.body.id);
  const s81Listed = (await s33("GET", "/api/credit-cards")).body.find((c) => c.id === s81Card.id);
  assert(
    s81Created.status === 201 && parseFloat(s81Card.plannedPayment) === 300 && parseFloat(s81Listed.plannedPayment) === 300 &&
      s81Listed.statement?.plannedPayment === 300 && s81Listed.statement.toPay === 0,
    `A card saves its planned payment; with nothing owing there is nothing to pay (got ${JSON.stringify(s81Listed?.statement)})`
  );
  const s81Rename = await s33("PUT", `/api/credit-cards/${s81Card.id}`, { creditLimit: 6000 });
  const s81Cleared = await s33("PUT", `/api/credit-cards/${s81Card.id}`, { plannedPayment: "" });
  assert(
    parseFloat(s81Rename.body.plannedPayment) === 300 && s81Cleared.status === 200 && s81Cleared.body.plannedPayment === null,
    "Editing another field keeps the planned payment; an empty one clears it"
  );

  // A fixed "today" of Mar 23, 2026: the last statement closed Feb 24 and was due Mar 20 (overdue).
  // Balance $1,700 with $500 of new charges: statement balance $1,200. Checking is raised so $0 never hides a change.
  const s81Today = "2026-03-23"; // fixed: every statement and forecast call below passes a fixed date
  await s81Card.reload();
  await s81Card.update({ initialBalance: 1700 });
  const s81Checking = await Account.findOne({ where: { type: "CHECKING", name: "Primary Checking" } });
  const s81CheckingBefore = s81Checking.initialBalance;
  await s81Checking.update({ initialBalance: 100000 });
  const s81Row = (title, amount, date, extra = {}) =>
    Transaction.create({
      title: `Suite81 ${title}`, amount, date, type: "TRANSFER", category: "Credit Card Payment", isCleared: true,
      balanceApplied: true, fromAccountId: s81Checking.id, toAccountId: s81Card.id, ...extra,
    });
  await s81Row("new charges", 500, "2026-03-01", { type: "EXPENSE", category: "Shopping", fromAccountId: s81Card.id, toAccountId: null });
  const s81Run = async (todayStr = s81Today) => {
    await s81Card.reload();
    const statement = await s81Statement(s81Card, todayStr);
    const forecast = await s81GetForecast(60, null, [], { todayStr });
    const items = forecast.days.flatMap((d) => d.items.filter((it) => it.title.includes("Suite81")).map((it) => `${d.date} ${it.title} ${it.amount}`));
    return { statement, safe: forecast.safeToSpend, items: items.join("; "), card: forecast.cardPayments.find((c) => c.id === s81Card.id) };
  };

  const s81Full = await s81Run();
  assert(
    s81Full.statement.toPay === 1200 && s81Full.statement.plannedPayment === null &&
      s81Full.items === "2026-03-23 Statement balance – Suite81 Visa -1200",
    `Without a planned payment the whole overdue statement is set aside today, as before (got ${s81Full.items})`
  );
  await s81Card.update({ plannedPayment: 300 });
  const s81Planned = await s81Run();
  assert(
    s81Planned.items === "2026-03-23 Planned payment – Suite81 Visa -300" && s81Planned.statement.statementBalance === 1200 &&
      Math.abs(s81Planned.safe - s81Full.safe - 900) < 0.005 && s81Planned.card.toPay === 300 && s81Planned.card.plannedPayment === 300,
    `With $300 planned, Safe to Spend sets aside $300 instead of $1,200 (got ${s81Planned.items}; ${s81Full.safe} -> ${s81Planned.safe})`
  );

  // Only payments made after the statement closed count toward the plan
  await s81Row("payment on the closing day", 50, "2026-02-24");
  await s81Row("statement sync", 40, "2026-03-05", { category: "Adjustment", fromAccountId: null });
  await s81Row("payment", 100, "2026-03-10");
  const s81Part = await s81Run();
  assert(
    s81Part.statement.paidSinceStatement === 100 && s81Part.statement.toPay === 200 &&
      s81Part.items === "2026-03-23 Planned payment – Suite81 Visa -200",
    `A $100 payment leaves $200 of the plan; a payment on the closing day and a balance sync don't count (got ${JSON.stringify(s81Part.statement)})`
  );
  await s81Row("second payment", 250, "2026-03-23");
  const s81Done = await s81Run();
  assert(
    s81Done.statement.toPay === 0 && s81Done.items === "" && Math.abs(s81Done.safe - s81Full.safe - (1200 - 400)) < 0.005 &&
      s81Done.card.paymentDate === null && s81WindowEnd(s81Done.statement, s81Today) === "2026-04-20",
    `Once the plan is paid the rest of the statement no longer lowers Safe to Spend: $1,200 freed, less the $400 already paid from Checking (got ${s81Done.items || "no card payment"}; ${s81Done.safe})`
  );

  // The next statement (closes Mar 24, due Apr 20) starts the plan again
  const s81Next = await s81Run("2026-03-24");
  assert(
    s81Next.statement.paidSinceStatement === 0 && s81Next.statement.toPay === 300 &&
      s81Next.items === "2026-04-20 Planned payment – Suite81 Visa -300",
    `A new statement sets the planned payment aside again, on its due date (got ${s81Next.items})`
  );
  await s81Card.update({ initialBalance: 120 });
  const s81Small = await s81Run("2026-03-24");
  assert(s81Small.statement.toPay === 120, `Never more than the statement balance (got ${s81Small.statement.toPay})`);

  // A payment scheduled by the due date is what the forecast uses, with or without a plan
  await s81Card.update({ initialBalance: 1700 });
  await s81Row("scheduled", 450, "2026-04-10", { isCleared: false, balanceApplied: false });
  const s81Scheduled = await s81Run("2026-03-24");
  assert(
    s81Scheduled.items === "2026-04-10 Suite81 scheduled -450",
    `A scheduled payment replaces the planned one (got ${s81Scheduled.items})`
  );

  // Cleanup
  await Transaction.destroy({ where: { title: { [Op.like]: "Suite81 %" } }, force: true });
  await Account.destroy({ where: { id: s81Card.id } });
  await s81Checking.update({ initialBalance: s81CheckingBefore });

  // --- Suite 82: The morning summary for the Android app (replaces the ntfy digest) ---
  console.log("\n--- Suite 82: Morning summary for the app ---");
  const { buildMorningDigest: s82Digest, nextCardPayment: s82Next } = require("../services/notificationService");
  const s82Gone = await Promise.all(["/api/digest", "/api/cron/digest"].map((p) => s33("GET", p)));
  assert(s82Gone.every((r) => r.status === 404), `The old ntfy digest addresses are gone (got ${s82Gone.map((r) => r.status)})`);

  const s82Bill = await Transaction.create({
    title: "Suite82 Bill", amount: 12.5, date: getTorontoOffsetDate(1), type: "EXPENSE", category: "Utilities", isCleared: false,
  });
  const s82Live = await s33("GET", "/api/alerts/morning");
  assert(
    s82Live.status === 200 && Object.keys(s82Live.body).sort().join() === "date,message,priority,title" &&
      s82Live.body.date === getTorontoToday() && ["high", "default"].includes(s82Live.body.priority) &&
      (s82Live.body.priority === "high" ? s82Live.body.title === "Low balance ahead" : /^Your (morning|weekly) summary$/.test(s82Live.body.title)) &&
      s82Live.body.message.includes("Suite82 Bill: $12.50"),
    `GET /api/alerts/morning gives the app today's date, a title, the text and a priority (got ${JSON.stringify(s82Live.body)})`
  );
  await s82Bill.destroy({ force: true });

  // Cards keep the first due date they were saved with; the summary works out this month's.
  // A fixed Thursday, so no month close (the 1st) or weekly focus (Sundays) is added.
  const s82Today = "2026-04-16";
  const s82Cards = await Promise.all([
    Account.create({ name: "Suite82 Planned", type: "CREDIT_CARD", initialBalance: 900, dueDate: "2026-01-20", statementDay: 24, plannedPayment: 300 }),
    Account.create({ name: "Suite82 Statement", type: "CREDIT_CARD", initialBalance: 450, dueDate: "2026-01-20", statementDay: 24 }),
    Account.create({ name: "Suite82 Simple", type: "CREDIT_CARD", initialBalance: 80, dueDate: "2026-01-21" }),
    Account.create({ name: "Suite82 Later", type: "CREDIT_CARD", initialBalance: 70, dueDate: "2026-01-22" }),
    Account.create({ name: "Suite82 Paid Off", type: "CREDIT_CARD", initialBalance: 0, dueDate: "2026-01-20", statementDay: 24 }),
  ]);
  const s82Lines = async (todayStr = s82Today) =>
    ((await s82Digest(null, { todayStr }))?.message || "").split("\n").filter((l) => l.includes("Suite82")).map((l) => l.trim()).sort();
  const s82Due = await s82Lines();
  assert(
    JSON.stringify(s82Due) === JSON.stringify([
      "• Suite82 Planned: $300.00 planned payment (due Apr 20)",
      "• Suite82 Simple: $80.00 balance (due Apr 21)",
      "• Suite82 Statement: $450.00 statement balance (due Apr 20)",
    ]),
    `Cards due in the next 5 days show what is left to pay, even when the saved due date is months old (got ${JSON.stringify(s82Due)})`
  );
  await Setting.upsert({ key: "NOTIFY_DETAIL", value: "counts" });
  const s82Counts = await s82Lines();
  await Setting.destroy({ where: { key: "NOTIFY_DETAIL" } });
  assert(
    s82Counts.length === 3 && s82Counts.includes("• Suite82 Planned payment due on Apr 20") && !s82Counts.some((l) => l.includes("$")),
    `With amounts hidden the cards are listed without them (got ${JSON.stringify(s82Counts)})`
  );
  const s82Payment = await Transaction.create({
    title: "Suite82 payment", amount: 300, date: "2026-04-10", type: "TRANSFER", category: "Credit Card Payment", isCleared: true, toAccountId: s82Cards[0].id,
  });
  const s82AfterPaying = await s82Lines();
  assert(
    s82AfterPaying.length === 2 && !s82AfterPaying.some((l) => l.includes("Planned")),
    `Once the planned payment is made the card drops out (got ${JSON.stringify(s82AfterPaying)})`
  );
  const s82Dates = await Promise.all(
    [["2026-01-20", "2026-04-20"], ["2026-01-20", "2026-12-23"], ["2026-01-31", "2026-02-10"], ["2027-03-05", "2026-04-16"]].map(
      async ([dueDate, today]) => (await s82Next({ dueDate, initialBalance: 10 }, today)).date
    )
  );
  assert(
    s82Dates.join() === "2026-04-20,2027-01-20,2026-02-28,2027-03-05" && (await s82Next({ dueDate: null, initialBalance: 10 }, s82Today)) === null,
    `The next due day: today counts, December rolls to January, short months end early, a later first date is kept (got ${s82Dates})`
  );

  // Cleanup
  await s82Payment.destroy({ force: true });
  await Account.destroy({ where: { id: s82Cards.map((c) => c.id) } });

  // --- Suite 83: The weekly summary comes every Sunday (also with nothing due and without Gemini) ---
  console.log("\n--- Suite 83: Weekly summary on Sundays ---");
  const { buildMorningDigest: s83Digest } = require("../services/notificationService");
  const { weekLines: s83Lines, FOCUS_KEY: s83FocusKey } = require("../services/weeklySummaryService");
  const s83Gemini = require("../routes/gemini");
  const { AiUsage: s83AiUsage } = require("../models");
  const s83Sunday = "2023-07-09"; // a fixed Sunday long before the other test data
  // The "Your Week" lines of a summary, without what else that day says
  const s83Week = (digest) => {
    const lines = (digest?.message || "").split("\n");
    const start = lines.indexOf("📆 Your Week:");
    if (start < 0) return [];
    const end = lines.findIndex((line, i) => i > start && !line.startsWith("  "));
    return lines.slice(start + 1, end < 0 ? undefined : end).map((line) => line.trim());
  };
  await Setting.destroy({ where: { key: s83FocusKey } });

  const s83Quiet = await s83Digest(null, { todayStr: s83Sunday });
  assert(
    s83Quiet?.title === "Your weekly summary" && s83Quiet.date === s83Sunday && !s83Quiet.message.includes("Weekly Focus") &&
      s83Week(s83Quiet).join("|") === "• No spending (Jul 2 – Jul 8)|• No bills in the next 7 days",
    `A quiet Sunday still gets its weekly summary, without Gemini (got ${JSON.stringify(s83Quiet)})`
  );
  const s83Others = [await s83Digest(null, { todayStr: "2023-07-08" }), await s83Digest(null, { todayStr: "2023-07-10" })];
  assert(
    s83Others.every((d) => s83Week(d).length === 0 && !(d?.message || "").includes("Your Week") && d?.title !== "Your weekly summary"),
    `Saturday and Monday have no weekly part (got ${JSON.stringify(s83Others.map((d) => d?.message || null))})`
  );

  // Last week is Sun Jul 2 to Sat Jul 8; the week before crosses a month end (Jun 25 to Jul 1)
  const s83Row = (title, amount, date, extra = {}) =>
    Transaction.create({ title: `Suite83 ${title}`, amount, date, type: "EXPENSE", category: "S83 Food", isCleared: true, ...extra });
  await s83Row("first day", 60, "2023-07-02");
  await s83Row("last day", 40, "2023-07-08", { category: "S83 Fun" });
  await s83Row("refund", -10, "2023-07-05", { category: "S83 Fun" });
  await s83Row("small", 5, "2023-07-06", { category: "S83 Other" });
  await s83Row("transfer", 500, "2023-07-04", { type: "TRANSFER", category: "Savings" });
  await s83Row("today", 900, s83Sunday);
  await s83Row("before, June", 100, "2023-06-25");
  await s83Row("before, July", 50, "2023-07-01");
  await s83Row("too old", 700, "2023-06-24");
  await s83Row("bill today", 20, s83Sunday, { isCleared: false });
  await s83Row("bill Saturday", 30, "2023-07-15", { isCleared: false });
  await s83Row("bill next Sunday", 1000, "2023-07-16", { isCleared: false });
  const s83Busy = await s83Digest(null, { todayStr: s83Sunday });
  assert(
    s83Week(s83Busy).join("|") ===
      "• Spent $95.00 (Jul 2 – Jul 8), $55.00 less than the week before|• Most went to S83 Food $60.00 and S83 Fun $30.00|• Next 7 days: 2 bills totaling $50.00",
    `Last week's spending, its top categories and the next 7 days' bills (got ${JSON.stringify(s83Week(s83Busy))})`
  );
  await Setting.upsert({ key: "NOTIFY_DETAIL", value: "counts" });
  const s83Counts = s83Week(await s83Digest(null, { todayStr: s83Sunday }));
  await Setting.destroy({ where: { key: "NOTIFY_DETAIL" } });
  assert(
    s83Counts.join("|") === "• Spent less than the week before (Jul 2 – Jul 8)|• Most went to S83 Food and S83 Fun|• Next 7 days: 2 bills",
    `With amounts hidden the weekly part shows none (got ${JSON.stringify(s83Counts)})`
  );
  const s83Plain = { from: "2023-07-02", to: "2023-07-08", topCategories: [], bills: { count: 1, total: 12 }, safeToSpend: 39.22, nextPayday: "2023-07-12" };
  const s83Same = s83Lines({ ...s83Plain, spent: 80, previousSpent: 80 }, true);
  assert(
    s83Same.includes("  • Safe to spend: $39.22 until Jul 12") && s83Same.includes("  • Next 7 days: 1 bill totaling $12.00") &&
      s83Same.includes("  • Spent $80.00 (Jul 2 – Jul 8), the same as the week before") &&
      !s83Lines({ ...s83Plain, spent: 80, previousSpent: 10 }, false).join().includes("$") &&
      !s83Lines({ ...s83Plain, spent: 80, previousSpent: 10, safeToSpend: null }, true).join().includes("Safe to spend"),
    `Safe to Spend is included when the forecast has income (got ${JSON.stringify(s83Same)})`
  );

  // Gemini's focus: asked once a Sunday; when it fails the facts still come and the call is given back
  let s83Calls = 0;
  let s83Prompt = "";
  let s83Fail = false;
  const s83CallsUsed = async () => (await s83AiUsage.findOne({ where: { date: s83Sunday } }))?.calls || 0;
  s83Gemini.setAiClientForTests({
    models: {
      generateContent: async (params) => {
        s83Calls++;
        s83Prompt = String(params.contents);
        if (s83Fail) throw new Error("no answer");
        return { text: "Great week.\nKeep food low." };
      },
    },
  });
  try {
    s83Fail = true;
    const s83Failed = await s83Digest(null, { todayStr: s83Sunday });
    assert(
      s83Calls === 1 && s83Week(s83Failed).length === 3 && !s83Failed.message.includes("Weekly Focus") && (await s83CallsUsed()) === 0,
      `When Gemini fails the weekly facts still come, and the call isn't counted (got ${JSON.stringify(s83Failed?.message)})`
    );
    s83Fail = false;
    const s83First = await s83Digest(null, { todayStr: s83Sunday });
    const s83Again = await s83Digest(null, { todayStr: s83Sunday });
    assert(
      s83First.message.endsWith("\n💡 Weekly Focus: Great week. Keep food low.") && s83Again.message === s83First.message &&
        s83Calls === 2 && s83Prompt.includes("Spent $95.00") && (await s83CallsUsed()) === 1,
      `The focus is written once and reused when the summary is opened again (got ${s83Calls} calls, ${JSON.stringify(s83Again?.message)})`
    );
    await s83Digest(null, { todayStr: "2023-07-16" });
    assert(s83Calls === 3, `The next Sunday gets a new focus (got ${s83Calls} calls)`);
  } finally {
    s83Gemini.setAiClientForTests(null);
  }

  // Cleanup
  await Transaction.destroy({ where: { title: { [Op.like]: "Suite83 %" } }, force: true });
  await Setting.destroy({ where: { key: s83FocusKey } });
  await s83AiUsage.destroy({ where: { date: [s83Sunday, "2023-07-16"] } });

  // --- Suite 76: Sign out all devices (token_version in the JWT). Runs last: it signs out the suite's token ---
  console.log("\n--- Suite 76: Sign out all devices: older tokens get 401, a new login works, feed and widget keys keep working ---");
  const s76Jwt = require("jsonwebtoken");
  const { JWT_SECRET: s76Secret } = require("../config/auth");
  const s76Get = (path, bearer) =>
    request({ hostname: "localhost", port: 8000, path, method: "GET", headers: bearer ? { Authorization: `Bearer ${bearer}` } : {} });
  const s76Login = async () =>
    (await request({ hostname: "localhost", port: 8000, path: "/api/auth/login", method: "POST", headers: { "Content-Type": "application/json" } }, { devBypass: true })).body?.token;
  const s76Before = s76Jwt.decode(token)?.tv;
  const s76GemKey = (await s76Get("/api/export/gemini-config", token)).body?.feedKey;
  const s76WidgetKey = (await s76Get("/api/export/widget-config", token)).body?.widgetKey;
  const s76Second = await s76Login(); // "another device"
  // A token from before this change has no tv; it only works while the version is still 0
  const s76Legacy = s76Jwt.sign({ user: "Maverick" }, s76Secret, { expiresIn: "1h" });
  const s76LegacyBefore = await s76Get("/api/export/widget-config", s76Legacy);
  assert(
    Number.isInteger(s76Before) && (await s76Get("/api/export/widget-config", s76Second)).status === 200 &&
      s76LegacyBefore.status === (s76Before === 0 ? 200 : 401),
    `Login tokens carry tv (got ${s76Before}); a token without tv works only at version 0 (got ${s76LegacyBefore.status})`
  );

  const s76Bump = await request({ hostname: "localhost", port: 8000, path: "/api/auth/sign-out-all", method: "POST", headers: authHeaders }, {});
  assert(
    s76Bump.status === 200 && s76Bump.body?.signedOut === true && s76Bump.body.tokenVersion === s76Before + 1,
    `POST /api/auth/sign-out-all bumps the version (got ${s76Bump.status} ${JSON.stringify(s76Bump.body)})`
  );
  const s76Old = await s76Get("/api/export/widget-config", token);
  const s76OldOther = await s76Get("/api/export/widget-config", s76Second);
  const s76LegacyAfter = await s76Get("/api/export/widget-config", s76Legacy);
  const s76OldCron = await s76Get("/api/daily-check", token);
  assert(
    s76Old.status === 401 && s76OldOther.status === 401 && s76LegacyAfter.status === 401 && s76OldCron.status === 401,
    `Every older token is refused, cron routes too (got ${s76Old.status}, ${s76OldOther.status}, ${s76LegacyAfter.status}, ${s76OldCron.status})`
  );
  const s76Again = await request({ hostname: "localhost", port: 8000, path: "/api/auth/sign-out-all", method: "POST", headers: authHeaders }, {});
  assert(s76Again.status === 401, `A signed-out token can't sign out again (got ${s76Again.status})`);

  const s76New = await s76Login();
  const s76NewRes = await s76Get("/api/export/widget-config", s76New);
  assert(
    s76NewRes.status === 200 && s76Jwt.decode(s76New)?.tv === s76Before + 1,
    `A new login works and carries the new version (got ${s76NewRes.status}, tv ${s76Jwt.decode(s76New)?.tv})`
  );
  const s76Feed = await s76Get(`/api/export/financial-feed.csv?key=${s76GemKey}`);
  const s76Widget = await s76Get(`/api/export/widget.json?key=${s76WidgetKey}`);
  assert(
    s76Feed.status === 200 && s76Widget.status === 200,
    `The Gem feed key and widget key still work after signing out everywhere (got ${s76Feed.status}, ${s76Widget.status})`
  );
  const s76BadBody = await request({ hostname: "localhost", port: 8000, path: "/api/auth/sign-out-all", method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${s76New}` } }, { everything: true });
  assert(s76BadBody.status === 400, `sign-out-all takes no fields (got ${s76BadBody.status})`);

  // Two sign-outs at the same moment both count (one UPDATE adds 1 each time)
  // Two devices, each with its own fresh token, so both requests are always let in
  const s76PairTokens = [s76New, await s76Login()];
  const s76Pair = await Promise.all(
    s76PairTokens.map((t) => request({ hostname: "localhost", port: 8000, path: "/api/auth/sign-out-all", method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${t}` } }, {}))
  );
  const s76AfterPair = s76Jwt.decode(await s76Login())?.tv;
  assert(
    s76Pair.every((r) => r.status === 200) && s76AfterPair === s76Before + 3,
    `Simultaneous sign-outs each add 1 (got ${s76Pair.map((r) => r.status).join(",")}, version ${s76Before} -> ${s76AfterPair})`
  );

  // --- Suite 77: RELAX_RATE_LIMIT never relaxes limits in production ---
  console.log("\n--- Suite 77: RELAX_RATE_LIMIT is ignored in production (login stays at 10 tries) ---");
  const s77Path = require.resolve("../middleware/rateLimit");
  const { isRelaxedEnv: s77IsRelaxed } = require(s77Path);
  assert(s77IsRelaxed({ NODE_ENV: "production", RELAX_RATE_LIMIT: "true" }) === false, "production + RELAX_RATE_LIMIT=true is not relaxed");
  assert(s77IsRelaxed({ NODE_ENV: "production" }) === false, "production without the flag is not relaxed");
  assert(s77IsRelaxed({ NODE_ENV: "test" }) === true, "test is always relaxed");
  assert(s77IsRelaxed({ NODE_ENV: "development", RELAX_RATE_LIMIT: "true" }) === true, "development + RELAX_RATE_LIMIT=true is relaxed");
  assert(s77IsRelaxed({ NODE_ENV: "development" }) === false, "development without the flag is not relaxed");

  // Load the real module as production would (with the flag set) and check the
  // login limiter lets 10 tries through and blocks the 11th.
  const s77SavedEnv = { NODE_ENV: process.env.NODE_ENV, RELAX_RATE_LIMIT: process.env.RELAX_RATE_LIMIT };
  delete require.cache[s77Path];
  process.env.NODE_ENV = "production";
  process.env.RELAX_RATE_LIMIT = "true";
  let s77ProdLimits;
  try {
    s77ProdLimits = require(s77Path);
  } finally {
    // Assigning undefined to process.env stores the string "undefined", so remove a key that was unset
    for (const [key, value] of Object.entries(s77SavedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    delete require.cache[s77Path];
  }
  assert(
    Object.entries(s77SavedEnv).every(([key, value]) => (value === undefined ? !(key in process.env) : process.env[key] === value)),
    "Suite 77 puts NODE_ENV and RELAX_RATE_LIMIT back as they were (an unset key stays unset, not \"undefined\")"
  );
  const s77App = require("express")();
  s77App.post("/login", s77ProdLimits.loginLimiter, (req, res) => res.json({ ok: true }));
  const s77Server = await new Promise((resolve) => {
    const srv = s77App.listen(0, () => resolve(srv));
  });
  const s77Statuses = [];
  for (let i = 0; i < 11; i++) {
    const r = await request({ hostname: "localhost", port: s77Server.address().port, path: "/login", method: "POST" });
    s77Statuses.push(r.status);
  }
  await new Promise((resolve) => s77Server.close(resolve));
  assert(
    s77Statuses.slice(0, 10).every((st) => st === 200) && s77Statuses[10] === 429,
    `Production login limiter allows 10 tries then returns 429 even with RELAX_RATE_LIMIT=true (got ${s77Statuses.join(",")})`
  );

  console.log("\n  [CLEANUP] All temporary test records purged from database.");

  console.log("\n==================================================");
  console.log(`   TEST RUN COMPLETED: ${passed} passed, ${failed} failed`);
  console.log("==================================================");

  if (failed > 0) {
    process.exit(1);
  }
}

runTestSuite().catch((err) => {
  console.error("Test execution failed:", err);
  process.exit(1);
});
