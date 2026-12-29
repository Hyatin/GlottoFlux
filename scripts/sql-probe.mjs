// Loaded only in the isolated API subprocess. Do not retain SQL, bindings or rows.
import { DatabaseSync, StatementSync } from 'node:sqlite';
let transaction = false,
  dirty = false;
const exec = DatabaseSync.prototype.exec,
  run = StatementSync.prototype.run;
function signal() {
  if (process.send) process.send('write');
}
DatabaseSync.prototype.exec = function (sql) {
  const result = exec.call(this, sql);
  if (/^BEGIN/i.test(sql)) {
    transaction = true;
    dirty = false;
  }
  if (/^COMMIT/i.test(sql)) {
    if (dirty) signal();
    transaction = false;
    dirty = false;
  }
  if (/^ROLLBACK/i.test(sql)) {
    transaction = false;
    dirty = false;
  }
  return result;
};
StatementSync.prototype.run = function (...args) {
  const result = run.apply(this, args);
  if (result.changes) {
    if (transaction) dirty = true;
    else signal();
  }
  return result;
};
