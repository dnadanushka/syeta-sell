// Which shop is this code running for?
// Every webhook, dashboard request and background job runs inside tenant.run(shop, fn).
// Everything that reads or writes shop data (store, WhatsApp, Gemini, catalog) asks
// tenant.current(), so one shop can never touch another shop's data by accident.

const { AsyncLocalStorage } = require("async_hooks");
const als = new AsyncLocalStorage();

function run(t, fn) {
  if (!t || !t.id) throw new Error("tenant.run needs a shop");
  return als.run(t, fn);
}
function current() {
  const t = als.getStore();
  if (!t) throw new Error("No shop in context (code ran outside tenant.run)");
  return t;
}
const tryCurrent = () => als.getStore() || null;

module.exports = { run, current, tryCurrent };
