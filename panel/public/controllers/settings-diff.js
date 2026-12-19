(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.VPDiff = api;
})(typeof self !== "undefined" ? self : this, function () {
  // fields: [{ id, label, initial, restart, also }], values: { [id]: current value of the control }.
  // A control reports exactly what the server's diffSettings compares: a select or text box reports
  // the stored value ("" for the app default), the other controls report the option in effect, and
  // `initial` was rendered in the same terms, so a field has changed when the two differ.
  function changed(fields, values) {
    return fields.filter((f) => {
      const cur = values[f.id];
      return cur !== undefined && cur !== null && cur !== f.initial;
    });
  }

  function listNames(names) {
    if (names.length <= 1) return names[0] || "";
    return names.slice(0, -1).join(", ") + " and " + names[names.length - 1];
  }

  function summary(serviceName, list) {
    const restarting = list.filter((f) => f.restart !== "never");
    if (list.length === 0) return { count: 0, restart: false, services: [], text: "" };
    if (restarting.length === 0) return { count: list.length, restart: false, services: [], text: "Applies without a restart" };
    const names = [serviceName];
    for (const f of restarting) for (const n of f.also ? f.also.split(", ") : []) if (n && !names.includes(n)) names.push(n);
    return { count: list.length, restart: true, services: names, text: "Applying restarts " + listNames(names) + " once" };
  }

  return { changed, listNames, summary };
});
