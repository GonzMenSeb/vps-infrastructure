(() => {
  const { Controller } = window.Stimulus;
  const pageCsrf = () => document.querySelector('form[action="/logout"] input[name="_csrf"]')?.value ?? "";

  class SettingsController extends Controller {
    static targets = ["form", "bar", "count", "consequence", "review", "note", "noteCount"];
    static values = { service: String, name: String, reviewUrl: String };

    connect() {
      this.storeKey = `vp-draft:${this.serviceValue}`;
      this.restore();
      this.update();
    }

    fields() {
      return [...this.element.querySelectorAll("[data-vp-field]")].map((el) => ({
        id: el.dataset.vpField,
        label: el.dataset.label,
        mode: el.dataset.mode,
        initial: el.dataset.initial,
        restart: el.dataset.restart,
        also: el.dataset.also,
        on: el.dataset.on,
        off: el.dataset.off,
      }));
    }

    controls(f) {
      return [...this.formTarget.elements].filter((e) => e.name === `v.${f.id}`);
    }

    read(f) {
      const nodes = this.controls(f);
      if (nodes.length === 0) return null;
      if (nodes[0].type === "radio") return nodes.find((n) => n.checked)?.value ?? null;
      if (nodes[0].type === "checkbox") return nodes[0].checked ? f.on : f.off;
      return nodes[0].value;
    }

    write(f, value) {
      const nodes = this.controls(f);
      if (nodes.length === 0) return;
      if (nodes[0].type === "radio") for (const n of nodes) n.checked = n.value === value;
      else if (nodes[0].type === "checkbox") nodes[0].checked = value === f.on;
      else nodes[0].value = value;
    }

    current() {
      const fields = this.fields();
      const values = {};
      for (const f of fields) values[f.id] = this.read(f);
      return { fields, values, list: window.VPDiff.changed(fields, values) };
    }

    update() {
      const { values, list } = this.current();
      const s = window.VPDiff.summary(this.nameValue, list);
      this.barTarget.hidden = s.count === 0;
      this.countTarget.textContent = `${s.count} change${s.count === 1 ? "" : "s"} pending`;
      this.consequenceTarget.textContent = s.text;
      this.element.toggleAttribute("data-refresh-hold", s.count > 0);
      for (const n of this.noteCountTargets) n.textContent = String(s.count);
      for (const n of this.noteTargets) n.hidden = s.count === 0;
      try {
        if (s.count === 0) sessionStorage.removeItem(this.storeKey);
        else sessionStorage.setItem(this.storeKey, JSON.stringify(Object.fromEntries(list.map((f) => [f.id, values[f.id]]))));
      } catch {}
    }

    restore() {
      let saved = null;
      try {
        saved = JSON.parse(sessionStorage.getItem(this.storeKey) ?? "null");
      } catch {}
      if (!saved) return;
      for (const f of this.fields()) if (typeof saved[f.id] === "string") this.write(f, saved[f.id]);
    }

    changed() {
      this.update();
    }

    noSubmit(e) {
      e.preventDefault();
    }

    discard() {
      for (const f of this.fields()) this.write(f, f.initial);
      this.update();
    }

    async review() {
      const { list } = this.current();
      if (list.length === 0) return;
      const body = new URLSearchParams();
      for (const [k, v] of new FormData(this.formTarget)) if (typeof v === "string") body.append(k, v);
      let html;
      try {
        const res = await fetch(this.reviewUrlValue, {
          method: "POST",
          headers: { "x-csrf-token": pageCsrf(), "content-type": "application/x-www-form-urlencoded" },
          credentials: "same-origin",
          cache: "no-store",
          body,
        });
        if (res.status === 401) {
          this.consequenceTarget.textContent = "Your session has ended. Reload the page and sign in again; your changes are kept.";
          return;
        }
        if (!res.ok) throw new Error(String(res.status));
        html = await res.text();
      } catch {
        this.consequenceTarget.textContent = "Could not prepare the review. Reload the page and try again.";
        return;
      }
      this.reviewTarget.innerHTML = html;
      this.reviewTarget.showModal();
    }

    applied() {
      try {
        sessionStorage.removeItem(this.storeKey);
      } catch {}
    }

    open(e) {
      const d = document.getElementById(e.params.id);
      if (!d) return;
      d.showModal();
      d.querySelector("input[type=password]")?.focus();
    }

    close(e) {
      e.target.closest("dialog")?.close();
    }

    reset(e) {
      e.target.querySelector("form")?.reset();
    }
  }

  document.addEventListener("DOMContentLoaded", () => {
    window.Stimulus.register("settings", SettingsController);
  });
})();
