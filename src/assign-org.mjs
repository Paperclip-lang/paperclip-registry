import { Accounts, accountSettings, reservedScopes, validOrg, validUsername } from "./accounts.mjs";
import { dataRoot } from "./catalog.mjs";

try {
  const [scope, username] = process.argv.slice(2);
  if (process.argv.length !== 4 || !(reservedScopes.has(scope) || validOrg(scope)) || !validUsername(username)) {
    throw new Error("Usage: npm run org:assign -- <scope-without-@> <username>");
  }
  const settings = accountSettings();
  if (!settings) throw new Error("Configure accounts before assigning a namespace");
  const accounts = new Accounts(dataRoot, settings);
  try {
    const owner = accounts.byUsername(username);
    if (!owner) throw new Error("The owner must register a passkey account first");
    accounts.createOrg(scope, owner.id);
    console.log("@" + scope + " assigned to " + username);
  } finally {
    accounts.db.close();
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
