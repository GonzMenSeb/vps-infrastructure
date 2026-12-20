(() => {
  const { Controller } = window.Stimulus;

  class AutosubmitController extends Controller {
    submit() {
      this.element.requestSubmit();
    }
  }

  document.addEventListener("DOMContentLoaded", () => window.Stimulus.register("autosubmit", AutosubmitController));
})();
