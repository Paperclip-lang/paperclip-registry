const byID = id => document.getElementById(id);
const status = byID("status");
let loginFlow;
let totpFlow;

async function request(path, data) {
  const response = await fetch("/account/" + path, data === undefined ? {} : {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error ?? "Request failed");
  return result;
}

function perform(button, action) {
  return async event => {
    event.preventDefault();
    if (button.disabled) return;
    button.disabled = true;
    status.textContent = "";
    try {
      const message = await action();
      if (message) status.textContent = message;
    } catch (error) {
      status.textContent = error.message || "Request failed";
    } finally {
      button.disabled = false;
    }
  };
}

function submit(id, action) {
  const form = byID(id);
  form.addEventListener("submit", perform(form.querySelector("button"), () => action(Object.fromEntries(new FormData(form)), form)));
}

function click(id, action) {
  const button = byID(id);
  button.addEventListener("click", perform(button, action));
}

function entry(text) {
  const item = document.createElement("li");
  item.textContent = text;
  return item;
}

function addButton(item, text, action, kind = "secondary") {
  const button = document.createElement("button");
  button.type = "button";
  button.className = kind;
  button.textContent = text;
  button.addEventListener("click", perform(button, action));
  item.append(document.createElement("br"), button);
}

async function change(path, data, message) {
  await request(path, data);
  await refresh();
  return message;
}

function orgRow(org) {
  const item = entry("@" + org.name + (org.owner ? " · Owner" : " · Member"));
  if (!org.owner) return item;
  const list = document.createElement("p");
  list.textContent = org.members.length ? "Members: " + org.members.join(", ") : "No members yet.";
  item.append(list);
  const form = document.createElement("form");
  const label = document.createElement("label");
  label.textContent = "Member username";
  const input = document.createElement("input");
  input.required = true;
  input.maxLength = 40;
  label.append(input);
  const action = document.createElement("select");
  action.setAttribute("aria-label", "Member action");
  for (const [value, text] of [["add", "Add member"], ["remove", "Remove member"], ["transfer", "Transfer ownership"]]) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = text;
    action.append(option);
  }
  const button = document.createElement("button");
  button.textContent = "Apply";
  form.append(label, action, button);
  form.addEventListener("submit", perform(button, async () => {
    if (action.value === "transfer" && !confirm("Transfer this organization to " + input.value + "?")) return;
    return change("organizations/members", { org: org.name, username: input.value, action: action.value }, "Organization updated.");
  }));
  item.append(form);
  if (org.canDelete) addButton(item, "Delete empty organization", async () => {
    if (confirm("Delete @" + org.name + "?")) return change("organizations/delete", { name: org.name }, "Organization deleted.");
  }, "danger");
  return item;
}

async function refresh() {
  const state = await request("state");
  const { user } = state;
  byID("signed-out").hidden = !!user;
  byID("signed-in").hidden = !user;
  if (!user) {
    byID("issued-token").querySelector("input").value = "";
    byID("issued-token").hidden = true;
    clearSetup();
    return;
  }
  byID("username").textContent = user.username;
  byID("profile").elements.name.value = user.name;
  byID("totp-status").textContent = user.totp ? "Authenticator enabled" : "Authenticator disabled";
  byID("start-totp").hidden = user.totp;
  byID("disable-totp").hidden = !user.totp;
  byID("tokens").replaceChildren(...state.tokens.map(token => {
    const item = entry(token.label + " · expires " + new Date(token.expires * 1000).toLocaleDateString());
    addButton(item, "Revoke", () => change("tokens/revoke", { id: token.id }, "Token revoked."));
    return item;
  }));
  byID("organizations").replaceChildren(...state.organizations.map(orgRow));
  byID("packages").replaceChildren(...state.packages.map(pkg => {
    const item = entry("");
    const link = document.createElement("a");
    link.href = "/package/" + encodeURIComponent(pkg.name);
    link.textContent = pkg.name;
    item.append(link, " · " + pkg.versions.join(", "));
    if (pkg.canDelete) addButton(item, "Delete package", async () => {
      if (confirm("Delete " + pkg.name + " and all its versions?")) {
        return change("packages/delete", { name: pkg.name }, "Package deleted.");
      }
    }, "danger");
    return item;
  }));
}

function passkeys() {
  if (!window.SimpleWebAuthnBrowser?.browserSupportsWebAuthn()) throw new Error("This browser does not support passkeys.");
  return window.SimpleWebAuthnBrowser;
}

async function addCredential(path, input) {
  const browser = passkeys();
  const { id, options } = await request(path + "/start", input);
  const credential = await browser.startRegistration({ optionsJSON: options });
  return change(path + "/finish", { id, credential }, "Passkey saved.");
}

function clearSetup() {
  totpFlow = undefined;
  byID("enable-totp").reset();
  byID("enable-totp").hidden = true;
  byID("open-authenticator").removeAttribute("href");
}

submit("register", input => addCredential("register", input));
click("add-passkey", () => addCredential("passkey", {}));
click("login", async () => {
  const browser = passkeys();
  const { id, options } = await request("login/start", {});
  const credential = await browser.startAuthentication({ optionsJSON: options });
  const result = await request("login/finish", { id, credential });
  loginFlow = result.totp;
  byID("login-code").hidden = !loginFlow;
  if (loginFlow) byID("login-code").elements.code.focus();
  else await refresh();
});
submit("login-code", async (input, form) => {
  await request("login/totp", { id: loginFlow, code: input.code });
  loginFlow = undefined;
  form.reset();
  form.hidden = true;
  await refresh();
});
click("logout", async () => {
  loginFlow = undefined;
  byID("login-code").reset();
  byID("login-code").hidden = true;
  return change("logout", {}, "Signed out.");
});
submit("profile", input => change("profile", input, "Name saved."));
submit("create-org", async (input, form) => {
  await change("organizations", input);
  form.reset();
  return "Organization created.";
});
submit("create-token", async (input, form) => {
  const { token } = await request("tokens", input);
  await refresh();
  form.reset();
  const output = byID("issued-token");
  output.hidden = false;
  output.querySelector("input").value = token;
  output.querySelector("input").select();
});
submit("delete-account", input => change("delete", input, "Account deleted."));
click("start-totp", async () => {
  const { id, secret, uri } = await request("totp/start", {});
  totpFlow = id;
  byID("enable-totp").hidden = false;
  byID("enable-totp").elements.secret.value = secret;
  byID("open-authenticator").href = uri;
});
submit("enable-totp", async input => {
  await request("totp/finish", { id: totpFlow, code: input.code });
  clearSetup();
  await refresh();
  return "Authenticator enabled.";
});
submit("disable-totp", async (input, form) => {
  await change("totp/disable", input);
  form.reset();
  return "Authenticator disabled.";
});
refresh().catch(error => { status.textContent = error.message; });
