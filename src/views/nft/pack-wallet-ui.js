export async function connectPackWallet(container, client, switching = false) {
  const options = await client.walletOptions();
  if (!options.length) throw new Error("Connect a Wallet Standard account for this local chain.");
  const choice = options.length === 1 && !switching ? options[0].id : await pickWallet(container, options);
  return choice ? client.connectWallet(choice) : null;
}

function pickWallet(container, options) {
  const modal = document.createElement("dialog");
  modal.className = "iq-card-detail";
  modal.setAttribute("aria-label", "Choose a pack wallet");
  const form = document.createElement("form");
  form.method = "dialog";
  form.className = "pk-panel pk-actions";
  for (const item of options) {
    const button = document.createElement("button");
    button.className = "btn2";
    button.value = item.id;
    button.textContent = item.name;
    form.append(button);
  }
  const cancel = document.createElement("button");
  cancel.className = "btn2";
  cancel.textContent = "Cancel";
  cancel.value = "";
  form.append(cancel);
  modal.append(form);
  container.append(modal);
  modal.showModal();
  return new Promise((resolve) => modal.addEventListener("close", () => {
    modal.remove();
    resolve(modal.returnValue);
  }, { once: true }));
}
